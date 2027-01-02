// Must load before external modules so V8 caches their compiled bytecode.
import "./app/desktopCompileCache.ts";
import * as NodeHttpClient from "@effect/platform-node/NodeHttpClient";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as Electron from "electron";

import * as NetService from "@threadlines/shared/Net";
import { resolveRemoteThreadlinesCliPackageSpec } from "@threadlines/ssh/command";
import type { RemoteThreadlinesRunnerOptions } from "@threadlines/ssh/tunnel";
import serverPackageJson from "../../server/package.json" with { type: "json" };

import type { DesktopSettings as DesktopSettingsValue } from "./settings/DesktopAppSettings.ts";
import * as DesktopIpc from "./ipc/DesktopIpc.ts";
import * as DesktopLaunchScripts from "./launchScripts/DesktopLaunchScripts.ts";
import * as ElectronApp from "./electron/ElectronApp.ts";
import * as ElectronDialog from "./electron/ElectronDialog.ts";
import * as ElectronMenu from "./electron/ElectronMenu.ts";
import * as ElectronProtocol from "./electron/ElectronProtocol.ts";
import * as ElectronProxy from "./electron/ElectronProxy.ts";
import * as DesktopSecretStorage from "./electron/ElectronSafeStorage.ts";
import * as ElectronGlobalShortcut from "./electron/ElectronGlobalShortcut.ts";
import * as ElectronShell from "./electron/ElectronShell.ts";
import * as ElectronSpelling from "./electron/ElectronSpelling.ts";
import * as ElectronTheme from "./electron/ElectronTheme.ts";
import * as ElectronTray from "./electron/ElectronTray.ts";
import * as ElectronPowerSaveBlocker from "./electron/ElectronPowerSaveBlocker.ts";
import * as ElectronUpdater from "./electron/ElectronUpdater.ts";
import * as ElectronWindow from "./electron/ElectronWindow.ts";
import * as DesktopApp from "./app/DesktopApp.ts";
import * as DesktopAppIdentity from "./app/DesktopAppIdentity.ts";
import * as DesktopCrashReport from "./app/DesktopCrashReport.ts";
import * as DesktopApplicationMenu from "./window/DesktopApplicationMenu.ts";
import * as DesktopAssets from "./app/DesktopAssets.ts";
import * as DesktopBackendConfiguration from "./backend/DesktopBackendConfiguration.ts";
import * as DesktopDatabaseRecovery from "./backend/DesktopDatabaseRecovery.ts";
import * as DesktopBackendManager from "./backend/DesktopBackendManager.ts";
import * as DesktopDataMigration from "./app/DesktopDataMigration.ts";
import * as DesktopEnvironment from "./app/DesktopEnvironment.ts";
import * as DesktopLifecycle from "./app/DesktopLifecycle.ts";
import * as DesktopThreadLinks from "./app/DesktopThreadLinks.ts";
import * as DesktopObservability from "./app/DesktopObservability.ts";
import * as DesktopServerExposure from "./backend/DesktopServerExposure.ts";
import * as DesktopClientSettings from "./settings/DesktopClientSettings.ts";
import * as DesktopVersionHistory from "./app/DesktopVersionHistory.ts";
import * as DesktopSavedEnvironments from "./settings/DesktopSavedEnvironments.ts";
import * as DesktopScreenCapture from "./screenCapture/DesktopScreenCapture.ts";
import * as DesktopControlServer from "./computerUse/DesktopControlServer.ts";
import * as PreviewAutomation from "./preview/PreviewAutomation.ts";
import * as PreviewAuthPrompts from "./preview/PreviewAuthPrompts.ts";
import * as PreviewChromeSignIn from "./preview/PreviewChromeSignIn.ts";
import * as PreviewPermissionPrompts from "./preview/PreviewPermissionPrompts.ts";
import * as PreviewLoopbackProxy from "./preview/PreviewLoopbackProxy.ts";
import * as PreviewCacheBudget from "./preview/PreviewCacheBudget.ts";
import * as PreviewPopups from "./preview/PreviewPopups.ts";
import * as PreviewProfiles from "./preview/PreviewProfiles.ts";
import * as PreviewScopes from "./preview/PreviewScopes.ts";
import * as PreviewSession from "./preview/PreviewSession.ts";
import * as DesktopAppSettings from "./settings/DesktopAppSettings.ts";
import * as DesktopShellEnvironment from "./shell/DesktopShellEnvironment.ts";
import * as DesktopSshEnvironment from "./ssh/DesktopSshEnvironment.ts";
import * as DesktopSshPasswordPrompts from "./ssh/DesktopSshPasswordPrompts.ts";
import * as DesktopSshRemoteApi from "./ssh/DesktopSshRemoteApi.ts";
import * as DesktopRelayRetirement from "./relay/DesktopRelayRetirement.ts";
import * as DesktopState from "./app/DesktopState.ts";
import * as DesktopBackground from "./app/DesktopBackground.ts";
import { runAppImageCommandIfAsked } from "./cliCommand/appImageCommand.ts";
import * as DesktopCliCommand from "./cliCommand/DesktopCliCommand.ts";
import * as DesktopUpdates from "./updates/DesktopUpdates.ts";
import * as DesktopBackdropMonitor from "./window/DesktopBackdropMonitor.ts";
import * as DesktopWindowDrag from "./window/DesktopWindowDrag.ts";
import * as DesktopThemeAppearance from "./window/DesktopThemeAppearance.ts";
import * as DesktopWindow from "./window/DesktopWindow.ts";
import * as DesktopStartupFailurePrompt from "./window/DesktopStartupFailurePrompt.ts";
import * as DesktopStartupStatusWindow from "./window/DesktopStartupStatusWindow.ts";
import * as DesktopStatusIndicator from "./window/DesktopStatusIndicator.ts";
import {
  readDesktopUserDataConfigFromEnv,
  resolveDesktopUserDataLocation,
  resolveDesktopUserDataPath,
} from "./app/desktopUserData.ts";
import {
  formatHandoffAck,
  isHandoffAcknowledged,
  readSingleInstanceGateConfigFromEnv,
  resolveHandoffAckPath,
  resolvePrimaryReadinessProbeUrl,
  resolveServerRuntimeStatePath,
  shouldRequestSingleInstanceLock,
} from "./app/singleInstanceGate.ts";

