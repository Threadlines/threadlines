/**
 * ClaudeDriver — `ProviderDriver` for the Claude Agent SDK runtime.
 *
 * Mirrors `CodexDriver`: a plain value whose `create()` returns one
 * `ProviderInstance` bundling `snapshot` / `adapter` / `textGeneration`
 * closures captured over the per-instance `ClaudeSettings`.
 *
 * Unlike Codex, the Claude snapshot probe may invoke a secondary probe
 * (`probeClaudeCapabilities`) to read Anthropic account + slash-command
 * metadata. That probe is per-instance and keyed by binary + resolved HOME so
 * two concurrent Claude instances don't cross-contaminate account metadata.
 *
 * @module provider/Drivers/ClaudeDriver
 */
// @effect-diagnostics-next-line nodeBuiltinImport:off
import * as fsPromises from "node:fs/promises";
import {
  ClaudeSettings,
  ProviderDriverKind,
  type ServerProvider,
  type ServerProviderAccountTokenUsage,
  type ServerProviderSignInEnds,
} from "@threadlines/contracts";
import * as Cache from "effect/Cache";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Exit from "effect/Exit";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { HttpClient } from "effect/http";
import { ChildProcessSpawner } from "effect/process";
import { resolveCommandPath } from "@threadlines/shared/shell";
import { usageLimitFromAccountUsage } from "@threadlines/shared/usageLimits";

import { makeClaudeTextGeneration } from "../../textGeneration/ClaudeTextGeneration.ts";
import { ServerConfig } from "../../config.ts";
import { ServerSettingsService, type ServerSettingsShape } from "../../serverSettings.ts";
import { ProviderDriverError } from "../Errors.ts";
import {
  type ClaudeRateLimitReport,
  isBlockingClaudeRateLimit,
  makeClaudeAdapter,
} from "../Layers/ClaudeAdapter.ts";
import {
  carryClaudeUsageAcrossChecks,
  checkClaudeProviderStatus,
  claudeChatAndUsageAccountsDiffer,
  type ClaudeReportedModels,
  claudeReportedModelsFromCache,
  makePendingClaudeProvider,
  claudeChatUsesStoredSignIn,
  probeClaudeCapabilities,
  readClaudeLaunchVersion,
  readClaudeNormalAuthEmail,
  readClaudeNormalSignInUsage,
  seedClaudeProviderUsage,
  withClaudeSignInEnds,
} from "../Layers/ClaudeProvider.ts";
import { makeClaudeTokenUsageHistoryReader } from "../Layers/ClaudeTokenUsageHistory.ts";
import {
  applyClaudeRateLimitInfoToAccountUsage,
  showsClaudeRefusal,
  checkClaudeSignInRenewalDue,
  claudeScopedWindowsOf,
  claudeSignInEndsWindow,
  type ClaudeStoredSignIn,
  type ClaudeUsageCheck,
  claudeUsageUnavailable,
  hasClaudeChatOnlyToken,
  isClaudeSignInRenewalDue,
  keepEarlierScopedWindows,
  readClaudeStoredSignIn,
} from "../Layers/ClaudeUsage.ts";
import { ProviderEventLoggers } from "../Layers/ProviderEventLoggers.ts";
import { makeManagedServerProvider } from "../makeManagedServerProvider.ts";
import {
  defaultProviderContinuationIdentity,
  type ProviderDriver,
  type ProviderInstance,
} from "../ProviderDriver.ts";
import type { ServerProviderDraft } from "../providerSnapshot.ts";
import { readProviderStatusCache, resolveProviderStatusCachePath } from "../providerStatusCache.ts";
import {
  mergeProviderInstanceEnvironment,
  refreshProviderInstanceEnvironment,
  withAgentShellDefaults,
} from "../ProviderInstanceEnvironment.ts";
import { enrichProviderSnapshotWithVersionAdvisory } from "../providerMaintenance.ts";
import { throwawayClaudeSpawnViolation } from "../claudeThrowawayIsolation.ts";
import { materializeClaudeAccountFolder } from "./ClaudeAccountFolder.ts";
import { resolveClaudeMaintenanceCapabilities } from "./ClaudeMaintenance.ts";
import {
  claudeInstanceBaseEnvironment,
  makeClaudeCapabilitiesCacheKey,
  makeClaudeContinuationGroupKey,
  makeClaudeEnvironment,
  resolveClaudeConfigDir,
  resolveClaudeMainConfigDir,
} from "./ClaudeHome.ts";
const decodeClaudeSettings = Schema.decodeSync(ClaudeSettings);

const DRIVER_KIND = ProviderDriverKind.make("claudeAgent");
const SNAPSHOT_REFRESH_INTERVAL = Duration.minutes(5);
/**
 * Floor between re-probes triggered by unclassifiable turn errors. One probe
 * answers the "was that an auth death?" question; a failing session that
 * errors on every send must not turn into a probe stream.
 */
const UNCLASSIFIED_ERROR_PROBE_MIN_INTERVAL_MS = 15_000;
// Leave room for the startup probe to finish before the first five-minute check.
const PROBE_TTL = Duration.minutes(4);
// Starting the SDK is heavier on Windows. Normally reuse it across three ticks.
const WINDOWS_PROBE_TTL = Duration.minutes(14);
// A probe or usage check that brought nothing back is asked again soon.
const FAILED_PROBE_TTL = Duration.seconds(30);
const CLAUDE_CHAT_AUTH_REQUIRED_MESSAGE = "Claude sign-in expired. Sign in again, then retry.";

