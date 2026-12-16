/**
 * AcpProvider — `ServerProvider` snapshots for a descriptor-driven ACP agent.
 *
 * The status check is two-phase: the descriptor's CLI probe (installed,
 * version, auth) and then, when that looks usable, a short-lived ACP session
 * whose `configOptions` supply the live model catalog. Per-model capability
 * probing runs later in the background for agents whose option set depends
 * on the selected model.
 *
 * @module provider/acp/AcpProvider
 */
import { THREADLINES_ACP_CLIENT_INFO } from "./acpClientInfo.ts";
import type {
  ModelCapabilities,
  ServerProvider,
  ServerProviderAuth,
  ServerProviderAccountUsage,
  ServerProviderUsageLimit,
  ServerProviderDetection,
  ServerProviderModel,
  ServerProviderSkill,
} from "@threadlines/contracts";
import type * as AcpSchema from "effect-acp/schema";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import type * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import type * as Path from "effect/Path";
import { HttpClient } from "effect/http";
import { ChildProcessSpawner } from "effect/process";

import {
  createProviderVersionAdvisory,
  enrichProviderSnapshotWithVersionAdvisory,
  type ProviderMaintenanceCapabilities,
} from "../providerMaintenance.ts";
import { MANAGED_GOAL_CAPABILITIES_NO_BUDGET } from "../ManagedThreadGoals.ts";
import { detectProviderBinary, undetectableProvider } from "../providerDetection.ts";
import {
  buildServerProvider,
  providerModelsFromSettings,
  type ServerProviderDraft,
} from "../providerSnapshot.ts";
import type {
  AcpProviderDescriptor,
  AcpProviderProbeOutcome,
  AcpProviderSettings,
} from "./AcpProviderDescriptor.ts";
import {
  buildAcpDiscoveredModels,
  buildAcpModelsFromConfigOptions,
  EMPTY_ACP_MODEL_CAPABILITIES,
  flattenSessionConfigSelectOptions,
  acpModelOptionMappingFor,
  hasAcpModelCapabilities,
  selectConfigOptionCurrentValue,
} from "./AcpProviderModels.ts";
import { makeAcpProviderRuntime } from "./AcpProviderRuntime.ts";
import { findModelConfigOption } from "./AcpRuntimeModel.ts";
import type { AcpSessionRuntimeShape } from "./AcpSessionRuntime.ts";

const ACP_MODEL_DISCOVERY_TIMEOUT_MS = 15_000;
const ACP_MODEL_CAPABILITY_TIMEOUT = "4 seconds";
const ACP_MODEL_CAPABILITY_PROBE_SESSIONS = 4;
/** How long a scheduled check reuses an agent's catalog before reading it again. */
const ACP_CATALOG_REUSE_MS = 6 * 60 * 60 * 1000;

/**
 * The model catalog a status check last read for one agent. Reading it
 * opens a session, and agents that save every session (fx, Cursor) keep an
 * empty one on disk each time, so a scheduled check reuses the catalog while
 * it is fresh and the agent's version and sign-in are the ones it was read
 * with. Kept as read (metadata like fx's Gateway prices is folded on at
 * every check), plus the per-model options probed for it, once per read.
 */
export interface AcpCatalogCache {
  /** The catalog read for `identity`, while it is fresh. */
  readonly reusable: (
    identity: string,
    nowMs: number,
  ) => ReadonlyArray<ServerProviderModel> | undefined;
  readonly remember: (
    identity: string,
    models: ReadonlyArray<ServerProviderModel>,
    nowMs: number,
    options?: { readonly capabilitiesProbed?: boolean },
  ) => void;
  /**
   * Claims the option probe for the current read of `identity`: the read's
   * id, `"claimed"` when a probe already ran or is running for it (one cut
   * short by a newer check is not run again), or `"none"` with no read.
   */
  readonly claimProbe: (identity: string) => number | "claimed" | "none";
  /** Folds probed options into the read they were probed for, unless a newer read replaced it. */
  readonly rememberCapabilities: (
    readId: number,
    capabilitiesBySlug: ReadonlyMap<string, ServerProviderModel["capabilities"]>,
  ) => void;
}

export function makeAcpCatalogCache(): AcpCatalogCache {
  let reads = 0;
  let entry:
    | {
        readonly id: number;
        readonly identity: string;
        readonly readAtMs: number;
        models: ReadonlyArray<ServerProviderModel>;
        probeClaimed: boolean;
      }
    | undefined;
  return {
    reusable: (identity, nowMs) =>
      entry?.identity === identity && nowMs - entry.readAtMs < ACP_CATALOG_REUSE_MS
        ? entry.models
        : undefined,
    remember: (identity, models, nowMs, options) => {
      reads += 1;
      entry = {
        id: reads,
        identity,
        readAtMs: nowMs,
        models,
        probeClaimed: options?.capabilitiesProbed === true,
      };
    },
    claimProbe: (identity) => {
      if (entry?.identity !== identity) return "none";
      if (entry.probeClaimed) return "claimed";
      entry.probeClaimed = true;
      return entry.id;
    },
    rememberCapabilities: (readId, capabilitiesBySlug) => {
      if (entry?.id !== readId) return;
      entry.models = entry.models.map((model) => {
        const capabilities = capabilitiesBySlug.get(model.slug);
        return capabilities ? { ...model, capabilities } : model;
      });
    },
  };
}

