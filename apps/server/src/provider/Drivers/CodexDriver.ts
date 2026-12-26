/**
 * CodexDriver — first concrete `ProviderDriver` in the new per-instance model.
 *
 * A driver is a plain value (not a Context.Service) whose `create()` returns
 * one `ProviderInstance` bundling:
 *   - `snapshot`   — the live `ServerProviderShape` for this instance;
 *   - `adapter`    — the Codex session/turn/approval runtime;
 *   - `textGeneration` — commit/PR/branch/title generation via `codex exec`.
 *
 * Each call to `create()` captures the `codexConfig` argument in closures
 * owned by the returned instance. Two instances created with different
 * `homePath`s (e.g. `codex_personal` + `codex_work`) therefore run with
 * fully independent Codex app-server processes and `CODEX_HOME`
 * environments — no shared mutable state.
 *
 * Resource lifecycle: `create()` runs in a scope handed in by the registry.
 * Closing that scope releases the adapter's child processes, the managed
 * snapshot's refresh fibre, and the text-generation binaries' transient
 * scratch files. The registry uses this to tear down an instance when its
 * `providerInstances` entry disappears or its config changes.
 *
 * @module provider/Drivers/CodexDriver
 */
// @effect-diagnostics nodeBuiltinImport:off
import * as NodeOS from "node:os";

import { CodexSettings, ProviderDriverKind, type ServerProvider } from "@threadlines/contracts";
import { resolveCommandPath } from "@threadlines/shared/shell";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { HttpClient } from "effect/http";
import { ChildProcessSpawner } from "effect/process";
import {
  isAccountUsageNearLimit,
  usageLimitFromAccountUsage,
  usageResetTimeMs,
} from "@threadlines/shared/usageLimits";

import { expandHomePath } from "../../pathExpansion.ts";
import { makeCodexTextGeneration } from "../../textGeneration/CodexTextGeneration.ts";
import { ServerConfig } from "../../config.ts";
import { realtimeAudioHub } from "../../realtime/RealtimeAudioHub.ts";
import { ProviderDriverError } from "../Errors.ts";
import { makeCodexAdapter } from "../Layers/CodexAdapter.ts";
import { freshOrCurrentSnapshot } from "../freshProviderSnapshot.ts";
import {
  checkCodexProviderStatus,
  codexGatewayForCheck,
  currentCodexModelProvider,
  isCodexModelProviderKnown,
  probeCodexGateway,
  type CodexModelProviderMemory,
  type CodexSecurityNoticeMemory,
  type CodexWorkspaceMemory,
  consumeCodexRateLimitResetCredit,
  makePendingCodexProvider,
  mergeCodexAccountUsageRateLimits,
  parseCodexSkillsListResponse,
  reconcileCodexSnapshotAccountUsage,
} from "../Layers/CodexProvider.ts";
import { invalidateCodexAppsCacheForInstance } from "../providerExtensions.ts";
import { ProviderEventLoggers } from "../Layers/ProviderEventLoggers.ts";
import { makeLaunchGate } from "../managedRuntime/LaunchGate.ts";
import { makeCodexWorkspaceSwitchFlows } from "./CodexWorkspaceSwitch.ts";
import {
  CODEX_SUGGESTION_USAGE_CEILING_PERCENT,
  codexSuggestionEffort,
  modelReasoningEfforts,
  isCodexSubscription,
} from "../Layers/CodexPromptSuggestions.ts";
import { ServerSettingsService } from "../../serverSettings.ts";
import { makeManagedServerProvider } from "../makeManagedServerProvider.ts";
import type { ProviderDriver, ProviderInstance } from "../ProviderDriver.ts";
import type { ServerProviderDraft } from "../providerSnapshot.ts";
import {
  mergeProviderInstanceEnvironment,
  readEnvVar,
  refreshProviderInstanceEnvironment,
  withAgentShellDefaults,
} from "../ProviderInstanceEnvironment.ts";
import {
  enrichProviderSnapshotWithVersionAdvisory,
  makePackageManagedProviderMaintenanceResolver,
  makeUnixNativeInstaller,
  makeWindowsNativeInstaller,
  normalizeCommandPath,
  resolveProviderMaintenanceCapabilitiesEffect,
} from "../providerMaintenance.ts";
import {
  codexContinuationIdentity,
  codexSqliteHomePath,
  materializeCodexShadowHome,
  resolveCodexHomeLayout,
  withCodexSqliteHome,
} from "./CodexHomeLayout.ts";
const decodeCodexSettings = Schema.decodeSync(CodexSettings);

