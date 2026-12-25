import type {
  DesktopAppBranding,
  DesktopAppStageLabel,
  DesktopRuntimeArch,
  DesktopRuntimeInfo,
} from "@threadlines/contracts";
import {
  DESKTOP_DEVELOPMENT_APP_ID,
  DESKTOP_RELEASE_APP_ID,
} from "@threadlines/shared/desktopIdentity";
import { resolveGitReleaseVersion } from "@threadlines/shared/gitVersion";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import {
  type DesktopSettings,
  resolveDefaultDesktopSettings,
} from "../settings/DesktopAppSettings.ts";
import * as DesktopConfig from "./DesktopConfig.ts";
import { resolveDesktopUserDataLocation } from "./desktopUserData.ts";
import { isNightlyDesktopVersion } from "../updates/updateChannels.ts";

export interface MakeDesktopEnvironmentInput {
  readonly dirname: string;
  readonly homeDirectory: string;
  readonly platform: NodeJS.Platform;
  readonly processArch: string;
  readonly appVersion: string;
  readonly appPath: string;
  readonly isPackaged: boolean;
  readonly resourcesPath: string;
  readonly runningUnderArm64Translation: boolean;
  /** The account's own login shell (`os.userInfo().shell`), when known. */
  readonly accountLoginShell?: string | undefined;
  /** Resolved Electron `userData` directory set before `requestSingleInstanceLock`. */
  readonly userDataPath?: string | undefined;
  /** Dev-only version source (defaults to the checkout's release tag); injectable for tests. */
  readonly resolveDevAppVersion?: (rootDir: string) => string | undefined;
}

export interface DesktopEnvironmentShape {
  readonly path: Path.Path;
  readonly dirname: string;
  readonly platform: NodeJS.Platform;
  readonly processArch: string;
  readonly isPackaged: boolean;
  readonly isDevelopment: boolean;
  readonly appVersion: string;
  readonly appPath: string;
  readonly resourcesPath: string;
  readonly homeDirectory: string;
  /** Tried after SHELL when reading the login shell environment. */
  readonly accountLoginShell: string | undefined;
  readonly appDataDirectory: string;
  /** Electron's resolved `userData` directory (shared with single-instance handoff). */
  readonly userDataPath: string;
  readonly baseDir: string;
  readonly stateDir: string;
  readonly desktopSettingsPath: string;
  readonly clientSettingsPath: string;
  readonly launchScriptsPath: string;
  readonly savedEnvironmentRegistryPath: string;
  readonly relayPairingSessionPath: string;
  readonly serverSettingsPath: string;
  readonly logDir: string;
  readonly rootDir: string;
  readonly appRoot: string;
  readonly backendEntryPath: string;
  readonly backendCwd: string;
  readonly preloadPath: string;
  readonly startupStatusPreloadPath: string;
  readonly scriptWatcherPath: string;
  readonly appUpdateYmlPath: string;
  readonly devServerUrl: Option.Option<URL>;
  readonly devRemoteThreadlinesServerEntryPath: Option.Option<string>;
  readonly configuredBackendPort: Option.Option<number>;
  readonly commitHashOverride: Option.Option<string>;
  readonly otlpTracesUrl: Option.Option<string>;
  readonly otlpExportIntervalMs: number;
  readonly openDevToolsInDevelopment: boolean;
  readonly marketingCaptureMode: boolean;
  readonly branding: DesktopAppBranding;
  readonly displayName: string;
  readonly appUserModelId: string;
  readonly linuxDesktopEntryName: string;
  readonly linuxWmClass: string;
  readonly userDataDirName: string;
  readonly legacyUserDataDirName: string;
  readonly defaultDesktopSettings: DesktopSettings;
  readonly runtimeInfo: DesktopRuntimeInfo;
  readonly resolvePickFolderDefaultPath: (rawOptions: unknown) => Option.Option<string>;
  readonly resolveResourcePathCandidates: (fileName: string) => readonly string[];
  readonly developmentDockIconPath: string;
}

export class DesktopEnvironment extends Context.Service<
  DesktopEnvironment,
  DesktopEnvironmentShape
>()("threadlines/desktop/Environment") {}

const APP_BASE_NAME = "Threadlines";

function resolveDesktopAppStageLabel(input: {
  readonly isDevelopment: boolean;
  readonly appVersion: string;
}): DesktopAppStageLabel {
  if (input.isDevelopment) {
    return "Dev";
  }

  return isNightlyDesktopVersion(input.appVersion) ? "Nightly" : "Alpha";
}

