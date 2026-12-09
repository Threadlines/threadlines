import {
  type DesktopComputerPrivacyPane,
  DesktopComputerPrivacyPaneSchema,
} from "@threadlines/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as DesktopEnvironment from "../../app/DesktopEnvironment.ts";
import * as DesktopLifecycle from "../../app/DesktopLifecycle.ts";
import * as ElectronShell from "../../electron/ElectronShell.ts";
import * as IpcChannels from "../channels.ts";
import { makeIpcMethod } from "../DesktopIpc.ts";

/** The only panes the page can open; it names a pane, never a URL. */
export const MACOS_COMPUTER_PRIVACY_SETTINGS_URLS: Readonly<
  Record<DesktopComputerPrivacyPane, string>
> = {
  accessibility: "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility",
  screen_recording: "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture",
  files_and_folders:
    "x-apple.systempreferences:com.apple.preference.security?Privacy_FilesAndFolders",
};

export const COMPUTER_USE_PERMISSIONS_RELAUNCH_REASON = "computer-use-permissions";

/** Settings › Computer & Chrome: opens one macOS privacy pane. Does nothing elsewhere. */
export const openComputerPrivacySettings = makeIpcMethod({
  channel: IpcChannels.OPEN_COMPUTER_PRIVACY_SETTINGS_CHANNEL,
  payload: DesktopComputerPrivacyPaneSchema,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.computerUse.openComputerPrivacySettings")(function* (pane) {
    const environment = yield* DesktopEnvironment.DesktopEnvironment;
    if (environment.platform !== "darwin") return;
    const shell = yield* ElectronShell.ElectronShell;
    yield* shell.openMacosPrivacySettings(MACOS_COMPUTER_PRIVACY_SETTINGS_URLS[pane]);
  }),
});

/** Screen Recording takes effect only after the app restarts. */
export const relaunchApp = makeIpcMethod({
  channel: IpcChannels.RELAUNCH_APP_CHANNEL,
  payload: Schema.Void,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.computerUse.relaunchApp")(function* () {
    const lifecycle = yield* DesktopLifecycle.DesktopLifecycle;
    yield* lifecycle.relaunch(COMPUTER_USE_PERMISSIONS_RELAUNCH_REASON);
  }),
});
