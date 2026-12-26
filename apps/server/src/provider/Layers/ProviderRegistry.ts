/**
 * ProviderRegistryLive — aggregates per-instance snapshot streams into a
 * single materialized list.
 *
 * Historically this Layer composed four per-kind Live Layers
 * (`CodexProviderLive`, `ClaudeProviderLive`, …) that each exposed a
 * `ServerProviderShape`. Those Lives were deleted during the driver /
 * instance refactor — every driver now carries its `snapshot: ServerProviderShape`
 * bundled onto the `ProviderInstance` the registry produces.
 *
 * Each configured instance (including multi-instance setups like
 * `codex_personal` + `codex_work`) contributes one `ProviderSnapshotSource`,
 * keyed by `instanceId`. Instances whose driver is unavailable or whose
 * config failed to decode are merged from `instanceRegistry.listUnavailable`
 * as shadow snapshots so the UI can render their exact unavailable reason.
 *
 * Cache paths on disk are now keyed by `instanceId`. Because
 * `defaultInstanceIdForDriver(kind) === kind` for built-in kinds, existing
 * `<kind>.json` files remain the on-disk location for that driver's default
 * instance. Identity-less legacy cache contents are ignored and replaced by
 * the first live refresh.
 *
 * @module ProviderRegistryLive
 */
import {
  defaultInstanceIdForDriver,
  ProviderDriverKind,
  type ProviderInstanceId,
  type ServerProvider,
  ServerProviderDataSharingError,
  ServerProviderRateLimitResetCreditError,
  type ServerProviderUpdateState,
} from "@threadlines/contracts";
import { sameUsageWorkspace } from "@threadlines/shared/usageLimits";
import { randomUUID } from "node:crypto";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as Semaphore from "effect/Semaphore";

import { ServerConfig } from "../../config.ts";
import { ProviderInstanceRegistry } from "../Services/ProviderInstanceRegistry.ts";
import {
  ProviderRegistry,
  type ProviderMaintenanceActionKind,
  type ProviderRegistryShape,
} from "../Services/ProviderRegistry.ts";
import {
  hydrateCachedProvider,
  isCachedProviderCorrelated,
  orderProviderSnapshots,
  readProviderStatusCache,
  resolveProviderStatusCachePath,
  sanitizeCachedProviderAuth,
  writeProviderStatusCache,
} from "../providerStatusCache.ts";
import type { ProviderInstance } from "../ProviderDriver.ts";
import { makeManualOnlyProviderMaintenanceCapabilities } from "../providerMaintenance.ts";
import type { ProviderSnapshotSource } from "../builtInProviderCatalog.ts";
import {
  dateKeyFromIsoDateTime,
  mergeProviderTokenUsageBuckets,
} from "../providerTokenUsageHistory.ts";

const loadProviders = (
  providerSources: ReadonlyArray<ProviderSnapshotSource>,
): Effect.Effect<ReadonlyArray<ServerProvider>> =>
  Effect.forEach(
    providerSources,
    (providerSource) =>
      providerSource.getSnapshot.pipe(
        Effect.flatMap((snapshot) => correlateSnapshotWithSource(providerSource, snapshot)),
      ),
    {
      concurrency: "unbounded",
    },
  );

const makeManualProviderMaintenanceCapabilities = (provider: ProviderDriverKind) =>
  makeManualOnlyProviderMaintenanceCapabilities({
    provider,
    packageName: null,
  });

const CODEX_DRIVER = ProviderDriverKind.make("codex");
const CLAUDE_DRIVER = ProviderDriverKind.make("claudeAgent");
const AUTHORITATIVE_MODEL_LIST_DRIVERS: ReadonlySet<ProviderDriverKind> = new Set([
  CODEX_DRIVER,
  CLAUDE_DRIVER,
]);

const isPendingProviderProbe = (provider: ServerProvider): boolean =>
  provider.statusReason === "provider_probe_pending";

/**
 * An authoritative list replaces the previous one, so models the provider
 * retired disappear. A list the driver marked "live" (read from the provider
 * itself, e.g. an ACP session's model option) always qualifies; Codex and
 * Claude also qualify when not on a fallback catalog. A pending placeholder
 * has not probed the provider yet, so it is never authoritative.
 */
const hasAuthoritativeModelList = (provider: ServerProvider): boolean =>
  provider.models.length > 0 &&
  !isPendingProviderProbe(provider) &&
  (provider.modelCatalogSource === "live" ||
    (provider.modelCatalogSource !== "fallback" &&
      AUTHORITATIVE_MODEL_LIST_DRIVERS.has(provider.driver)));

const hasModelCapabilities = (model: ServerProvider["models"][number]): boolean =>
  (model.capabilities?.optionDescriptors?.length ?? 0) > 0;

const mergeProviderModels = (
  previousModels: ReadonlyArray<ServerProvider["models"][number]>,
  nextModels: ReadonlyArray<ServerProvider["models"][number]>,
  options?: {
    readonly preserveMissingPreviousModels?: boolean | "non-custom";
    readonly preservePreviousDefault?: boolean;
  },
): ReadonlyArray<ServerProvider["models"][number]> => {
  if (nextModels.length === 0 && previousModels.length > 0) {
    return previousModels;
  }

  const previousBySlug = new Map(previousModels.map((model) => [model.slug, model] as const));
  const nextHasDefault = nextModels.some((model) => model.isDefault === true);
  const mergedModels = nextModels.map((model) => {
    const previousModel = previousBySlug.get(model.slug);
    if (
      options?.preservePreviousDefault === true &&
      !nextHasDefault &&
      previousModel?.isDefault === true &&
      !previousModel.isCustom &&
      model.isCustom
    ) {
      return previousModel;
    }
    if (!previousModel || hasModelCapabilities(model) || !hasModelCapabilities(previousModel)) {
      return model;
    }
    return {
      ...model,
      capabilities: previousModel.capabilities,
    };
  });
  const nextSlugs = new Set(nextModels.map((model) => model.slug));
  if (options?.preserveMissingPreviousModels === false) {
    return mergedModels;
  }
  const missingPreviousModels = previousModels.filter((model) => !nextSlugs.has(model.slug));
  return [
    ...mergedModels,
    ...(options?.preserveMissingPreviousModels === "non-custom"
      ? missingPreviousModels.filter((model) => !model.isCustom)
      : missingPreviousModels),
  ];
};