/**
 * Caches one account's probe, keeping the original usage timestamps on cache
 * hits. `invalidate` is for when live state contradicts it.
 */
export function makeCachedClaudeProbeHandle<A>(input: {
  readonly key: string;
  readonly instanceId: ProviderInstance["instanceId"];
  readonly readStored: ServerSettingsShape["readStored"];
  readonly platform: NodeJS.Platform;
  readonly probe: () => Effect.Effect<A>;
  readonly successful: (result: A) => boolean;
}) {
  return Effect.gen(function* () {
    const windows = input.platform === "win32";
    const successTtl = windows ? WINDOWS_PROBE_TTL : PROBE_TTL;
    const cache = yield* Cache.makeWith(
      () =>
        Effect.gen(function* () {
          const result = yield* input.probe();
          return { result, readAtMs: yield* Clock.currentTimeMillis };
        }),
      {
        capacity: 1,
        timeToLive: (exit) =>
          Exit.isSuccess(exit) && input.successful(exit.value.result)
            ? successTtl
            : FAILED_PROBE_TTL,
      },
    );
    const read = Effect.gen(function* () {
      // Recheck the opt-in on each status poll. A Windows entry cached before
      // opt-in would otherwise outlive the ten-minute usage freshness limit.
      if (windows) {
        const switching = yield* input.readStored.pipe(
          Effect.map(({ usageSwitchAccounts }) =>
            usageSwitchAccounts.some((account) => account.instanceId === input.instanceId),
          ),
          Effect.orElseSucceed(() => false),
        );
        if (switching) {
          const now = yield* Clock.currentTimeMillis;
          yield* Cache.invalidateWhen(
            cache,
            input.key,
            ({ readAtMs }) => now - readAtMs >= Duration.toMillis(PROBE_TTL),
          );
        }
      }
      return (yield* Cache.get(cache, input.key)).result;
    });
    return {
      read,
      invalidate: Cache.invalidate(cache, input.key),
    };
  });
}

/**
 * Handles Claude's live word on the account's limits: folds it into the
 * snapshot, and reads usage again when that doesn't show the refused limit as
 * spent. That covers a limit the reading doesn't list yet and one this version
 * can't place, so a login that is out doesn't keep showing room until the next
 * check.
 */
export function makeClaudeRateLimitHandler(input: {
  readonly getSnapshot: Effect.Effect<ServerProvider>;
  readonly patchSnapshot: (
    patch: (current: ServerProvider) => ServerProvider | null,
  ) => Effect.Effect<void>;
  readonly invalidateUsageCaches: Effect.Effect<void>;
  readonly refresh: Effect.Effect<void>;
  readonly lastProbeMsRef: Ref.Ref<number>;
  readonly probeScope: Scope.Scope;
}) {
  return (report: ClaudeRateLimitReport) =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const checkedAt = DateTime.formatIso(now);
      yield* input.patchSnapshot((current) => {
        // The event describes the chat account. When usage is read for
        // another account, it is not these numbers' to change.
        if (claudeChatAndUsageAccountsDiffer(current.auth)) return null;
        const accountUsage = applyClaudeRateLimitInfoToAccountUsage(
          current.accountUsage,
          report,
          checkedAt,
        );
        return accountUsage ? { ...current, accountUsage } : null;
      });
      if (!isBlockingClaudeRateLimit(report)) return;

      const nowMs = DateTime.toEpochMillis(now);
      const after = yield* input.getSnapshot;
      if (
        claudeChatAndUsageAccountsDiffer(after.auth) ||
        showsClaudeRefusal(after.accountUsage, report, nowMs)
      ) {
        return;
      }
      const lastMs = yield* Ref.get(input.lastProbeMsRef);
      if (nowMs - lastMs < UNCLASSIFIED_ERROR_PROBE_MIN_INTERVAL_MS) return;
      yield* Ref.set(input.lastProbeMsRef, nowMs);
      yield* input.invalidateUsageCaches;
      yield* input.refresh.pipe(Effect.forkIn(input.probeScope), Effect.asVoid);
    });
}

function clearClaudeLiveVerifiedStatus(provider: ServerProvider): ServerProvider {
  if (
    provider.message !== CLAUDE_CHAT_AUTH_REQUIRED_MESSAGE &&
    provider.statusReason !== "provider_probe_timeout"
  ) {
    return provider;
  }
  const { message: _message, statusReason: _statusReason, ...verifiedProvider } = provider;
  return verifiedProvider;
}

function clearClaudeLiveAuthFailure(provider: ServerProvider): ServerProvider {
  const { message: _message, ...withoutMessage } = provider;
  const { chat: _chat, ...restCapabilities } = provider.auth.capabilities ?? {};
  const nextCapabilities = Object.keys(restCapabilities).length > 0 ? restCapabilities : undefined;
  const { capabilities: _prevCapabilities, ...restAuth } = provider.auth;
  return {
    ...withoutMessage,
    ...(provider.message !== undefined && provider.message !== CLAUDE_CHAT_AUTH_REQUIRED_MESSAGE
      ? { message: provider.message }
      : {}),
    auth: {
      ...restAuth,
      status: "unknown",
      ...(nextCapabilities ? { capabilities: nextCapabilities } : {}),
    },
  };
}