const DRIVER_KIND = ProviderDriverKind.make("codex");
const SNAPSHOT_REFRESH_INTERVAL = Duration.minutes(5);
/**
 * Maximum age of a cached `ready` Codex probe before a scheduled 5-minute tick
 * re-runs `codex app-server`. Keeps both usage-routing readings and
 * `CODEX_MODEL_PROVIDER_MEMORY_MS` strictly below their 15-minute freshness
 * deadlines (tick 1 at +5m reuses cache; tick 2 at +10m refreshes with ~5m of
 * headroom) while halving steady-state `codex app-server` spawns.
 */
export const CODEX_SCHEDULED_PROBE_TTL_MS = 9 * 60_000;

export interface CachedCodexScheduledProbe {
  readonly signature: string;
  readonly snapshot: ServerProvider;
  readonly checkedAtMs: number;
  readonly earliestResetMs: number | undefined;
}

const CODEX_SIGNATURE_ENV_KEYS = [
  "OPENAI_API_KEY",
  "CODEX_API_KEY",
  "CODEX_HOME",
  "OPENAI_BASE_URL",
  "OPENAI_ORG_ID",
  "OPENAI_PROJECT_ID",
  "PATH",
  "Path",
] as const;

export function resolveEffectiveCodexProbeHome(
  path: Path.Path,
  configuredHomePath: string,
  env: NodeJS.ProcessEnv,
): string {
  const explicit = configuredHomePath.trim();
  if (explicit.length > 0) {
    return path.resolve(expandHomePath(explicit));
  }
  const envHome = readEnvVar(env, "CODEX_HOME")?.trim();
  if (envHome && envHome.length > 0) {
    return path.resolve(expandHomePath(envHome));
  }
  return path.resolve(path.join(NodeOS.homedir(), ".codex"));
}

export function earliestCodexUsageResetMs(
  accountUsage: ServerProvider["accountUsage"],
): number | undefined {
  let earliest: number | undefined;
  const consider = (resetsAt: number | undefined) => {
    const resetMs = usageResetTimeMs(resetsAt);
    if (resetMs !== undefined && (earliest === undefined || resetMs < earliest)) {
      earliest = resetMs;
    }
  };
  for (const limit of accountUsage?.limits ?? []) {
    consider(limit.primary?.resetsAt);
    consider(limit.secondary?.resetsAt);
    consider(limit.individualLimit?.resetsAt);
    for (const scoped of limit.scoped ?? []) {
      consider(scoped.resetsAt);
    }
  }
  return earliest;
}

const MAX_SKILL_SIGNATURE_DIRS = 512;
const MAX_SKILL_SIGNATURE_DEPTH = 4;
const IGNORED_SKILL_SUBDIRS = new Set([".git", "node_modules"]);
let truncatedSignatureCounter = 0;

/**
 * Computes a deterministic stat fingerprint of Codex skill roots so in-place
 * edits to `SKILL.md` or `agents/openai.yaml` (including nested skill groups
 * like `.system/<name>/SKILL.md` and symlinked skills) invalidate cached
 * scheduled probes without walking reference/asset subtrees inside each skill.
 * Fails closed with a unique token if the directory tree exceeds safety bounds.
 */
export const readDirectoryTreeSignature = (
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
  rootDir: string,
): Effect.Effect<string> =>
  Effect.gen(function* () {
    let dirCount = 0;
    let truncated = false;

    const statToken = (prefix: "dir" | "file", targetPath: string) =>
      fileSystem.stat(targetPath).pipe(
        Effect.map((info) => {
          const mtimeMs = Option.match(info.mtime, {
            onNone: () => "",
            onSome: (date) => String(date.getTime()),
          });
          return `${prefix}:${targetPath}\u0000${Number(info.size)}\u0000${mtimeMs}`;
        }),
        Effect.orElseSucceed(() => `missing:${targetPath}`),
      );

    const visit = (dir: string, depth: number): Effect.Effect<ReadonlyArray<string>> =>
      Effect.gen(function* () {
        if (truncated) {
          return [];
        }
        if (depth > MAX_SKILL_SIGNATURE_DEPTH) {
          truncated = true;
          return [];
        }
        dirCount += 1;
        if (dirCount > MAX_SKILL_SIGNATURE_DIRS) {
          truncated = true;
          return [];
        }
        const dirStat = yield* fileSystem.stat(dir).pipe(Effect.option);
        if (Option.isNone(dirStat)) {
          return [`missing:${dir}`];
        }
        const mtimeMs = Option.match(dirStat.value.mtime, {
          onNone: () => "",
          onSome: (date) => String(date.getTime()),
        });
        const ownToken = `dir:${dir}\u0000${Number(dirStat.value.size)}\u0000${mtimeMs}`;
        if (dirStat.value.type !== "Directory") {
          return [ownToken];
        }
        const entries = yield* fileSystem.readDirectory(dir).pipe(
          Effect.map((list) => [...list].toSorted()),
          Effect.orElseSucceed(() => null),
        );
        if (entries === null) {
          truncated = true;
          return [];
        }
        // Once a directory defines a skill (`SKILL.md`), only its `SKILL.md` and
        // optional `agents/openai.yaml` affect Codex's `skills/list` metadata.
        if (entries.includes("SKILL.md")) {
          const [skillMdToken, openaiYamlToken] = yield* Effect.all(
            [
              statToken("file", path.join(dir, "SKILL.md")),
              statToken("file", path.join(dir, "agents", "openai.yaml")),
            ],
            { concurrency: "unbounded" },
          );
          return [ownToken, skillMdToken, openaiYamlToken];
        }
        const childTokens = yield* Effect.forEach(
          entries.filter((name) => !IGNORED_SKILL_SUBDIRS.has(name)),
          (name) =>
            Effect.gen(function* () {
              if (truncated) {
                return [] as ReadonlyArray<string>;
              }
              const childPath = path.join(dir, name);
              const childStat = yield* fileSystem.stat(childPath).pipe(Effect.option);
              if (Option.isNone(childStat)) {
                return [`missing:${childPath}`];
              }
              if (childStat.value.type === "Directory") {
                return yield* visit(childPath, depth + 1);
              }
              return [];
            }),
          { concurrency: 16 },
        );
        return [ownToken, ...childTokens.flat()];
      });

    const tokens = yield* visit(rootDir, 0);
    if (truncated) {
      truncatedSignatureCounter += 1;
      return `truncated:${rootDir}:${truncatedSignatureCounter}`;
    }
    return tokens.join("\u0003");
  });

