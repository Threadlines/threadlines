/**
 * DesktopStartupStatusWindow - quiet, live-updating status window shown only
 * when initial startup takes longer than a brief grace period.
 *
 * Uses an ephemeral non-persistent partition (`threadlines-startup-status`) so
 * `ElectronWindow.isAppWindow` excludes it from main-window lookup, menu
 * dispatch, and appearance broadcast. Programmatic close (`close`) destroys the
 * window without quitting the app; user close (window X or the Quit button)
 * quits the app cleanly.
 */

import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";

import type * as Electron from "electron";

import * as DesktopAssets from "../app/DesktopAssets.ts";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopObservability from "../app/DesktopObservability.ts";
import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronTheme from "../electron/ElectronTheme.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import * as IpcChannels from "../ipc/channels.ts";
import * as DesktopThemeAppearance from "./DesktopThemeAppearance.ts";
import {
  STARTUP_STATUS_WINDOW_HEIGHT,
  STARTUP_STATUS_WINDOW_WIDTH,
  deriveStartupStatusPayload,
  renderStartupStatusHtml,
  type StartupStatusTheme,
  type StartupStatusViewState,
} from "./startupStatusHtml.ts";

export type { StartupStatusMode, StartupStatusViewState } from "./startupStatusHtml.ts";

export type StartupStatusUpdate = Omit<StartupStatusViewState, "displayName">;

export interface DesktopStartupStatusWindowShape {
  /** Shows the status window (or updates it live if already open). Never fails. */
  readonly show: (state: StartupStatusUpdate) => Effect.Effect<void>;
  /** Updates the status window only if it is already open, while recording state for early focus. */
  readonly updateIfOpen: (state: StartupStatusUpdate) => Effect.Effect<void>;
  /** Raises the status window only if it is already open (never creates one on ordinary activate). */
  readonly focusIfOpen: Effect.Effect<void>;
  /** Reveals or opens the status window with the latest known startup state (explicit second launch). */
  readonly revealForActivation: Effect.Effect<void>;
  /** Programmatically closes the status window without quitting the app. */
  readonly close: Effect.Effect<void>;
  /** Updates light/dark theme colors if the status window is currently open. */
  readonly syncAppearance: Effect.Effect<void>;
  /** Whether the status window is currently open. */
  readonly isOpen: Effect.Effect<boolean>;
}

export class DesktopStartupStatusWindow extends Context.Service<
  DesktopStartupStatusWindow,
  DesktopStartupStatusWindowShape
>()("threadlines/desktop/StartupStatusWindow") {}

const STARTUP_STATUS_PARTITION = "threadlines-startup-status";

const { logWarning: logStatusWindowWarning } = DesktopObservability.makeComponentLogger(
  "desktop-startup-status-window",
);

function getIconOption(
  iconPaths: DesktopAssets.DesktopIconPaths,
): { icon: string } | Record<string, never> {
  if (process.platform === "darwin") return {};
  const ext = process.platform === "win32" ? "ico" : "png";
  return Option.match(iconPaths[ext], {
    onNone: () => ({}),
    onSome: (icon) => ({ icon }),
  });
}