function hasProbedClaudeAccount(provider: ServerProvider): boolean {
  return (
    provider.auth.type !== undefined ||
    provider.auth.email !== undefined ||
    provider.auth.capabilities?.usage !== undefined
  );
}

/**
 * Applies a live Claude chat auth event to `provider`.
 *
 * Live chat proves a turn succeeded, not install status or billing type. It
 * never fabricates `auth.status: "authenticated"` when no probe has established
 * the account yet, and never strips `provider_probe_pending` before a startup
 * probe finishes (including hydrated cached snapshots). If an unprobed or
 * still-pending snapshot recorded a live-chat auth failure (`chat: unavailable`),
 * a later live reply clears that stale failure back to `auth.status: "unknown"`
 * so the next probe recovers cleanly in `ProviderRegistry.mergeProviderSnapshot`.
 */
export function patchClaudeChatAuthState(
  provider: ServerProvider,
  state: "verified" | "unauthenticated",
): ServerProvider | null {
  if (state === "verified") {
    if (provider.statusReason === "provider_probe_pending") {
      return provider.auth.status === "unauthenticated" &&
        provider.auth.capabilities?.chat?.status === "unavailable"
        ? clearClaudeLiveAuthFailure(provider)
        : null;
    }
    if (
      provider.auth.status === "unauthenticated" &&
      provider.auth.capabilities?.chat?.status === "unavailable" &&
      (!provider.installed || !hasProbedClaudeAccount(provider))
    ) {
      return clearClaudeLiveAuthFailure(provider);
    }
    if (!provider.installed || provider.auth.status === "unknown") {
      return null;
    }
    if (
      provider.auth.status === "unauthenticated" &&
      provider.auth.capabilities?.chat?.status !== "unavailable"
    ) {
      return null;
    }
  }

  const previousChatStatus = provider.auth.capabilities?.chat?.status;
  const nextChat =
    state === "verified"
      ? {
          status: "verified" as const,
          detail: "Verified by a live chat.",
        }
      : {
          status: "unavailable" as const,
          detail: "Chat sign-in expired. Sign in again.",
        };
  const nextAuthStatus = state === "verified" ? "authenticated" : "unauthenticated";
  const liveVerificationNeedsStatusRepair =
    state === "verified" &&
    (provider.message === CLAUDE_CHAT_AUTH_REQUIRED_MESSAGE ||
      provider.statusReason === "provider_probe_timeout");
  if (
    previousChatStatus === nextChat.status &&
    provider.auth.status === nextAuthStatus &&
    !liveVerificationNeedsStatusRepair &&
    (state === "verified" || provider.message === CLAUDE_CHAT_AUTH_REQUIRED_MESSAGE)
  ) {
    return null;
  }

  const baseProvider = state === "verified" ? clearClaudeLiveVerifiedStatus(provider) : provider;
  return {
    ...baseProvider,
    status:
      state === "verified"
        ? liveVerificationNeedsStatusRepair
          ? "ready"
          : provider.status
        : provider.status === "disabled"
          ? "disabled"
          : "warning",
    auth: {
      ...provider.auth,
      status: nextAuthStatus,
      capabilities: {
        ...provider.auth.capabilities,
        chat: nextChat,
      },
    },
    ...(state === "unauthenticated" ? { message: CLAUDE_CHAT_AUTH_REQUIRED_MESSAGE } : {}),
  };
}

/**
 * Handles a live Claude chat auth transition: patches the snapshot and, when a
 * live turn succeeded while the snapshot was not already authenticated (either
 * unprobed or recovering from an auth failure where billing may have changed),
 * invalidates any cached capabilities probe and kicks off a throttled refresh.
 */
export function makeClaudeChatAuthStateHandler(input: {
  readonly getSnapshot: Effect.Effect<ServerProvider>;
  readonly patchSnapshot: (
    patch: (current: ServerProvider) => ServerProvider | null,
  ) => Effect.Effect<void>;
  readonly invalidateCapabilitiesCache: Effect.Effect<void>;
  readonly refresh: Effect.Effect<void>;
  readonly lastProbeMsRef: Ref.Ref<number>;
  readonly probeScope: Scope.Scope;
}) {
  return (state: "verified" | "unauthenticated") =>
    Effect.gen(function* () {
      const before = yield* input.getSnapshot;
      yield* input.patchSnapshot((current) => patchClaudeChatAuthState(current, state));
      if (state !== "verified") return;
      if (
        !before.enabled ||
        before.statusReason === "provider_probe_pending" ||
        (before.auth.status === "authenticated" && before.statusReason !== "provider_probe_timeout")
      ) {
        return;
      }
      const after = yield* input.getSnapshot;
      // When the patch itself promoted auth back to authenticated or cleared a
      // timeout, a subsequent verified reply will no longer enter this branch.
      // Always refresh once on that transition so stale billing cannot stick
      // behind an earlier throttle window.
      const promotedToHealthy =
        (before.auth.status !== "authenticated" && after.auth.status === "authenticated") ||
        (before.statusReason === "provider_probe_timeout" &&
          after.statusReason !== "provider_probe_timeout");
      const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
      if (!promotedToHealthy) {
        const lastMs = yield* Ref.get(input.lastProbeMsRef);
        if (nowMs - lastMs < UNCLASSIFIED_ERROR_PROBE_MIN_INTERVAL_MS) {
          return;
        }
      }
      yield* Ref.set(input.lastProbeMsRef, nowMs);
      yield* input.invalidateCapabilitiesCache;
      yield* input.refresh.pipe(Effect.forkIn(input.probeScope), Effect.asVoid);
    });
}

