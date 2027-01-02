import * as Effect from "effect/Effect";

import * as DesktopIpc from "./DesktopIpc.ts";
import { getBackgroundOptions, setBackgroundOptions } from "./methods/background.ts";
import { getCliCommandStatus, installCliCommand, removeCliCommand } from "./methods/cliCommand.ts";
import { getClientSettings, updateClientSettings } from "./methods/clientSettings.ts";
import { getLaunchScripts, removeLaunchScript, saveLaunchScript } from "./methods/launchScripts.ts";
import { claimUpdateNotice, getPreviousAppVersion } from "./methods/versionHistory.ts";
import {
  getSavedEnvironmentRegistry,
  getSavedEnvironmentSecret,
  removeSavedEnvironmentSecret,
  setSavedEnvironmentRegistry,
  setSavedEnvironmentSecret,
} from "./methods/savedEnvironments.ts";
import {
  getAdvertisedEndpoints,
  getServerExposureState,
  setServerExposureMode,
  setTailscaleServeEnabled,
} from "./methods/serverExposure.ts";
import { dismissRetiredPhoneLinkNotice, getRetiredPhoneLinkNotice } from "./methods/relay.ts";
import {
  bootstrapSshBearerSession,
  disconnectSshEnvironment,
  discoverSshHosts,
  ensureSshEnvironment,
  fetchSshEnvironmentDescriptor,
  fetchSshSessionState,
  issueSshWebSocketToken,
  resolveSshPasswordPrompt,
  resumeSshEnvironment,
} from "./methods/sshEnvironment.ts";
import {
  checkForUpdate,
  downloadUpdate,
  getUpdateState,
  installUpdate,
  setUpdateChannel,
} from "./methods/updates.ts";
import {
  confirm,
  captureScreenshot,
  getAppBranding,
  isMarketingCaptureMode,
  getLocalEnvironmentBootstrap,
  openExternal,
  pickFolder,
  quitConfirmationShown,
  resolveQuitConfirmation,
  quitAfterMoves,
  cancelQuitAfterMoves,
  showQuitAfterMoves,
  setMenuActionsListening,
  setTaskbarStatus,
  setTheme,
  getPowerState,
  setBackdropActive,
  setWindowDragging,
  canMoveWindow,
  showContextMenu,
} from "./methods/window.ts";
import { openComputerPrivacySettings, relaunchApp } from "./methods/computerUse.ts";
import {
  previewAttach,
  previewClick,
  previewDrag,
  previewDetach,
  previewEvaluate,
  previewHasKeyboard,
  previewMove,
  previewStorageUsage,
  previewClearCaches,
  previewClearAllBrowsingData,
  previewClearBrowsingData,
  previewClearCache,
  previewForgetProfile,
  previewListProfiles,
  previewOpenDevTools,
  previewProfilePartition,
  systemIdleMs,
  previewDiagnostics,
  previewDiagnosticsControl,
  previewHistoryInfo,
  previewHistoryNavigate,
  previewNetworkBody,
  previewScreenshot,
  previewSelect,
  previewUpload,
  previewCancelPick,
  previewPickElement,
  previewPress,
  previewAwaitDrawing,
  previewSetAnnotationMode,
  previewRevealElement,
  previewScroll,
  previewSetColorScheme,
  previewSetDialogResponse,
  previewSetLifecycle,
  previewSetNavigationScope,
  previewSetVisibility,
  previewMemory,
  previewResolveAuthPrompt,
  previewResolvePermissionPrompt,
  previewImportCookies,
  previewStartChromeSignIn,
  previewFinishChromeSignIn,
  previewCancelChromeSignIn,
  previewClip,
  previewStartFlowRecording,
  previewStopFlowRecording,
  previewSetNavigationPolicy,
  previewSetViewport,
  previewSnapshot,
  previewStatus,
  previewType,
  previewWaitFor,
} from "./methods/preview.ts";