/** What a catalog was read under: the agent's version, sign-in, and active workspace. */
export function acpCatalogIdentity(input: {
  readonly version: string | null | undefined;
  readonly auth: ServerProviderAuth;
}): string {
  const { auth } = input;
  const activeWorkspaceId = auth.workspaces?.find((workspace) => workspace.current)?.id ?? "";
  return [
    input.version ?? "",
    auth.status,
    auth.type ?? "",
    auth.email ?? "",
    activeWorkspaceId,
  ].join("\u0000");
}

function quotaUrl(value: string | null | undefined) {
  if (!value || !URL.canParse(value)) return undefined;
  const url = new URL(value);
  return (url.protocol === "https:" || url.protocol === "http:") && !url.username && !url.password
    ? url.href
    : undefined;
}

// Calendar months and years have no fixed minute count.
function quotaWindowMinutes(value: string | null | undefined) {
  if (!value) return undefined;
  const parts = /^P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec(value);
  if (!parts) return undefined;
  const [, weeks = "0", days = "0", hours = "0", minutes = "0", seconds = "0"] = parts;
  const total =
    (Number(weeks) * 7 + Number(days)) * 1440 +
    Number(hours) * 60 +
    Number(minutes) +
    Number(seconds) / 60;
  return total > 0 && Number.isSafeInteger(total) ? total : undefined;
}

function quotaWindow(meter: AcpSchema.QuotaMeter) {
  const limit = meter.limit;
  const used =
    meter.used ?? (meter.remaining != null && limit != null ? limit - meter.remaining : undefined);
  const percent =
    meter.usedPercent ??
    (used != null && limit != null && limit > 0 ? (100 * used) / limit : undefined);
  if (percent == null || !Number.isFinite(percent)) return undefined;
  const usedPercent = Math.max(0, Math.round(percent));
  const resetsAt = meter.resetsAt ? Math.floor(Date.parse(meter.resetsAt) / 1000) : undefined;
  const windowDurationMins = quotaWindowMinutes(meter.window);
  return {
    usedPercent,
    remainingPercent: Math.max(0, 100 - usedPercent),
    ...(resetsAt != null && resetsAt >= 0 ? { resetsAt } : {}),
    ...(windowDurationMins ? { windowDurationMins } : {}),
  };
}

export function acpQuotaUsage(
  snapshot: AcpSchema.QuotaStatusResponse,
  checkedAt: string,
): ServerProviderAccountUsage {
  const limits: ServerProviderUsageLimit[] = snapshot.pools.map((pool) => {
    const url = quotaUrl(pool.url);
    const limitName = pool.label?.trim() || pool.poolId.trim();
    const windows = pool.meters.flatMap((meter) => {
      const window = quotaWindow(meter);
      return window ? [{ window, label: meter.label?.trim() || meter.meterId.trim() }] : [];
    });
    const [primary, secondary, ...extra] = windows;
    const balance = pool.meters.find((meter) => meter.remaining != null && !quotaWindow(meter));
    return {
      limitId: "acp:" + JSON.stringify(pool.poolId),
      ...(limitName ? { limitName } : {}),
      ...(url ? { url } : {}),
      ...(pool.state === "exhausted" || pool.meters.some((meter) => meter.status === "exceeded")
        ? { rateLimitReachedType: "exhausted" }
        : {}),
      ...(primary ? { primary: primary.window } : {}),
      ...(secondary ? { secondary: secondary.window } : {}),
      ...(extra.length
        ? {
            scoped: extra.map(({ window, label }) => ({
              ...window,
              scopeLabel: label || limitName || "Quota",
            })),
          }
        : {}),
      ...(balance?.remaining != null
        ? {
            credits: {
              hasCredits: balance.remaining > 0,
              unlimited: false,
              balance: [balance.remaining, balance.unit].join(" ").trim(),
            },
          }
        : {}),
    };
  });
  const primaryLimitId =
    limits.find((limit, index) => {
      const state = snapshot.pools[index]?.state;
      return (
        (state == null || state === "available" || state === "exhausted") &&
        (limit.primary || limit.credits || limit.rateLimitReachedType)
      );
    })?.limitId ?? limits[0]?.limitId;
  // The wire contract uses grok-billing for provider-labelled readings.
  return {
    source: "grok-billing",
    checkedAt,
    limits,
    ...(primaryLimitId ? { primaryLimitId } : {}),
  };
}

export function withAcpQuota<T extends ServerProviderDraft>(
  provider: T,
  usage: ServerProviderAccountUsage,
  defaultUrl?: string,
): T {
  if (
    provider.accountUsage?.limits.length &&
    !provider.accountUsage.primaryLimitId?.startsWith("acp:")
  )
    return provider;
  const planUpgradeUrl =
    defaultUrl ??
    usage.limits.find((limit) => limit.limitId === usage.primaryLimitId)?.url ??
    usage.limits.find((limit) => limit.url)?.url;
  const { accountUsage: _previous, planUpgradeUrl: _url, ...rest } = provider;
  return {
    ...rest,
    accountUsage: usage,
    ...(planUpgradeUrl ? { planUpgradeUrl } : {}),
  } as T;
}

