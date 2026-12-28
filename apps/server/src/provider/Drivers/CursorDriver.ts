/**
 * CursorDriver — native `ProviderDriver` backed by `@cursor/sdk` running in an
 * on-demand managed Node worker.
 *
 * Replaces the legacy `cursor-agent acp` integration. Each instance owns its
 * own long-lived worker process, credential file (`FileCredentialStore`), and
 * local agent store (`JsonlLocalAgentStore`), so multiple accounts stay fully
 * isolated and `~/.cursor/cli-config.json` is never mutated.
 *
 * @module provider/Drivers/CursorDriver
 */
import { withSnapshotReviews } from "../snapshotReview.ts";
import {
  CursorSettings,
  defaultInstanceIdForDriver,
  ProviderDriverKind,
  type ServerProvider,
  type ServerProviderAuth,
  type ServerProviderModel,
} from "@threadlines/contracts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { HttpClient } from "effect/http";

import { ServerConfig } from "../../config.ts";
import { appendUsageLedgerEntry, type UsageLedgerEntry } from "../../usage/usageLedger.ts";
import { makeCursorSdkTextGeneration } from "../../textGeneration/CursorSdkTextGeneration.ts";
import { makeCursorSdkAuthFlows } from "../cursorSdk/CursorSdkAuth.ts";
import { mapCursorSdkModelsToServerModels } from "../cursorSdk/CursorSdkModels.ts";
import { cursorSdkInstancePaths, cursorSdkToolsDir } from "../cursorSdk/CursorSdkPaths.ts";
import type {
  CursorSdkAuthStatusResult,
  CursorSdkModelListItem,
} from "../cursorSdk/CursorSdkProtocol.ts";
import {
  CURSOR_SDK_PACKAGE_NAME,
  CURSOR_SDK_PINNED_VERSION,
  CURSOR_SDK_UPDATE_LOCK,
  cursorSdkManagedRuntime,
  cursorSdkSupportsToolApprovals,
  isCursorSdkPlatformSupported,
} from "../cursorSdk/CursorSdkRuntime.ts";
import { makeCursorSdkWorkerClient } from "../cursorSdk/CursorSdkWorkerClient.ts";
import { makeCursorSdkAdapter } from "../Layers/CursorSdkAdapter.ts";
import { ProviderDriverError } from "../Errors.ts";
import { ProviderEventLoggers } from "../Layers/ProviderEventLoggers.ts";
import { makeManagedServerProvider } from "../makeManagedServerProvider.ts";
import {
  defaultProviderContinuationIdentity,
  type ProviderDriver,
  type ProviderInstance,
} from "../ProviderDriver.ts";
import {
  mergeProviderInstanceEnvironment,
  readEnvVar,
  withAgentShellDefaults,
} from "../ProviderInstanceEnvironment.ts";
import {
  enrichProviderSnapshotWithVersionAdvisory,
  type ProviderMaintenanceCapabilities,
  type ProviderMaintenanceCommandAction,
  resolveLatestProviderVersion,
} from "../providerMaintenance.ts";
import {
  buildServerProvider,
  type ServerProviderDraft,
  type ServerProviderPresentation,
} from "../providerSnapshot.ts";

export const CURSOR_DRIVER_KIND = ProviderDriverKind.make("cursor");

const decodeCursorSettings = Schema.decodeSync(CursorSettings);
const SNAPSHOT_REFRESH_INTERVAL = Duration.minutes(5);
const CURSOR_FAILED_PROBE_RETRY_MS = 30 * 60 * 1000;
const PROBE_TIMEOUT = Duration.seconds(20);

export function isCursorScheduledProbeDue(
  cached:
    | {
        readonly checkedAtMs: number;
        readonly expiresAtMs: number | undefined;
        readonly isFailure: boolean;
        readonly consecutiveFailures: number;
      }
    | undefined,
  nowMs: number,
): boolean {
  if (cached === undefined) return true;
  if (cached.expiresAtMs !== undefined && nowMs >= cached.expiresAtMs) return true;
  if (!cached.isFailure) return false;
  return (
    cached.consecutiveFailures <= 1 || nowMs - cached.checkedAtMs >= CURSOR_FAILED_PROBE_RETRY_MS
  );
}