const missingModelPreservation = (provider: ServerProvider): boolean | "non-custom" => {
  if (provider.modelCatalogSource === "fallback" || isPendingProviderProbe(provider)) {
    return "non-custom";
  }
  return !hasAuthoritativeModelList(provider);
};

const haveMatchingChatAuthIdentity = (
  previousProvider: ServerProvider,
  nextProvider: ServerProvider,
): boolean => {
  if (
    previousProvider.auth.email &&
    nextProvider.auth.email &&
    previousProvider.auth.email !== nextProvider.auth.email
  ) {
    return false;
  }
  if (
    previousProvider.auth.type &&
    nextProvider.auth.type &&
    previousProvider.auth.type !== nextProvider.auth.type
  ) {
    return false;
  }
  // Another account with no email to compare (Antigravity): its own id tells.
  if (
    previousProvider.auth.accountId &&
    nextProvider.auth.accountId &&
    previousProvider.auth.accountId !== nextProvider.auth.accountId
  ) {
    return false;
  }
  return true;
};

const shouldPreservePreviousChatAuth = (
  previousProvider: ServerProvider,
  nextProvider: ServerProvider,
): boolean => {
  const previousStatus = previousProvider.auth.capabilities?.chat?.status;
  return (
    nextProvider.enabled &&
    nextProvider.auth.capabilities?.chat?.status === "configured" &&
    (previousStatus === "verified" || previousStatus === "unavailable") &&
    haveMatchingChatAuthIdentity(previousProvider, nextProvider)
  );
};

const canReusePreviousAccountUsage = (
  previousProvider: ServerProvider,
  nextProvider: ServerProvider,
): boolean => {
  if (!previousProvider.accountUsage || !nextProvider.enabled) return false;
  if (
    previousProvider.auth.status !== "authenticated" ||
    nextProvider.auth.status !== "authenticated"
  ) {
    return false;
  }
  if (nextProvider.auth.type === "apiKey") return false;
  if (!haveMatchingChatAuthIdentity(previousProvider, nextProvider)) return false;
  if (
    nextProvider.driver === CODEX_DRIVER &&
    !sameUsageWorkspace(previousProvider.auth, nextProvider.auth)
  )
    return false;
  if (
    previousProvider.auth.usageEmail &&
    nextProvider.auth.usageEmail &&
    previousProvider.auth.usageEmail !== nextProvider.auth.usageEmail
  ) {
    return false;
  }
  return true;
};

const mergeProviderAccountUsage = (
  previousProvider: ServerProvider,
  nextProvider: ServerProvider,
): ServerProvider["accountUsage"] => {
  const previousUsage = previousProvider.accountUsage;
  const nextUsage = nextProvider.accountUsage;
  if (
    !previousUsage ||
    !nextUsage ||
    !canReusePreviousAccountUsage(previousProvider, nextProvider)
  ) {
    return nextUsage;
  }
  if (previousUsage.source !== nextUsage.source) return nextUsage;

  const previousTokenUsage = previousUsage.tokenUsage;
  const nextTokenUsage = nextUsage.tokenUsage;
  if (!previousTokenUsage) return nextUsage;
  if (!nextTokenUsage) {
    return { ...nextUsage, tokenUsage: previousTokenUsage };
  }

  const anchorDateKey = dateKeyFromIsoDateTime(nextTokenUsage.checkedAt);
  if (!anchorDateKey) return nextUsage;
  return {
    ...nextUsage,
    tokenUsage: {
      ...nextTokenUsage,
      ...(!nextTokenUsage.coverageStartDate && previousTokenUsage.coverageStartDate
        ? { coverageStartDate: previousTokenUsage.coverageStartDate }
        : {}),
      dailyBuckets: mergeProviderTokenUsageBuckets({
        previous: previousTokenUsage.dailyBuckets,
        next: nextTokenUsage.dailyBuckets,
        anchorDateKey,
      }),
    },
  };
};

const hasRetainedProviderState = (
  previousProvider: ServerProvider,
  nextProvider: ServerProvider,
): boolean =>
  !isPendingProviderProbe(previousProvider) ||
  previousProvider.status !== "warning" ||
  previousProvider.auth.status !== "unknown" ||
  previousProvider.auth.capabilities !== undefined ||
  previousProvider.version !== null ||
  previousProvider.runnable === false ||
  previousProvider.skills.length > 0 ||
  previousProvider.slashCommands.length > 0 ||
  previousProvider.accountUsage !== undefined ||
  (previousProvider.installed && !nextProvider.installed);

const isPendingLiveAuthFailure = (provider: ServerProvider): boolean =>
  provider.auth.status === "unauthenticated" ||
  provider.auth.capabilities?.chat?.status === "unavailable";

const isClearingPendingLiveAuthFailure = (
  previousProvider: ServerProvider,
  nextProvider: ServerProvider,
): boolean =>
  isPendingProviderProbe(previousProvider) &&
  previousProvider.auth.status === "unauthenticated" &&
  previousProvider.auth.capabilities?.chat?.status === "unavailable" &&
  nextProvider.auth.status === "unknown" &&
  nextProvider.auth.capabilities?.chat === undefined &&
  previousProvider.checkedAt === nextProvider.checkedAt;