type ProbeEnv =
  | ChildProcessSpawner.ChildProcessSpawner
  | FileSystem.FileSystem
  | HttpClient.HttpClient
  | Path.Path;

function mappingFor<Settings extends AcpProviderSettings>(
  descriptor: AcpProviderDescriptor<Settings>,
) {
  return acpModelOptionMappingFor(descriptor);
}

export function getAcpFallbackModels<Settings extends AcpProviderSettings>(
  descriptor: AcpProviderDescriptor<Settings>,
  settings: Pick<Settings, "customModels">,
): ReadonlyArray<ServerProviderModel> {
  return providerModelsFromSettings(
    [],
    descriptor.driverKind,
    settings.customModels,
    EMPTY_ACP_MODEL_CAPABILITIES,
  );
}

/**
 * The default ACP detection: the configured binary looked up on disk the way
 * `resolveAcpBinaryPath` finds it for spawning (PATH, then the Windows CLI
 * installer folders). Agents that run somewhere the host cannot see are
 * reported as unknown rather than guessed at.
 */
export function detectAcpBinary<Settings extends AcpProviderSettings>(
  descriptor: AcpProviderDescriptor<Settings>,
  binaryPath: string,
  environment: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): ServerProviderDetection {
  if (descriptor.resolveBinaryOnHost?.(platform) === false) {
    return undetectableProvider(
      `Threadlines can't look for ${descriptor.presentation.displayName} without starting it. Turn it on to check.`,
    );
  }
  return detectProviderBinary({ binaryPath, env: environment, platform, knownCliDirs: true });
}

/** What a filesystem-only look finds for a turned-off agent: its `detect` hook, or the binary. */
const detectAcpProvider = <Settings extends AcpProviderSettings>(
  descriptor: AcpProviderDescriptor<Settings>,
  settings: Settings,
  environment: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): Effect.Effect<ServerProviderDetection> => {
  const detectBinary = (binaryPath: string) =>
    detectAcpBinary(descriptor, binaryPath, environment, platform);
  return descriptor.detect
    ? descriptor.detect({ settings, environment, platform, detectBinary })
    : Effect.sync(() => detectBinary(settings.binaryPath));
};

/** The snapshot for a turned-off instance: no probe, only the filesystem detection. */
const buildDisabledAcpProviderSnapshot = <Settings extends AcpProviderSettings>(
  descriptor: AcpProviderDescriptor<Settings>,
  settings: Settings,
  checkedAt: string,
  environment: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): Effect.Effect<ServerProviderDraft> =>
  detectAcpProvider(descriptor, settings, environment, platform).pipe(
    Effect.map((detection) =>
      buildServerProvider({
        presentation: descriptor.presentation,
        enabled: false,
        checkedAt,
        models: getAcpFallbackModels(descriptor, settings),
        probe: {
          installed: false,
          version: null,
          status: "warning",
          auth: { status: "unknown" },
          message: `${descriptor.presentation.displayName} is disabled in Threadlines settings.`,
        },
        detection,
      }),
    ),
  );

export function buildInitialAcpProviderSnapshot<Settings extends AcpProviderSettings>(
  descriptor: AcpProviderDescriptor<Settings>,
  settings: Settings,
  environment: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): Effect.Effect<ServerProviderDraft> {
  return Effect.gen(function* () {
    const checkedAt = yield* Effect.map(DateTime.now, DateTime.formatIso);
    if (!settings.enabled) {
      return yield* buildDisabledAcpProviderSnapshot(
        descriptor,
        settings,
        checkedAt,
        environment,
        platform,
      );
    }
    return buildServerProvider({
      presentation: descriptor.presentation,
      enabled: true,
      checkedAt,
      models: getAcpFallbackModels(descriptor, settings),
      goalCapabilities:
        descriptor.threadGoals === undefined
          ? MANAGED_GOAL_CAPABILITIES_NO_BUDGET
          : descriptor.threadGoals.supportedForProbe === undefined
            ? descriptor.threadGoals.capabilities
            : null,
      probe: {
        installed: true,
        version: null,
        status: "warning",
        statusReason: "provider_probe_pending",
        auth: { status: "unknown" },
        message: `Checking ${descriptor.presentation.displayName} availability...`,
      },
    });
  });
}

const withAcpProbeRuntime = <Settings extends AcpProviderSettings, A, E, R>(
  descriptor: AcpProviderDescriptor<Settings>,
  settings: Settings,
  useRuntime: (
    acp: AcpSessionRuntimeShape,
    noteSessionId: (sessionId: string) => void,
  ) => Effect.Effect<A, E, R>,
  environment: NodeJS.ProcessEnv,
) => {
  let openedSessionId: string | undefined;
  return Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const runtime = yield* makeAcpProviderRuntime(descriptor, {
      settings,
      environment,
      childProcessSpawner: spawner,
      cwd: process.cwd(),
      clientInfo: { ...THREADLINES_ACP_CLIENT_INFO, name: "threadlines-provider-probe" },
    });
    return yield* useRuntime(runtime, (sessionId) => {
      openedSessionId = sessionId;
    });
  }).pipe(
    Effect.scoped,
    Effect.ensuring(
      Effect.suspend(() =>
        openedSessionId !== undefined && descriptor.onEphemeralSessionClosed
          ? descriptor.onEphemeralSessionClosed(openedSessionId).pipe(Effect.ignore)
          : Effect.void,
      ),
    ),
  );
};

