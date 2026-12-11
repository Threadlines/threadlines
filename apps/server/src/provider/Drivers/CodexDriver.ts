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
import { CodexSettings, ProviderDriverKind, type ServerProvider } from "@threadlines/contracts";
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
} from "@threadlines/shared/usageLimits";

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
  refreshProviderInstanceEnvironment,
  withNonInteractiveAgentGitEnv,
} from "../ProviderInstanceEnvironment.ts";
import {
  enrichProviderSnapshotWithVersionAdvisory,
  makePackageManagedProviderMaintenanceResolver,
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
const UPDATE = makePackageManagedProviderMaintenanceResolver({
  provider: DRIVER_KIND,
  npmPackageName: "@openai/codex",
  homebrewFormula: "codex",
  nativeInstall: { win32: WINDOWS_NATIVE_INSTALL },
  nativeUpdate: {
    ...WINDOWS_NATIVE_INSTALL,
    isCommandPath: (commandPath) => {
      const normalized = normalizeCommandPath(commandPath);
      return (
        normalized.endsWith("/programs/openai/codex/bin/codex.exe") ||
        normalized.includes("/packages/standalone/")
      );
    },
    unsupportedOneClickPlatforms: ["darwin", "linux"],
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
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const fileSystem = yield* FileSystem.FileSystem;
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
        withNonInteractiveAgentGitEnv(withCodexSqliteHome(process.env, sqliteHomePath));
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
      let maintenanceCapabilities = yield* resolveProviderMaintenanceCapabilitiesEffect(UPDATE, {
        binaryPath: effectiveConfig.binaryPath,
        env: processEnv,
      });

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
      const checkProvider = checkCodexProviderStatus(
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
      );
      const snapshot = yield* makeManagedServerProvider<CodexSettings>({
        get maintenanceCapabilities() {
          return maintenanceCapabilities;
        },
        getSettings: Effect.gen(function* () {
          refreshProviderInstanceEnvironment(environment, processEnv, baseEnvironment());
          maintenanceCapabilities = yield* resolveProviderMaintenanceCapabilitiesEffect(UPDATE, {
            binaryPath: effectiveConfig.binaryPath,
            env: processEnv,
          }).pipe(Effect.provideService(FileSystem.FileSystem, fileSystem));
          return effectiveConfig;
        }),
        streamSettings: Stream.never,
        haveSettingsChanged: () => false,
        initialSnapshot: (settings) =>
          makePendingCodexProvider(settings, processEnv).pipe(Effect.map(stampIdentity)),
        checkProvider,
        reconcileSnapshot: reconcileCodexSnapshotAccountUsage,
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
              return accountUsage ? { ...current, accountUsage } : null;
            });
          }),
        onSkillsUpdated: (skillsResponse, cwd) =>
          snapshot.patchSnapshot((current) => {
            if (current.status !== "ready") return null;
            const skills = parseCodexSkillsListResponse(skillsResponse, cwd);
            return { ...current, skills: [...skills] };
          }),
        onAppListUpdated: () => invalidateAppsCache,
        onExtensionsChanged: () => invalidateAppsCache,
      });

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
        // Its sign-in stays the `codex login` command; only the workspace
        // switch runs here (ProviderAuthSessions falls back for the rest).
        authFlows: makeCodexWorkspaceSwitchFlows({
          settings: effectiveConfig,
          environment: processEnv,
          spawner,
          gate: launchGate,
          stopSessions: Effect.suspend(() => adapter.stopAll()).pipe(Effect.ignore),
        }),
        accountUsage: {
          consumeRateLimitResetCredit: (input) =>
            consumeCodexRateLimitResetCredit({
              binaryPath: effectiveConfig.binaryPath,
              homePath: effectiveConfig.homePath,
              cwd: process.cwd(),
              idempotencyKey: input.idempotencyKey,
              ...(input.creditId ? { creditId: input.creditId } : {}),
              environment: processEnv,
            }).pipe(
              Effect.scoped,
              Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
            ),
        },
      } satisfies ProviderInstance;
    }),
};