export type CursorDriverEnv =
  | FileSystem.FileSystem
  | HttpClient.HttpClient
  | Path.Path
  | ProviderEventLoggers
  | ServerConfig;

const DISPLAY_NAME = "Grok Build";
export const cursorPresentation = (version: string | undefined): ServerProviderPresentation => ({
  displayName: DISPLAY_NAME,
  showInteractionModeToggle: true,
  supportedRuntimeModes:
    version === undefined || cursorSdkSupportsToolApprovals(version)
      ? ["approval-required", "auto", "full-access"]
      : ["auto", "full-access"],
});

/**
 * What Settings shows for the sign-in. The account's email goes in `email`,
 * which stays hidden until clicked; the label is printed wherever the agent
 * is listed, so it only says what kind of sign-in this is.
 */
export function cursorAuth(
  status: Pick<CursorSdkAuthStatusResult, "source" | "email">,
): ServerProviderAuth {
  if (status.source === "instanceEnv" || status.source === "processEnv") {
    return { status: "authenticated", type: "apiKey", label: "API key" };
  }
  const email = status.email?.trim();
  return {
    status: "authenticated",
    type: "oauth",
    label: `${DISPLAY_NAME} account`,
    ...(email ? { email } : {}),
  };
}

const NO_MAINTENANCE: ProviderMaintenanceCapabilities = {
  provider: CURSOR_DRIVER_KIND,
  packageName: CURSOR_SDK_PACKAGE_NAME,
  update: null,
  install: null,
  manualUpdateCommand: null,
  advisoryMessage: null,
};

function parseTeamId(raw: string | undefined): number | undefined {
  const trimmed = raw?.trim();
  if (!trimmed || !/^\d+$/u.test(trimmed)) return undefined;
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
}

const withInstanceIdentity =
  (input: {
    readonly instanceId: ProviderInstance["instanceId"];
    readonly displayName: string | undefined;
    readonly accentColor: string | undefined;
    readonly continuationGroupKey: string;
  }) =>
  (snapshot: ServerProviderDraft): ServerProvider => ({
    ...snapshot,
    roomReviewAccess: "snapshot",
    instanceId: input.instanceId,
    driver: CURSOR_DRIVER_KIND,
    ...(input.displayName ? { displayName: input.displayName } : {}),
    ...(input.accentColor ? { accentColor: input.accentColor } : {}),
    continuation: { groupKey: input.continuationGroupKey },
  });