export type CodexScheduledProbeCacheabilityReason =
  | "cacheable"
  | "not_installed_binary_present"
  | "not_ready"
  | "model_provider_unknown"
  | "missing_rate_limits";

export type CodexScheduledProbeStoreOutcome =
  | "stored"
  | "reused"
  | "signature_changed_during_probe"
  | Exclude<CodexScheduledProbeCacheabilityReason, "cacheable">;

export interface CodexScheduledProbeSignatureReading {
  readonly signature: string;
  readonly binaryPresent: boolean;
}

export function makeCodexScheduledProbeRunner<E = never>(input: {
  readonly isEnabled: () => boolean;
  readonly readProbeSignature: Effect.Effect<CodexScheduledProbeSignatureReading>;
  readonly runProbe: Effect.Effect<ServerProvider, E>;
}) {
  let cachedProbe: CachedCodexScheduledProbe | undefined;
  let lastScheduledCacheHitSnapshot: ServerProvider | undefined;

  const runCheckedProbe = Effect.gen(function* () {
    const [beforeProbe, startedAtMs] = yield* Effect.all(
      [input.readProbeSignature, Clock.currentTimeMillis],
      { concurrency: "unbounded" },
    );
    const checked = yield* input.runProbe;
    const afterProbe = yield* input.readProbeSignature;
    const cacheability = codexScheduledProbeCacheabilityReason(checked, {
      binaryPresent: afterProbe.binaryPresent,
    });
    let storeOutcome: Exclude<CodexScheduledProbeStoreOutcome, "reused">;
    if (beforeProbe.signature !== afterProbe.signature) {
      cachedProbe = undefined;
      storeOutcome = "signature_changed_during_probe";
    } else if (cacheability === "cacheable") {
      cachedProbe = {
        signature: afterProbe.signature,
        snapshot: checked,
        checkedAtMs: startedAtMs,
        earliestResetMs: earliestCodexUsageResetMs(checked.accountUsage),
      };
      storeOutcome = "stored";
    } else {
      cachedProbe = undefined;
      storeOutcome = cacheability;
    }
    yield* Effect.annotateCurrentSpan({
      "codex.probeCache.store": storeOutcome,
    });
    return { snapshot: checked, storeOutcome } as const;
  }).pipe(Effect.withSpan("CodexDriver.checkProvider"));

  const checkProvider: Effect.Effect<ServerProvider, E> = runCheckedProbe.pipe(
    Effect.map((result) => result.snapshot),
  );

  const scheduledCheckProvider: Effect.Effect<ServerProvider, E> = Effect.gen(function* () {
    if (!input.isEnabled()) {
      cachedProbe = undefined;
      lastScheduledCacheHitSnapshot = undefined;
      const result = yield* runCheckedProbe;
      yield* Effect.annotateCurrentSpan({
        "codex.probeCache.outcome": "disabled",
        "codex.probeCache.store": result.storeOutcome,
      });
      return result.snapshot;
    }
    const [{ signature }, nowMs] = yield* Effect.all(
      [input.readProbeSignature, Clock.currentTimeMillis],
      { concurrency: "unbounded" },
    );
    const outcome = codexScheduledProbeReuseOutcome(cachedProbe, signature, nowMs);
    if (outcome === "hit") {
      lastScheduledCacheHitSnapshot = cachedProbe!.snapshot;
      yield* Effect.annotateCurrentSpan({
        "codex.probeCache.outcome": outcome,
        "codex.probeCache.store": "reused",
      });
      return cachedProbe!.snapshot;
    }
    lastScheduledCacheHitSnapshot = undefined;
    const result = yield* runCheckedProbe;
    yield* Effect.annotateCurrentSpan({
      "codex.probeCache.outcome": outcome,
      "codex.probeCache.store": result.storeOutcome,
    });
    return result.snapshot;
  }).pipe(Effect.withSpan("CodexDriver.scheduledCheckProvider"));

  return {
    checkProvider,
    scheduledCheckProvider,
    isLastScheduledCacheHit: (snapshot: ServerProvider) =>
      snapshot === lastScheduledCacheHitSnapshot,
    updateCachedSnapshot: (previous: ServerProvider, reconciled: ServerProvider) => {
      if (cachedProbe && cachedProbe.snapshot === previous && reconciled !== previous) {
        cachedProbe = {
          ...cachedProbe,
          snapshot: reconciled,
          earliestResetMs: earliestCodexUsageResetMs(reconciled.accountUsage),
        };
      }
    },
    patchCachedSnapshot: (patch: (snapshot: ServerProvider) => ServerProvider) => {
      if (cachedProbe) {
        const nextSnapshot = patch(cachedProbe.snapshot);
        cachedProbe = {
          ...cachedProbe,
          snapshot: nextSnapshot,
          earliestResetMs: earliestCodexUsageResetMs(nextSnapshot.accountUsage),
        };
      }
    },
  } as const;
}