/** Reuse omitted model limits only for the login that reported them in this driver. */
export function makeClaudeScopedWindowResolver() {
  // A saved snapshot records the current login but cannot prove who supplied each window.
  let last:
    | { readonly owner: string; readonly windows: ReturnType<typeof claudeScopedWindowsOf> }
    | undefined;
  return (check: ClaudeUsageCheck, email: string | undefined): ClaudeUsageCheck => {
    const owner =
      (check._tag === "Fresh" ? check.ownerEmail : undefined) ?? email?.trim().toLowerCase();
    const signedOut = check._tag === "Unavailable" && check.reason === "signed_out";
    if (!owner || owner !== last?.owner || signedOut) last = undefined;
    if (!owner || check._tag !== "Fresh") return check;
    if (!check.scopedUnknown) {
      last = { owner, windows: claudeScopedWindowsOf(check.usage) };
      return check;
    }
    const usage = keepEarlierScopedWindows(check.usage, last?.windows ?? []);
    const windows = claudeScopedWindowsOf(usage);
    if (windows.length === 0) return check;
    // A partial answer can name just one family. Its clock must survive a
    // following answer that mentions a different family or omits them all.
    last = { owner, windows };
    const { scopedUnknown: _scopedUnknown, ...fresh } = check;
    return { ...fresh, usage };
  };
}

export type ClaudeDriverEnv =
  | ChildProcessSpawner.ChildProcessSpawner
  | FileSystem.FileSystem
  | HttpClient.HttpClient
  | Path.Path
  | ProviderEventLoggers
  | ServerConfig
  | ServerSettingsService;

const withInstanceIdentity =
  (input: {
    readonly instanceId: ProviderInstance["instanceId"];
    readonly displayName: string | undefined;
    readonly accentColor: string | undefined;
    readonly continuationGroupKey: string;
  }) =>
  (snapshot: ServerProviderDraft): ServerProvider => ({
    ...snapshot,
    instanceId: input.instanceId,
    driver: DRIVER_KIND,
    ...(input.displayName ? { displayName: input.displayName } : {}),
    ...(input.accentColor ? { accentColor: input.accentColor } : {}),
    continuation: { groupKey: input.continuationGroupKey },
  });