export const CursorDriver: ProviderDriver<CursorSettings, CursorDriverEnv> = {
  driverKind: CURSOR_DRIVER_KIND,
  metadata: {
    displayName: DISPLAY_NAME,
    supportsMultipleInstances: true,
  },
  configSchema: CursorSettings,
  defaultConfig: (): CursorSettings => decodeCursorSettings({}),
  create: ({ instanceId, displayName, accentColor, environment, enabled, config }) =>
    Effect.gen(function* () {
      const serverConfig = yield* ServerConfig;
      const fileSystem = yield* FileSystem.FileSystem;
      const httpClient = yield* HttpClient.HttpClient;
      const eventLoggers = yield* ProviderEventLoggers;

      const continuationIdentity = defaultProviderContinuationIdentity({
        driverKind: CURSOR_DRIVER_KIND,
        instanceId,
      });
      const stampIdentity = withInstanceIdentity({
        instanceId,
        displayName,
        accentColor,
        continuationGroupKey: continuationIdentity.continuationKey,
      });

      const settings = { ...config, enabled } satisfies CursorSettings;
      const isDefaultInstance = instanceId === defaultInstanceIdForDriver(CURSOR_DRIVER_KIND);
      const mergedEnvironment = mergeProviderInstanceEnvironment(
        environment,
        withAgentShellDefaults(),
      );
      const explicitInstanceEnv = mergeProviderInstanceEnvironment(environment, {});
      const instanceEnvApiKey =
        readEnvVar(explicitInstanceEnv, "GROK_BUILD_API_KEY")?.trim() ||
        readEnvVar(explicitInstanceEnv, "CURSOR_API_KEY")?.trim() ||
        undefined;

      const runtime = cursorSdkManagedRuntime(serverConfig.stateDir);
      const teamId = parseTeamId(settings.teamId);

      const worker = yield* makeCursorSdkWorkerClient({
        stateDir: serverConfig.stateDir,
        instanceId: String(instanceId),
        isDefaultInstance,
        apiEndpoint: settings.apiEndpoint.trim(),
        ...(teamId !== undefined ? { teamId } : {}),
        environment: mergedEnvironment,
        ...(instanceEnvApiKey !== undefined ? { instanceEnvApiKey } : {}),
        runtime,
      });

      let liveSdkVersion: string | undefined;
      let liveCatalog: ReadonlyArray<CursorSdkModelListItem> = [];
      let liveServerModels: ReadonlyArray<ServerProviderModel> = [];
      // Scheduled ticks reuse the last check while the installed SDK version
      // and instance auth file are unchanged (and any stored key has not
      // reached its expiry) so idle Grok Build workers stay shut down. Failed
      // checks retry once at 5 minutes, then back off to 30 minutes while
      // offline or persistently failing.
      let cachedProbe:
        | {
            readonly signature: string;
            readonly snapshot: ServerProvider;
            readonly checkedAtMs: number;
            readonly expiresAtMs: number | undefined;
            readonly isFailure: boolean;
            readonly consecutiveFailures: number;
          }
        | undefined;
      let consecutiveProbeFailures = 0;
      const authFilePath = cursorSdkInstancePaths(
        serverConfig.stateDir,
        String(instanceId),
      ).authFile;
      const statSig = (targetPath: string) =>
        fileSystem.stat(targetPath).pipe(
          Effect.map((info) => {
            const mtimeMs = Option.match(info.mtime, {
              onNone: () => "",
              onSome: (date) => String(date.getTime()),
            });
            return `${targetPath}\u0000${Number(info.size)}\u0000${mtimeMs}`;
          }),
          Effect.orElseSucceed(() => `missing:${targetPath}`),
        );
      const probeSignature = Effect.gen(function* () {
        const [installedVersion, authSig] = yield* Effect.all(
          [runtime ? runtime.installed : Effect.succeed(undefined), statSig(authFilePath)],
          { concurrency: "unbounded" },
        );
        return `${installedVersion ?? ""}\u0001${authSig}`;
      });

      const managedAction = (
        verb: "Install" | "Update" | "Reinstall",
      ): ProviderMaintenanceCommandAction | null =>
        runtime
          ? {
              command: `${verb} Grok Build SDK (Threadlines installs @cursor/sdk from npm)`,
              executable: "threadlines",
              args: [],
              lockKey: CURSOR_SDK_UPDATE_LOCK,
              run: Effect.gen(function* () {
                const targetVersion =
                  verb === "Update"
                    ? ((yield* resolveLatestProviderVersion(NO_MAINTENANCE, {
                        retryFailed: true,
                      })) ?? CURSOR_SDK_PINNED_VERSION)
                    : CURSOR_SDK_PINNED_VERSION;
                const installedVersion = yield* runtime
                  .install(targetVersion)
                  .pipe(Effect.mapError((error) => ({ message: error.message })));
                liveSdkVersion = installedVersion;
                cachedProbe = undefined;
                consecutiveProbeFailures = 0;
                // Restart any live worker so it acquires the newly activated version.
                yield* worker.restart;
                return { output: `Grok Build SDK ${installedVersion} is installed.` };
              }).pipe(Effect.provideService(HttpClient.HttpClient, httpClient)),
            }
          : null;

      let maintenance: ProviderMaintenanceCapabilities = {
        ...NO_MAINTENANCE,
        install: managedAction("Install"),
        update: managedAction("Update"),
        ...(managedAction("Reinstall") ? { repair: managedAction("Reinstall")! } : {}),
      };

      const recordTurnUsage = (entry: UsageLedgerEntry) =>
        appendUsageLedgerEntry({
          stateDir: serverConfig.stateDir,
          provider: "grok",
          entry,
        }).pipe(
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          // A lost usage line must never fail the turn it describes.
          Effect.catchCause((cause) =>
            Effect.logWarning("Could not record a Grok Build turn's usage", { instanceId, cause }),
          ),
        );

      const adapter = yield* makeCursorSdkAdapter({
        instanceId,
        settings,
        worker,
        sdkVersion: () => liveSdkVersion,
        catalog: () => liveCatalog,
        recordTurnUsage,
        ...(eventLoggers.native ? { nativeEventLogger: eventLoggers.native } : {}),
      });

      const textGeneration = yield* makeCursorSdkTextGeneration({
        label: DISPLAY_NAME,
        worker,
        catalog: () => liveCatalog,
      });

      const nowIso = Effect.map(DateTime.now, DateTime.formatIso);

      const readInstalledVersion = Effect.gen(function* () {
        liveSdkVersion = runtime ? yield* runtime.installed : undefined;
        return liveSdkVersion;
      });
      const detectDisabledSdk = Effect.gen(function* () {
        const installedVersion = yield* readInstalledVersion;
        return installedVersion !== undefined
          ? ({ status: "found", path: cursorSdkToolsDir(serverConfig.stateDir) } as const)
          : ({ status: "notFound" } as const);
      });

      const initialSnapshot = (current: CursorSettings): Effect.Effect<ServerProvider> =>
        Effect.gen(function* () {
          const checkedAt = yield* nowIso;
          if (!current.enabled) {
            const detection = yield* detectDisabledSdk;
            return stampIdentity(
              buildServerProvider({
                presentation: cursorPresentation(liveSdkVersion),
                enabled: false,
                checkedAt,
                models: [],
                skills: [],
                detection,
                probe: {
                  installed: detection.status === "found",
                  version: null,
                  status: "warning",
                  auth: { status: "unknown" },
                  message: "Grok Build is disabled in Settings.",
                },
              }),
            );
          }
          const installedVersion = yield* readInstalledVersion;
          return stampIdentity(
            buildServerProvider({
              presentation: cursorPresentation(liveSdkVersion),
              enabled: true,
              checkedAt,
              models: [],
              skills: [],
              probe: {
                installed: installedVersion !== undefined,
                version: installedVersion ?? null,
                status: "warning",
                statusReason: "provider_probe_pending",
                auth: { status: "unknown" },
                message: "Checking Grok Build status…",
              },
            }),
          );
        });

      const checkProvider = Effect.gen(function* () {
        const checkedAt = yield* nowIso;
        if (!settings.enabled) {
          const detection = yield* detectDisabledSdk;
          return stampIdentity(
            buildServerProvider({
              presentation: cursorPresentation(liveSdkVersion),
              enabled: false,
              checkedAt,
              models: [],
              skills: [],
              detection,
              probe: {
                installed: detection.status === "found",
                version: null,
                status: "warning",
                auth: { status: "unknown" },
                message: "Grok Build is disabled in Settings.",
              },
            }),
          );
        }

        if (!runtime || !isCursorSdkPlatformSupported()) {
          maintenance = NO_MAINTENANCE;
          return stampIdentity(
            buildServerProvider({
              presentation: cursorPresentation(liveSdkVersion),
              enabled: true,
              checkedAt,
              models: [],
              skills: [],
              probe: {
                installed: false,
                version: null,
                status: "error",
                auth: { status: "unknown" },
                message: `Grok Build SDK is not available on this platform (${process.platform}/${process.arch}).`,
              },
            }),
          );
        }

        const installedVersion = yield* readInstalledVersion;
        if (!installedVersion) {
          maintenance = {
            ...NO_MAINTENANCE,
            install: managedAction("Install"),
          };
          const result = stampIdentity(
            buildServerProvider({
              presentation: cursorPresentation(liveSdkVersion),
              enabled: true,
              checkedAt,
              models: [],
              skills: [],
              probe: {
                installed: false,
                version: null,
                status: "error",
                auth: { status: "unknown" },
                message: "Grok Build SDK is not installed. Click Install to set it up.",
              },
            }),
          );
          consecutiveProbeFailures = 0;
          const [signature, nowMs] = yield* Effect.all([probeSignature, Clock.currentTimeMillis], {
            concurrency: "unbounded",
          });
          cachedProbe = {
            signature,
            snapshot: result,
            checkedAtMs: nowMs,
            expiresAtMs: undefined,
            isFailure: false,
            consecutiveFailures: 0,
          };
          return result;
        }

        maintenance = {
          ...NO_MAINTENANCE,
          update: managedAction("Update"),
          ...(managedAction("Reinstall") ? { repair: managedAction("Reinstall")! } : {}),
        };

        const probeOutcome = yield* worker.withProbe(
          Effect.gen(function* () {
            const authResult = yield* worker
              .request(
                "auth.status",
                { fetchIdentity: true },
                { timeout: PROBE_TIMEOUT, keepWarm: false },
              )
              .pipe(Effect.result);

            if (authResult._tag === "Failure") {
              return {
                cacheable: false as const,
                expiresAtMs: undefined,
                snapshot: stampIdentity(
                  buildServerProvider({
                    presentation: cursorPresentation(liveSdkVersion),
                    enabled: true,
                    checkedAt,
                    models: liveServerModels,
                    skills: [],
                    probe: {
                      installed: true,
                      version: installedVersion,
                      status: "error",
                      runnable: false,
                      auth: { status: "unknown" },
                      message: authResult.failure.message,
                    },
                  }),
                ),
              };
            }

            const authStatus = authResult.success;
            if (!authStatus.authenticated) {
              liveCatalog = [];
              liveServerModels = [];
              return {
                cacheable: true as const,
                expiresAtMs: undefined,
                snapshot: stampIdentity(
                  buildServerProvider({
                    presentation: cursorPresentation(liveSdkVersion),
                    enabled: true,
                    checkedAt,
                    models: [],
                    skills: [],
                    probe: {
                      installed: true,
                      version: installedVersion,
                      status: "error",
                      auth: { status: "unauthenticated" },
                      message: "Not signed in. Click Sign in to connect your account.",
                    },
                  }),
                ),
              };
            }

            const modelsResult = yield* worker
              .request("models.list", {}, { timeout: PROBE_TIMEOUT, keepWarm: false })
              .pipe(Effect.result);

            if (modelsResult._tag === "Success") {
              liveCatalog = modelsResult.success.models;
              liveServerModels = mapCursorSdkModelsToServerModels(liveCatalog);
            }

            const customModels: ReadonlyArray<ServerProviderModel> = settings.customModels
              .map((raw) => raw.trim())
              .filter(
                (slug) =>
                  slug.length > 0 && !liveServerModels.some((existing) => existing.slug === slug),
              )
              .map((slug) => ({
                slug,
                name: slug,
                isCustom: true,
                capabilities: { inputModalities: ["text", "image"] as const },
              }));

            const ready = modelsResult._tag === "Success";
            return {
              cacheable: ready,
              expiresAtMs: authStatus.apiKeyExpiresAtMs,
              snapshot: stampIdentity(
                buildServerProvider({
                  presentation: cursorPresentation(liveSdkVersion),
                  enabled: true,
                  checkedAt,
                  models: [...liveServerModels, ...customModels],
                  skills: [],
                  probe: {
                    installed: true,
                    version: installedVersion,
                    status: ready || liveServerModels.length > 0 ? "ready" : "warning",
                    auth: cursorAuth(authStatus),
                    ...(modelsResult._tag === "Failure"
                      ? {
                          message: `Signed in, but could not refresh models: ${modelsResult.failure.message}`,
                        }
                      : {}),
                  },
                }),
              ),
            };
          }),
        );

        const [signature, nowMs] = yield* Effect.all([probeSignature, Clock.currentTimeMillis], {
          concurrency: "unbounded",
        });
        if (probeOutcome.cacheable) {
          consecutiveProbeFailures = 0;
          cachedProbe = {
            signature,
            snapshot: probeOutcome.snapshot,
            checkedAtMs: nowMs,
            // Preserve `apiKeyExpiresAtMs` verbatim (even if already past
            // `nowMs`) so a key that expired during the check is re-checked on
            // the next tick instead of staying cached as authenticated.
            expiresAtMs: probeOutcome.expiresAtMs,
            isFailure: false,
            consecutiveFailures: 0,
          };
        } else {
          consecutiveProbeFailures += 1;
          cachedProbe = {
            signature,
            snapshot: probeOutcome.snapshot,
            checkedAtMs: nowMs,
            expiresAtMs: probeOutcome.expiresAtMs,
            isFailure: true,
            consecutiveFailures: consecutiveProbeFailures,
          };
        }
        return probeOutcome.snapshot;
      });

      const scheduledCheck = Effect.gen(function* () {
        if (!settings.enabled) {
          return yield* checkProvider;
        }
        const [signature, nowMs] = yield* Effect.all([probeSignature, Clock.currentTimeMillis], {
          concurrency: "unbounded",
        });
        if (
          cachedProbe &&
          cachedProbe.signature === signature &&
          !isCursorScheduledProbeDue(cachedProbe, nowMs)
        ) {
          return {
            ...cachedProbe.snapshot,
            checkedAt: yield* nowIso,
          };
        }
        return yield* checkProvider;
      });

      const snapshot = yield* makeManagedServerProvider({
        maintenanceCapabilities: maintenance,
        getSettings: Effect.succeed(settings),
        streamSettings: Stream.empty,
        haveSettingsChanged: () => false,
        initialSnapshot,
        checkProvider,
        scheduledCheckProvider: scheduledCheck,
        refreshInterval: SNAPSHOT_REFRESH_INTERVAL,
        shouldScheduleRefresh: (current) => current.enabled,
        enrichSnapshot: ({ snapshot: currentSnapshot, updateSnapshot }) =>
          Effect.gen(function* () {
            const enriched = yield* enrichProviderSnapshotWithVersionAdvisory(
              currentSnapshot,
              maintenance,
            ).pipe(Effect.provideService(HttpClient.HttpClient, httpClient));
            if (enriched.versionAdvisory !== currentSnapshot.versionAdvisory) {
              yield* updateSnapshot((latest) => ({
                ...latest,
                ...(enriched.versionAdvisory !== undefined
                  ? { versionAdvisory: enriched.versionAdvisory }
                  : {}),
              }));
            }
          }),
      }).pipe(
        Effect.mapError(
          (cause) =>
            new ProviderDriverError({
              driver: CURSOR_DRIVER_KIND,
              instanceId,
              detail: cause.message,
              cause,
            }),
        ),
      );

      const authFlows = makeCursorSdkAuthFlows({
        label: DISPLAY_NAME,
        settings,
        environment,
        worker,
        onAuthChanged: Effect.sync(() => {
          cachedProbe = undefined;
          consecutiveProbeFailures = 0;
        }).pipe(Effect.andThen(snapshot.refresh.pipe(Effect.asVoid, Effect.ignore))),
      });

      return {
        instanceId,
        driverKind: CURSOR_DRIVER_KIND,
        continuationIdentity,
        displayName,
        ...(accentColor ? { accentColor } : {}),
        enabled,
        snapshot,
        adapter: yield* withSnapshotReviews(adapter, instanceId, textGeneration.generateReview),
        textGeneration,
        authFlows,
      } satisfies ProviderInstance;
    }),
};