export const installDesktopIpcHandlers = Effect.gen(function* () {
  const ipc = yield* DesktopIpc.DesktopIpc;

  yield* ipc.handleSync(getAppBranding);
  yield* ipc.handleSync(isMarketingCaptureMode);
  yield* ipc.handleSync(canMoveWindow);
  yield* ipc.handleSync(getLocalEnvironmentBootstrap);
  yield* ipc.handleSync(getPreviousAppVersion);

  yield* ipc.handle(getClientSettings);
  yield* ipc.handle(updateClientSettings);
  yield* ipc.handle(claimUpdateNotice);
  yield* ipc.handle(getSavedEnvironmentRegistry);
  yield* ipc.handle(setSavedEnvironmentRegistry);
  yield* ipc.handle(getSavedEnvironmentSecret);
  yield* ipc.handle(setSavedEnvironmentSecret);
  yield* ipc.handle(removeSavedEnvironmentSecret);

  yield* ipc.handle(discoverSshHosts);
  yield* ipc.handle(ensureSshEnvironment);
  yield* ipc.handle(resumeSshEnvironment);
  yield* ipc.handle(disconnectSshEnvironment);
  yield* ipc.handle(fetchSshEnvironmentDescriptor);
  yield* ipc.handle(bootstrapSshBearerSession);
  yield* ipc.handle(fetchSshSessionState);
  yield* ipc.handle(issueSshWebSocketToken);
  yield* ipc.handle(resolveSshPasswordPrompt);

  yield* ipc.handle(previewAttach);
  yield* ipc.handle(previewDetach);
  yield* ipc.handle(previewStatus);
  yield* ipc.handle(previewHasKeyboard);
  yield* ipc.handle(previewEvaluate);
  yield* ipc.handle(previewSnapshot);
  yield* ipc.handle(previewHistoryInfo);
  yield* ipc.handle(previewHistoryNavigate);
  yield* ipc.handle(previewSelect);
  yield* ipc.handle(previewUpload);
  yield* ipc.handle(previewDiagnostics);
  yield* ipc.handle(previewDiagnosticsControl);
  yield* ipc.handle(previewNetworkBody);
  yield* ipc.handle(previewClick);
  yield* ipc.handle(previewMove);
  yield* ipc.handle(previewDrag);
  yield* ipc.handle(previewType);
  yield* ipc.handle(previewPress);
  yield* ipc.handle(previewScroll);
  yield* ipc.handle(previewWaitFor);
  yield* ipc.handle(previewScreenshot);
  yield* ipc.handle(previewOpenDevTools);
  yield* ipc.handle(previewSetColorScheme);
  yield* ipc.handle(previewSetLifecycle);
  yield* ipc.handle(previewSetVisibility);
  yield* ipc.handle(previewSetDialogResponse);
  yield* ipc.handle(previewSetNavigationScope);
  yield* ipc.handle(previewMemory);
  yield* ipc.handle(previewPickElement);
  yield* ipc.handle(previewSetAnnotationMode);
  yield* ipc.handle(previewAwaitDrawing);
  yield* ipc.handle(previewCancelPick);
  yield* ipc.handle(previewRevealElement);
  yield* ipc.handle(previewSetViewport);
  yield* ipc.handle(previewSetNavigationPolicy);
  yield* ipc.handle(previewResolveAuthPrompt);
  yield* ipc.handle(previewResolvePermissionPrompt);
  yield* ipc.handle(previewImportCookies);
  yield* ipc.handle(previewStartChromeSignIn);
  yield* ipc.handle(previewFinishChromeSignIn);
  yield* ipc.handle(previewCancelChromeSignIn);
  yield* ipc.handle(previewClip);
  yield* ipc.handle(previewStartFlowRecording);
  yield* ipc.handle(previewStopFlowRecording);
  yield* ipc.handle(previewClearBrowsingData);
  yield* ipc.handle(previewClearCache);
  yield* ipc.handle(previewStorageUsage);
  yield* ipc.handle(previewClearCaches);
  yield* ipc.handle(previewClearAllBrowsingData);
  yield* ipc.handle(previewProfilePartition);
  yield* ipc.handle(systemIdleMs);
  yield* ipc.handle(previewListProfiles);
  yield* ipc.handle(previewForgetProfile);

  yield* ipc.handle(getServerExposureState);
  yield* ipc.handle(setServerExposureMode);
  yield* ipc.handle(setTailscaleServeEnabled);
  yield* ipc.handle(getAdvertisedEndpoints);
  yield* ipc.handle(getRetiredPhoneLinkNotice);
  yield* ipc.handle(dismissRetiredPhoneLinkNotice);

  yield* ipc.handle(pickFolder);
  yield* ipc.handle(confirm);
  yield* ipc.handle(captureScreenshot);
  yield* ipc.handle(setTheme);
  yield* ipc.handle(getPowerState);
  yield* ipc.handle(setBackdropActive);
  yield* ipc.handle(setWindowDragging);
  yield* ipc.handle(setTaskbarStatus);
  yield* ipc.handle(getBackgroundOptions);
  yield* ipc.handle(setBackgroundOptions);
  yield* ipc.handle(getLaunchScripts);
  yield* ipc.handle(saveLaunchScript);
  yield* ipc.handle(removeLaunchScript);
  yield* ipc.handle(getCliCommandStatus);
  yield* ipc.handle(installCliCommand);
  yield* ipc.handle(removeCliCommand);
  yield* ipc.handle(quitConfirmationShown);
  yield* ipc.handle(resolveQuitConfirmation);
  yield* ipc.handle(quitAfterMoves);
  yield* ipc.handle(cancelQuitAfterMoves);
  yield* ipc.handle(showQuitAfterMoves);
  yield* ipc.handle(setMenuActionsListening);
  yield* ipc.handle(showContextMenu);
  yield* ipc.handle(openExternal);
  yield* ipc.handle(openComputerPrivacySettings);
  yield* ipc.handle(relaunchApp);

  yield* ipc.handle(getUpdateState);
  yield* ipc.handle(setUpdateChannel);
  yield* ipc.handle(downloadUpdate);
  yield* ipc.handle(installUpdate);
  yield* ipc.handle(checkForUpdate);
}).pipe(Effect.withSpan("desktop.ipc.installHandlers"));