/**
 * Starts a probe session and applies the updates the mapping makes with no
 * user selection (fx pins its catalog source), so what a probe reads is what
 * real turns will get. Returns the session's resulting `configOptions`.
 */
const startProbeSession = <Settings extends AcpProviderSettings>(
  descriptor: AcpProviderDescriptor<Settings>,
  acp: AcpSessionRuntimeShape,
  noteSessionId?: (sessionId: string) => void,
) =>
  Effect.gen(function* () {
    const started = yield* acp
      .start()
      .pipe(Effect.timeout(descriptor.modelDiscoveryTimeoutMs ?? ACP_MODEL_DISCOVERY_TIMEOUT_MS));
    noteSessionId?.(started.sessionId);
    // The runtime's view, not the raw response: for native controls it also
    // holds the stand-ins for the older `modes` / `models` fields.
    let configOptions = yield* acp.getConfigOptions;
    for (const update of mappingFor(descriptor).configUpdatesFromSelections(configOptions, [])) {
      const response = yield* acp.setConfigOption(update.configId, update.value);
      configOptions = response.configOptions ?? configOptions;
    }
    return configOptions;
  });

/** Model catalog from one fresh session's `configOptions`, plus whether per-model options were already read. */
const discoverAcpModelsWithMeta = <Settings extends AcpProviderSettings>(
  descriptor: AcpProviderDescriptor<Settings>,
  settings: Settings,
  environment: NodeJS.ProcessEnv = process.env,
  budgetMs?: number,
  readQuota = false,
) =>
  Effect.suspend(() => {
    const startedAtMs = Date.now();
    return withAcpProbeRuntime(
      descriptor,
      settings,
      (acp, noteSessionId) =>
        Effect.gen(function* () {
          const configOptions = yield* startProbeSession(descriptor, acp, noteSessionId);
          // An agent that probes every model's options in this single session
          // (Antigravity) lists them here rather than spawning a second process.
          if (descriptor.discoverModelOptions) {
            const listed = yield* descriptor.discoverModelOptions(acp).pipe(
              Effect.timeout(descriptor.modelDiscoveryTimeoutMs ?? ACP_MODEL_DISCOVERY_TIMEOUT_MS),
              Effect.catchCause((cause) =>
                Effect.logWarning("ACP model option listing failed", {
                  provider: descriptor.driverKind,
                  cause: Cause.pretty(cause),
                }).pipe(Effect.as(undefined)),
              ),
            );
            if (listed && listed.length > 0) {
              const mapping = mappingFor(descriptor);
              const choices = flattenSessionConfigSelectOptions(
                findModelConfigOption(configOptions),
              );
              const bySlug = new Map(listed.map((entry) => [entry.slug, entry.configOptions]));
              return {
                models: buildAcpDiscoveredModels(
                  choices.map((choice) => ({
                    slug: choice.value,
                    name: choice.name,
                    capabilities: bySlug.has(choice.value)
                      ? mapping.capabilitiesFromConfigOptions(bySlug.get(choice.value)!)
                      : EMPTY_ACP_MODEL_CAPABILITIES,
                  })),
                ),
                capabilitiesProbed: true,
              };
            }
          }
          // An agent that lists every model's options via an extension RPC
          // (Cursor) reads them on this same warm session so background
          // enrichment does not need to spawn a second agent process. Bound the
          // RPC to the remaining discovery budget so a slow options call never
          // causes the outer discovery timeout to discard the model list.
          if (descriptor.modelCapabilitiesVaryByModel === true && descriptor.listModelOptions) {
            const modelOption = findModelConfigOption(configOptions);
            const choices = flattenSessionConfigSelectOptions(modelOption);
            if (choices.length > 0) {
              const mapping = mappingFor(descriptor);
              const capabilitiesBySlug = new Map<string, ModelCapabilities>();
              const currentModelValue = selectConfigOptionCurrentValue(modelOption);
              if (currentModelValue) {
                capabilitiesBySlug.set(
                  currentModelValue,
                  mapping.capabilitiesFromConfigOptions(configOptions),
                );
              }
              const defaultTimeoutMs =
                descriptor.modelDiscoveryTimeoutMs ?? ACP_MODEL_DISCOVERY_TIMEOUT_MS;
              const remainingBudgetMs =
                budgetMs !== undefined
                  ? budgetMs - (Date.now() - startedAtMs) - 2_000
                  : defaultTimeoutMs;
              const listTimeoutMs = Math.min(defaultTimeoutMs, remainingBudgetMs);
              const listed =
                listTimeoutMs >= 500
                  ? yield* descriptor.listModelOptions(acp).pipe(
                      Effect.timeout(listTimeoutMs),
                      Effect.catchCause((cause) =>
                        Effect.logWarning("ACP model option listing failed", {
                          provider: descriptor.driverKind,
                          cause: Cause.pretty(cause),
                        }).pipe(Effect.as(undefined)),
                      ),
                    )
                  : undefined;
              const listedSlugs = new Set<string>();
              for (const entry of listed ?? []) {
                listedSlugs.add(entry.slug);
                if (entry.configOptions.length === 0) continue;
                capabilitiesBySlug.set(
                  entry.slug,
                  mapping.capabilitiesFromConfigOptions(entry.configOptions),
                );
              }
              if (descriptor.onSessionConfigOptions) {
                yield* descriptor
                  .onSessionConfigOptions(settings, configOptions)
                  .pipe(Effect.ignore);
              }
              const allChoicesCovered =
                listed !== undefined &&
                choices.every(
                  (choice) => choice.value === currentModelValue || listedSlugs.has(choice.value),
                );
              return {
                models: buildAcpDiscoveredModels(
                  choices.map((choice) => ({
                    slug: choice.value,
                    name: choice.name,
                    capabilities:
                      capabilitiesBySlug.get(choice.value) ?? EMPTY_ACP_MODEL_CAPABILITIES,
                  })),
                ),
                capabilitiesProbed: allChoicesCovered,
              };
            }
          }
          // Agents that cache their catalog (to skip discovery next time) see
          // this session's options like any other's.
          if (descriptor.onSessionConfigOptions) {
            yield* descriptor.onSessionConfigOptions(settings, configOptions).pipe(Effect.ignore);
          }
          return {
            models: buildAcpModelsFromConfigOptions({
              configOptions,
              mapping: mappingFor(descriptor),
              sharedCapabilities: descriptor.modelCapabilitiesVaryByModel !== true,
              defaultModelWhenNone: descriptor.sessionControls === "native",
            }),
            capabilitiesProbed: false,
          };
        }).pipe(
          Effect.flatMap((catalog) =>
            Effect.gen(function* () {
              // Leave time to close the probe even if quota/status stalls.
              const available = Math.min(
                1500,
                (budgetMs ?? 3000) - (Date.now() - startedAtMs) - 500,
              );
              const status =
                readQuota && available > 0
                  ? yield* acp.quotaStatus.pipe(
                      Effect.timeout(available),
                      Effect.orElseSucceed(() => undefined),
                    )
                  : undefined;
              return {
                ...catalog,
                quota: status
                  ? acpQuotaUsage(status, DateTime.formatIso(yield* DateTime.now))
                  : undefined,
              };
            }),
          ),
        ),
      environment,
    );
  });