export const mergeProviderSnapshot = (
  previousProvider: ServerProvider | undefined,
  nextProvider: ServerProvider,
): ServerProvider => {
  // Never merge state across different drivers if an instance id was reassigned.
  if (!previousProvider || previousProvider.driver !== nextProvider.driver) {
    return nextProvider;
  }

  const previousPending = isPendingProviderProbe(previousProvider);
  const nextPending = isPendingProviderProbe(nextProvider);

  // A pending boot or rebuild placeholder keeps statusReason as
  // provider_probe_pending so guards wait for the live check, without erasing
  // cached or previously probed status, auth, skills, or usage.
  if (nextPending && previousProvider.enabled === nextProvider.enabled) {
    // ClaudeDriver seeds its own pending snapshot from disk via
    // `seedClaudeProviderUsage`, so omitting `accountUsage` on a pending
    // Claude snapshot is intentional (for example a shared-history account
    // folder with no token calendar, or expired windows).
    const mergedAccountUsage =
      nextProvider.driver === CLAUDE_DRIVER
        ? nextProvider.accountUsage
        : (nextProvider.accountUsage ?? previousProvider.accountUsage);
    const mergedModels = mergeProviderModels(previousProvider.models, nextProvider.models, {
      preserveMissingPreviousModels: missingModelPreservation(nextProvider),
      preservePreviousDefault: true,
    });

    // A live chat auth failure (or its live recovery) patched onto the driver's
    // unhydrated pending snapshot must update status/auth/message/checkedAt
    // without wiping hydrated install state, version, commands, or skills.
    if (
      isPendingLiveAuthFailure(nextProvider) ||
      isClearingPendingLiveAuthFailure(previousProvider, nextProvider)
    ) {
      const { accountUsage: _nextAccountUsage, ...nextWithoutUsage } = nextProvider;
      return {
        ...nextWithoutUsage,
        models: mergedModels,
        installed: nextProvider.installed || previousProvider.installed,
        version: nextProvider.version ?? previousProvider.version,
        slashCommands:
          nextProvider.slashCommands.length > 0
            ? nextProvider.slashCommands
            : previousProvider.slashCommands,
        skills: nextProvider.skills.length > 0 ? nextProvider.skills : previousProvider.skills,
        ...(mergedAccountUsage ? { accountUsage: mergedAccountUsage } : {}),
      };
    }

    if (hasRetainedProviderState(previousProvider, nextProvider)) {
      const {
        message: _nextMessage,
        accountUsage: _nextAccountUsage,
        ...nextWithoutMessage
      } = nextProvider;
      // On a post-boot settings rebuild (`!previousPending`), strip session-bound
      // live chat auth markers so a prior session failure cannot override the
      // rebuilt instance's fresh probe.
      const retainedAuth = previousPending
        ? previousProvider.auth
        : sanitizeCachedProviderAuth(previousProvider.auth);
      const preservePreviousAuth =
        retainedAuth.status !== "unknown" ||
        retainedAuth.capabilities !== undefined ||
        (nextProvider.auth.email === undefined && nextProvider.auth.usageEmail === undefined);
      return {
        ...nextWithoutMessage,
        models: mergedModels,
        installed: previousProvider.installed,
        version: previousProvider.version,
        status: previousProvider.status,
        ...(previousProvider.runnable === false ? { runnable: false } : {}),
        auth: preservePreviousAuth ? retainedAuth : nextProvider.auth,
        ...(mergedAccountUsage ? { accountUsage: mergedAccountUsage } : {}),
        checkedAt: previousProvider.checkedAt,
        slashCommands:
          previousProvider.slashCommands.length > 0
            ? previousProvider.slashCommands
            : nextProvider.slashCommands,
        skills: previousProvider.skills.length > 0 ? previousProvider.skills : nextProvider.skills,
        ...(previousProvider.message !== undefined ? { message: previousProvider.message } : {}),
      };
    }
  }

  // A finished probe always replaces a pending placeholder, even if the clock
  // stepped backwards since the cached snapshot was saved.
  if (previousProvider.checkedAt > nextProvider.checkedAt && !(previousPending && !nextPending)) {
    return previousProvider;
  }

  const preserveAccountUsage = shouldPreservePreviousAccountUsage(previousProvider, nextProvider);
  const accountUsage = preserveAccountUsage
    ? previousProvider.accountUsage
    : mergeProviderAccountUsage(previousProvider, nextProvider);
  const preserveChatAuth = shouldPreservePreviousChatAuth(previousProvider, nextProvider);
  const previousChat = previousProvider.auth.capabilities?.chat;
  const previousUsage =
    previousProvider.auth.capabilities?.usage ??
    (previousProvider.accountUsage
      ? {
          status: "verified" as const,
          detail: "Provider usage was preserved from the last successful account check.",
        }
      : undefined);
  const preserveChatFailure = preserveChatAuth && previousChat?.status === "unavailable";
  // A driver that reports its own usage state keeps it: restoring the
  // previous one here would hide why the latest check has no numbers.
  const preserveUsageCapability =
    preserveAccountUsage &&
    previousUsage !== undefined &&
    nextProvider.auth.capabilities?.usage === undefined;
  const preserveCapabilities =
    (preserveChatAuth && previousChat !== undefined) || preserveUsageCapability;
  const nextAuth = withKnownPlan(previousProvider.auth, nextProvider.auth);
  const auth = preserveCapabilities
    ? {
        ...nextAuth,
        ...(preserveChatFailure ? { status: "unauthenticated" as const } : {}),
        capabilities: {
          ...nextProvider.auth.capabilities,
          ...(preserveChatAuth && previousChat ? { chat: previousChat } : {}),
          ...(preserveUsageCapability ? { usage: previousUsage } : {}),
        },
      }
    : nextAuth;

  return {
    ...nextProvider,
    auth,
    models: mergeProviderModels(previousProvider.models, nextProvider.models, {
      preserveMissingPreviousModels: missingModelPreservation(nextProvider),
    }),
    ...(accountUsage ? { accountUsage } : {}),
    ...(preserveChatFailure
      ? {
          status: previousProvider.status,
          ...(previousProvider.message ? { message: previousProvider.message } : {}),
        }
      : {}),
  };
};