// An AppImage's `threadlines` command comes in through the app itself
// (cliCommand/appImageCommand.ts): it runs the command and exits, before the
// app claims its data folder or its single-instance lock.
runAppImageCommandIfAsked({
  env: process.env,
  argv: process.argv,
  executablePath: process.execPath,
  appPath: Electron.app.getAppPath(),
});

// userData must be final before Electron's "ready" event: Chromium spawns its
// sandboxed helper processes (GPU, network service) at ready with sandbox
// profiles derived from the then-current userData path, and the async startup
// effect below loses that race. See desktopUserData.ts.
const resolvedUserDataPath = resolveDesktopUserDataPath({
  location: resolveDesktopUserDataLocation({
    platform: process.platform,
    homeDirectory: NodeOS.homedir(),
    config: readDesktopUserDataConfigFromEnv(process.env),
    path: NodePath,
  }),
  path: NodePath,
  directoryExists: NodeFS.existsSync,
});
Electron.app.setPath("userData", resolvedUserDataPath);

// Must also run synchronously before Electron's "ready" event so Chromium's
// NetworkService adopts the per-session HTTP disk cache cap at initialization.
PreviewCacheBudget.appendDiskCacheSizeSwitch(process.argv, (switchName, value) => {
  Electron.app.commandLine.appendSwitch(switchName, value);
});

// Ordering matters: Electron scopes the single-instance lock to the current
// userData path and creates that directory as it acquires the lock, so the
// request has to come after the setPath above. Asking first would both lock the
// wrong path and pre-create a directory the legacy-directory probe reads.
const handoffRequestedAt = Date.now();
const isPrimaryInstance = shouldRequestSingleInstanceLock(
  readSingleInstanceGateConfigFromEnv(process.env),
)
  ? Electron.app.requestSingleInstanceLock()
  : true;

// How long a denied launch waits for the primary's backend or second-instance
// listener to answer before concluding the primary is wedged rather than busy.
const PRIMARY_READINESS_PROBE_TIMEOUT_MS = 2500;
const HANDOFF_ACK_POLL_INTERVAL_MS = 50;

function readHandoffAckFile(): string | undefined {
  try {
    return NodeFS.readFileSync(resolveHandoffAckPath(resolvedUserDataPath, NodePath), "utf8");
  } catch {
    return undefined;
  }
}