/** Model catalog from one fresh session's `configOptions`. */
export const discoverAcpModels = <Settings extends AcpProviderSettings>(
  descriptor: AcpProviderDescriptor<Settings>,
  settings: Settings,
  environment: NodeJS.ProcessEnv = process.env,
) =>
  discoverAcpModelsWithMeta(descriptor, settings, environment).pipe(
    Effect.map((result) => result.models),
  );

/**
 * Per-model capability probe for agents whose option set changes with the
 * selected model. The uncaptured models are split across a few probe
 * sessions (the first reuses the catalog session); each session selects its
 * models in turn and reads the resulting options. Starting the agent is the
 * slow part (seconds on Windows); switching models inside a running session
 * is fast.
 */
export const discoverAcpModelCapabilities = <Settings extends AcpProviderSettings>(
  descriptor: AcpProviderDescriptor<Settings>,
  settings: Settings,
  existingModels: ReadonlyArray<ServerProviderModel>,
  environment: NodeJS.ProcessEnv = process.env,
) => {
  const mapping = mappingFor(descriptor);
  return withAcpProbeRuntime(
    descriptor,
    settings,
    (acp, noteSessionId) =>
      Effect.gen(function* () {
        const initialConfigOptions = yield* startProbeSession(descriptor, acp, noteSessionId);
        const modelOption = findModelConfigOption(initialConfigOptions);
        const modelChoices = flattenSessionConfigSelectOptions(modelOption);
        if (!modelOption || modelChoices.length === 0) {
          return [];
        }

        const currentModelValue = selectConfigOptionCurrentValue(modelOption);
        const capabilitiesBySlug = new Map<string, ModelCapabilities>();
        if (currentModelValue) {
          capabilitiesBySlug.set(
            currentModelValue,
            mapping.capabilitiesFromConfigOptions(initialConfigOptions),
          );
        }

        const targetModelSlugs = new Set(
          existingModels
            .filter((model) => !model.isCustom && !hasAcpModelCapabilities(model))
            .map((model) => model.slug),
        );
        const assemble = () =>
          buildAcpDiscoveredModels(
            modelChoices.map((choice) => ({
              slug: choice.value,
              name: choice.name,
              capabilities: capabilitiesBySlug.get(choice.value) ?? EMPTY_ACP_MODEL_CAPABILITIES,
            })),
          );
        // An agent that lists every model's options is read, never switched
        // through: a switch can outlive the probe (Cursor saves it as the
        // user's default model). If the list fails, the current model's
        // options are all there is.
        if (descriptor.listModelOptions) {
          const listed = yield* descriptor.listModelOptions(acp).pipe(
            // A catalog read, as slow as discovery, not one model switch.
            Effect.timeout(descriptor.modelDiscoveryTimeoutMs ?? ACP_MODEL_DISCOVERY_TIMEOUT_MS),
            Effect.catchCause((cause) =>
              Effect.logWarning("ACP model option listing failed", {
                provider: descriptor.driverKind,
                cause: Cause.pretty(cause),
              }).pipe(Effect.as(undefined)),
            ),
          );
          for (const entry of listed ?? []) {
            if (entry.configOptions.length === 0) continue;
            capabilitiesBySlug.set(
              entry.slug,
              mapping.capabilitiesFromConfigOptions(entry.configOptions),
            );
          }
          return assemble();
        }

        if (targetModelSlugs.size === 0) {
          return assemble();
        }

        const pendingSlugs = modelChoices
          .map((choice) => choice.value)
          .filter((slug) => slug && targetModelSlugs.has(slug) && !capabilitiesBySlug.has(slug));
        const laneCount = Math.min(
          descriptor.modelCapabilityProbeSessions ?? ACP_MODEL_CAPABILITY_PROBE_SESSIONS,
          pendingSlugs.length,
        );
        const lanes = Array.from({ length: laneCount }, (_, lane) =>
          pendingSlugs.filter((_, index) => index % laneCount === lane),
        );
        const probeLane = (
          probeAcp: AcpSessionRuntimeShape,
          laneSlugs: ReadonlyArray<string>,
          laneNoteSessionId?: (sessionId: string) => void,
        ) =>
          Effect.gen(function* () {
            const probeConfigOptions = yield* startProbeSession(
              descriptor,
              probeAcp,
              laneNoteSessionId,
            );
            const probeModelOptionId =
              findModelConfigOption(probeConfigOptions)?.id ?? modelOption.id;
            const results: Array<readonly [string, ModelCapabilities]> = [];
            for (const modelSlug of laneSlugs) {
              const configOptions = yield* probeAcp
                .setConfigOption(probeModelOptionId, modelSlug)
                .pipe(
                  Effect.map((response) => response.configOptions ?? probeConfigOptions),
                  Effect.timeout(ACP_MODEL_CAPABILITY_TIMEOUT),
                  Effect.withSpan("acp-model-capability-probe", {
                    attributes: { "acp.provider": descriptor.driverKind, "acp.model": modelSlug },
                  }),
                  Effect.catchCause((cause) =>
                    Effect.logWarning("ACP capability probe failed", {
                      provider: descriptor.driverKind,
                      modelSlug,
                      cause: Cause.pretty(cause),
                    }).pipe(Effect.as(undefined)),
                  ),
                );
              if (configOptions) {
                results.push([modelSlug, mapping.capabilitiesFromConfigOptions(configOptions)]);
              }
            }
            return results;
          }).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("ACP capability probe session failed", {
                provider: descriptor.driverKind,
                models: laneSlugs,
                cause: Cause.pretty(cause),
              }).pipe(Effect.as([])),
            ),
          );
        const probed = yield* Effect.forEach(
          lanes,
          (laneSlugs, lane) =>
            lane === 0
              ? probeLane(acp, laneSlugs)
              : withAcpProbeRuntime(
                  descriptor,
                  settings,
                  (probeAcp, laneNoteSessionId) =>
                    probeLane(probeAcp, laneSlugs, laneNoteSessionId),
                  environment,
                ),
          { concurrency: "unbounded" },
        );

        for (const entry of probed.flat()) {
          capabilitiesBySlug.set(entry[0], entry[1]);
        }
        return assemble();
      }).pipe(Effect.withSpan("acp-model-capability-discovery")),
    environment,
  );
};