export type CodexScheduledProbeReuseOutcome =
  | "hit"
  | "miss_empty"
  | "miss_signature"
  | "miss_ttl"
  | "miss_reset";

/**
 * Classifies whether a completed Codex probe is stable enough to cache across
 * scheduled 5-minute ticks and returns the non-sensitive reason when rejected.
 * - Missing-binary results are cached only when the binary is confirmed absent
 *   on PATH/disk (not a transient spawn error like resource exhaustion).
 * - Probes with `auth.modelProviderUnknown` (failed `modelProvider/list`) stay
 *   uncached so routing recovers on the next 5-minute tick.
 * - Ready direct ChatGPT accounts are cached only when `accountUsage.limits`
 *   is non-empty so a failed rate-limit RPC (even when token history succeeded)
 *   still retries on the next 5-minute tick.
 * - Unauthenticated, warning, and error states stay uncached so external logins
 *   (including OS keychain) and transient errors recover promptly.
 */
export function codexScheduledProbeCacheabilityReason(
  snapshot: ServerProvider,
  options: { readonly binaryPresent: boolean },
): CodexScheduledProbeCacheabilityReason {
  if (!snapshot.installed) {
    return options.binaryPresent ? "not_installed_binary_present" : "cacheable";
  }
  if (snapshot.status !== "ready" || snapshot.auth.status !== "authenticated") {
    return "not_ready";
  }
  if (snapshot.auth.modelProviderUnknown === true) {
    return "model_provider_unknown";
  }
  const isDirectChatGpt = snapshot.auth.type === "chatgpt" && !snapshot.auth.modelProvider;
  if (isDirectChatGpt && (!snapshot.accountUsage || snapshot.accountUsage.limits.length === 0)) {
    return "missing_rate_limits";
  }
  return "cacheable";
}

export function isCacheableCodexScheduledProbe(
  snapshot: ServerProvider,
  options: { readonly binaryPresent: boolean },
): boolean {
  return codexScheduledProbeCacheabilityReason(snapshot, options) === "cacheable";
}

export function codexScheduledProbeReuseOutcome(
  cached: CachedCodexScheduledProbe | undefined,
  signature: string,
  nowMs: number,
): CodexScheduledProbeReuseOutcome {
  if (!cached) {
    return "miss_empty";
  }
  if (cached.signature !== signature) {
    return "miss_signature";
  }
  if (!cached.snapshot.installed) {
    return "hit";
  }
  if (nowMs - cached.checkedAtMs >= CODEX_SCHEDULED_PROBE_TTL_MS) {
    return "miss_ttl";
  }
  if (cached.earliestResetMs !== undefined && nowMs >= cached.earliestResetMs) {
    return "miss_reset";
  }
  return "hit";
}