function resolveDesktopAppBranding(input: {
  readonly isDevelopment: boolean;
  readonly appVersion: string;
}): DesktopAppBranding {
  const stageLabel = resolveDesktopAppStageLabel(input);
  return {
    baseName: APP_BASE_NAME,
    stageLabel,
    displayName: input.isDevelopment ? `${APP_BASE_NAME} (${stageLabel})` : APP_BASE_NAME,
    version: input.appVersion,
  };
}

function normalizeDesktopArch(arch: string): DesktopRuntimeArch {
  if (arch === "arm64") return "arm64";
  if (arch === "x64") return "x64";
  return "other";
}

function resolveDesktopRuntimeInfo(input: {
  readonly platform: NodeJS.Platform;
  readonly processArch: string;
  readonly runningUnderArm64Translation: boolean;
}): DesktopRuntimeInfo {
  const appArch = normalizeDesktopArch(input.processArch);

  if (input.platform !== "darwin") {
    return {
      hostArch: appArch,
      appArch,
      runningUnderArm64Translation: false,
    };
  }

  const hostArch = appArch === "arm64" || input.runningUnderArm64Translation ? "arm64" : appArch;

  return {
    hostArch,
    appArch,
    runningUnderArm64Translation: input.runningUnderArm64Translation,
  };
}

const DEFAULT_BASE_DIR_NAME = ".threadlines";

/** The server bundle the app runs, from the app's root. */
export const BACKEND_ENTRY_RELATIVE_PATH = "apps/server/dist/bin.mjs";

/**
 * Whether Threadlines keeps its data in the default `~/.threadlines`. Only that
 * folder is the desktop's to repair: earlier versions copied legacy data into
 * it, while a THREADLINES_HOME someone chose may be another app's live folder.
 */
export function usesDefaultBaseDir(
  environment: Pick<DesktopEnvironmentShape, "baseDir" | "homeDirectory" | "path">,
): boolean {
  const { path } = environment;
  return (
    path.resolve(environment.baseDir) ===
    path.resolve(path.join(environment.homeDirectory, DEFAULT_BASE_DIR_NAME))
  );
}