async function waitForPrimaryHandoffAck(deadlineMs: number): Promise<boolean> {
  while (Date.now() < deadlineMs) {
    if (isHandoffAcknowledged(readHandoffAckFile(), handoffRequestedAt)) {
      return true;
    }
    await new Promise((resolve) => setTimeout(resolve, HANDOFF_ACK_POLL_INTERVAL_MS));
  }
  return isHandoffAcknowledged(readHandoffAckFile(), handoffRequestedAt);
}

async function probePrimaryReadiness(timeoutMs: number): Promise<boolean> {
  const probeUrl = resolvePrimaryReadinessProbeUrl(
    (() => {
      try {
        return NodeFS.readFileSync(
          resolveServerRuntimeStatePath({
            env: process.env,
            homeDirectory: NodeOS.homedir(),
            path: NodePath,
          }),
          "utf8",
        );
      } catch {
        return undefined;
      }
    })(),
  );
  if (probeUrl === undefined) return false;
  try {
    const response = await fetch(probeUrl, {
      signal: AbortSignal.timeout(timeoutMs),
    });
    return response.ok;
  } catch {
    return false;
  }
}

/**
 * A denied secondary launch's whole job. Losing the lock already told the
 * primary to raise its window (or its startup status window during a slow
 * update), so when that primary is demonstrably healthy or acknowledges the
 * handoff, the right behavior is the silent hand-off every single-instance app
 * does. The dialog is reserved for a primary that holds the lock but does not
 * respond.
 */
async function exitAfterSecondaryInstanceHandoff(): Promise<void> {
  const deadlineMs = Date.now() + PRIMARY_READINESS_PROBE_TIMEOUT_MS;
  const primaryResponded = await new Promise<boolean>((resolve) => {
    let settled = false;
    let remaining = 2;
    const finish = (ok: boolean) => {
      if (settled) return;
      if (ok) {
        settled = true;
        resolve(true);
        return;
      }
      remaining -= 1;
      if (remaining === 0) {
        settled = true;
        resolve(false);
      }
    };
    void probePrimaryReadiness(PRIMARY_READINESS_PROBE_TIMEOUT_MS).then(finish);
    void waitForPrimaryHandoffAck(deadlineMs).then(finish);
  });

  if (primaryResponded) {
    Electron.app.exit(0);
    return;
  }

  // Safe before "ready": showErrorBox is the one dialog Electron allows early.
  Electron.dialog.showErrorBox(
    "Threadlines is already running",
    "Another Threadlines process is already running on this computer but is not responding. It may be showing a startup error dialog. Check the taskbar and Alt+Tab first. Otherwise quit Threadlines from Task Manager (use the Details tab on Windows) or Activity Monitor (Mac) and try again.",
  );
  Electron.app.exit(1);
}

if (!isPrimaryInstance) {
  void exitAfterSecondaryInstanceHandoff();
}

// Links that open a thread (DesktopThreadLinks.ts). macOS hands over the link
// that launched the app before "ready", long before the Effect runtime below
// is up, so the listener goes on here and the inbox holds what arrives until
// the window can open. Windows and Linux pass the link as an argument.
const threadLinkInbox = DesktopThreadLinks.makeThreadLinkInbox();
if (isPrimaryInstance) {
  Electron.app.on("open-url", (event, url) => {
    event.preventDefault();
    threadLinkInbox.receive([url]);
  });
  // Handle second-instance launches immediately while early startup layers
  // (such as legacy data migration) are still running. Once DesktopLifecycle
  // attaches its own listener, listenerCount exceeds 1 and this steps aside.
  Electron.app.on("second-instance", (_event, argv) => {
    if (Electron.app.listenerCount("second-instance") > 1) return;
    if (Array.isArray(argv)) {
      threadLinkInbox.receive(argv.filter((arg): arg is string => typeof arg === "string"));
    }
    try {
      NodeFS.mkdirSync(resolvedUserDataPath, { recursive: true });
      NodeFS.writeFileSync(
        resolveHandoffAckPath(resolvedUserDataPath, NodePath),
        formatHandoffAck(Date.now()),
        "utf8",
      );
    } catch {
      // Best-effort early handoff acknowledgement.
    }
  });
  threadLinkInbox.receive(process.argv.slice(1));
}