export function buildAcpProviderSnapshot<Settings extends AcpProviderSettings>(input: {
  readonly descriptor: AcpProviderDescriptor<Settings>;
  readonly checkedAt: string;
  readonly settings: Settings;
  readonly probe: AcpProviderProbeOutcome;
  readonly discoveredModels?: ReadonlyArray<ServerProviderModel>;
  readonly discoveryWarning?: string;
  readonly skills?: ReadonlyArray<ServerProviderSkill>;
}): ServerProviderDraft {
  const message = [input.probe.message, input.discoveryWarning]
    .map((part) => part?.trim())
    .filter((part): part is string => Boolean(part))
    .join(" ");
  const discovered = input.discoveredModels ?? [];
  const goalCapabilities =
    input.descriptor.threadGoals === undefined
      ? MANAGED_GOAL_CAPABILITIES_NO_BUDGET
      : input.probe.goalCapabilities !== undefined
        ? input.probe.goalCapabilities
        : (input.descriptor.threadGoals.supportedForProbe?.(input.probe) ?? true)
          ? input.descriptor.threadGoals.capabilities
          : null;
  const provider = buildServerProvider({
    driver: input.descriptor.driverKind,
    presentation: input.descriptor.presentation,
    enabled: input.settings.enabled,
    checkedAt: input.checkedAt,
    models: providerModelsFromSettings(
      discovered,
      input.descriptor.driverKind,
      input.settings.customModels,
      EMPTY_ACP_MODEL_CAPABILITIES,
    ),
    goalCapabilities,
    ...(discovered.length > 0 ? { modelCatalogSource: "live" as const } : {}),
    ...(input.skills ? { skills: input.skills } : {}),
    probe: {
      installed: input.probe.installed,
      version: input.probe.version,
      status:
        input.discoveryWarning && input.probe.status === "ready" ? "warning" : input.probe.status,
      ...(input.probe.statusReason ? { statusReason: input.probe.statusReason } : {}),
      ...(input.probe.runnable === false ? { runnable: false as const } : {}),
      auth: input.probe.auth,
      ...(input.probe.accountUsage ? { accountUsage: input.probe.accountUsage } : {}),
      ...(message ? { message } : {}),
      ...(input.probe.latestVersion ? { latestVersion: input.probe.latestVersion } : {}),
    },
  });
  return input.descriptor.supportsReview?.(input.settings) && input.descriptor.sideRuntime
    ? { ...provider, roomReviewAccess: "checkout" }
    : provider;
}

