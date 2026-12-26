/**
 * MuseDriver — `ProviderDriver` for Muse Code.
 *
 * Each thread gets its own `muse serve` host (see MuseAdapter); status checks
 * and text generation start short-lived hosts that can do nothing but answer.
 * The data-sharing choice (Contributor mode) lives in Muse's own settings
 * file and is passed to every host as `--contributor-mode on|off`.
 *
 * @module provider/Drivers/MuseDriver
 */
// @effect-diagnostics nodeBuiltinImport:off
import * as NodePath from "node:path";

import {
  MuseSettings,
  ProviderDriverKind,
  type ServerProvider,
  type ServerProviderModel,
} from "@threadlines/contracts";
import { isAccountUsageNearLimit } from "@threadlines/shared/usageLimits";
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
import { ChildProcessSpawner } from "effect/process";

import { ServerSettingsService } from "../../serverSettings.ts";
import { ServerConfig } from "../../config.ts";
import { makeMuseTextGeneration } from "../../textGeneration/MuseTextGeneration.ts";
import { ProviderDriverError } from "../Errors.ts";
import { makeMuseAdapter } from "../Layers/MuseAdapter.ts";
import {
  checkMuseProviderStatus,
  makePendingMuseProvider,
  museAccountUsage,
} from "../Layers/MuseProvider.ts";
import { ProviderEventLoggers } from "../Layers/ProviderEventLoggers.ts";
import { makeManagedServerProvider } from "../makeManagedServerProvider.ts";
import {
  fetchLatestMuseVersion,
  isMuseLauncherScript,
  museMaintenanceCapabilities,
  resolveMuseBinary,
} from "../muse/MuseBinary.ts";
import { museSignIn } from "../muse/MuseSignIn.ts";
import { startMuseHost } from "../muse/MuseHost.ts";
import {
  museHostProfile,
  museHostEnvironment,
  refreshMuseHostEnvironment,
} from "../muse/MuseLaunch.ts";
import {
  museSessionsDir,
  museSettingsPath,
  readMuseDataSharing,
  writeMuseDataSharing,
} from "../muse/MuseSettingsFile.ts";
import {
  defaultProviderContinuationIdentity,
  type ProviderDriver,
  type ProviderInstance,
} from "../ProviderDriver.ts";
import type { ServerProviderDraft } from "../providerSnapshot.ts";
import {
  createProviderVersionAdvisory,
  type ProviderMaintenanceCapabilities,
} from "../providerMaintenance.ts";
import type { ServerProviderShape } from "../Services/ServerProvider.ts";
import type { MuseSubscriptionUsage } from "../muse/MuseProtocol.ts";

const decodeMuseSettings = Schema.decodeSync(MuseSettings);

const DRIVER_KIND = ProviderDriverKind.make("muse");
const SNAPSHOT_REFRESH_INTERVAL = Duration.minutes(5);
/** How often a signed-in idle Muse instance refreshes subscription usage. */
const MUSE_SCHEDULED_USAGE_REFRESH_MS = 30 * 60 * 1000;
/** Meta's launcher script is small; anything bigger is the binary itself. */
const LAUNCHER_MAX_BYTES = 128 * 1024;

export type MuseDriverEnv =
  | ChildProcessSpawner.ChildProcessSpawner
  | FileSystem.FileSystem
  | HttpClient.HttpClient
  | Path.Path
  | ProviderEventLoggers
  | ServerSettingsService
  | ServerConfig;

function museAccountIdentityKey(auth: ServerProvider["auth"]): string | undefined {
  if (auth.status !== "authenticated" || auth.type !== "metaAccount") return undefined;
  const email = auth.email?.trim().toLowerCase();
  if (!email) return undefined;
  return `metaAccount:${email}`;
}