const desktopEnvironmentLayer = Layer.unwrap(
  Effect.gen(function* () {
    const metadata = yield* Effect.service(ElectronApp.ElectronApp).pipe(
      Effect.flatMap((app) => app.metadata),
    );
    return DesktopEnvironment.layer({
      dirname: __dirname,
      homeDirectory: NodeOS.homedir(),
      userDataPath: resolvedUserDataPath,
      accountLoginShell: (() => {
        try {
          return NodeOS.userInfo().shell ?? undefined;
        } catch {
          return undefined;
        }
      })(),
      platform: process.platform,
      processArch: process.arch,
      ...metadata,
    });
  }),
);

// Keychain-backed secret storage in production; plain text in dev, where the
// ad-hoc-signed Electron binary would otherwise trigger a keychain password
// prompt on every launch (see ElectronSafeStorage.layerPlainText).
const desktopSecretStorageLayer = Layer.unwrap(
  Effect.gen(function* () {
    const environment = yield* DesktopEnvironment.DesktopEnvironment;
    return environment.isDevelopment
      ? DesktopSecretStorage.layerPlainText
      : DesktopSecretStorage.layer;
  }),
);

const resolveDesktopSshCliRunner = (
  environment: DesktopEnvironment.DesktopEnvironmentShape,
  settings: DesktopSettingsValue,
): RemoteThreadlinesRunnerOptions => {
  const devRemoteEntryPath = Option.getOrUndefined(environment.devRemoteThreadlinesServerEntryPath);
  if (environment.isDevelopment && devRemoteEntryPath !== undefined) {
    return {
      nodeScriptPath: devRemoteEntryPath,
      nodeEngineRange: serverPackageJson.engines.node,
    };
  }
  return {
    packageSpec: resolveRemoteThreadlinesCliPackageSpec({
      appVersion: environment.appVersion,
      updateChannel: settings.updateChannel,
      isDevelopment: environment.isDevelopment,
    }),
    nodeEngineRange: serverPackageJson.engines.node,
  };
};

const desktopSshEnvironmentLayer = Layer.unwrap(
  Effect.gen(function* () {
    const environment = yield* DesktopEnvironment.DesktopEnvironment;
    const settings = yield* DesktopAppSettings.DesktopAppSettings;
    return DesktopSshEnvironment.layer({
      resolveCliRunner: settings.get.pipe(
        Effect.map((currentSettings) => resolveDesktopSshCliRunner(environment, currentSettings)),
      ),
    });
  }),
);

const electronLayer = Layer.mergeAll(
  ElectronApp.layer,
  ElectronDialog.layer,
  ElectronMenu.layer,
  ElectronProtocol.layer,
  ElectronGlobalShortcut.layer,
  ElectronShell.layer,
  ElectronSpelling.layer.pipe(Layer.provide(NodeServices.layer)),
  ElectronTheme.layer,
  ElectronTray.layer,
  ElectronPowerSaveBlocker.layer,
  ElectronProxy.layer,
  ElectronUpdater.layer,
  ElectronWindow.layer,
  Layer.succeed(DesktopIpc.DesktopIpc, DesktopIpc.make(Electron.ipcMain)),
);

const desktopFoundationLayer = Layer.mergeAll(
  DesktopState.layer,
  DesktopLifecycle.layerShutdown,
  DesktopAppSettings.layer,
  DesktopClientSettings.layer,
  DesktopSavedEnvironments.layer,
  DesktopAssets.layer,
  // Both write into the Threadlines folder, so both wait for the legacy data
  // to move in first: an entry there would make the migration skip it.
  Layer.mergeAll(DesktopObservability.layer, DesktopVersionHistory.layer).pipe(
    Layer.provideMerge(DesktopDataMigration.layer),
  ),
).pipe(Layer.provideMerge(desktopSecretStorageLayer), Layer.provideMerge(desktopEnvironmentLayer));

const desktopSshLayer = Layer.mergeAll(desktopSshEnvironmentLayer, DesktopSshRemoteApi.layer).pipe(
  Layer.provideMerge(DesktopSshPasswordPrompts.layer()),
);

const desktopServerExposureLayer = DesktopServerExposure.layer.pipe(
  Layer.provideMerge(DesktopServerExposure.networkInterfacesLayer),
  Layer.provideMerge(desktopFoundationLayer),
);