export const checkAcpProviderStatus = <Settings extends AcpProviderSettings>(
  descriptor: AcpProviderDescriptor<Settings>,
  settings: Settings,
  environment: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  /** Where the catalog is kept between checks, and whether this check may reuse it. */
  catalog?: { readonly cache: AcpCatalogCache; readonly reuse: boolean },
): Effect.Effect<ServerProviderDraft, never, ProbeEnv> =>
  Effect.gen(function* () {
    const checkedAt = DateTime.formatIso(yield* DateTime.now);
    const displayName = descriptor.presentation.displayName;

    if (!settings.enabled) {
      return yield* buildDisabledAcpProviderSnapshot(
        descriptor,
        settings,
        checkedAt,
        environment,
        platform,
      );
    }

    const probe = yield* descriptor.probe(settings, environment);
    let quota: ServerProviderAccountUsage | undefined;
    const discoveryTimeoutMs = descriptor.modelDiscoveryTimeoutMs ?? ACP_MODEL_DISCOVERY_TIMEOUT_MS;

    // A probe that already knows the catalog (cached from the last session)
    // spares a cold start of the agent on every check.
    let discoveredModels: ReadonlyArray<ServerProviderModel> = probe.models ?? [];
    let discoveryWarning: string | undefined;
    const identity = acpCatalogIdentity(probe);
    const nowMs = yield* Clock.currentTimeMillis;
    const reusable =
      catalog?.reuse && probe.bypassCatalogCache !== true
        ? catalog.cache.reusable(identity, nowMs)
        : undefined;
    // An agent that cannot start has no session to list models from.
    const readsCatalog =
      probe.models === undefined &&
      probe.installed &&
      probe.runnable !== false &&
      probe.auth.status !== "unauthenticated" &&
      !probe.skipModelDiscovery;
    if (readsCatalog && reusable !== undefined) {
      discoveredModels = reusable;
    } else if (readsCatalog) {
      let capabilitiesProbed = false;
      const discoveryExit = yield* Effect.exit(
        discoverAcpModelsWithMeta(
          descriptor,
          settings,
          environment,
          discoveryTimeoutMs,
          probe.accountUsage === undefined,
        ).pipe(Effect.timeoutOption(discoveryTimeoutMs)),
      );
      if (Exit.isFailure(discoveryExit)) {
        yield* Effect.logWarning("ACP model discovery failed", {
          provider: descriptor.driverKind,
          cause: Cause.pretty(discoveryExit.cause),
        });
        discoveryWarning = `${displayName} ACP model discovery failed. Check server logs for details.`;
      } else if (Option.isNone(discoveryExit.value)) {
        discoveryWarning = `${displayName} ACP model discovery timed out after ${discoveryTimeoutMs}ms.`;
      } else {
        quota = discoveryExit.value.value.quota;
        discoveredModels = discoveryExit.value.value.models;
        if (!discoveredModels.length)
          discoveryWarning = `${displayName} ACP model discovery returned no built-in models.`;
        capabilitiesProbed = discoveryExit.value.value.capabilitiesProbed;
      }
      if (discoveredModels.length > 0) {
        catalog?.cache.remember(identity, discoveredModels, nowMs, { capabilitiesProbed });
      }
    }
    // Every check, reused catalog or not: it is network metadata, not a
    // session, and has its own freshness (fx's Gateway prices).
    if (readsCatalog && discoveredModels.length > 0 && descriptor.enrichDiscoveredModels) {
      discoveredModels = yield* descriptor.enrichDiscoveredModels(discoveredModels, environment);
    }

    const skills =
      descriptor.listSkills && probe.installed
        ? yield* descriptor.listSkills(settings, environment)
        : undefined;

    const provider = buildAcpProviderSnapshot({
      descriptor,
      checkedAt,
      settings,
      probe,
      discoveredModels,
      ...(discoveryWarning ? { discoveryWarning } : {}),
      ...(skills ? { skills } : {}),
    });
    return quota ? withAcpQuota(provider, quota, provider.planUpgradeUrl) : provider;
  }).pipe(Effect.withSpan("checkAcpProviderStatus"));

export function hasUncapturedAcpModels(snapshot: Pick<ServerProvider, "models">): boolean {
  return snapshot.models.some((model) => !model.isCustom && !hasAcpModelCapabilities(model));
}

/**
 * Background enrichment used as `makeManagedServerProvider.enrichSnapshot`:
 * folds in the version advisory, then (only for agents whose options vary by
 * model) probes each uncaptured model's capabilities and republishes.
 */