function museUsageTimestampMs(accountUsage: ServerProvider["accountUsage"]): number {
  if (!accountUsage) return 0;
  let latest = Date.parse(accountUsage.checkedAt);
  if (!Number.isFinite(latest)) latest = 0;
  for (const limit of accountUsage.limits) {
    for (const window of [limit.primary, limit.secondary]) {
      const ms = window?.checkedAt ? Date.parse(window.checkedAt) : Number.NaN;
      if (Number.isFinite(ms) && ms > latest) latest = ms;
    }
  }
  return latest;
}

function withPreservedMusePlanType(
  winner: NonNullable<ServerProvider["accountUsage"]>,
  fallback: ServerProvider["accountUsage"],
): NonNullable<ServerProvider["accountUsage"]> {
  const fallbackPlan = fallback?.limits[0]?.planType;
  if (!fallbackPlan || winner.limits[0]?.planType) return winner;
  const [first, ...rest] = winner.limits;
  if (!first) return winner;
  return {
    ...winner,
    limits: [{ ...first, planType: fallbackPlan }, ...rest],
  };
}

function clearNoUsageYetNotice(auth: ServerProvider["auth"]): ServerProvider["auth"] {
  const usageCap = auth.capabilities?.usage;
  if (!usageCap || usageCap.reason !== undefined) return auth;
  const { usage: _dropped, ...otherCaps } = auth.capabilities ?? {};
  const hasOtherCaps = Object.keys(otherCaps).length > 0;
  const { capabilities: _prevCaps, ...restAuth } = auth;
  return hasOtherCaps ? { ...restAuth, capabilities: otherCaps } : restAuth;
}

/** Live usage proves a plan, but only for the account it names: a running host can lag a new sign-in. */
export function withLivePlanUsage(
  auth: ServerProvider["auth"],
  reportedAccountKey: string | undefined,
): ServerProvider["auth"] {
  const cleared = clearNoUsageYetNotice(auth);
  return reportedAccountKey !== undefined && reportedAccountKey === museAccountIdentityKey(auth)
    ? { ...cleared, subscriptionActive: true }
    : cleared;
}

/**
 * Reconciles live `usage/changed` updates and probe results for Muse Code:
 * - Never carries subscription usage across sign-out or Meta account changes.
 * - Drops stale subscription usage when `usage/refresh` confirms
 *   `subscriptionActive: false` (pay-as-you-go).
 * - Preserves an in-flight `usage/changed` update that landed while a probe ran,
 *   a previous reading across transient refresh failures (`unreachable` /
 *   `rate_limited`), or a previous reading on older Muse builds that only speak
 *   `usage/read`.
 * - Preserves `planType` (`tierName`) when a live `usage/changed` omits it.
 */