export const ClaudeDriver: ProviderDriver<ClaudeSettings, ClaudeDriverEnv> = {
  driverKind: DRIVER_KIND,
  metadata: {
    displayName: "Claude",
    supportsMultipleInstances: true,
  },
  configSchema: ClaudeSettings,
  defaultConfig: (): ClaudeSettings => decodeClaudeSettings({}),
  create: ({ instanceId, displayName, accentColor, environment, enabled, config }) =>
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const path = yield* Path.Path;
      const fileSystem = yield* FileSystem.FileSystem;
      const httpClient = yield* HttpClient.HttpClient;
      const eventLoggers = yield* ProviderEventLoggers;
      const serverConfig = yield* ServerConfig;
      const serverSettings = yield* ServerSettingsService;
      const baseEnvironment = () => withAgentShellDefaults(claudeInstanceBaseEnvironment(config));
      const processEnv = mergeProviderInstanceEnvironment(environment, baseEnvironment());
      const fallbackContinuationIdentity = defaultProviderContinuationIdentity({
        driverKind: DRIVER_KIND,
        instanceId,
      });
      const effectiveConfig = { ...config, enabled } satisfies ClaudeSettings;
      // Checked before the folder is touched: laying an account folder over a
      // throwaway run's main folder would re-link a real account's history.
      const isolationViolation = throwawayClaudeSpawnViolation(
        yield* makeClaudeEnvironment(config, processEnv),
      );
      if (isolationViolation !== undefined) {
        return yield* new ProviderDriverError({
          driver: DRIVER_KIND,
          instanceId,
          detail: isolationViolation,
        });
      }
      // An account folder is laid over the main Claude folder before anything
      // runs in it, so the first turn already sees the user's settings and
      // writes its history where other Claude instances can resume it.
      const accountFolder =
        config.accountFolder.trim().length > 0
          ? yield* materializeClaudeAccountFolder({
              mainDir: yield* resolveClaudeMainConfigDir(config, processEnv),
              accountDir: yield* resolveClaudeConfigDir(config, processEnv),
            }).pipe(
              Effect.provideService(FileSystem.FileSystem, fileSystem),
              Effect.mapError(
                (cause) =>
                  new ProviderDriverError({
                    driver: DRIVER_KIND,
                    instanceId,
                    detail: cause.message,
                    cause,
                  }),
              ),
            )
          : undefined;
      const resolveMaintenanceCapabilities = Effect.gen(function* () {
        return yield* resolveClaudeMaintenanceCapabilities(
          yield* resolveClaudeMainConfigDir(config, processEnv),
          { binaryPath: effectiveConfig.binaryPath, env: processEnv, platform: process.platform },
        );
      }).pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
      );
      let maintenanceCapabilities = yield* resolveMaintenanceCapabilities;
      const continuationGroupKey = yield* makeClaudeContinuationGroupKey(
        effectiveConfig,
        processEnv,
        { sharesMainHistory: accountFolder?.sharesMainHistory ?? true },
      );
      // An account that shares the main folder's history would report the
      // same transcripts as the main instance; only one row counts them.
      const readTokenUsage = accountFolder?.sharesMainHistory
        ? undefined
        : yield* makeClaudeTokenUsageHistoryReader(effectiveConfig, processEnv, {
            stateDir: serverConfig.stateDir,
          });
      // Scheduled 5-minute health ticks reuse a recent 30-day transcript walk
      // for 15 minutes within the same UTC calendar day; startup and explicit
      // refreshes always scan fresh.
      const TOKEN_USAGE_SCHEDULED_TTL_MS = 15 * 60 * 1000;
      const lastTokenUsageRef = yield* Ref.make<
        | {
            readonly checkedAtMs: number;
            readonly utcDay: string;
            readonly value: ServerProviderAccountTokenUsage;
          }
        | undefined
      >(undefined);
      const readFreshTokenUsage = readTokenUsage
        ? Effect.gen(function* () {
            const value = yield* readTokenUsage;
            if (value !== undefined) {
              const now = yield* DateTime.now;
              yield* Ref.set(lastTokenUsageRef, {
                checkedAtMs: DateTime.toEpochMillis(now),
                utcDay: DateTime.formatIso(now).slice(0, 10),
                value,
              });
            }
            return value;
          })
        : undefined;
      const readScheduledTokenUsage = readFreshTokenUsage
        ? Effect.gen(function* () {
            const cached = yield* Ref.get(lastTokenUsageRef);
            if (cached !== undefined) {
              const now = yield* DateTime.now;
              const nowMs = DateTime.toEpochMillis(now);
              const utcDay = DateTime.formatIso(now).slice(0, 10);
              if (
                cached.utcDay === utcDay &&
                nowMs - cached.checkedAtMs < TOKEN_USAGE_SCHEDULED_TTL_MS
              ) {
                return cached.value;
              }
            }
            return yield* readFreshTokenUsage;
          })
        : undefined;
      const stampIdentity = withInstanceIdentity({
        instanceId,
        displayName,
        accentColor,
        continuationGroupKey,
      });

      // The normal sign-in this instance's CLI would act on. A status check
      // reads it to avoid starting, or stopping, a CLI mid-renewal. Memoized
      // within a single checkProvider pass so capabilities, usage, renewal,
      // and sign-in-end reads do not invoke macOS Keychain multiple times.
      const rawReadStoredSignIn = readClaudeStoredSignIn(effectiveConfig, {
        environment: processEnv,
      }).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
      );
      const storedSignInLock = yield* Semaphore.make(1);
      let checkPassActiveCount = 0;
      let checkPassStoredSignIn: ClaudeStoredSignIn | undefined;
      const readStoredSignIn: Effect.Effect<ClaudeStoredSignIn> = storedSignInLock.withPermit(
        Effect.gen(function* () {
          if (checkPassActiveCount > 0 && checkPassStoredSignIn !== undefined) {
            return checkPassStoredSignIn;
          }
          const loaded = yield* rawReadStoredSignIn;
          if (checkPassActiveCount > 0 && loaded._tag !== "Unreadable") {
            const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
            // Never cache a renewal-due sign-in: `stopClaudeCliAfterSignInRenewal`
            // polls live storage waiting for the CLI to write the renewed token,
            // and the end-of-check sign-in expiry read must see the new token.
            if (!isClaudeSignInRenewalDue({ stored: loaded, environment: processEnv, nowMs })) {
              checkPassStoredSignIn = loaded;
            }
          }
          return loaded;
        }),
      );
      const isSignInRenewalDue = checkClaudeSignInRenewalDue({
        readStoredSignIn,
        environment: processEnv,
      });

      // The usage this instance last saved, so a restart (or a rebuild after a
      // settings change) starts from the last reading instead of empty meters.
      const cachedSnapshot = yield* resolveProviderStatusCachePath({
        cacheDir: serverConfig.providerStatusCacheDir,
        instanceId,
      }).pipe(
        Effect.flatMap(readProviderStatusCache),
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
      );

      // Per-instance capabilities cache: keyed on binary + resolved HOME so
      // account-specific probes never share auth metadata across instances.
      const probeOptions = {
        instanceId,
        readStored: serverSettings.readStored,
        platform: process.platform,
      };
      const capabilitiesProbe = yield* makeCachedClaudeProbeHandle({
        ...probeOptions,
        key: yield* makeClaudeCapabilitiesCacheKey(effectiveConfig, processEnv),
        probe: () =>
          probeClaudeCapabilities(effectiveConfig, processEnv, { readStoredSignIn }).pipe(
            Effect.provideService(Path.Path, path),
          ),
        successful: (probe) => probe !== undefined && probe.usage?._tag !== "Unavailable",
      });
      const readCapabilities = capabilitiesProbe.read;
      // Plan usage for an instance that chats on a long-lived token, read on
      // its normal sign-in. Every other instance reads it in the capabilities
      // probe above, so no second Claude process starts for it.
      const normalSignInUsageProbe = yield* makeCachedClaudeProbeHandle({
        ...probeOptions,
        key: "usage",
        probe: () =>
          readClaudeNormalSignInUsage(effectiveConfig, processEnv, { readStoredSignIn }).pipe(
            Effect.provideService(Path.Path, path),
          ),
        successful: (check) => check._tag === "Fresh",
      });
      const readNormalSignInUsage = normalSignInUsageProbe.read;
      const settleScopedWindows = makeClaudeScopedWindowResolver();

      // The stored sign-in's end as last read. A read that didn't finish (a
      // slow keychain) keeps it; one that finds no end clears it, so signing
      // in again replaces the old date at the next check.
      const lastSignInEndsRef = yield* Ref.make<ServerProviderSignInEnds | undefined>(undefined);
      // The models Claude Code last reported, starting from the ones the
      // previous run saved. A check that cannot ask it lists them again.
      const lastReportedModelsRef = yield* Ref.make<ClaudeReportedModels | undefined>(
        claudeReportedModelsFromCache(cachedSnapshot, { instanceId, driver: DRIVER_KIND }),
      );
      // Cache `claude --version` keyed by the resolved executable's inode/mtime/size
      // so consecutive session starts reuse the probed version while any in-place
      // upgrade, downgrade, or symlink retarget invalidates immediately. Small
      // wrapper scripts / version-manager shims (<64 KiB) include `cwd` in their
      // cache key and are never cross-seeded from server-cwd checks.
      const MIN_SHARED_BINARY_BYTES = 65_536;
      const SEEDED_LAUNCH_VERSION_TTL_MS = 60 * 60 * 1_000;
      const resolveExecutableStatKey = async (
        launch: Parameters<typeof readClaudeLaunchVersion>[0],
      ): Promise<{ readonly key: string; readonly shareAcrossCwds: boolean } | null> => {
        const candidates: string[] = [];
        const hasSeparator = launch.executable.includes("/") || launch.executable.includes("\\");
        if (hasSeparator) {
          const target = launch.cwd
            ? path.resolve(launch.cwd, launch.executable)
            : launch.executable;
          const resolved =
            process.platform === "win32"
              ? resolveCommandPath(target, { platform: "win32", env: launch.environment })
              : null;
          candidates.push(resolved ?? target);
        } else if (process.platform === "win32") {
          const resolved = resolveCommandPath(launch.executable, {
            platform: "win32",
            env: launch.environment,
          });
          if (resolved !== null) {
            candidates.push(resolved);
          }
        } else {
          const pathEnv = launch.environment.PATH ?? launch.environment.Path ?? "";
          for (const dir of pathEnv.split(":")) {
            if (dir.length > 0) {
              candidates.push(path.join(dir, launch.executable));
            }
          }
        }
        for (const candidate of candidates) {
          try {
            const stat = await fsPromises.stat(candidate);
            if (stat.isFile()) {
              const shareAcrossCwds = stat.size >= MIN_SHARED_BINARY_BYTES;
              const baseKey = `${candidate}\0${stat.ino}\0${stat.size}\0${stat.mtimeMs}`;
              return {
                key: shareAcrossCwds ? baseKey : `${baseKey}\0cwd:${launch.cwd ?? ""}`,
                shareAcrossCwds,
              };
            }
          } catch {
            // Try next PATH entry.
          }
        }
        return null;
      };
      const seededLaunchVersions = new Map<
        string,
        { readonly version: string; readonly expiresAtMs: number }
      >();
      const resolveCheckExecutableStatKey = () =>
        Effect.promise(() =>
          resolveExecutableStatKey({
            executable: effectiveConfig.binaryPath,
            cwd: undefined,
            environment: processEnv,
          }),
        );
      const seedLaunchVersion = (
        version: string | null,
        beforeStat: { readonly key: string; readonly shareAcrossCwds: boolean } | null,
      ) =>
        version && beforeStat?.shareAcrossCwds
          ? Effect.gen(function* () {
              const afterStat = yield* resolveCheckExecutableStatKey();
              if (!afterStat || afterStat.key !== beforeStat.key) return;
              const expiresAtMs = (yield* Clock.currentTimeMillis) + SEEDED_LAUNCH_VERSION_TTL_MS;
              seededLaunchVersions.set(beforeStat.key, { version, expiresAtMs });
              if (seededLaunchVersions.size > 32) {
                const oldest = seededLaunchVersions.keys().next().value;
                if (oldest !== undefined && oldest !== beforeStat.key) {
                  seededLaunchVersions.delete(oldest);
                }
              }
            })
          : Effect.void;

      const makeCheckProvider = (
        tokenUsageReader: Effect.Effect<ServerProviderAccountTokenUsage | undefined> | undefined,
      ) =>
        Effect.acquireUseRelease(
          Effect.sync(() => {
            checkPassActiveCount += 1;
          }),
          () =>
            Effect.gen(function* () {
              const beforeExecutableStat = yield* resolveCheckExecutableStatKey();
              // Keep account and usage on the very same probe even if its cache expires mid-check.
              const capabilities = yield* Effect.cached(readCapabilities);
              const provider = yield* checkClaudeProviderStatus(
                effectiveConfig,
                () => capabilities,
                processEnv,
                () =>
                  hasClaudeChatOnlyToken(processEnv)
                    ? readNormalSignInUsage.pipe(
                        // A chat token does not establish who supplied the separate usage reading.
                        Effect.map((check) => settleScopedWindows(check, undefined)),
                      )
                    : capabilities.pipe(
                        Effect.map((probe) =>
                          settleScopedWindows(
                            probe?.usage ?? claudeUsageUnavailable("unreachable"),
                            probe?.email,
                          ),
                        ),
                      ),
                (settings) =>
                  readClaudeNormalAuthEmail(settings, processEnv).pipe(
                    Effect.provideService(FileSystem.FileSystem, fileSystem),
                    Effect.provideService(Path.Path, path),
                  ),
                tokenUsageReader ? () => tokenUsageReader : undefined,
                () => isSignInRenewalDue,
                {
                  get: Ref.get(lastReportedModelsRef),
                  set: (reported) => Ref.set(lastReportedModelsRef, reported),
                },
              );
              if (provider.runnable !== false && provider.status !== "error") {
                yield* seedLaunchVersion(provider.version, beforeExecutableStat);
              }
              // Only the sign-in chat runs on has an end worth a warning; its date
              // is read from the stored sign-in, as Claude Code itself reads it.
              if (!claudeChatUsesStoredSignIn(provider)) {
                yield* Ref.set(lastSignInEndsRef, undefined);
                return withClaudeSignInEnds(provider, undefined);
              }
              const window = claudeSignInEndsWindow(
                yield* readStoredSignIn,
                DateTime.toEpochMillis(yield* DateTime.now),
              );
              if (window !== "unknown") yield* Ref.set(lastSignInEndsRef, window);
              return withClaudeSignInEnds(
                provider,
                window === "unknown" ? yield* Ref.get(lastSignInEndsRef) : window,
              );
            }),
          () =>
            Effect.sync(() => {
              checkPassActiveCount = Math.max(0, checkPassActiveCount - 1);
              if (checkPassActiveCount === 0) {
                checkPassStoredSignIn = undefined;
              }
            }),
        ).pipe(
          Effect.map(stampIdentity),
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.provideService(Path.Path, path),
        );
      const checkProvider = makeCheckProvider(readFreshTokenUsage);
      const scheduledCheckProvider = readScheduledTokenUsage
        ? makeCheckProvider(readScheduledTokenUsage)
        : checkProvider;

      const snapshot = yield* makeManagedServerProvider<ClaudeSettings>({
        get maintenanceCapabilities() {
          return maintenanceCapabilities;
        },
        getSettings: Effect.gen(function* () {
          // From the same filtered base the instance started with: an account
          // must not pick the server's ambient credentials back up.
          refreshProviderInstanceEnvironment(environment, processEnv, baseEnvironment());
          maintenanceCapabilities = yield* resolveMaintenanceCapabilities;
          return effectiveConfig;
        }),
        streamSettings: Stream.never,
        haveSettingsChanged: () => false,
        initialSnapshot: (settings) =>
          makePendingClaudeProvider(settings, processEnv).pipe(
            Effect.map(stampIdentity),
            Effect.map((pending) =>
              seedClaudeProviderUsage(pending, cachedSnapshot, {
                keepsTokenCalendar: readTokenUsage !== undefined,
              }),
            ),
          ),
        checkProvider,
        scheduledCheckProvider,
        reconcileSnapshot: (previous, next) =>
          carryClaudeUsageAcrossChecks(previous, next, {
            keepsTokenCalendar: readTokenUsage !== undefined,
          }),
        // Only the advisory is this enrichment's to write. Usage and chat
        // sign-in may have been patched since it started from `snapshot`.
        enrichSnapshot: ({ snapshot, updateSnapshot }) =>
          enrichProviderSnapshotWithVersionAdvisory(snapshot, maintenanceCapabilities).pipe(
            Effect.provideService(HttpClient.HttpClient, httpClient),
            Effect.flatMap(({ versionAdvisory }) =>
              updateSnapshot((current) => ({ ...current, versionAdvisory })),
            ),
          ),
        refreshInterval: SNAPSHOT_REFRESH_INTERVAL,
        shouldScheduleRefresh: (settings) => settings.enabled,
        shouldRetrySnapshot: (provider) => provider.statusReason === "provider_probe_timeout",
        retryDelay: Duration.minutes(1),
      }).pipe(
        Effect.mapError(
          (cause) =>
            new ProviderDriverError({
              driver: DRIVER_KIND,
              instanceId,
              detail: `Failed to build Claude snapshot: ${cause.message ?? String(cause)}`,
              cause,
            }),
        ),
      );

      // Repeated turn failures must not stack probes: one re-probe per
      // window is enough to catch an auth-shaped death, and the snapshot's
      // own refresh semaphore handles the rest. The probes fork into their
      // own scope so they outlive the failing turn's fiber but not the
      // driver instance.
      const lastUnclassifiedErrorProbeMsRef = yield* Ref.make(0);
      const lastVerifiedAuthProbeMsRef = yield* Ref.make(0);
      const lastRefusalProbeMsRef = yield* Ref.make(0);
      const errorProbeScope = yield* Scope.make("sequential");
      yield* Effect.addFinalizer(() => Scope.close(errorProbeScope, Exit.void));

      // A model as the snapshot lists it now. Chat and the title writer both
      // read it, so a model known only from Claude Code's own list keeps the
      // options the picker shows for it.
      const resolveModelMetadata = (model: string) =>
        snapshot.getSnapshot.pipe(
          Effect.map((provider) => provider.models.find((candidate) => candidate.slug === model)),
        );

      const textGeneration = yield* makeClaudeTextGeneration(effectiveConfig, processEnv, {
        resolveModelCapabilities: (model) =>
          resolveModelMetadata(model).pipe(Effect.map((listed) => listed?.capabilities)),
      });

      const launchTargetsByKey = new Map<string, Parameters<typeof readClaudeLaunchVersion>[0]>();
      const launchVersionCache = yield* Cache.makeWith(
        (key: string) => {
          const launch = launchTargetsByKey.get(key);
          if (!launch) return Effect.succeed<string | undefined>(undefined);
          return readClaudeLaunchVersion(launch).pipe(
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          );
        },
        {
          capacity: 16,
          timeToLive: (exit) =>
            Exit.isSuccess(exit) && exit.value !== undefined ? Duration.hours(1) : Duration.zero,
        },
      );

      // The adapter is built after the snapshot so mid-turn `rate_limit_event`
      // messages can be folded straight into the live provider snapshot —
      // account usage then updates in real time instead of waiting for the
      // periodic usage check.
      const adapter = yield* makeClaudeAdapter(effectiveConfig, {
        instanceId,
        environment: processEnv,
        standbyInvalidations: Stream.merge(
          serverSettings.streamChanges,
          snapshot.streamSnapshots!.pipe(
            Stream.map((provider) => JSON.stringify([provider.auth, provider.version])),
            Stream.changes,
            Stream.drop(1),
          ),
        ),
        resolveModelMetadata,
        ...(eventLoggers.native ? { nativeEventLogger: eventLoggers.native } : {}),
        // Read live, so turning Claude artifacts off stops a running
        // session's next upload. Unreadable settings count as off.
        artifactsAllowed: serverSettings.readStored.pipe(
          Effect.map((settings) => settings.enableAgentPages && settings.enableClaudeArtifacts),
          Effect.orElseSucceed(() => false),
        ),
        // Read live too, so a size chosen in Settings applies from the next
        // message. Unreadable settings leave Claude's own default.
        workflowSize: serverSettings.readStored.pipe(
          Effect.map((settings) => settings.claudeWorkflowSize),
          Effect.orElseSucceed(() => "default" as const),
        ),
        installedCliVersion: snapshot.getSnapshot.pipe(
          Effect.map((provider) => provider.version ?? undefined),
        ),
        readLaunchVersion: (launch) =>
          Effect.gen(function* () {
            const stat = yield* Effect.promise(() => resolveExecutableStatKey(launch));
            if (stat === null) {
              return yield* readClaudeLaunchVersion(launch).pipe(
                Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
              );
            }
            const seeded = seededLaunchVersions.get(stat.key);
            if (seeded !== undefined) {
              if ((yield* Clock.currentTimeMillis) < seeded.expiresAtMs) {
                return seeded.version;
              }
              seededLaunchVersions.delete(stat.key);
            }
            launchTargetsByKey.set(stat.key, launch);
            if (launchTargetsByKey.size > 32) {
              const oldest = launchTargetsByKey.keys().next().value;
              if (oldest !== undefined && oldest !== stat.key) {
                launchTargetsByKey.delete(oldest);
              }
            }
            return yield* Cache.get(launchVersionCache, stat.key);
          }),
        // Read live as well. Unreadable settings leave Claude's own rule.
        promptSuggestions: serverSettings.readStored.pipe(
          Effect.map((settings): boolean | undefined => settings.claudeSuggestions),
          Effect.orElseSucceed(() => undefined),
        ),
        readUsageLimit: Effect.gen(function* () {
          const current = yield* snapshot.getSnapshot;
          // A reading of another account says nothing about this chat's limit.
          if (claudeChatAndUsageAccountsDiffer(current.auth)) return undefined;
          return usageLimitFromAccountUsage(current.accountUsage, yield* Clock.currentTimeMillis);
        }),
        onAccountRateLimitsUpdated: makeClaudeRateLimitHandler({
          getSnapshot: snapshot.getSnapshot,
          patchSnapshot: snapshot.patchSnapshot,
          invalidateUsageCaches: Effect.andThen(
            capabilitiesProbe.invalidate,
            normalSignInUsageProbe.invalidate,
          ),
          refresh: snapshot.refresh.pipe(Effect.asVoid),
          lastProbeMsRef: lastRefusalProbeMsRef,
          probeScope: errorProbeScope,
        }),
        onChatAuthStateChanged: makeClaudeChatAuthStateHandler({
          getSnapshot: snapshot.getSnapshot,
          patchSnapshot: snapshot.patchSnapshot,
          invalidateCapabilitiesCache: capabilitiesProbe.invalidate,
          refresh: snapshot.refresh.pipe(Effect.asVoid),
          lastProbeMsRef: lastVerifiedAuthProbeMsRef,
          probeScope: errorProbeScope,
        }),
        onUnclassifiedRuntimeError: () =>
          Effect.gen(function* () {
            const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
            const lastMs = yield* Ref.get(lastUnclassifiedErrorProbeMsRef);
            if (nowMs - lastMs < UNCLASSIFIED_ERROR_PROBE_MIN_INTERVAL_MS) {
              return;
            }
            yield* Ref.set(lastUnclassifiedErrorProbeMsRef, nowMs);
            yield* snapshot.refresh.pipe(Effect.forkIn(errorProbeScope), Effect.asVoid);
          }),
      });

      return {
        instanceId,
        driverKind: DRIVER_KIND,
        continuationIdentity: {
          ...fallbackContinuationIdentity,
          continuationKey: continuationGroupKey,
        },
        displayName,
        accentColor,
        enabled,
        snapshot,
        adapter,
        textGeneration,
      } satisfies ProviderInstance;
    }),
};