export function shouldReuseCodexScheduledProbe(
  cached: CachedCodexScheduledProbe | undefined,
  signature: string,
  nowMs: number,
): boolean {
  return codexScheduledProbeReuseOutcome(cached, signature, nowMs) === "hit";
}
/**
 * How long a title or commit message waits for the instance's first status
 * check, which normally takes a second or two. Past it the run asks Codex
 * itself which provider it is on, rather than hold the user's commit.
 */
const FIRST_CHECK_WAIT = Duration.seconds(5);
/** How long that question may take: two reads of Codex's own config. */
const GATEWAY_PROBE_TIMEOUT = Duration.seconds(10);
const WINDOWS_NATIVE_INSTALL = makeWindowsNativeInstaller({
  url: "https://chatgpt.com/codex/install.ps1",
  lockKey: "codex-native-win32",
  environmentPatch: { CODEX_NON_INTERACTIVE: "1" },
});
const UNIX_NATIVE_INSTALL = makeUnixNativeInstaller({
  url: "https://chatgpt.com/codex/install.sh",
  shell: "sh",
  acceptsWget: true,
  lockKey: "codex-native",
  environmentPatch: { CODEX_NON_INTERACTIVE: "1" },
});
export const CODEX_MAINTENANCE_RESOLVER = makePackageManagedProviderMaintenanceResolver({
  provider: DRIVER_KIND,
  npmPackageName: "@openai/codex",
  homebrewFormula: "codex",
  nativeInstall: { win32: WINDOWS_NATIVE_INSTALL },
  installWithoutNpm: { darwin: UNIX_NATIVE_INSTALL, linux: UNIX_NATIVE_INSTALL },
  nativeRepair: { darwin: UNIX_NATIVE_INSTALL, linux: UNIX_NATIVE_INSTALL },
  nativeUpdate: {
    ...WINDOWS_NATIVE_INSTALL,
    isCommandPath: (commandPath) => {
      const normalized = normalizeCommandPath(commandPath);
      return (
        normalized.endsWith("/programs/openai/codex/bin/codex.exe") ||
        normalized.includes("/packages/standalone/")
      );
    },
    // Running the installer again is how a standalone Codex updates.
    platformUpdateOverrides: { darwin: UNIX_NATIVE_INSTALL, linux: UNIX_NATIVE_INSTALL },
  },
});

/**
 * Services the driver needs to materialize an instance. Surfaced as the
 * driver's `R` so the registry layer aggregates these across every
 * registered driver and the runtime satisfies them once.
 */
export type CodexDriverEnv =
  | ChildProcessSpawner.ChildProcessSpawner
  | FileSystem.FileSystem
  | HttpClient.HttpClient
  | Path.Path
  | ProviderEventLoggers
  | ServerConfig
  | ServerSettingsService;

/**
 * Stamp instance identity onto a `ServerProvider` snapshot produced by the
 * driver-kind-only codex helpers. Once `buildServerProvider` in
 * `providerSnapshot.ts` is widened to accept `instanceId`/`driver`, this
 * wrapper disappears.
 */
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