export function reconcileMuseSnapshotAccountUsage(
  previous: ServerProvider,
  next: ServerProvider,
  options?: {
    readonly subscriptionActive?: boolean | undefined;
    readonly authoritativeRefresh?: boolean | undefined;
    readonly probeStartedAtMs?: number | undefined;
  },
): ServerProvider {
  const prevKey = museAccountIdentityKey(previous.auth);
  const nextKey = museAccountIdentityKey(next.auth);
  if (!prevKey || prevKey !== nextKey) {
    return next;
  }
  if (options?.subscriptionActive === false) {
    return next;
  }

  const preserveTierLabel = (auth: ServerProvider["auth"]): ServerProvider["auth"] => {
    const prevLabel = previous.auth.label?.trim();
    if (
      prevLabel &&
      prevLabel !== "Meta account" &&
      (!auth.label || auth.label === "Meta account")
    ) {
      return { ...auth, label: prevLabel };
    }
    return auth;
  };

  const prevUsage = previous.accountUsage;
  const nextUsage = next.accountUsage;
  if (!prevUsage) {
    return { ...next, auth: preserveTierLabel(next.auth) };
  }

  const prevMs = museUsageTimestampMs(prevUsage);
  const nextBoundaryMs =
    options?.probeStartedAtMs !== undefined && Number.isFinite(options.probeStartedAtMs)
      ? options.probeStartedAtMs
      : Date.parse(next.checkedAt);

  if (!nextUsage) {
    const nextReason = next.auth.capabilities?.usage?.reason;
    const isTransientFailure = nextReason === "unreachable" || nextReason === "rate_limited";
    const isNewerLiveUpdate = Number.isFinite(nextBoundaryMs) && prevMs > nextBoundaryMs;
    const isAuthoritativeEmptyRefresh =
      options?.authoritativeRefresh === true && options?.subscriptionActive === true;
    if (isTransientFailure || isNewerLiveUpdate || !isAuthoritativeEmptyRefresh) {
      return {
        ...next,
        auth: preserveTierLabel(isNewerLiveUpdate ? clearNoUsageYetNotice(next.auth) : next.auth),
        accountUsage: prevUsage,
      };
    }
    return { ...next, auth: preserveTierLabel(next.auth) };
  }

  const nextMs = museUsageTimestampMs(nextUsage);
  if (prevMs > nextMs) {
    return {
      ...next,
      auth: preserveTierLabel(next.auth),
      accountUsage: withPreservedMusePlanType(prevUsage, nextUsage),
    };
  }
  return {
    ...next,
    auth: preserveTierLabel(next.auth),
    accountUsage: withPreservedMusePlanType(nextUsage, prevUsage),
  };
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
    instanceId: input.instanceId,
    driver: DRIVER_KIND,
    ...(input.displayName ? { displayName: input.displayName } : {}),
    ...(input.accentColor ? { accentColor: input.accentColor } : {}),
    continuation: { groupKey: input.continuationGroupKey },
  });