/** Keeps whether an account has a plan through a check that couldn't tell but names the same account. */
const withKnownPlan = (
  previous: ServerProvider["auth"],
  next: ServerProvider["auth"],
): ServerProvider["auth"] => {
  const [before, now] = [previous, next].map(({ email }) => email?.trim().toLowerCase());
  return before &&
    before === now &&
    next.subscriptionActive === undefined &&
    previous.subscriptionActive !== undefined
    ? { ...next, subscriptionActive: previous.subscriptionActive }
    : next;
};

const shouldPreservePreviousAccountUsage = (
  previousProvider: ServerProvider,
  nextProvider: ServerProvider,
): boolean => {
  if (nextProvider.accountUsage || !previousProvider.accountUsage) return false;
  return canReusePreviousAccountUsage(previousProvider, nextProvider);
};

const sanitizeHydratedProviderModels = (
  cachedProvider: ServerProvider,
  fallbackProvider: ServerProvider,
): ServerProvider => {
  if (!hasAuthoritativeModelList(fallbackProvider)) {
    if (
      fallbackProvider.modelCatalogSource === "fallback" ||
      isPendingProviderProbe(fallbackProvider)
    ) {
      return {
        ...cachedProvider,
        models: mergeProviderModels(cachedProvider.models, fallbackProvider.models, {
          preserveMissingPreviousModels: "non-custom",
          preservePreviousDefault: isPendingProviderProbe(fallbackProvider),
        }),
      };
    }
    return cachedProvider;
  }
  return {
    ...cachedProvider,
    models: mergeProviderModels(cachedProvider.models, fallbackProvider.models, {
      preserveMissingPreviousModels: false,
    }),
  };
};

export const mergeProviderSnapshots = (
  previousProviders: ReadonlyArray<ServerProvider>,
  nextProviders: ReadonlyArray<ServerProvider>,
): ReadonlyArray<ServerProvider> => {
  const mergedProviders = new Map(
    previousProviders.map((provider) => [snapshotInstanceKey(provider), provider] as const),
  );

  for (const provider of nextProviders) {
    mergedProviders.set(
      snapshotInstanceKey(provider),
      mergeProviderSnapshot(mergedProviders.get(snapshotInstanceKey(provider)), provider),
    );
  }

  return orderProviderSnapshots([...mergedProviders.values()]);
};

export const selectProvidersByKind = (
  providers: ReadonlyArray<ServerProvider>,
  providerKinds: ReadonlySet<ProviderDriverKind>,
): ReadonlyArray<ServerProvider> =>
  providers.filter((provider) => providerKinds.has(provider.driver));

export const haveProvidersChanged = (
  previousProviders: ReadonlyArray<ServerProvider>,
  nextProviders: ReadonlyArray<ServerProvider>,
): boolean => !Equal.equals(previousProviders, nextProviders);

const correlateSnapshotWithSource = (
  source: ProviderSnapshotSource,
  snapshot: ServerProvider,
): Effect.Effect<ServerProvider> => {
  if (snapshot.instanceId !== source.instanceId) {
    return Effect.die(
      new Error(
        `Provider snapshot instance mismatch: source '${source.instanceId}' emitted '${snapshot.instanceId}'.`,
      ),
    );
  }
  if (snapshot.driver !== source.driverKind) {
    return Effect.die(
      new Error(
        `Provider snapshot driver mismatch for instance '${source.instanceId}': source '${source.driverKind}' emitted '${snapshot.driver}'.`,
      ),
    );
  }
  return Effect.succeed(snapshot);
};

/**
 * Key a snapshot for aggregation and persistence. Snapshot sources
 * must be correlated by instance id before reaching this map; missing
 * identities are defects, not runtime routing fallbacks.
 */
const snapshotInstanceKey = (provider: ServerProvider): ProviderInstanceId => {
  return provider.instanceId;
};

// Project a live `ProviderInstance` into the aggregator's consumption
// shape. Each call re-captures the instance's `snapshot` closures, so
// after `ProviderInstanceRegistry` rebuilds an instance (e.g. because
// its settings changed), a fresh source rides the new PubSub instead
// of a closed one.
/** How long a sync waits for a new instance's first snapshot. */
const FIRST_SNAPSHOT_WAIT = Duration.seconds(10);

const buildSnapshotSource = (instance: ProviderInstance): ProviderSnapshotSource => ({
  instanceId: instance.instanceId,
  driverKind: instance.driverKind,
  getSnapshot: instance.snapshot.getSnapshot,
  refresh: instance.snapshot.refresh,
  streamChanges: instance.snapshot.streamChanges,
  ...(instance.snapshot.streamSnapshots
    ? { streamSnapshots: instance.snapshot.streamSnapshots }
    : {}),
});