export const enrichAcpSnapshot = <Settings extends AcpProviderSettings>(input: {
  readonly descriptor: AcpProviderDescriptor<Settings>;
  readonly settings: Settings;
  readonly environment?: NodeJS.ProcessEnv;
  readonly snapshot: ServerProvider;
  readonly maintenanceCapabilities: ProviderMaintenanceCapabilities;
  readonly publishSnapshot: (snapshot: ServerProvider) => Effect.Effect<void>;
  /**
   * Patches the current live snapshot in place so out-of-band patches
   * (e.g. background usage readings) that landed while enrichment ran survive.
   */
  readonly updateSnapshot?: (
    update: (current: ServerProvider) => ServerProvider,
  ) => Effect.Effect<void>;
  readonly stampIdentity: (snapshot: ServerProvider) => ServerProvider;
  readonly httpClient: HttpClient.HttpClient;
  /** The status checks' catalog: its options are probed once per read. */
  readonly catalog?: AcpCatalogCache;
}): Effect.Effect<void, never, ChildProcessSpawner.ChildProcessSpawner> => {
  const { descriptor, settings, snapshot, publishSnapshot, stampIdentity } = input;
  const displayName = descriptor.presentation.displayName;
  const applyUpdate = (
    fallbackBase: ServerProvider,
    update: (current: ServerProvider) => ServerProvider,
  ) =>
    input.updateSnapshot
      ? input.updateSnapshot((current) => stampIdentity(update(current)))
      : publishSnapshot(stampIdentity(update(fallbackBase)));

  const enrichVersionAdvisory = Effect.gen(function* () {
    const hasCustomResolver =
      descriptor.resolveLatestVersion !== undefined &&
      snapshot.enabled &&
      snapshot.installed &&
      snapshot.version !== null;
    const resolvedLatestVersion = hasCustomResolver
      ? yield* descriptor.resolveLatestVersion!().pipe(
          Effect.provideService(HttpClient.HttpClient, input.httpClient),
          Effect.catchCause(() => Effect.succeed(null)),
        )
      : null;
    // When the descriptor owns its latest-version lookup (e.g. fx GitHub
    // releases), clear any prior cached advisory on a failed fetch so
    // `enrichProviderSnapshotWithVersionAdvisory` does not re-stamp a stale
    // `latestVersion` as freshly verified.
    const baseForAdvisory = (() => {
      if (!hasCustomResolver) return snapshot;
      if (resolvedLatestVersion !== null) {
        return {
          ...snapshot,
          versionAdvisory: createProviderVersionAdvisory({
            driver: snapshot.driver,
            currentVersion: snapshot.version,
            latestVersion: resolvedLatestVersion,
            checkedAt: snapshot.checkedAt,
            maintenanceCapabilities: input.maintenanceCapabilities,
          }),
        };
      }
      const { versionAdvisory: _staleAdvisory, ...withoutAdvisory } = snapshot;
      return withoutAdvisory;
    })();
    const enriched = yield* enrichProviderSnapshotWithVersionAdvisory(
      baseForAdvisory,
      input.maintenanceCapabilities,
    ).pipe(Effect.provideService(HttpClient.HttpClient, input.httpClient));
    yield* applyUpdate(snapshot, (current) => ({
      ...current,
      ...(enriched.versionAdvisory ? { versionAdvisory: enriched.versionAdvisory } : {}),
    }));
    return enriched;
  }).pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning(`${displayName} version advisory enrichment failed`, {
        cause: Cause.pretty(cause),
      }).pipe(Effect.as(snapshot)),
    ),
  );

  return enrichVersionAdvisory.pipe(
    Effect.flatMap((baseSnapshot) => {
      if (
        descriptor.modelCapabilitiesVaryByModel !== true ||
        !settings.enabled ||
        baseSnapshot.auth.status === "unauthenticated" ||
        !hasUncapturedAcpModels(baseSnapshot)
      ) {
        return Effect.void;
      }
      // Probed once per catalog read, claimed before it starts: a model
      // without options, a probe that failed, or one a newer check cut short
      // would otherwise open a session on every check.
      const claim = input.catalog?.claimProbe(acpCatalogIdentity(baseSnapshot)) ?? "none";
      if (claim === "claimed") {
        return Effect.void;
      }
      return discoverAcpModelCapabilities(
        descriptor,
        settings,
        baseSnapshot.models,
        input.environment,
      ).pipe(
        Effect.flatMap((discoveredModels) => {
          // Fold the probed options onto the published models so their other
          // fields (Gateway price and "Free" labels, custom models, order)
          // stay as the status check left them.
          const capabilitiesBySlug = new Map(
            discoveredModels
              .filter(hasAcpModelCapabilities)
              .map((model) => [model.slug, model.capabilities] as const),
          );
          if (capabilitiesBySlug.size === 0) {
            return Effect.void;
          }
          if (claim !== "none") input.catalog?.rememberCapabilities(claim, capabilitiesBySlug);
          return applyUpdate(baseSnapshot, (current) => ({
            ...current,
            models: current.models.map((model) => {
              const capabilities = model.isCustom ? undefined : capabilitiesBySlug.get(model.slug);
              return capabilities ? { ...model, capabilities } : model;
            }),
          }));
        }),
        Effect.catchCause((cause) =>
          Effect.logWarning(`${displayName} ACP background capability enrichment failed`, {
            models: baseSnapshot.models.map((model) => model.slug),
            cause: Cause.pretty(cause),
          }).pipe(Effect.asVoid),
        ),
      );
    }),
  );
};
