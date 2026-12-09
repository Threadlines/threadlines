import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as Electron from "electron";

const SAFE_EXTERNAL_PROTOCOLS = new Set(["http:", "https:"]);
const WINDOWS_SCREEN_CLIP_URI = "ms-screenclip:";
const MACOS_PRIVACY_SETTINGS_URL_PATTERN =
  /^x-apple\.systempreferences:com\.apple\.preference\.security\?Privacy_[A-Za-z]+$/;

/**
 * Only a pane under System Settings › Privacy & Security, never any other
 * x-apple URL: openExternal's http(s) allowlist stays as it is.
 */
export function parseMacosPrivacySettingsUrl(rawUrl: unknown): Option.Option<string> {
  return typeof rawUrl === "string" && MACOS_PRIVACY_SETTINGS_URL_PATTERN.test(rawUrl)
    ? Option.some(rawUrl)
    : Option.none();
}

export function parseSafeExternalUrl(rawUrl: unknown): Option.Option<string> {
  if (typeof rawUrl !== "string") {
    return Option.none();
  }

  try {
    const url = new URL(rawUrl);
    return SAFE_EXTERNAL_PROTOCOLS.has(url.protocol) ? Option.some(url.href) : Option.none();
  } catch {
    return Option.none();
  }
}

export interface ElectronShellShape {
  readonly openExternal: (rawUrl: unknown) => Effect.Effect<boolean>;
  readonly openPath: (fileSystemPath: string) => Effect.Effect<boolean>;
  readonly openScreenClip: () => Effect.Effect<boolean>;
  /** Opens a macOS System Settings privacy pane; any other URL is refused. */
  readonly openMacosPrivacySettings: (url: string) => Effect.Effect<boolean>;
  readonly copyText: (text: string) => Effect.Effect<void>;
}

export class ElectronShell extends Context.Service<ElectronShell, ElectronShellShape>()(
  "threadlines/desktop/electron/Shell",
) {}

const make = ElectronShell.of({
  openExternal: (rawUrl) =>
    Option.match(parseSafeExternalUrl(rawUrl), {
      onNone: () => Effect.succeed(false),
      onSome: (externalUrl) =>
        Effect.promise(() =>
          Electron.shell.openExternal(externalUrl).then(
            () => true,
            () => false,
          ),
        ),
    }),
  // Electron resolves openPath with an error string on failure, "" on success.
  openPath: (fileSystemPath) =>
    Effect.promise(() =>
      Electron.shell.openPath(fileSystemPath).then(
        (openError) => openError === "",
        () => false,
      ),
    ),
  openScreenClip: () =>
    Effect.promise(() =>
      Electron.shell.openExternal(WINDOWS_SCREEN_CLIP_URI).then(
        () => true,
        () => false,
      ),
    ),
  openMacosPrivacySettings: (url) =>
    Option.match(parseMacosPrivacySettingsUrl(url), {
      onNone: () => Effect.succeed(false),
      onSome: (settingsUrl) =>
        Effect.promise(() =>
          Electron.shell.openExternal(settingsUrl).then(
            () => true,
            () => false,
          ),
        ),
    }),
  copyText: (text) => Effect.promise(() => Electron.clipboard.writeText(text)),
});

export const layer = Layer.succeed(ElectronShell, make);