export const CodexDriver: ProviderDriver<CodexSettings, CodexDriverEnv> = {
  driverKind: DRIVER_KIND,
  metadata: {
    displayName: "Codex",
    supportsMultipleInstances: true,
  },
  configSchema: CodexSettings,
  defaultConfig: (): CodexSettings => decodeCodexSettings({}),
  create: ({ instanceId, displayName, accentColor, environment, enabled, config }) =>
    Effect.gen(function* () {
      const instanceScope = yield* Effect.scope;
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const httpClient = yield* HttpClient.HttpClient;
      const eventLoggers = yield* ProviderEventLoggers;
      const serverSettings = yield* ServerSettingsService;
      const homeLayout = yield* resolveCodexHomeLayout(config);
      const shadowHome = yield* materializeCodexShadowHome(homeLayout).pipe(
        Effect.mapError(
          (cause) =>
            new ProviderDriverError({
              driver: DRIVER_KIND,
              instanceId,
              detail: cause.message,
              cause,
            }),
        ),
      );
      const continuationIdentity = codexContinuationIdentity(homeLayout, shadowHome);
      const sqliteHomePath = codexSqliteHomePath(homeLayout, shadowHome);
      const baseEnvironment = () =>
        withAgentShellDefaults(withCodexSqliteHome(process.env, sqliteHomePath));
      const processEnv = mergeProviderInstanceEnvironment(environment, baseEnvironment());
      const stampIdentity = withInstanceIdentity({
        instanceId,
        displayName,
        accentColor,
        continuationGroupKey: continuationIdentity.continuationKey,
      });
      const effectiveConfig = {
        ...config,
        enabled,
        homePath: homeLayout.effectiveHomePath ?? "",
      } satisfies CodexSettings;
      let maintenanceCapabilities = yield* resolveProviderMaintenanceCapabilitiesEffect(
        CODEX_MAINTENANCE_RESOLVER,
        {
          binaryPath: effectiveConfig.binaryPath,
          env: processEnv,
        },
      );

      // `makeCodexAdapter` and `makeCodexTextGeneration` have `never` error
      // channels at construction time — their failure modes are all on the
      // per-operation closures they return. No `mapError` wrapper is needed
      // here; the registry only has to worry about snapshot-build and
      // spawner-availability failures surfaced from `checkCodexProviderStatus`
      // below.
      // Filled in by each status check; titles and commit messages read it
      // at the moment they run. Without an answer they would go to OpenAI,
      // gateway or not, so a run that finds none waits a moment for the first
      // check (it starts with the instance) and then asks Codex itself.
      const modelProviderMemory: CodexModelProviderMemory = {};
      const firstCheckEnded = yield* Deferred.make<void>();
      const modelProviderLaunch = Effect.gen(function* () {
        yield* Deferred.await(firstCheckEnded).pipe(Effect.timeoutOption(FIRST_CHECK_WAIT));
        const nowMs = yield* Clock.currentTimeMillis;
        if (!isCodexModelProviderKnown(modelProviderMemory, nowMs)) {
          const reads = yield* probeCodexGateway({
            binaryPath: effectiveConfig.binaryPath,
            ...(effectiveConfig.homePath ? { homePath: effectiveConfig.homePath } : {}),
            cwd: process.cwd(),
            environment: processEnv,
          }).pipe(
            Effect.scoped,
            Effect.timeoutOption(GATEWAY_PROBE_TIMEOUT),
            Effect.map(Option.getOrUndefined),
            Effect.orElseSucceed(() => undefined),
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          );
          if (reads) {
            codexGatewayForCheck(reads, modelProviderMemory, nowMs);
          }
        }
        return currentCodexModelProvider(modelProviderMemory, nowMs)?.launch;
      });
      const textGeneration = yield* makeCodexTextGeneration(effectiveConfig, processEnv, {
        modelProviderLaunch,
      });

      // Build a managed snapshot whose settings never change — mutations come
      // in as instance rebuilds from the registry rather than in-place
      // updates. Pre-provide `ChildProcessSpawner` so the check fits
      // `makeManagedServerProvider.checkProvider`'s `R = never`.
      const workspaceMemory: CodexWorkspaceMemory = {};
      const securityNoticeMemory: CodexSecurityNoticeMemory = {};
      const statSig = (targetPath: string) =>
        fileSystem.stat(targetPath).pipe(
          Effect.map((info) => {
            const mtimeMs = Option.match(info.mtime, {
              onNone: () => "",
              onSome: (date) => String(date.getTime()),
            });
            return {
              present: true,
              token: `${targetPath}\u0000${Number(info.size)}\u0000${mtimeMs}`,
            };
          }),
          Effect.orElseSucceed(() => ({
            present: false,
            token: `missing:${targetPath}`,
          })),
        );
      const readProbeSignature = Effect.gen(function* () {
        const binaryPath = effectiveConfig.binaryPath.trim();
        const resolvedBinary =
          resolveCommandPath(binaryPath, { env: processEnv }) ??
          (/[\\/]/u.test(binaryPath) ? binaryPath : null);
        const binaryStat = resolvedBinary
          ? yield* statSig(resolvedBinary)
          : { present: false, token: `missing:${binaryPath}` };
        const envTokens = CODEX_SIGNATURE_ENV_KEYS.map((key) => `${key}=${processEnv[key] ?? ""}`);
        if (!binaryStat.present) {
          const signature = [
            binaryPath,
            effectiveConfig.homePath,
            effectiveConfig.customModels.join("\u0002"),
            binaryStat.token,
            ...envTokens,
          ].join("\u0001");
          return { signature, binaryPresent: false };
        }
        const probeHome = resolveEffectiveCodexProbeHome(
          path,
          effectiveConfig.homePath,
          processEnv,
        );
        const systemCodexDir =
          process.platform === "win32"
            ? path.join(processEnv.ProgramData ?? "C:\\ProgramData", "OpenAI", "Codex")
            : "/etc/codex";
        // Omit `models_cache.json`: `codex app-server` rewrites it during
        // status probes and active sessions, which would otherwise invalidate
        // `beforeProbe === afterProbe` on every single run.
        const watchedPaths = [
          path.join(probeHome, "auth.json"),
          path.join(probeHome, "config.toml"),
          path.join(probeHome, "managed_config.toml"),
          path.join(probeHome, "requirements.toml"),
          path.join(probeHome, "secrets"),
          path.join(probeHome, "secrets", "codex_auth.age"),
          path.join(systemCodexDir, "config.toml"),
          path.join(systemCodexDir, "managed_config.toml"),
          path.join(systemCodexDir, "requirements.toml"),
        ];
        const watchedSkillDirs = [
          path.join(probeHome, "skills"),
          path.join(NodeOS.homedir(), ".agents", "skills"),
        ];
        const [fileStats, skillTreeSignatures] = yield* Effect.all(
          [
            Effect.all(watchedPaths.map(statSig), { concurrency: "unbounded" }),
            Effect.all(
              watchedSkillDirs.map((dir) => readDirectoryTreeSignature(fileSystem, path, dir)),
              { concurrency: "unbounded" },
            ),
          ],
          { concurrency: "unbounded" },
        );
        const signature = [
          binaryPath,
          effectiveConfig.homePath,
          effectiveConfig.customModels.join("\u0002"),
          binaryStat.token,
          ...fileStats.map((entry) => entry.token),
          ...skillTreeSignatures,
          ...envTokens,
        ].join("\u0001");
        return { signature, binaryPresent: true };
      });

      const {
        checkProvider,
        scheduledCheckProvider,
        isLastScheduledCacheHit,
        updateCachedSnapshot,
        patchCachedSnapshot,
      } = makeCodexScheduledProbeRunner({
        isEnabled: () => effectiveConfig.enabled,
        readProbeSignature,
        runProbe: checkCodexProviderStatus(
          effectiveConfig,
          undefined,
          processEnv,
          workspaceMemory,
          securityNoticeMemory,
          modelProviderMemory,
        ).pipe(
          Effect.map(stampIdentity),
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.ensuring(Deferred.succeed(firstCheckEnded, undefined)),
        ),
      });

      const snapshot = yield* makeManagedServerProvider<CodexSettings>({
        get maintenanceCapabilities() {
          return maintenanceCapabilities;
        },
        getSettings: Effect.gen(function* () {
          refreshProviderInstanceEnvironment(environment, processEnv, baseEnvironment());
          maintenanceCapabilities = yield* resolveProviderMaintenanceCapabilitiesEffect(
            CODEX_MAINTENANCE_RESOLVER,
            {
              binaryPath: effectiveConfig.binaryPath,
              env: processEnv,
            },
          ).pipe(Effect.provideService(FileSystem.FileSystem, fileSystem));
          return effectiveConfig;
        }),
        streamSettings: Stream.never,
        haveSettingsChanged: () => false,
        initialSnapshot: (settings) =>
          makePendingCodexProvider(settings, processEnv).pipe(Effect.map(stampIdentity)),
        checkProvider,
        scheduledCheckProvider,
        reconcileSnapshot: (previous, next) => {
          const base =
            isLastScheduledCacheHit(next) && previous.status === "ready"
              ? { ...next, skills: previous.skills }
              : next;
          const reconciled = reconcileCodexSnapshotAccountUsage(previous, base);
          updateCachedSnapshot(next, reconciled);
          return reconciled;
        },
        // Only the advisory is this enrichment's to write. Account usage and
        // live skills may have been patched since it started from `snapshot`.
        enrichSnapshot: ({ snapshot, updateSnapshot }) =>
          enrichProviderSnapshotWithVersionAdvisory(snapshot, maintenanceCapabilities).pipe(
            Effect.provideService(HttpClient.HttpClient, httpClient),
            Effect.flatMap(({ versionAdvisory }) =>
              updateSnapshot((current) => {
                const { versionAdvisory: _previousAdvisory, ...rest } = current;
                return versionAdvisory !== undefined ? { ...rest, versionAdvisory } : rest;
              }),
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
              detail: `Failed to build Codex snapshot: ${cause.message ?? String(cause)}`,
              cause,
            }),
        ),
      );

      // The adapter is built after the snapshot so rolling rate-limit
      // notifications can be folded straight into the live provider snapshot —
      // account usage then updates in real time instead of waiting for the
      // periodic `account/rateLimits/read` probe.
      // Held by every Codex chat of this instance; a workspace switch closes it.
      const launchGate = makeLaunchGate();
      const invalidateAppsCache = Effect.sync(() =>
        invalidateCodexAppsCacheForInstance(instanceId),
      );
      const adapter = yield* makeCodexAdapter(effectiveConfig, {
        instanceId,
        environment: processEnv,
        launchGate,
        ...(eventLoggers.native ? { nativeEventLogger: eventLoggers.native } : {}),
        publishRealtimeAudio: realtimeAudioHub.publish,
        releaseRealtimeAudio: realtimeAudioHub.remove,
        // Read before each suggestion, so the switch and the account's usage
        // count from the next one. Unreadable settings make none.
        promptSuggestions: {
          shouldSuggest: Effect.gen(function* () {
            const settings = yield* serverSettings.readStored.pipe(
              Effect.orElseSucceed(() => undefined),
            );
            if (!settings?.codexSuggestions) return false;
            const current = yield* snapshot.getSnapshot;
            const nowMs = yield* Clock.currentTimeMillis;
            // A ChatGPT login can still route through a paid gateway. A
            // failed modelProvider/list read does not prove direct routing.
            if (
              !settings.codexMeteredSuggestions &&
              (!isCodexSubscription(current.auth, current.accountUsage) ||
                !isCodexModelProviderKnown(modelProviderMemory, nowMs) ||
                currentCodexModelProvider(modelProviderMemory, nowMs))
            ) {
              return false;
            }
            return !isAccountUsageNearLimit(
              current.accountUsage,
              nowMs,
              CODEX_SUGGESTION_USAGE_CEILING_PERCENT,
            );
          }),
          effortFor: (model) =>
            snapshot.getSnapshot.pipe(
              Effect.map((current) =>
                codexSuggestionEffort(modelReasoningEfforts(current.models, model)),
              ),
            ),
        },
        // Codex's usage-limit error has no reset time. A fresh read right
        // after the failure shows which window is spent and when it resets;
        // a slow or failed read falls back to the reading already held.
        readUsageLimit: Effect.gen(function* () {
          const known = yield* snapshot.getSnapshot;
          const current = yield* freshOrCurrentSnapshot(snapshot.refresh, snapshot.getSnapshot);
          const nowMs = yield* Clock.currentTimeMillis;
          // A read that failed carries no usage; the reading already held still counts.
          return (
            usageLimitFromAccountUsage(current.accountUsage, nowMs) ??
            usageLimitFromAccountUsage(known.accountUsage, nowMs)
          );
        }),
        onAccountRateLimitsUpdated: (rateLimits) =>
          Effect.gen(function* () {
            const checkedAt = DateTime.formatIso(yield* DateTime.now);
            yield* snapshot.patchSnapshot((current) => {
              const accountUsage = mergeCodexAccountUsageRateLimits(
                current.accountUsage,
                rateLimits,
                checkedAt,
              );
              if (!accountUsage) return null;
              const updated = { ...current, accountUsage };
              patchCachedSnapshot((cached) => ({ ...cached, accountUsage }));
              return updated;
            });
          }),
        onSkillsUpdated: (skillsResponse, cwd) =>
          snapshot.patchSnapshot((current) => {
            if (current.status !== "ready") return null;
            const skills = parseCodexSkillsListResponse(skillsResponse, cwd);
            const nextSkills = [...skills];
            patchCachedSnapshot((cached) => ({ ...cached, skills: nextSkills }));
            return { ...current, skills: nextSkills };
          }),
        onAppListUpdated: () => invalidateAppsCache,
        onExtensionsChanged: () => invalidateAppsCache,
      });

      /** The account each reset from an older client is for, by idempotency key. */
      const unnamedResetAttempts = new Map<string, string>();

      return {
        instanceId,
        driverKind: DRIVER_KIND,
        continuationIdentity,
        displayName,
        accentColor,
        enabled,
        snapshot,
        adapter,
        textGeneration,
        // The first sign-in still uses `codex login`. Codex manages additional
        // logins and workspace switches through its app server.
        authFlows: makeCodexWorkspaceSwitchFlows({
          settings: effectiveConfig,
          environment: processEnv,
          spawner,
          gate: launchGate,
          stopSessions: Effect.suspend(() => adapter.stopAll()).pipe(Effect.ignore),
        }),
        accountUsage: {
          consumeRateLimitResetCredit: (input) =>
            Effect.gen(function* () {
              let accountId = input.accountId;
              if (accountId === undefined) {
                // An older client doesn't say whose resets it showed. The ones
                // this server last read are the closest there is. A retry stays
                // with the account its first try was for.
                accountId =
                  unnamedResetAttempts.get(input.idempotencyKey) ??
                  (yield* snapshot.getSnapshot).accountUsage?.rateLimitResetCredits?.accountId;
                if (accountId) unnamedResetAttempts.set(input.idempotencyKey, accountId);
              }
              return yield* consumeCodexRateLimitResetCredit({
                binaryPath: effectiveConfig.binaryPath,
                homePath: effectiveConfig.homePath,
                cwd: process.cwd(),
                idempotencyKey: input.idempotencyKey,
                ...(input.creditId ? { creditId: input.creditId } : {}),
                accountId,
                environment: processEnv,
              });
            }).pipe(
              Effect.scoped,
              Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
              // Refresh the account after this request ends, while the provider is still open.
              Effect.tapErrorTag("CodexAccountChangedError", () =>
                snapshot.refresh.pipe(Effect.ignore, Effect.forkIn(instanceScope)),
              ),
            ),
        },
      } satisfies ProviderInstance;
    }),
};