export const ProviderRegistryLive = Layer.effect(
  ProviderRegistry,
  Effect.gen(function* () {
    const instanceRegistry = yield* ProviderInstanceRegistry;
    const config = yield* ServerConfig;
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;

    // Aggregator PubSub — consumers (WS gateway, etc.) subscribe here for
    // coalesced updates across every instance.
    const changesPubSub = yield* Effect.acquireRelease(
      PubSub.unbounded<ReadonlyArray<ServerProvider>>(),
      PubSub.shutdown,
    );

    // Boot-only: hydrate `providersRef` from the on-disk per-instance
    // cache so the UI has something to render during the first refresh.
    // Instances added post-boot skip this path; their first entry in
    // `providersRef` comes from the reactive `syncLiveSources` pass
    // below.
    const bootInstances = yield* instanceRegistry.listInstances;
    const bootSources = bootInstances.map(buildSnapshotSource);
    const fallbackProviders = yield* loadProviders(bootSources);
    const fallbackByInstance = new Map<ProviderInstanceId, ServerProvider>();
    for (let index = 0; index < fallbackProviders.length; index++) {
      const provider = fallbackProviders[index];
      const source = bootSources[index];
      if (provider === undefined || source === undefined) {
        continue;
      }
      fallbackByInstance.set(source.instanceId, provider);
    }

    const cachedProviders = yield* Effect.forEach(
      bootSources,
      (source) =>
        Effect.gen(function* () {
          // One cache file per configured instance. For the default
          // instance of a built-in kind the path equals `<kind>.json` —
          // identical to the legacy filename. We still require the cache
          // payload to carry matching instance id + driver kind; old
          // identity-less payloads are discarded and the awaited refresh
          // below repopulates the cache.
          const filePath = yield* resolveProviderStatusCachePath({
            cacheDir: config.providerStatusCacheDir,
            instanceId: source.instanceId,
          }).pipe(Effect.provideService(Path.Path, path));
          const fallbackProvider = fallbackByInstance.get(source.instanceId);
          if (fallbackProvider === undefined) {
            return undefined;
          }
          return yield* readProviderStatusCache(filePath).pipe(
            Effect.provideService(FileSystem.FileSystem, fileSystem),
            Effect.flatMap((cachedProvider) => {
              if (cachedProvider === undefined) {
                return Effect.void.pipe(Effect.as(undefined as ServerProvider | undefined));
              }
              const correlation = {
                cachedProvider,
                fallbackProvider,
              } as const;
              if (!isCachedProviderCorrelated(correlation)) {
                return Effect.logWarning("provider status cache identity mismatch, ignoring", {
                  path: filePath,
                  instanceId: source.instanceId,
                  cachedInstanceId: cachedProvider.instanceId ?? null,
                  driver: source.driverKind,
                  cachedDriver: cachedProvider.driver ?? null,
                }).pipe(Effect.as(undefined as ServerProvider | undefined));
              }
              return Effect.succeed(
                sanitizeHydratedProviderModels(
                  hydrateCachedProvider(correlation),
                  fallbackProvider,
                ),
              );
            }),
          );
        }),
      { concurrency: "unbounded" },
    ).pipe(
      Effect.map((providers) =>
        orderProviderSnapshots(
          providers.filter((provider): provider is ServerProvider => provider !== undefined),
        ),
      ),
    );
    const providersRef = yield* Ref.make<ReadonlyArray<ServerProvider>>(cachedProviders);
    const maintenanceActionStatesRef = yield* Ref.make<
      ReadonlyMap<
        ProviderInstanceId,
        {
          readonly action: ProviderMaintenanceActionKind;
          readonly state: ServerProviderUpdateState;
        }
      >
    >(new Map());

    // Live-source registry — the dynamic counterpart to the boot-time
    // `bootSources`. Keyed by `instanceId`; the stored `ProviderInstance`
    // reference is used for identity equality so "no-op" reconciles
    // (settings unchanged) skip re-subscribing + re-probing.
    const liveSubsRef = yield* Ref.make<ReadonlyMap<ProviderInstanceId, ProviderInstance>>(
      new Map(),
    );
    // Serialize `syncLiveSources` so a rapid burst of reconciles doesn't
    // interleave two passes clobbering each other's fiber bookkeeping.
    const syncSemaphore = yield* Semaphore.make(1);
    // One change or publish at a time. Saving to disk happens between the two,
    // outside this, so a slow disk doesn't hold up the other agents.
    const changeSemaphore = yield* Semaphore.make(1);
    // Always the providers as they are now, never the ones a change made: while
    // a check that saw "installing" was being saved, the install could publish
    // "done", and clients then kept showing the install as running.
    const publishCurrentProviders = changeSemaphore.withPermits(1)(
      Ref.get(providersRef).pipe(
        Effect.flatMap((providers) => PubSub.publish(changesPubSub, providers)),
      ),
    );

    const getLiveSources: Effect.Effect<ReadonlyArray<ProviderSnapshotSource>> = Ref.get(
      liveSubsRef,
    ).pipe(Effect.map((map) => Array.from(map.values(), buildSnapshotSource)));

    const persistProvider = (provider: ServerProvider) =>
      Effect.gen(function* () {
        // Persist every instance — the file name is the instance id, so
        // multi-instance setups (e.g. `codex_personal`, `codex_work`) each
        // get their own cache. We resolve the path fresh so snapshots
        // produced by newly-added instances post-boot still land on disk
        // without the aggregator holding a stale `cachePathByInstance`
        // entry.
        const key = snapshotInstanceKey(provider);
        const filePath = yield* resolveProviderStatusCachePath({
          cacheDir: config.providerStatusCacheDir,
          instanceId: key,
        }).pipe(Effect.provideService(Path.Path, path));
        yield* writeProviderStatusCache({ filePath, provider }).pipe(
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(Path.Path, path),
          Effect.tapError(Effect.logError),
          Effect.ignore,
        );
      });

    const applyProviderUpdateState = Effect.fn("applyProviderUpdateState")(function* (
      provider: ServerProvider,
    ) {
      const maintenanceActionStates = yield* Ref.get(maintenanceActionStatesRef);
      const updateState = maintenanceActionStates.get(provider.instanceId)?.state;
      if (!updateState) {
        const { updateState: _updateState, ...providerWithoutUpdateState } = provider;
        return providerWithoutUpdateState;
      }
      return {
        ...provider,
        updateState,
      };
    });

    /** Only under `changeSemaphore`, and the caller publishes; else `upsertProviders`. */
    const changeProviders = Effect.fn("changeProviders")(function* (
      nextProviders: ReadonlyArray<ServerProvider>,
      options?: { readonly replace?: boolean },
    ) {
      const nextProvidersWithUpdateState = yield* Effect.forEach(
        nextProviders,
        applyProviderUpdateState,
        {
          concurrency: "unbounded",
        },
      );
      const [previousProviders, providers, providersToPersist] = yield* Ref.modify(
        providersRef,
        (previousProviders) => {
          const mergedProviders = new Map(
            previousProviders.map((provider) => [snapshotInstanceKey(provider), provider] as const),
          );
          const updatedKeys = new Set<ProviderInstanceId>();

          for (const provider of nextProvidersWithUpdateState) {
            const key = snapshotInstanceKey(provider);
            updatedKeys.add(key);
            mergedProviders.set(
              key,
              options?.replace === true
                ? provider
                : mergeProviderSnapshot(mergedProviders.get(key), provider),
            );
          }

          const providers = orderProviderSnapshots([...mergedProviders.values()]);
          // Never overwrite on-disk cache files with an unchecked boot or
          // rebuild placeholder.
          const providersToPersist = providers.filter(
            (provider) =>
              updatedKeys.has(snapshotInstanceKey(provider)) && !isPendingProviderProbe(provider),
          );
          return [[previousProviders, providers, providersToPersist] as const, providers];
        },
      );

      return {
        providers,
        providersToPersist,
        changed: haveProvidersChanged(previousProviders, providers),
      };
    });

    const upsertProviders = Effect.fn("upsertProviders")(function* (
      nextProviders: ReadonlyArray<ServerProvider>,
      options?: {
        readonly publish?: boolean;
        readonly persist?: boolean;
        readonly replace?: boolean;
      },
    ) {
      const { providers, providersToPersist, changed } = yield* changeSemaphore.withPermits(1)(
        changeProviders(nextProviders, options),
      );
      if (changed) {
        if (options?.persist !== false && providersToPersist.length > 0) {
          yield* Effect.forEach(providersToPersist, persistProvider, {
            concurrency: "unbounded",
            discard: true,
          });
        }
        if (options?.publish !== false) yield* publishCurrentProviders;
      }
      return providers;
    });

    const syncProvider = Effect.fn("syncProvider")(function* (
      provider: ServerProvider,
      options?: {
        readonly publish?: boolean;
      },
    ) {
      return yield* upsertProviders([provider], options);
    });

    const changeMaintenanceActionState = Effect.fn("changeMaintenanceActionState")(
      function* (input: {
        readonly instanceId: ProviderInstanceId;
        readonly action: ProviderMaintenanceActionKind;
        readonly state: ServerProviderUpdateState | null;
      }) {
        yield* Ref.update(maintenanceActionStatesRef, (previous) => {
          const isCleared = input.state === null || input.state.status === "idle";
          const current = previous.get(input.instanceId);
          // Clearing only retires this action's own state; a different action
          // that has since taken over the instance keeps reporting.
          if (isCleared && current?.action !== input.action) {
            return previous;
          }

          const next = new Map(previous);
          if (isCleared || input.state === null) {
            next.delete(input.instanceId);
          } else {
            next.set(input.instanceId, { action: input.action, state: input.state });
          }
          return next;
        });

        const existingProviders = yield* Ref.get(providersRef);
        const matchingProvider = existingProviders.find(
          (candidate) => candidate.instanceId === input.instanceId,
        );
        if (!matchingProvider) {
          return { providers: existingProviders, changed: false };
        }

        const nextProvider = yield* applyProviderUpdateState(matchingProvider);
        return yield* changeProviders([nextProvider]);
      },
    );

    const setProviderMaintenanceActionState = Effect.fn("setProviderMaintenanceActionState")(
      function* (input: {
        readonly instanceId: ProviderInstanceId;
        readonly action: ProviderMaintenanceActionKind;
        readonly state: ServerProviderUpdateState | null;
      }) {
        const { providers, changed } = yield* changeSemaphore.withPermits(1)(
          changeMaintenanceActionState(input),
        );
        if (changed) yield* publishCurrentProviders;
        return providers;
      },
    );

    const refreshOneSource = Effect.fn("refreshOneSource")(function* (
      providerSource: ProviderSnapshotSource,
    ) {
      return yield* providerSource.refresh.pipe(
        Effect.flatMap((nextProvider) =>
          correlateSnapshotWithSource(providerSource, nextProvider).pipe(
            Effect.flatMap(syncProvider),
          ),
        ),
      );
    });

    const refreshAll = Effect.fn("refreshAll")(function* () {
      const sources = yield* getLiveSources;
      return yield* Effect.forEach(sources, (source) => refreshOneSource(source), {
        concurrency: 3,
        discard: true,
      }).pipe(Effect.andThen(Ref.get(providersRef)));
    });

    const refresh = Effect.fn("refresh")(function* (provider?: ProviderDriverKind) {
      if (provider === undefined) {
        return yield* refreshAll();
      }
      // Kind-scoped refreshes target the default instance for that driver.
      const defaultInstanceId = defaultInstanceIdForDriver(provider);
      const sources = yield* getLiveSources;
      const providerSource = sources.find(
        (candidate) => candidate.instanceId === defaultInstanceId,
      );
      if (!providerSource) {
        return yield* Ref.get(providersRef);
      }
      return yield* refreshOneSource(providerSource);
    });

    const refreshInstance = Effect.fn("refreshInstance")(function* (
      instanceId: ProviderInstanceId,
    ) {
      const sources = yield* getLiveSources;
      const providerSource = sources.find((candidate) => candidate.instanceId === instanceId);
      if (!providerSource) {
        return yield* Ref.get(providersRef);
      }
      return yield* refreshOneSource(providerSource);
    });

    const consumeRateLimitResetCredit = Effect.fn("consumeRateLimitResetCredit")(function* (input: {
      readonly instanceId: ProviderInstanceId;
      readonly idempotencyKey?: string;
      readonly creditId?: string;
      readonly accountId?: string;
    }) {
      const instance = yield* instanceRegistry.getInstance(input.instanceId);
      if (!instance) {
        return yield* new ServerProviderRateLimitResetCreditError({
          instanceId: input.instanceId,
          reason: "Provider instance was not found.",
        });
      }

      const consume = instance.accountUsage?.consumeRateLimitResetCredit;
      if (!consume) {
        return yield* new ServerProviderRateLimitResetCreditError({
          instanceId: input.instanceId,
          reason: "Provider does not support usage reset credits.",
        });
      }

      const outcome = yield* consume({
        idempotencyKey: input.idempotencyKey ?? randomUUID(),
        ...(input.creditId ? { creditId: input.creditId } : {}),
        ...(input.accountId ? { accountId: input.accountId } : {}),
      }).pipe(
        Effect.map((result) => result.outcome),
        Effect.mapError(
          (cause) =>
            new ServerProviderRateLimitResetCreditError({
              instanceId: input.instanceId,
              reason: cause instanceof Error && cause.message ? cause.message : "Reset failed.",
              cause,
            }),
        ),
      );
      const providers = yield* refreshInstance(input.instanceId);
      return { outcome, providers };
    });

    const setDataSharing = Effect.fn("setDataSharing")(function* (input: {
      readonly instanceId: ProviderInstanceId;
      readonly enabled: boolean;
    }) {
      const instance = yield* instanceRegistry.getInstance(input.instanceId);
      const set = instance?.dataSharing?.set;
      if (!set) {
        return yield* new ServerProviderDataSharingError({
          instanceId: input.instanceId,
          reason: "This provider has no data-sharing choice.",
        });
      }
      yield* set(input.enabled).pipe(
        Effect.mapError(
          (cause) =>
            new ServerProviderDataSharingError({
              instanceId: input.instanceId,
              reason: cause.message,
            }),
        ),
      );
      const providers = yield* refreshInstance(input.instanceId);
      return { providers };
    });

    const getProviderMaintenanceCapabilitiesForInstance = Effect.fn(
      "getProviderMaintenanceCapabilitiesForInstance",
    )(function* (instanceId: ProviderInstanceId, provider: ProviderDriverKind) {
      const instance = Array.from((yield* Ref.get(liveSubsRef)).values()).find(
        (candidate) => candidate.instanceId === instanceId,
      );
      return (
        instance?.snapshot.maintenanceCapabilities ??
        makeManualProviderMaintenanceCapabilities(provider)
      );
    });

    /**
     * Diff the aggregator's live-source set against the current
     * `ProviderInstanceRegistry` and:
     *   - subscribe to each newly-added or rebuilt instance's
     *     `streamChanges` (so periodic + enrichment refreshes land in
     *     `providersRef`);
     *   - read each newly-added/rebuilt instance's current snapshot after
     *     subscribing, closing the race with its independently-running
     *     background startup probe;
     *   - prune `providersRef` of instances that no longer exist.
     *
     * Provider refreshes are owned by each managed provider and never run
     * on this layer's construction path. Consumers see cached or pending
     * snapshots immediately, then receive live probe results through the
     * already-attached change stream.
     *
     * Per-instance subscription fibers are not tracked explicitly. When
     * a rebuilt instance's old child scope closes, its PubSub shuts
     * down and our `Stream.runForEach` fiber exits naturally.
     */
    const syncLiveSources = syncSemaphore.withPermits(1)(
      Effect.gen(function* () {
        const instances = yield* instanceRegistry.listInstances;
        const unavailableProviders = yield* instanceRegistry.listUnavailable;
        const nextByInstance = new Map<ProviderInstanceId, ProviderInstance>(
          instances.map((instance) => [instance.instanceId, instance] as const),
        );
        const knownInstanceIds = new Set<ProviderInstanceId>(nextByInstance.keys());
        for (const provider of unavailableProviders) {
          knownInstanceIds.add(snapshotInstanceKey(provider));
        }
        const previousSubs = yield* Ref.get(liveSubsRef);

        // Carry over subscriptions for instances whose identity is
        // unchanged (reconcile treated them as no-op). Instances that
        // disappeared, or were rebuilt with a different reference,
        // fall through to the "newly-added" branch below.
        const carriedOver = new Map<ProviderInstanceId, ProviderInstance>();
        for (const [instanceId, previousInstance] of previousSubs) {
          const nextInstance = nextByInstance.get(instanceId);
          if (nextInstance !== undefined && nextInstance === previousInstance) {
            carriedOver.set(instanceId, previousInstance);
          }
        }

        // Collect new/rebuilt instances in `nextByInstance` insertion
        // order (which preserves settings-author order).
        const newlyAdded: Array<readonly [ProviderInstanceId, ProviderInstance]> = [];
        for (const [instanceId, instance] of nextByInstance) {
          if (carriedOver.has(instanceId)) {
            continue;
          }
          newlyAdded.push([instanceId, instance] as const);
        }

        // Follow each new or rebuilt instance. One that opens on its current
        // snapshot (every managed provider) is followed by a single fiber,
        // which applies that snapshot and then each change in order, so a
        // read and a change are never applied out of order; this sync waits
        // for the first. One that only streams changes gets its stream forked
        // first and is read once after, to cover its startup probe.
        const firstApplied: Array<Deferred.Deferred<void>> = [];
        const readOnce: Array<ProviderSnapshotSource> = [];
        for (const [, instance] of newlyAdded) {
          const source = buildSnapshotSource(instance);
          const apply = (provider: ServerProvider) =>
            correlateSnapshotWithSource(source, provider).pipe(Effect.flatMap(syncProvider));
          if (source.streamSnapshots !== undefined) {
            const applied = yield* Deferred.make<void>();
            firstApplied.push(applied);
            yield* Stream.runForEach(source.streamSnapshots, (provider) =>
              apply(provider).pipe(Effect.ensuring(Deferred.succeed(applied, undefined))),
            ).pipe(Effect.ensuring(Deferred.succeed(applied, undefined)), Effect.forkScoped);
          } else {
            yield* Stream.runForEach(source.streamChanges, apply).pipe(Effect.forkScoped);
            readOnce.push(source);
          }
        }
        yield* Effect.yieldNow;
        // Bounded: a source that never opens must not hold up every later
        // reconcile; its fiber still applies the snapshot when it comes.
        yield* Effect.forEach(
          firstApplied,
          (applied) => Deferred.await(applied).pipe(Effect.timeoutOption(FIRST_SNAPSHOT_WAIT)),
          { discard: true },
        );

        // Snapshot current state without starting a probe. Managed providers
        // launch their startup refresh independently, so this closes the
        // subscription race without putting external work on the registry
        // or HTTP server construction path.
        yield* Effect.forEach(
          readOnce,
          (source) =>
            source.getSnapshot.pipe(
              Effect.flatMap((provider) => correlateSnapshotWithSource(source, provider)),
              Effect.flatMap(syncProvider),
              Effect.ignoreCause({ log: true }),
            ),
          { concurrency: "unbounded", discard: true },
        );
        yield* upsertProviders(unavailableProviders, {
          persist: false,
          replace: true,
        });

        const nextSubs = new Map(carriedOver);
        for (const [instanceId, instance] of newlyAdded) {
          nextSubs.set(instanceId, instance);
        }
        yield* Ref.set(liveSubsRef, nextSubs);

        // Drop aggregator state for instances that have disappeared —
        // otherwise the UI would keep rendering ghosts.
        const [previousProviders, providers] = yield* Ref.modify(
          providersRef,
          (previousProviders) => {
            const providers = orderProviderSnapshots(
              previousProviders.filter((provider) =>
                knownInstanceIds.has(snapshotInstanceKey(provider)),
              ),
            );
            return [[previousProviders, providers] as const, providers];
          },
        );
        if (haveProvidersChanged(previousProviders, providers)) yield* publishCurrentProviders;
        yield* Ref.update(maintenanceActionStatesRef, (previous) => {
          const next = new Map(previous);
          for (const instanceId of previous.keys()) {
            if (!knownInstanceIds.has(instanceId)) {
              next.delete(instanceId);
            }
          }
          return next;
        });
      }),
    );
    const syncLiveSourcesAndContinue = syncLiveSources.pipe(
      Effect.catchCause((cause) => {
        if (Cause.hasInterruptsOnly(cause)) {
          return Effect.interrupt;
        }
        return Effect.logError(
          "provider registry instance sync failed; keeping subscription alive",
          {
            cause: Cause.pretty(cause),
          },
        );
      }),
    );

    // Seed `providersRef` with the boot-time fallback snapshots so
    // consumers calling `getProviders` immediately after layer build see
    // a populated list, even before the first `syncLiveSources` pass
    // resolves. Cached snapshots already in `providersRef` merge with
    // these via `upsertProviders` so on-disk state wins over pending
    // fallbacks (keeping `statusReason: "provider_probe_pending"` until
    // the first live check finishes) and pending fallbacks fill the gaps
    // without overwriting the disk cache.
    yield* upsertProviders(fallbackProviders, { publish: false });
    // Subscribe to registry mutations BEFORE running the initial sync.
    // `subscribeChanges` acquires the `PubSub.Subscription` synchronously
    // in this fibre; the subscription is registered with the PubSub the
    // instant this `yield*` returns, so any subsequent publish is
    // buffered in the subscription regardless of when the consumer
    // fibre below actually starts running.
    //
    // (Contrast with the pre-fix code that did
    // `Stream.runForEach(instanceRegistry.streamChanges, …).pipe(Effect.forkScoped)`.
    // `instanceRegistry.streamChanges` is `Stream.fromPubSub(changes)`,
    // which defers `PubSub.subscribe` to stream start. `forkScoped` only
    // schedules the consumer fibre — so a reconcile that published
    // between "fibre scheduled" and "fibre starts running + subscribes"
    // was dropped, which made any settings change that replaced an
    // instance never propagate to the aggregator's `providersRef`.)
    const instanceChanges = yield* instanceRegistry.subscribeChanges;
    // Initial sync attaches subscriptions and snapshots current state for
    // every instance present at boot. Provider probes are already running in
    // their managed background fibers and never block this layer.
    yield* syncLiveSources;
    // React to registry mutations — instance added / removed / rebuilt.
    // `Stream.fromSubscription` builds a stream over the pre-acquired
    // subscription rather than subscribing on stream start, which is
    // what closes the race.
    yield* Stream.runForEach(
      Stream.fromSubscription(instanceChanges),
      () => syncLiveSourcesAndContinue,
    ).pipe(Effect.forkScoped);

    const recoverRefreshFailure = Effect.fn("recoverRefreshFailure")(function* (
      cause: Cause.Cause<unknown>,
    ) {
      if (Cause.hasInterruptsOnly(cause)) {
        return yield* Effect.interrupt;
      }
      yield* Effect.logError("provider registry refresh failed; preserving cached providers", {
        cause: Cause.pretty(cause),
      });
      return yield* Ref.get(providersRef);
    });

    return {
      getProviders: Ref.get(providersRef),
      refresh: (provider?: ProviderDriverKind) =>
        refresh(provider).pipe(Effect.catchCause(recoverRefreshFailure)),
      refreshInstance: (instanceId: ProviderInstanceId) =>
        refreshInstance(instanceId).pipe(Effect.catchCause(recoverRefreshFailure)),
      consumeRateLimitResetCredit,
      setDataSharing,
      getProviderMaintenanceCapabilitiesForInstance,
      setProviderMaintenanceActionState,
      get streamChanges() {
        return Stream.fromPubSub(changesPubSub);
      },
    } satisfies ProviderRegistryShape;
  }),
);
