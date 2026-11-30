import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";

import type { autoUpdater as ElectronAutoUpdater } from "electron-updater";

type AutoUpdater = typeof ElectronAutoUpdater;

/**
 * Finds `autoUpdater` on a loaded electron-updater module. The package is
 * CommonJS and defines `autoUpdater` with a getter that Node cannot detect as
 * a named export, so a dynamic import carries it only on the default export.
 * A loader that maps CommonJS exports to names carries it by name.
 */
export const autoUpdaterFrom = <Updater>(module: {
  readonly autoUpdater?: Updater;
  readonly default?: { readonly autoUpdater?: Updater };
}): Updater => {
  const autoUpdater = module.autoUpdater ?? module.default?.autoUpdater;
  if (autoUpdater === undefined) {
    throw new Error("electron-updater did not export autoUpdater.");
  }
  return autoUpdater;
};

let autoUpdaterPromise: Promise<AutoUpdater> | null = null;
const loadAutoUpdater: Effect.Effect<AutoUpdater> = Effect.promise(
  () => (autoUpdaterPromise ??= import("electron-updater").then(autoUpdaterFrom)),
);

export type ElectronUpdaterFeedUrl = Parameters<AutoUpdater["setFeedURL"]>[0];
export type ElectronUpdaterLogger = NonNullable<AutoUpdater["logger"]>;

export class ElectronUpdaterCheckForUpdatesError extends Data.TaggedError(
  "ElectronUpdaterCheckForUpdatesError",
)<{
  readonly cause: unknown;
}> {
  override get message() {
    return "Electron updater failed to check for updates.";
  }
}

export class ElectronUpdaterDownloadUpdateError extends Data.TaggedError(
  "ElectronUpdaterDownloadUpdateError",
)<{
  readonly cause: unknown;
}> {
  override get message() {
    return "Electron updater failed to download the update.";
  }
}

export class ElectronUpdaterQuitAndInstallError extends Data.TaggedError(
  "ElectronUpdaterQuitAndInstallError",
)<{
  readonly cause: unknown;
}> {
  override get message() {
    return "Electron updater failed to quit and install the update.";
  }
}

export type ElectronUpdaterError =
  | ElectronUpdaterCheckForUpdatesError
  | ElectronUpdaterDownloadUpdateError
  | ElectronUpdaterQuitAndInstallError;

export interface ElectronUpdaterShape {
  readonly setLogger: (logger: ElectronUpdaterLogger | null) => Effect.Effect<void>;
  readonly setFeedURL: (options: ElectronUpdaterFeedUrl) => Effect.Effect<void>;
  readonly setAutoDownload: (value: boolean) => Effect.Effect<void>;
  readonly setAutoInstallOnAppQuit: (value: boolean) => Effect.Effect<void>;
  readonly setChannel: (channel: string) => Effect.Effect<void>;
  readonly setAllowPrerelease: (value: boolean) => Effect.Effect<void>;
  readonly allowDowngrade: Effect.Effect<boolean>;
  readonly setAllowDowngrade: (value: boolean) => Effect.Effect<void>;
  readonly setDisableDifferentialDownload: (value: boolean) => Effect.Effect<void>;
  readonly checkForUpdates: Effect.Effect<void, ElectronUpdaterCheckForUpdatesError>;
  readonly downloadUpdate: Effect.Effect<void, ElectronUpdaterDownloadUpdateError>;
  readonly quitAndInstall: (options: {
    readonly isSilent: boolean;
    readonly isForceRunAfter: boolean;
  }) => Effect.Effect<void, ElectronUpdaterQuitAndInstallError>;
  readonly on: <Args extends ReadonlyArray<unknown>>(
    eventName: string,
    listener: (...args: Args) => void,
  ) => Effect.Effect<void, never, Scope.Scope>;
}

export class ElectronUpdater extends Context.Service<ElectronUpdater, ElectronUpdaterShape>()(
  "threadlines/desktop/electron/Updater",
) {}

export const layer = Layer.succeed(ElectronUpdater, {
  setLogger: (logger) =>
    Effect.flatMap(loadAutoUpdater, (autoUpdater) =>
      Effect.sync(() => {
        autoUpdater.logger = logger;
      }),
    ),
  setFeedURL: (options) =>
    Effect.flatMap(loadAutoUpdater, (autoUpdater) =>
      Effect.sync(() => {
        autoUpdater.setFeedURL(options);
      }),
    ),
  setAutoDownload: (value) =>
    Effect.flatMap(loadAutoUpdater, (autoUpdater) =>
      Effect.sync(() => {
        autoUpdater.autoDownload = value;
      }),
    ),
  setAutoInstallOnAppQuit: (value) =>
    Effect.flatMap(loadAutoUpdater, (autoUpdater) =>
      Effect.sync(() => {
        autoUpdater.autoInstallOnAppQuit = value;
      }),
    ),
  setChannel: (channel) =>
    Effect.flatMap(loadAutoUpdater, (autoUpdater) =>
      Effect.sync(() => {
        autoUpdater.channel = channel;
      }),
    ),
  setAllowPrerelease: (value) =>
    Effect.flatMap(loadAutoUpdater, (autoUpdater) =>
      Effect.sync(() => {
        autoUpdater.allowPrerelease = value;
      }),
    ),
  allowDowngrade: Effect.map(loadAutoUpdater, (autoUpdater) => autoUpdater.allowDowngrade),
  setAllowDowngrade: (value) =>
    Effect.flatMap(loadAutoUpdater, (autoUpdater) =>
      Effect.sync(() => {
        autoUpdater.allowDowngrade = value;
      }),
    ),
  setDisableDifferentialDownload: (value) =>
    Effect.flatMap(loadAutoUpdater, (autoUpdater) =>
      Effect.sync(() => {
        autoUpdater.disableDifferentialDownload = value;
      }),
    ),
  checkForUpdates: Effect.flatMap(loadAutoUpdater, (autoUpdater) =>
    Effect.tryPromise({
      try: () => autoUpdater.checkForUpdates(),
      catch: (cause) => new ElectronUpdaterCheckForUpdatesError({ cause }),
    }),
  ).pipe(Effect.asVoid),
  downloadUpdate: Effect.flatMap(loadAutoUpdater, (autoUpdater) =>
    Effect.tryPromise({
      try: () => autoUpdater.downloadUpdate(),
      catch: (cause) => new ElectronUpdaterDownloadUpdateError({ cause }),
    }),
  ).pipe(Effect.asVoid),
  quitAndInstall: ({ isSilent, isForceRunAfter }) =>
    Effect.flatMap(loadAutoUpdater, (autoUpdater) =>
      Effect.try({
        try: () => autoUpdater.quitAndInstall(isSilent, isForceRunAfter),
        catch: (cause) => new ElectronUpdaterQuitAndInstallError({ cause }),
      }),
    ),
  on: (eventName, listener) => {
    const untypedListener = listener as unknown as (...args: Array<unknown>) => void;
    return Effect.flatMap(loadAutoUpdater, (autoUpdater) => {
      const eventTarget = autoUpdater as unknown as {
        on: (eventName: string, listener: (...args: Array<unknown>) => void) => void;
        removeListener: (eventName: string, listener: (...args: Array<unknown>) => void) => void;
      };
      return Effect.acquireRelease(
        Effect.sync(() => {
          eventTarget.on(eventName, untypedListener);
        }),
        () =>
          Effect.sync(() => {
            eventTarget.removeListener(eventName, untypedListener);
          }),
      ).pipe(Effect.asVoid);
    });
  },
} satisfies ElectronUpdaterShape);