export const MuseDriver: ProviderDriver<MuseSettings, MuseDriverEnv> = {
  driverKind: DRIVER_KIND,
  metadata: {
    displayName: "Muse Code",
    supportsMultipleInstances: true,
  },
  configSchema: MuseSettings,
  defaultConfig: (): MuseSettings => decodeMuseSettings({}),
  create: ({ instanceId, displayName, accentColor, environment, enabled, config }) =>
    Effect.gen(function* () {
      const serverConfig = yield* ServerConfig;
      const serverSettings = yield* ServerSettingsService;
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const fileSystem = yield* FileSystem.FileSystem;
      const httpClient = yield* HttpClient.HttpClient;
      const eventLoggers = yield* ProviderEventLoggers;
      // Copied, never assigned into: hosts read it live.
      const processEnv: NodeJS.ProcessEnv = museHostEnvironment(environment);
      const continuationIdentity = defaultProviderContinuationIdentity({
        driverKind: DRIVER_KIND,
        instanceId,
      });
      const stampIdentity = withInstanceIdentity({
        instanceId,
        displayName,
        accentColor,
        continuationGroupKey: continuationIdentity.continuationKey,
      });
      const settings = { ...config, enabled } satisfies MuseSettings;
      // Looked up each time: a one-click install lands where PATH may not reach yet.
      const currentBinary = () => resolveMuseBinary(settings.binaryPath, processEnv);

      const resolveMaintenance = Effect.gen(function* () {
        const commandPath = currentBinary();
        const found = /[\\/]/u.test(commandPath);
        const realCommandPath = found
          ? yield* fileSystem.realPath(commandPath).pipe(Effect.orElseSucceed(() => commandPath))
          : commandPath;
        const isLauncher = found
          ? yield* fileSystem.stat(realCommandPath).pipe(
              Effect.flatMap((info) =>
                Number(info.size) > LAUNCHER_MAX_BYTES
                  ? Effect.succeed(false)
                  : fileSystem
                      .readFileString(realCommandPath)
                      .pipe(Effect.map(isMuseLauncherScript)),
              ),
              Effect.orElseSucceed(() => false),
            )
          : false;
        return museMaintenanceCapabilities({
          commandPath,
          realCommandPath,
          isLauncher,
          installed: found,
          env: processEnv,
        });
      });
      let maintenance: ProviderMaintenanceCapabilities = yield* resolveMaintenance;

      // What the last live host reported, for the adapter.
      let sandboxAvailable: boolean | undefined;
      let completionModel: string | undefined;
      let liveModels: ReadonlyArray<ServerProviderModel> = [];
      let lastKnownTierName: string | undefined;
      let lastSubscriptionActive: boolean | undefined;
      let lastUsageObservedAtMs: number | undefined;
      let lastAccountKey: string | undefined;
      let lastFullCheckSnapshot: ServerProvider | undefined;
      let lastFullCheckAuthoritativeRefresh = false;
      let lastFullCheckSubscriptionActive: boolean | undefined;
      let lastFullCheckStartedAtMs: number | undefined;
      const readContributorMode = readMuseDataSharing(processEnv).pipe(
        Effect.map((state) => (state.error ? undefined : state.enabled)),
        Effect.provideService(FileSystem.FileSystem, fileSystem),
      );
      const dataSharingSnapshot = readMuseDataSharing(processEnv).pipe(
        Effect.map((state) => ({
          enabled: state.enabled,
          acknowledged: state.acknowledged,
          settingsPath: state.settingsPath,
          ...(state.error ? { error: state.error } : {}),
        })),
        Effect.provideService(FileSystem.FileSystem, fileSystem),
      );

      // The adapter reports subscription usage and sign-in changes into the
      // snapshot, which is built after it.
      let snapshotShape: ServerProviderShape | undefined;
      const patchUsage = (
        usage: MuseSubscriptionUsage,
        context?: { readonly accountEmail?: string | undefined },
      ) =>
        Effect.gen(function* () {
          const eventAccountEmail = context?.accountEmail?.trim().toLowerCase();
          const eventAccountKey = eventAccountEmail
            ? `metaAccount:${eventAccountEmail}`
            : undefined;
          // Drop late events from a host bound to a different (or unverified) account
          // once the provider snapshot has a verified Meta account identity.
          if (lastAccountKey !== undefined && eventAccountKey !== lastAccountKey) {
            return;
          }
          if (
            typeof usage.observedAtMs === "number" &&
            Number.isFinite(usage.observedAtMs) &&
            lastUsageObservedAtMs !== undefined &&
            usage.observedAtMs < lastUsageObservedAtMs
          ) {
            return;
          }
          const checkedAt = DateTime.formatIso(yield* DateTime.now);
          const tierName = usage.tierName?.trim() || lastKnownTierName;
          const accountUsage = museAccountUsage(usage, checkedAt, { tierName });
          if (!accountUsage || !snapshotShape) return;
          let applied = false;
          yield* snapshotShape.patchSnapshot((current) => {
            if (current.auth.status !== "authenticated" || current.auth.type !== "metaAccount") {
              return null;
            }
            const currentKey = museAccountIdentityKey(current.auth);
            if (currentKey !== undefined && eventAccountKey !== currentKey) {
              return null;
            }
            applied = true;
            return {
              ...current,
              auth: withLivePlanUsage(current.auth, eventAccountKey),
              accountUsage,
            };
          });
          if (!applied) return;
          if (typeof usage.observedAtMs === "number" && Number.isFinite(usage.observedAtMs)) {
            lastUsageObservedAtMs = usage.observedAtMs;
          }
          if (usage.tierName?.trim()) {
            lastKnownTierName = usage.tierName.trim();
          }
          lastSubscriptionActive = true;
          if (cachedProbe) {
            const cachedKey = museAccountIdentityKey(cachedProbe.snapshot.auth);
            if (cachedKey === undefined || cachedKey === eventAccountKey) {
              cachedProbe = {
                ...cachedProbe,
                snapshot: {
                  ...cachedProbe.snapshot,
                  auth: withLivePlanUsage(cachedProbe.snapshot.auth, eventAccountKey),
                  accountUsage,
                },
                checkedAtMs: yield* Clock.currentTimeMillis,
                mayHaveSubscriptionUsage: true,
                earliestResetMs: earliestUsageResetMs(accountUsage),
              };
            }
          }
        });

      const adapter = yield* makeMuseAdapter({
        promptSuggestions: Effect.gen(function* () {
          if (!(yield* serverSettings.readStored).museSuggestions || !snapshotShape) return false;
          const current = yield* snapshotShape.getSnapshot;
          return !isAccountUsageNearLimit(
            current.accountUsage,
            yield* Clock.currentTimeMillis,
            100,
          );
        }).pipe(Effect.orElseSucceed(() => false)),
        instanceId,
        settings,
        binaryPath: currentBinary,
        environment: processEnv,
        instanceEnvironment: environment,
        readContributorMode,
        sandboxAvailable: () => sandboxAvailable,
        models: () => liveModels,
        onSubscriptionUsage: patchUsage,
        onAccountChanged: Effect.suspend(() =>
          snapshotShape ? snapshotShape.refresh.pipe(Effect.ignore) : Effect.void,
        ),
        ...(eventLoggers.native ? { nativeEventLogger: eventLoggers.native } : {}),
      });
      const textGeneration = yield* makeMuseTextGeneration({
        completionModel: () => completionModel,
        binaryPath: currentBinary,
        environment: processEnv,
        instanceEnvironment: environment,
        allowApiKeyBilling: settings.allowApiKeyBilling,
        readContributorMode,
      });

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
        const binaryPath = currentBinary();
        const settingsFile = museSettingsPath(processEnv);
        const configDir = NodePath.dirname(settingsFile);
        const dataDir = NodePath.dirname(museSessionsDir(processEnv));
        const [binarySig, settingsSig, configDirSig, dataDirSig] = yield* Effect.all(
          [
            /[\\/]/u.test(binaryPath)
              ? statSig(binaryPath)
              : Effect.succeed(`missing:${binaryPath}`),
            statSig(settingsFile),
            statSig(configDir),
            statSig(dataDir),
          ],
          { concurrency: "unbounded" },
        );
        return [binarySig, settingsSig, configDirSig, dataDirSig].join("\u0001");
      });

      const earliestUsageResetMs = (
        accountUsage: ServerProvider["accountUsage"],
      ): number | undefined => {
        let earliest: number | undefined;
        for (const limit of accountUsage?.limits ?? []) {
          for (const window of [limit.primary, limit.secondary]) {
            if (window?.resetsAt !== undefined) {
              const resetMs = window.resetsAt * 1000;
              if (earliest === undefined || resetMs < earliest) {
                earliest = resetMs;
              }
            }
          }
        }
        return earliest;
      };

      let cachedProbe:
        | {
            readonly signature: string;
            readonly snapshot: ServerProvider;
            readonly checkedAtMs: number;
            readonly mayHaveSubscriptionUsage: boolean;
            readonly earliestResetMs: number | undefined;
          }
        | undefined;

      const runFullCheck = Effect.gen(function* () {
        const signature = yield* probeSignature;
        const probeStartedAtMs = yield* Clock.currentTimeMillis;
        let probeTierName: string | undefined;
        let probeSubscriptionActive: boolean | undefined;
        let probeAuthoritativeRefresh = false;
        let probeUsageObservedAtMs: number | undefined;
        const draft = yield* checkMuseProviderStatus({
          settings,
          binaryPath: currentBinary(),
          cwd: serverConfig.cwd,
          environment: processEnv,
          instanceEnvironment: environment,
          onFacts: (facts) =>
            Effect.sync(() => {
              sandboxAvailable = facts.sandboxAvailable;
              completionModel = facts.completionModel;
              liveModels = facts.models;
              probeTierName = facts.tierName;
              probeSubscriptionActive = facts.subscriptionActive;
              probeAuthoritativeRefresh = facts.authoritativeRefresh === true;
              probeUsageObservedAtMs = facts.usageObservedAtMs;
            }),
        });
        const nowMs = yield* Clock.currentTimeMillis;
        const dataSharing = yield* dataSharingSnapshot;
        const checked = stampIdentity({ ...draft, ...(settings.enabled ? { dataSharing } : {}) });
        lastFullCheckSnapshot = checked;
        lastFullCheckAuthoritativeRefresh = probeAuthoritativeRefresh;
        lastFullCheckSubscriptionActive = probeSubscriptionActive;
        lastFullCheckStartedAtMs = probeStartedAtMs;
        const nextAccountKey = museAccountIdentityKey(checked.auth);
        if (!nextAccountKey || nextAccountKey !== lastAccountKey) {
          lastAccountKey = nextAccountKey;
          lastKnownTierName = probeTierName;
          lastSubscriptionActive = probeSubscriptionActive;
          lastUsageObservedAtMs =
            probeUsageObservedAtMs ??
            (probeAuthoritativeRefresh && !checked.accountUsage ? probeStartedAtMs : undefined);
        } else {
          if (probeTierName) lastKnownTierName = probeTierName;
          if (probeSubscriptionActive !== undefined) {
            lastSubscriptionActive = probeSubscriptionActive;
          }
          if (
            probeUsageObservedAtMs !== undefined &&
            (lastUsageObservedAtMs === undefined || probeUsageObservedAtMs > lastUsageObservedAtMs)
          ) {
            lastUsageObservedAtMs = probeUsageObservedAtMs;
          } else if (
            probeAuthoritativeRefresh &&
            !checked.accountUsage &&
            (lastUsageObservedAtMs === undefined || probeStartedAtMs > lastUsageObservedAtMs)
          ) {
            // An authoritative empty refresh (or subscriptionActive: false) clears
            // earlier usage; advance the high-water mark to the probe start time so
            // delayed pre-reset `usage/changed` notifications cannot resurrect it.
            lastUsageObservedAtMs = probeStartedAtMs;
          }
        }
        // Cache stable missing, ready, and API-key billing-refusal snapshots.
        // Leave `unauthenticated` uncached so an external macOS Keychain login
        // (which leaves local config/data dirs unchanged) is detected on the
        // next scheduled tick.
        const isStableApiKeyRefusal =
          checked.status === "error" &&
          checked.auth.status === "authenticated" &&
          checked.auth.type === "apiKey";
        cachedProbe =
          !checked.installed || checked.status === "ready" || isStableApiKeyRefusal
            ? {
                signature,
                snapshot: checked,
                checkedAtMs: nowMs,
                mayHaveSubscriptionUsage:
                  checked.accountUsage !== undefined ||
                  // A plan can start at any time, and changes no file here.
                  (checked.auth.status === "authenticated" && checked.auth.type !== "apiKey"),
                earliestResetMs: earliestUsageResetMs(checked.accountUsage),
              }
            : undefined;
        return checked;
      }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));

      const scheduledCheck = Effect.gen(function* () {
        if (!settings.enabled) {
          return stampIdentity(yield* makePendingMuseProvider(settings, processEnv));
        }
        const [signature, nowMs] = yield* Effect.all([probeSignature, Clock.currentTimeMillis], {
          concurrency: "unbounded",
        });
        if (
          cachedProbe &&
          cachedProbe.signature === signature &&
          (!cachedProbe.mayHaveSubscriptionUsage ||
            (nowMs - cachedProbe.checkedAtMs < MUSE_SCHEDULED_USAGE_REFRESH_MS &&
              (cachedProbe.earliestResetMs === undefined || nowMs < cachedProbe.earliestResetMs)))
        ) {
          return {
            ...cachedProbe.snapshot,
            checkedAt: DateTime.formatIso(yield* DateTime.now),
          };
        }
        return yield* runFullCheck;
      });

      const snapshot = yield* makeManagedServerProvider<MuseSettings>({
        get maintenanceCapabilities() {
          return maintenance;
        },
        getSettings: Effect.gen(function* () {
          refreshMuseHostEnvironment(processEnv, environment);
          maintenance = yield* resolveMaintenance;
          return settings;
        }),
        streamSettings: Stream.never,
        haveSettingsChanged: () => false,
        initialSnapshot: (current) =>
          makePendingMuseProvider(current, processEnv).pipe(Effect.map(stampIdentity)),
        checkProvider: runFullCheck,
        scheduledCheckProvider: scheduledCheck,
        reconcileSnapshot: (previous, next) => {
          const isThisFullCheck = next === lastFullCheckSnapshot;
          const reconciled = reconcileMuseSnapshotAccountUsage(previous, next, {
            subscriptionActive: isThisFullCheck
              ? lastFullCheckSubscriptionActive
              : lastSubscriptionActive,
            authoritativeRefresh: isThisFullCheck && lastFullCheckAuthoritativeRefresh,
            ...(isThisFullCheck ? { probeStartedAtMs: lastFullCheckStartedAtMs } : {}),
          });
          if (cachedProbe && cachedProbe.snapshot === next && reconciled !== next) {
            cachedProbe = {
              ...cachedProbe,
              snapshot: reconciled,
              earliestResetMs: earliestUsageResetMs(reconciled.accountUsage),
              mayHaveSubscriptionUsage:
                reconciled.accountUsage !== undefined || cachedProbe.mayHaveSubscriptionUsage,
            };
          }
          return reconciled;
        },
        // Muse is not on npm: its newest release comes from Meta's channel manifest.
        enrichSnapshot: ({ snapshot: current, updateSnapshot }) =>
          Effect.gen(function* () {
            const latestVersion =
              current.enabled && current.installed && current.version
                ? yield* fetchLatestMuseVersion(processEnv)
                : null;
            const versionAdvisory = createProviderVersionAdvisory({
              driver: DRIVER_KIND,
              currentVersion: current.version,
              latestVersion,
              checkedAt: current.checkedAt,
              maintenanceCapabilities: maintenance,
            });
            yield* updateSnapshot((now) => ({ ...now, versionAdvisory }));
          }).pipe(Effect.provideService(HttpClient.HttpClient, httpClient)),
        refreshInterval: SNAPSHOT_REFRESH_INTERVAL,
        shouldScheduleRefresh: (current) => current.enabled,
      }).pipe(
        Effect.mapError(
          (cause) =>
            new ProviderDriverError({
              driver: DRIVER_KIND,
              instanceId,
              detail: `Failed to build Muse Code snapshot: ${cause.message ?? String(cause)}`,
              cause,
            }),
        ),
      );

      snapshotShape = snapshot;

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
        authFlows: museSignIn({
          allowApiKeyBilling: settings.allowApiKeyBilling,
          binaryPath: currentBinary,
          environment: processEnv,
          version: snapshot.getSnapshot.pipe(
            Effect.map((current) => current.version),
            Effect.orElseSucceed(() => undefined),
          ),
          start: Effect.suspend(() =>
            startMuseHost({
              binaryPath: currentBinary(),
              environment: processEnv,
              cwd: serverConfig.cwd,
              experimentalApi: true,
              args: museHostProfile({
                purpose: "utility",
                runtimeMode: "approval-required",
                contributorMode: undefined,
                sandboxAvailable: undefined,
              }).args,
            }),
          ).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner)),
          refresh: snapshot.refresh.pipe(Effect.ignore),
        }),
        dataSharing: {
          set: (next: boolean) =>
            writeMuseDataSharing(processEnv, next).pipe(
              Effect.provideService(FileSystem.FileSystem, fileSystem),
              Effect.mapError((error) => ({ message: error.reason })),
              Effect.andThen(
                snapshot.patchSnapshot((current) =>
                  current.dataSharing
                    ? {
                        ...current,
                        dataSharing: {
                          ...current.dataSharing,
                          enabled: next,
                          acknowledged: true,
                        },
                      }
                    : null,
                ),
              ),
            ),
        },
      } satisfies ProviderInstance;
    }),
};