const makeDesktopEnvironment = Effect.fn("desktop.environment.make")(function* (
  input: MakeDesktopEnvironmentInput,
): Effect.fn.Return<DesktopEnvironmentShape, Config.ConfigError, Path.Path> {
  const path = yield* Path.Path;
  const config = yield* DesktopConfig.DesktopConfig;
  const homeDirectory = input.homeDirectory;
  const devServerUrl = config.devServerUrl;
  const isDevelopment = Option.isSome(devServerUrl);
  // Same rules main.ts applies synchronously before ready; see desktopUserData.ts.
  const userDataLocation = resolveDesktopUserDataLocation({
    platform: input.platform,
    homeDirectory,
    path,
    config: {
      isDevelopment,
      windowsAppDataDirectory: Option.getOrUndefined(config.appDataDirectory),
      xdgConfigHome: Option.getOrUndefined(config.xdgConfigHome),
      appDataDirectoryOverride: Option.getOrUndefined(config.desktopAppDataDirectory),
      userDataDirNameOverride: Option.getOrUndefined(config.desktopUserDataDirName),
    },
  });
  const baseDir = Option.getOrElse(config.threadlinesHome, () =>
    path.join(homeDirectory, DEFAULT_BASE_DIR_NAME),
  );
  const rootDir = path.resolve(input.dirname, "../../..");
  const appRoot = input.isPackaged ? input.appPath : rootDir;
  // Unpackaged dev runs report the Electron binary's own version through
  // app.getVersion(); use the checked-out release version instead so the
  // branding, the spawned backend, and the web dev bundle all agree.
  const resolveDevAppVersion =
    input.resolveDevAppVersion ?? ((cwd: string) => resolveGitReleaseVersion({ cwd }));
  const appVersion = isDevelopment
    ? (resolveDevAppVersion(rootDir) ?? input.appVersion)
    : input.appVersion;
  const branding = resolveDesktopAppBranding({
    isDevelopment,
    appVersion,
  });
  const displayName = branding.displayName;
  const stateDir = path.join(baseDir, isDevelopment ? "dev" : "userdata");
  const resourcesPath = input.resourcesPath;

  return DesktopEnvironment.of({
    path,
    dirname: input.dirname,
    platform: input.platform,
    processArch: input.processArch,
    isPackaged: input.isPackaged,
    isDevelopment,
    appVersion,
    appPath: input.appPath,
    resourcesPath,
    homeDirectory,
    accountLoginShell: input.accountLoginShell?.trim() || undefined,
    appDataDirectory: userDataLocation.appDataDirectory,
    userDataPath:
      input.userDataPath ??
      path.join(userDataLocation.appDataDirectory, userDataLocation.userDataDirName),
    baseDir,
    stateDir,
    desktopSettingsPath: path.join(stateDir, "desktop-settings.json"),
    clientSettingsPath: path.join(stateDir, "client-settings.json"),
    launchScriptsPath: path.join(stateDir, "launch-scripts.json"),
    savedEnvironmentRegistryPath: path.join(stateDir, "saved-environments.json"),
    relayPairingSessionPath: path.join(stateDir, "relay-pairing-session.json"),
    serverSettingsPath: path.join(stateDir, "settings.json"),
    logDir: path.join(stateDir, "logs"),
    rootDir,
    appRoot,
    backendEntryPath: path.join(appRoot, BACKEND_ENTRY_RELATIVE_PATH),
    backendCwd: input.isPackaged
      ? homeDirectory
      : Option.match(config.desktopBackendCwd, {
          onNone: () => appRoot,
          onSome: path.resolve,
        }),
    preloadPath: path.join(input.dirname, "preload.cjs"),
    startupStatusPreloadPath: path.join(input.dirname, "startupStatusPreload.cjs"),
    scriptWatcherPath: path.join(input.dirname, "scriptWatcher.cjs"),
    appUpdateYmlPath: input.isPackaged
      ? path.join(resourcesPath, "app-update.yml")
      : path.join(input.appPath, "dev-app-update.yml"),
    devServerUrl,
    devRemoteThreadlinesServerEntryPath: config.devRemoteThreadlinesServerEntryPath,
    configuredBackendPort: config.configuredBackendPort,
    commitHashOverride: config.commitHashOverride,
    otlpTracesUrl: config.otlpTracesUrl,
    otlpExportIntervalMs: config.otlpExportIntervalMs,
    openDevToolsInDevelopment: config.openDevToolsInDevelopment,
    marketingCaptureMode: config.marketingCaptureMode,
    branding,
    displayName,
    appUserModelId: isDevelopment ? DESKTOP_DEVELOPMENT_APP_ID : DESKTOP_RELEASE_APP_ID,
    linuxDesktopEntryName: isDevelopment ? "threadlines-dev.desktop" : "threadlines.desktop",
    linuxWmClass: isDevelopment ? "threadlines-dev" : "threadlines",
    userDataDirName: userDataLocation.userDataDirName,
    legacyUserDataDirName: userDataLocation.legacyUserDataDirName,
    defaultDesktopSettings: resolveDefaultDesktopSettings(appVersion),
    runtimeInfo: resolveDesktopRuntimeInfo({
      platform: input.platform,
      processArch: input.processArch,
      runningUnderArm64Translation: input.runningUnderArm64Translation,
    }),
    resolvePickFolderDefaultPath: (rawOptions) => {
      if (typeof rawOptions !== "object" || rawOptions === null) {
        return Option.none();
      }

      const { initialPath } = rawOptions as { initialPath?: unknown };
      if (typeof initialPath !== "string") {
        return Option.none();
      }

      const trimmedPath = initialPath.trim();
      if (trimmedPath.length === 0) {
        return Option.none();
      }

      if (trimmedPath === "~") {
        return Option.some(homeDirectory);
      }

      if (trimmedPath.startsWith("~/") || trimmedPath.startsWith("~\\")) {
        return Option.some(path.join(homeDirectory, trimmedPath.slice(2)));
      }

      return Option.some(path.resolve(trimmedPath));
    },
    resolveResourcePathCandidates: (fileName) => [
      path.join(input.dirname, "../resources", fileName),
      path.join(input.dirname, "../prod-resources", fileName),
      path.join(resourcesPath, "resources", fileName),
      path.join(resourcesPath, fileName),
    ],
    developmentDockIconPath: path.join(rootDir, "apps", "desktop", "resources", "icon.png"),
  });
});

export const layer = (input: MakeDesktopEnvironmentInput) =>
  Layer.effect(DesktopEnvironment, makeDesktopEnvironment(input));