const make = Effect.gen(function* () {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const assets = yield* DesktopAssets.DesktopAssets;
  const electronApp = yield* ElectronApp.ElectronApp;
  const electronTheme = yield* ElectronTheme.ElectronTheme;
  const electronWindow = yield* ElectronWindow.ElectronWindow;
  const themeAppearance = yield* DesktopThemeAppearance.DesktopThemeAppearance;
  const context = yield* Effect.context<ElectronApp.ElectronApp | ElectronWindow.ElectronWindow>();
  const runPromise = Effect.runPromiseWith(context);

  const defaultState: StartupStatusViewState = {
    displayName: environment.displayName,
    mode: "starting",
  };
  const activeWindowRef = yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none());
  const latestStateRef = yield* Ref.make<StartupStatusViewState>(defaultState);
  let closingProgrammatically = false;
  let contentLoaded = false;

  const currentTheme: Effect.Effect<StartupStatusTheme> = Effect.gen(function* () {
    const dark = yield* electronTheme.shouldUseDarkColors;
    const custom = yield* themeAppearance.colors;
    return {
      dark,
      ...(custom !== null ? { background: custom.windowBackground } : {}),
    };
  });

  const pushStateToWindow = (
    window: Electron.BrowserWindow,
    viewState: StartupStatusViewState,
    theme: StartupStatusTheme,
  ) =>
    Effect.sync(() => {
      if (window.isDestroyed()) return;
      const payload = deriveStartupStatusPayload(viewState, theme);
      const bg = theme.background ?? (theme.dark ? "#1b1c1f" : "#fafafa");
      window.setBackgroundColor(bg);
      if (contentLoaded) {
        window.webContents.send(IpcChannels.STARTUP_STATUS_STATE_CHANNEL, payload);
      }
    });

  const createAndShow = (initialState: StartupStatusViewState) =>
    Effect.gen(function* () {
      const iconPaths = yield* assets.iconPaths;
      const theme = yield* currentTheme;
      const bg = theme.background ?? (theme.dark ? "#1b1c1f" : "#fafafa");

      closingProgrammatically = false;
      contentLoaded = false;

      const window = yield* electronWindow.create({
        width: STARTUP_STATUS_WINDOW_WIDTH,
        height: STARTUP_STATUS_WINDOW_HEIGHT,
        resizable: false,
        minimizable: true,
        maximizable: false,
        fullscreenable: false,
        frame: false,
        show: false,
        center: true,
        autoHideMenuBar: true,
        backgroundColor: bg,
        title: environment.displayName,
        ...getIconOption(iconPaths),
        webPreferences: {
          preload: environment.startupStatusPreloadPath,
          partition: STARTUP_STATUS_PARTITION,
          contextIsolation: true,
          nodeIntegration: false,
          sandbox: true,
          spellcheck: false,
        },
      });

      yield* Ref.set(activeWindowRef, Option.some(window));

      const revealOnce = (() => {
        let revealed = false;
        return () => {
          if (revealed || window.isDestroyed()) return;
          revealed = true;
          void runPromise(electronWindow.reveal(window));
        };
      })();

      window.once("ready-to-show", revealOnce);
      window.webContents.once("did-finish-load", () => {
        contentLoaded = true;
        if (window.isDestroyed()) return;
        const latest = Ref.getUnsafe(latestStateRef);
        const latestPayload = deriveStartupStatusPayload(latest, theme);
        window.webContents.send(IpcChannels.STARTUP_STATUS_STATE_CHANNEL, latestPayload);
        if (process.platform === "linux") {
          revealOnce();
        }
      });

      // Prevent navigation or popups from the status document.
      window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
      window.webContents.on("will-navigate", (event) => {
        event.preventDefault();
      });

      window.webContents.ipc.on(IpcChannels.STARTUP_STATUS_QUIT_CHANNEL, () => {
        void runPromise(electronApp.quit);
      });

      window.on("close", () => {
        if (closingProgrammatically) return;
        void runPromise(electronApp.quit);
      });

      window.on("closed", () => {
        contentLoaded = false;
        void runPromise(
          Ref.update(activeWindowRef, (current) =>
            Option.isSome(current) && current.value === window ? Option.none() : current,
          ),
        );
      });

      const html = renderStartupStatusHtml(initialState, theme);
      const dataUrl = `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
      yield* Effect.sync(() => {
        void window.loadURL(dataUrl);
      });
    }).pipe(
      Effect.catchCause((cause) =>
        logStatusWindowWarning("failed to open startup status window", {
          cause: String(cause),
        }),
      ),
    );

  const withDisplayName = (update: StartupStatusUpdate): StartupStatusViewState => ({
    displayName: environment.displayName,
    ...update,
  });

  const show: DesktopStartupStatusWindowShape["show"] = (update) =>
    Effect.gen(function* () {
      const viewState = withDisplayName(update);
      yield* Ref.set(latestStateRef, viewState);
      const existing = yield* Ref.get(activeWindowRef);
      if (Option.isSome(existing) && !existing.value.isDestroyed()) {
        const theme = yield* currentTheme;
        yield* pushStateToWindow(existing.value, viewState, theme);
        return;
      }
      yield* createAndShow(viewState);
    });

  const updateIfOpen: DesktopStartupStatusWindowShape["updateIfOpen"] = (update) =>
    Effect.gen(function* () {
      const viewState = withDisplayName(update);
      yield* Ref.set(latestStateRef, viewState);
      const existing = yield* Ref.get(activeWindowRef);
      if (Option.isNone(existing) || existing.value.isDestroyed()) return;
      const theme = yield* currentTheme;
      yield* pushStateToWindow(existing.value, viewState, theme);
    });

  const focusIfOpen: DesktopStartupStatusWindowShape["focusIfOpen"] = Effect.gen(function* () {
    const existing = yield* Ref.get(activeWindowRef);
    if (Option.isSome(existing) && !existing.value.isDestroyed()) {
      yield* electronWindow.reveal(existing.value);
    }
  });

  const revealForActivation: DesktopStartupStatusWindowShape["revealForActivation"] = Effect.gen(
    function* () {
      const existing = yield* Ref.get(activeWindowRef);
      if (Option.isSome(existing) && !existing.value.isDestroyed()) {
        yield* electronWindow.reveal(existing.value);
        return;
      }
      const latest = yield* Ref.get(latestStateRef);
      yield* createAndShow(latest);
    },
  );

  const close: DesktopStartupStatusWindowShape["close"] = Effect.gen(function* () {
    const existing = yield* Ref.getAndSet(activeWindowRef, Option.none());
    if (Option.isNone(existing)) return;
    yield* Effect.sync(() => {
      if (existing.value.isDestroyed()) return;
      closingProgrammatically = true;
      existing.value.destroy();
    });
  });

  const syncAppearance: DesktopStartupStatusWindowShape["syncAppearance"] = Effect.gen(
    function* () {
      const existing = yield* Ref.get(activeWindowRef);
      if (Option.isNone(existing) || existing.value.isDestroyed()) return;
      const latest = yield* Ref.get(latestStateRef);
      const theme = yield* currentTheme;
      yield* pushStateToWindow(existing.value, latest, theme);
    },
  );

  const isOpen: DesktopStartupStatusWindowShape["isOpen"] = Ref.get(activeWindowRef).pipe(
    Effect.map((existing) => Option.isSome(existing) && !existing.value.isDestroyed()),
  );

  return DesktopStartupStatusWindow.of({
    show,
    updateIfOpen,
    focusIfOpen,
    revealForActivation,
    close,
    syncAppearance,
    isOpen,
  });
});

export const layer = Layer.effect(DesktopStartupStatusWindow, make);

export const layerNoop = Layer.succeed(DesktopStartupStatusWindow, {
  show: () => Effect.void,
  updateIfOpen: () => Effect.void,
  focusIfOpen: Effect.void,
  revealForActivation: Effect.void,
  close: Effect.void,
  syncAppearance: Effect.void,
  isOpen: Effect.succeed(false),
});