// The window configures each preview session as its <webview> attaches, and
// guards the sign-in pop-ups its pages open, so the preview sessions and the
// automation that owns the navigation guards sit beneath it rather than beside
// the IPC handlers.
const desktopWindowLayer = DesktopWindow.layer.pipe(
  // Quiet startup status window shown when initial startup or migrations take a while.
  Layer.provideMerge(DesktopStartupStatusWindow.layer),
  // The window opens in the theme's colors and keeps them through native
  // appearance changes; the art's power and CPU watch sits beside it.
  Layer.provideMerge(DesktopThemeAppearance.layer),
  Layer.provideMerge(DesktopBackdropMonitor.layer),
  // Moving the window from header controls that are also buttons.
  Layer.provideMerge(DesktopWindowDrag.layer),
  Layer.provideMerge(PreviewSession.layer),
  Layer.provideMerge(PreviewPermissionPrompts.layer),
  Layer.provideMerge(PreviewAutomation.layer),
  Layer.provideMerge(PreviewAuthPrompts.layer),
  Layer.provideMerge(PreviewChromeSignIn.layer),
  Layer.provideMerge(PreviewPopups.layer),
  // Beneath the window and the automation, which both ask whose a page is.
  Layer.provideMerge(PreviewScopes.layer),
  Layer.provideMerge(PreviewLoopbackProxy.layer),
  Layer.provideMerge(desktopServerExposureLayer),
);

const desktopBackendLayer = DesktopBackendManager.layer.pipe(
  Layer.provideMerge(DesktopStartupFailurePrompt.layer),
  Layer.provideMerge(DesktopCrashReport.layer),
  Layer.provideMerge(DesktopAppIdentity.layer),
  Layer.provideMerge(DesktopBackendConfiguration.layer),
  // Local loopback computer-use and real-Chrome bridge sits beneath backend
  // configuration and lifecycle so every backend launch receives its token
  // and every backend exit revokes active desktop grants.
  Layer.provideMerge(DesktopControlServer.layer),
  // Startup installs the shell environment and the backend configuration
  // reads whether that worked: both must see this one instance.
  Layer.provideMerge(DesktopShellEnvironment.layer),
  Layer.provideMerge(DesktopDatabaseRecovery.layer),
  Layer.provideMerge(desktopWindowLayer),
);

const desktopThreadLinksLayer = DesktopThreadLinks.layer({
  inbox: threadLinkInbox,
  execPath: process.execPath,
  entryScriptPath: process.argv[1] === undefined ? undefined : NodePath.resolve(process.argv[1]),
  isAppImage: (process.env.APPIMAGE?.trim() ?? "") !== "",
});

const desktopApplicationLayer = Layer.mergeAll(
  // A second launch's arguments reach the app through the lifecycle's
  // second-instance handler, and may carry a link.
  DesktopLifecycle.layer.pipe(Layer.provideMerge(desktopThreadLinksLayer)),
  DesktopApplicationMenu.layer,
  DesktopBackground.layer.pipe(Layer.provideMerge(DesktopStatusIndicator.layer)),
  DesktopScreenCapture.layer,
  PreviewCacheBudget.daemonLayer.pipe(Layer.provideMerge(PreviewProfiles.layer)),
  DesktopRelayRetirement.layer,
  DesktopCliCommand.layer,
  desktopSshLayer,
).pipe(
  Layer.provideMerge(DesktopUpdates.layer),
  // Installing an update stops the scripts first.
  Layer.provideMerge(DesktopLaunchScripts.layer),
  Layer.provideMerge(desktopBackendLayer),
);

const desktopRuntimeLayer = ElectronProtocol.layerSchemePrivileges.pipe(
  Layer.flatMap(() =>
    desktopApplicationLayer.pipe(
      Layer.provideMerge(NodeServices.layer),
      Layer.provideMerge(NodeHttpClient.layerUndici),
      Layer.provideMerge(NetService.layer),
      Layer.provideMerge(electronLayer),
    ),
  ),
);

// Every layer above is a lazy description; this is the only line that builds
// them. A secondary instance must never reach it, or it would spawn a second
// backend, probe for a port, and open the shared SQLite state behind the
// running app's back.
if (isPrimaryInstance) {
  DesktopApp.program.pipe(Effect.provide(desktopRuntimeLayer), NodeRuntime.runMain);
}
