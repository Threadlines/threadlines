import type {
  DesktopMenuActionPayload,
  DesktopPreviewCertificateTrusted,
  DesktopPreviewOpenTab,
  DesktopPreviewPopup,
  DesktopPreviewSiteAllowed,
  DesktopThemeColors,
} from "@threadlines/contracts";
import { PREVIEW_PROFILE_SCOPE_PREFERENCE } from "@threadlines/shared/preview";
import { fromJsonStringPretty } from "@threadlines/shared/schemaJson";
import { randomUUIDv4 } from "@threadlines/shared/uuid";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as Electron from "electron";

import * as DesktopAssets from "../app/DesktopAssets.ts";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import { writeFileStringAtomically } from "../app/desktopAtomicWrite.ts";
import * as DesktopObservability from "../app/DesktopObservability.ts";
import * as DesktopState from "../app/DesktopState.ts";
import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronDialog from "../electron/ElectronDialog.ts";
import * as ElectronMenu from "../electron/ElectronMenu.ts";
import * as ElectronGlobalShortcut from "../electron/ElectronGlobalShortcut.ts";
import * as ElectronShell from "../electron/ElectronShell.ts";
import * as ElectronSpelling from "../electron/ElectronSpelling.ts";
import * as ElectronTheme from "../electron/ElectronTheme.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import * as IpcChannels from "../ipc/channels.ts";
import * as DesktopThemeAppearance from "./DesktopThemeAppearance.ts";
import { bindMainWindowRecovery } from "./mainWindowRecovery.ts";
import { windowAppearanceColors } from "./DesktopThemeAppearance.ts";
import * as DesktopStartupStatusWindow from "./DesktopStartupStatusWindow.ts";
import * as DesktopServerExposure from "../backend/DesktopServerExposure.ts";
import * as PreviewSession from "../preview/PreviewSession.ts";
import { isPreviewPartition } from "../preview/previewPartitions.ts";
import * as PreviewAutomation from "../preview/PreviewAutomation.ts";
import * as PreviewPopups from "../preview/PreviewPopups.ts";
import * as PreviewScopes from "../preview/PreviewScopes.ts";
import {
  isSignInPopupRequest,
  MAX_SIGN_IN_POPUPS,
  setUpSignInPopup,
  signInPopupWindowOptions,
  siteOf,
  type SignInPopupAnswer,
  type SignInPopupWindowOptions,
} from "../preview/signInPopups.ts";
import { browserIdentity, presentIdentityInWindow } from "../preview/previewIdentity.ts";
import { passkeyTroubleOf, watchPopupPasskeys } from "../preview/previewPasskeyWatch.ts";
import { makeWindowOpenBudget } from "../preview/windowOpenBudget.ts";

/**
 * The app's title row (`--app-titlebar-height` in the web app's index.css):
 * Windows and Linux draw their window controls this tall, in that row.
 */
const TITLEBAR_HEIGHT = 38;
const TITLEBAR_COLOR = "#01000000"; // #00000000 does not work correctly on Linux
/**
 * The first window, on a machine that has never opened one.
 *
 * A fraction of the screen rather than a fixed size, because 1100x780 was set
 * when this was a chat with a sidebar, and it now opens onto four columns --
 * sidebar, chat, browser, source control. At that size they arrive already
 * fighting for width, and the first thing anyone does is drag the window
 * bigger. Better to open at the size people end up at.
 *
 * Capped so a 6K display does not get a window the size of a wall, and floored
 * by the minimums so a small laptop still gets something usable.
 */
const DEFAULT_MAIN_WINDOW_SCREEN_FRACTION = 0.9;
const MAX_DEFAULT_MAIN_WINDOW_WIDTH = 2200;
const MAX_DEFAULT_MAIN_WINDOW_HEIGHT = 1400;
// Narrow enough for half of a 1280px screen or a third of a 1440px one. The
// app keeps its desktop layout at any width: the list floats over the page,
// and the title row folds its name away and gives a thread's header a row of
// its own when it runs out of room.
const MIN_MAIN_WINDOW_WIDTH = 480;
const MIN_MAIN_WINDOW_HEIGHT = 620;
const MAX_RESTORED_MAIN_WINDOW_DIMENSION = 10_000;
const MAIN_WINDOW_STATE_FILE_NAME = "window-state.json";
export const MARKETING_CAPTURE_CONTENT_SIZE = {
  width: 1600,
  height: 934,
} as const;
const PRINT_SCREEN_ACCELERATOR = "PrintScreen";
const PRINT_SCREEN_KEYS = new Set(["print", "printscreen"]);
export const OPEN_SCREEN_CLIP_MENU_ACTION = "open-screen-clip";
/** Renderer actions the Go menu and the tray send; the app shell navigates on them. */
export const OPEN_FLEET_MENU_ACTION = "open-fleet";
export const OPEN_SCHEDULED_MENU_ACTION = "open-scheduled";
export const OPEN_TERMINALS_MENU_ACTION = "open-terminals";
export const OPEN_GENERAL_CHATS_MENU_ACTION = "open-general-chats";
export const OPEN_USAGE_MENU_ACTION = "open-usage";
/** Opens one thread: the tray's thread rows and links to a thread send it. */
export const OPEN_THREAD_MENU_ACTION = "open-thread";
/** Help › What's New: the release notes for the version you have. */
export const OPEN_WHATS_NEW_MENU_ACTION = "open-whats-new";
/** Help › Report a Problem: the app's own report form (web ReportProblemDialog.tsx). */
export const OPEN_REPORT_PROBLEM_MENU_ACTION = "open-report-problem";
export const TOGGLE_SIDEBAR_MENU_ACTION = "toggle-sidebar";
export const NAVIGATE_BACK_MENU_ACTION = "navigate-back";
export const NAVIGATE_FORWARD_MENU_ACTION = "navigate-forward";
/** View › Reset Theme: the app chooses the built-in System theme (theme/ThemeBackdropLayer.tsx). */
export const RESET_THEME_MENU_ACTION = "reset-theme";

type WindowTitleBarOptions = Pick<
  Electron.BrowserWindowConstructorOptions,
  "titleBarOverlay" | "titleBarStyle" | "trafficLightPosition"
>;

type DesktopWindowRuntimeServices =
  | DesktopEnvironment.DesktopEnvironment
  | DesktopAssets.DesktopAssets
  | DesktopServerExposure.DesktopServerExposure
  | DesktopState.DesktopState
  | ElectronApp.ElectronApp
  | FileSystem.FileSystem
  | ElectronMenu.ElectronMenu
  | ElectronGlobalShortcut.ElectronGlobalShortcut
  | ElectronShell.ElectronShell
  | ElectronSpelling.ElectronSpelling
  | ElectronTheme.ElectronTheme
  | ElectronWindow.ElectronWindow
  | DesktopStartupStatusWindow.DesktopStartupStatusWindow
  | Path.Path
  | PreviewSession.PreviewSession;

export class DesktopWindowDevServerUrlMissingError extends Data.TaggedError(
  "DesktopWindowDevServerUrlMissingError",
)<{}> {
  override get message() {
    return "VITE_DEV_SERVER_URL is required in desktop development.";
  }
}

export class DesktopWindowQuitConfirmationError extends Data.TaggedError(
  "DesktopWindowQuitConfirmationError",
)<{
  readonly cause: unknown;
  /**
   * Whether a window was open to ask. Without one, the running count is what
   * the last window reported before it closed, possibly long ago.
   */
  readonly windowOpen: boolean;
}> {
  override get message() {
    return "Failed to open the quit confirmation dialog.";
  }
}

/**
 * How long the page gets to take the quit question before the app asks with a
 * native dialog instead. A loaded page answers in milliseconds; one still
 * loading, signed out or hung never does, and a quit must not wait on it.
 */
export const QUIT_CONFIRMATION_SHOWN_TIMEOUT = Duration.millis(1500);

/**
 * How long a quit that waits on moves waits for a page to come back after
 * the one showing them went away (a reload, a crash): a page needs seconds
 * to load and sign in. None by then, the native quit question asks.
 */
export const QUIT_AFTER_MOVES_PAGE_RETURN_TIMEOUT = Duration.seconds(30);

/**
 * How many menu actions wait for a page that isn't listening yet, newest kept.
 * Enough for a burst of clicks during a slow start, never a backlog.
 */
const HELD_MENU_ACTION_LIMIT = 8;

/**
 * How long a held menu action stays worth doing. A cold start that opens the
 * window late still opens the thread its link named; a click from minutes ago
 * does not fire out of nowhere once the page finally listens.
 */
export const HELD_MENU_ACTION_TTL = Duration.minutes(2);

/** Chromium's net::ERR_ABORTED: the navigation stopped and the page stayed. */
const NAVIGATION_ABORTED_ERROR_CODE = -3;

interface HeldMenuAction {
  readonly action: string;
  readonly payload: DesktopMenuActionPayload | undefined;
  readonly heldAtMillis: number;
}

/** One sending of the quit question to the page. */
interface QuitConfirmationDelivery {
  readonly requestId: string;
  readonly shown: Deferred.Deferred<void>;
  readonly askedAgain: Deferred.Deferred<void>;
  readonly answer: Deferred.Deferred<boolean>;
}

export type DesktopWindowError =
  | DesktopWindowDevServerUrlMissingError
  | DesktopWindowQuitConfirmationError
  | ElectronWindow.ElectronWindowCreateError;

/** This computer's work quitting would stop, as the page last reported it. */
export interface DesktopQuitConfirmationWork {
  readonly runningThreadCount: number;
  readonly busyTerminalCount: number;
  /** Active scheduled tasks, which don't run while the app is closed. */
  readonly activeScheduledTaskCount: number;
}

export interface DesktopWindowShape {
  readonly createMain: Effect.Effect<Electron.BrowserWindow, DesktopWindowError>;
  readonly ensureMain: Effect.Effect<Electron.BrowserWindow, DesktopWindowError>;
  readonly revealOrCreateMain: Effect.Effect<Electron.BrowserWindow, DesktopWindowError>;
  readonly activate: Effect.Effect<void, DesktopWindowError>;
  /** Handles an explicit second launch: reveals main window or opens the startup status window. */
  readonly handleSecondInstance: Effect.Effect<void, DesktopWindowError>;
  readonly createMainIfBackendReady: Effect.Effect<void, DesktopWindowError>;
  /**
   * Opens the main window for a backend that has answered. Waits, when needed,
   * for allowMainWindowOpen: the backend can be ready before startup is.
   */
  readonly handleBackendReady: Effect.Effect<void, DesktopWindowError>;
  /** Startup calls this once menus, the file protocol and IPC handlers exist. */
  readonly allowMainWindowOpen: Effect.Effect<void>;
  readonly allowMainWindowClose: Effect.Effect<void>;
  /**
   * Asks the open window whether to quit. Fails, so the caller can ask
   * natively, when no window is open or the page does not take the question
   * within {@link QUIT_CONFIRMATION_SHOWN_TIMEOUT}.
   */
  readonly requestQuitConfirmation: (
    work: DesktopQuitConfirmationWork,
  ) => Effect.Effect<boolean, DesktopWindowQuitConfirmationError>;
  /** The page has the question it was sent. */
  readonly quitConfirmationShown: (requestId: string) => Effect.Effect<void>;
  readonly resolveQuitConfirmation: (confirmed: boolean) => Effect.Effect<void>;
  /**
   * Quit was asked for again while the window holds the question: bring it
   * back to the front and ask again, which falls back to a native dialog if
   * the page lost it (a reload, a crash). False when nothing is pending.
   */
  readonly repeatQuitConfirmation: Effect.Effect<boolean>;
  /**
   * "Move them to <computer> and quit": the
   * page queued batch `batchId` and will answer the pending quit question
   * itself once every move is final. Until then hiding or closing the window
   * doesn't answer it with no: the window hides and the page keeps running.
   * The wait ends with that question's answer (either way), with
   * {@link cancelQuitAfterMoves}, or when the page goes away. With no quit
   * question pending it does nothing.
   */
  readonly startQuitAfterMoves: (batchId: string) => Effect.Effect<void>;
  /** The page stopped waiting to quit after moves; the quit question stays open. */
  readonly cancelQuitAfterMoves: Effect.Effect<void>;
  /**
   * The moves the quit waits for need the user (one didn't move, or one is
   * held): the window comes back, shown and focused, from hidden or
   * minimized. Nothing unless the app waits to quit after moves, so no page
   * can raise the window this way otherwise.
   */
  readonly showQuitAfterMoves: Effect.Effect<void>;
  /**
   * Sends the page's app shell an action from a menu, the tray or a link, and
   * brings the window forward. With no shell listening yet (the window still
   * loading, not open, or open on a page without the shell) the action waits
   * for it, up to {@link HELD_MENU_ACTION_TTL}.
   */
  readonly dispatchMenuAction: (
    action: string,
    payload?: DesktopMenuActionPayload,
  ) => Effect.Effect<void, DesktopWindowError>;
  /**
   * The page's app shell started (true) or stopped listening for menu
   * actions. Starting delivers the actions that waited for it, oldest first.
   */
  readonly setMenuActionsListening: (listening: boolean) => Effect.Effect<void>;
  readonly syncAppearance: Effect.Effect<void>;
}

export class DesktopWindow extends Context.Service<DesktopWindow, DesktopWindowShape>()(
  "threadlines/desktop/Window",
) {}

const { logInfo: logWindowInfo, logWarning: logWindowWarning } =
  DesktopObservability.makeComponentLogger("desktop-window");

interface PersistedMainWindowState {
  readonly width: number;
  readonly height: number;
  readonly isMaximized: boolean;
}

const PersistedMainWindowStateDocument = Schema.Struct({
  width: Schema.Number,
  height: Schema.Number,
  isMaximized: Schema.optionalKey(Schema.Boolean),
});
type PersistedMainWindowStateDocument = typeof PersistedMainWindowStateDocument.Type;

const PersistedMainWindowStateJson = fromJsonStringPretty(PersistedMainWindowStateDocument);
const decodePersistedMainWindowStateJson = Schema.decodeEffect(PersistedMainWindowStateJson);
const encodePersistedMainWindowStateJson = Schema.encodeEffect(PersistedMainWindowStateJson);

function resolveDesktopDevServerUrl(
  environment: DesktopEnvironment.DesktopEnvironmentShape,
): Effect.Effect<string, DesktopWindowDevServerUrlMissingError> {
  return Option.match(environment.devServerUrl, {
    onNone: () => Effect.fail(new DesktopWindowDevServerUrlMissingError()),
    onSome: (url) => Effect.succeed(url.href),
  });
}

function getIconOption(
  iconPaths: DesktopAssets.DesktopIconPaths,
): { icon: string } | Record<string, never> {
  if (process.platform === "darwin") return {}; // macOS uses .icns from app bundle
  const ext = process.platform === "win32" ? "ico" : "png";
  return Option.match(iconPaths[ext], {
    onNone: () => ({}),
    onSome: (icon) => ({ icon }),
  });
}

/** The title row options; the symbol color is the window colors\x27 (DesktopThemeAppearance). */
function getWindowTitleBarOptions(
  colors: DesktopThemeColors,
  marketingCaptureMode = false,
): WindowTitleBarOptions {
  if (marketingCaptureMode) {
    return {};
  }

  if (process.platform === "darwin") {
    return {
      titleBarStyle: "hiddenInset",
      // Centered in the app's 38px title row, the buttons after them start at
      // the web app's --app-titlebar-leading.
      trafficLightPosition: { x: 16, y: 12 },
    };
  }

  return {
    titleBarStyle: "hidden",
    titleBarOverlay: {
      color: TITLEBAR_COLOR,
      height: TITLEBAR_HEIGHT,
      symbolColor: colors.titleBarSymbol,
    },
  };
}

/** The smallest the window may be on a screen: never larger than the screen itself. */
export function minimumMainWindowSize(workArea: { width: number; height: number }): {
  width: number;
  height: number;
} {
  return {
    width: Math.min(MIN_MAIN_WINDOW_WIDTH, workArea.width),
    height: Math.min(MIN_MAIN_WINDOW_HEIGHT, workArea.height),
  };
}

/**
 * Where a window goes when it is larger than the screen it is on: shrunk to
 * fit, and moved only as far as that takes. Null when it already fits.
 */
export function boundsWithinWorkArea(
  bounds: Electron.Rectangle,
  workArea: Electron.Rectangle,
): Electron.Rectangle | null {
  if (bounds.width <= workArea.width && bounds.height <= workArea.height) return null;
  const width = Math.min(bounds.width, workArea.width);
  const height = Math.min(bounds.height, workArea.height);
  return {
    x: Math.min(Math.max(bounds.x, workArea.x), workArea.x + workArea.width - width),
    y: Math.min(Math.max(bounds.y, workArea.y), workArea.y + workArea.height - height),
    width,
    height,
  };
}

/**
 * The opening size for a given screen.
 *
 * Pure, and exported, because "does this land somewhere sensible on a laptop
 * and on a big monitor" is the whole question and it should not need a running
 * Electron to answer.
 */
export function defaultMainWindowSize(workArea: { width: number; height: number }): {
  width: number;
  height: number;
} {
  const minimum = minimumMainWindowSize(workArea);
  const fit = (available: number, fraction: number, minimum: number, maximum: number): number => {
    const scaled = Math.round(available * fraction);
    // The minimum wins over the cap: a window smaller than its own minimum
    // size is one Electron will silently enlarge anyway.
    return Math.max(minimum, Math.min(maximum, scaled));
  };
  return {
    width: fit(
      workArea.width,
      DEFAULT_MAIN_WINDOW_SCREEN_FRACTION,
      minimum.width,
      MAX_DEFAULT_MAIN_WINDOW_WIDTH,
    ),
    height: fit(
      workArea.height,
      DEFAULT_MAIN_WINDOW_SCREEN_FRACTION,
      minimum.height,
      MAX_DEFAULT_MAIN_WINDOW_HEIGHT,
    ),
  };
}

/**
 * Whether an already-open window is pointing at a backend that has moved.
 *
 * A backend restart normally reuses its port and the window must not flash, so
 * this is false unless the origin actually changed. Development windows load
 * the Vite dev server rather than the backend, so they are never re-pointed.
 *
 * Pure, and exported, because the cost of getting it wrong is either a stranded
 * window or a reload on every readiness ping.
 */
export function shouldRepointMainWindow(input: {
  readonly isDevelopment: boolean;
  readonly currentUrl: string;
  readonly backendHttpBaseUrl: URL;
}): boolean {
  if (input.isDevelopment) {
    return false;
  }

  try {
    // A window that has not committed a URL yet reports an empty string, and it
    // was created with the current backend URL anyway.
    return new URL(input.currentUrl).origin !== input.backendHttpBaseUrl.origin;
  } catch {
    return false;
  }
}

function normalizeRestoredDimension(value: unknown, minimum: number): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return null;
  }

  const rounded = Math.round(value);
  if (rounded < minimum || rounded > MAX_RESTORED_MAIN_WINDOW_DIMENSION) {
    return null;
  }

  return rounded;
}

function normalizePersistedMainWindowState(
  rawState: PersistedMainWindowStateDocument,
  workArea: { readonly width: number; readonly height: number },
): Option.Option<PersistedMainWindowState> {
  const minimum = minimumMainWindowSize(workArea);
  const width = normalizeRestoredDimension(rawState.width, minimum.width);
  const height = normalizeRestoredDimension(rawState.height, minimum.height);
  if (width === null || height === null) {
    return Option.none();
  }

  return Option.some({
    // Saved on a larger screen, or before this one was scaled up.
    width: Math.min(width, workArea.width),
    height: Math.min(height, workArea.height),
    isMaximized: rawState.isMaximized === true,
  });
}

/**
 * Hides the main window in place of closing it. A full-screen window leaves
 * full screen first: hidden while still in its own Space, it would leave that
 * Space behind, blank.
 */
function hideMainWindow(window: Electron.BrowserWindow): void {
  if (window.isFullScreen()) {
    window.once("leave-full-screen", () => {
      if (!window.isDestroyed()) window.hide();
    });
    window.setFullScreen(false);
    return;
  }
  window.hide();
}

export function getPersistableMainWindowBounds(
  window: Electron.BrowserWindow,
): Pick<Electron.Rectangle, "width" | "height"> {
  return window.isMaximized() ? window.getNormalBounds() : window.getBounds();
}

function loadPersistedMainWindowState(
  fileSystem: FileSystem.FileSystem,
  filePath: string,
  workArea: { readonly width: number; readonly height: number },
): Effect.Effect<Option.Option<PersistedMainWindowState>> {
  return fileSystem.readFileString(filePath, "utf-8").pipe(
    Effect.flatMap(decodePersistedMainWindowStateJson),
    Effect.map((state) => normalizePersistedMainWindowState(state, workArea)),
    Effect.catch(() => Effect.succeed(Option.none())),
  );
}

function savePersistedMainWindowState(
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
  filePath: string,
  state: PersistedMainWindowState,
): Effect.Effect<void, PlatformError.PlatformError | Schema.SchemaError> {
  return Effect.gen(function* () {
    const encoded = yield* encodePersistedMainWindowStateJson(state);
    yield* writeFileStringAtomically({
      fileSystem,
      path,
      filePath,
      contents: `${encoded}\n`,
    });
  });
}

/**
 * Puts the window\x27s own colors on it: a custom theme\x27s when the app set one,
 * else the built-in ones for the OS\x27s look. Runs on every native appearance
 * change, so a custom theme\x27s colors survive the OS flipping light and dark.
 */
export function syncWindowAppearance(
  window: Electron.BrowserWindow,
  colors: DesktopThemeColors,
  marketingCaptureMode: boolean,
): Effect.Effect<void> {
  return Effect.sync(() => {
    if (window.isDestroyed()) {
      return;
    }

    window.setBackgroundColor(colors.windowBackground);
    const { titleBarOverlay } = getWindowTitleBarOptions(colors, marketingCaptureMode);
    if (typeof titleBarOverlay === "object") {
      window.setTitleBarOverlay(titleBarOverlay);
    }
  });
}

function isBarePrintScreenInput(input: Electron.Input): boolean {
  if (input.type !== "keyDown") {
    return false;
  }

  const normalizedKey = input.key.toLowerCase();
  const normalizedCode = input.code.toLowerCase();
  return (
    (PRINT_SCREEN_KEYS.has(normalizedKey) || normalizedCode === "printscreen") &&
    !input.alt &&
    !input.control &&
    !input.meta &&
    !input.shift
  );
}

function openWindowsScreenClip(
  electronShell: ElectronShell.ElectronShellShape,
): Effect.Effect<void> {
  return electronShell
    .openScreenClip()
    .pipe(
      Effect.flatMap((opened) =>
        opened ? Effect.void : logWindowWarning("failed to open Windows screen clipping overlay"),
      ),
    );
}

type RevealSubscription = (listener: () => void) => void;

function bindFirstRevealTrigger(
  subscribers: readonly RevealSubscription[],
  reveal: () => void,
): void {
  let revealed = false;
  const fire = () => {
    if (revealed) return;
    revealed = true;
    reveal();
  };
  for (const subscribe of subscribers) {
    subscribe(fire);
  }
}

const make = Effect.gen(function* () {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const assets = yield* DesktopAssets.DesktopAssets;
  const fileSystem = yield* FileSystem.FileSystem;
  const electronMenu = yield* ElectronMenu.ElectronMenu;
  const electronApp = yield* ElectronApp.ElectronApp;
  const electronGlobalShortcut = yield* ElectronGlobalShortcut.ElectronGlobalShortcut;
  const electronShell = yield* ElectronShell.ElectronShell;
  const electronSpelling = yield* ElectronSpelling.ElectronSpelling;
  const electronTheme = yield* ElectronTheme.ElectronTheme;
  const themeAppearance = yield* DesktopThemeAppearance.DesktopThemeAppearance;
  const electronWindow = yield* ElectronWindow.ElectronWindow;
  const startupStatusWindow = yield* DesktopStartupStatusWindow.DesktopStartupStatusWindow;
  const path = yield* Path.Path;
  const serverExposure = yield* DesktopServerExposure.DesktopServerExposure;
  const state = yield* DesktopState.DesktopState;
  const previewSession = yield* PreviewSession.PreviewSession;
  const previewAutomation = yield* PreviewAutomation.PreviewAutomation;
  const previewPopups = yield* PreviewPopups.PreviewPopups;
  const previewScopes = yield* PreviewScopes.PreviewScopes;
  const electronDialog = yield* ElectronDialog.ElectronDialog;
  const context = yield* Effect.context<DesktopWindowRuntimeServices>();
  const runPromise = Effect.runPromiseWith(context);
  const runSyncExit = Effect.runSyncExitWith(context);
  let mainWindowCloseAllowed = false;
  // Startup spawns the backend before it builds menus, the file protocol and
  // the IPC handlers, so readiness alone must not open the window. Completed
  // once by allowMainWindowOpen, after all of those exist.
  const mainWindowOpenAllowed = yield* Deferred.make<void>();
  const pendingQuitConfirmation = yield* Ref.make<Option.Option<QuitConfirmationDelivery>>(
    Option.none(),
  );
  // The batch the page is moving before it answers the pending quit question
  // (startQuitAfterMoves), or null. Read synchronously by the window's close
  // and hide listeners. Set only while a quit question is pending, and
  // cleared when that question ends, so it never outlives it.
  let quitAfterMovesBatchId: string | null = null;
  // The page showing the wait went away, and the next to listen gets the
  // question again (quitAfterMovesPageGone); each going away is one attempt.
  let awaitingReturningPage = false;
  let pageReturnAttempt = 0;
  const endQuitAfterMoves = (reason: string) =>
    Effect.suspend(() => {
      const batchId = quitAfterMovesBatchId;
      if (batchId === null) return Effect.void;
      quitAfterMovesBatchId = null;
      awaitingReturningPage = false;
      return logWindowInfo("stopped waiting to quit after moves", { batchId, reason });
    });
  const repeatQuitConfirmation = Ref.get(pendingQuitConfirmation).pipe(
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.succeed(false),
        onSome: (pending) => Deferred.succeed(pending.askedAgain, undefined).pipe(Effect.as(true)),
      }),
    ),
  );
  // The page that was going to answer the quit question is gone (its process
  // died, or a new document replaced it). The wait and its batch stay: the
  // next page to listen is asked again, with the batch, and picks the moves'
  // progress up where it was (askOnce sends `quitAfterMoves`). Only when no
  // page listens within QUIT_AFTER_MOVES_PAGE_RETURN_TIMEOUT does the wait
  // end and the question come back, which a page that can't take it gives
  // to the native dialog, so the app can always quit. (The main process has
  // no client for the backend's WebSocket RPC, so it can't read the batch's
  // progress itself.)
  const quitAfterMovesPageGone = (reason: string) =>
    Effect.gen(function* () {
      if (quitAfterMovesBatchId === null) return;
      awaitingReturningPage = true;
      const attempt = ++pageReturnAttempt;
      yield* logWindowInfo("waiting for a page to show the moves a quit waits on", {
        batchId: quitAfterMovesBatchId,
        reason,
      });
      yield* Effect.sleep(QUIT_AFTER_MOVES_PAGE_RETURN_TIMEOUT);
      if (!awaitingReturningPage || attempt !== pageReturnAttempt) return;
      awaitingReturningPage = false;
      yield* endQuitAfterMoves("no page came back to show the moves");
      yield* repeatQuitConfirmation;
    });
  /** A page listens again after one went away during the wait: it gets the question, with the batch. */
  const quitAfterMovesPageBack = Effect.gen(function* () {
    if (!awaitingReturningPage) return;
    awaitingReturningPage = false;
    pageReturnAttempt += 1;
    if (quitAfterMovesBatchId === null) return;
    yield* repeatQuitConfirmation;
  });
  // Whether the window's page has its app shell listening for menu actions.
  // The app keeps one window, so this is that window's page. A navigation to
  // a new document stops it as soon as it starts (what is sent meanwhile
  // reaches the outgoing page, which drops it), and a crash or a close does
  // too. While a navigation is under way, `listeningBeforeNavigation` keeps
  // the outgoing page's state: a navigation that ends without a new document
  // (a download, say) leaves that page and its shell as they were.
  let menuActionsListening = false;
  let listeningBeforeNavigation: boolean | null = null;
  let heldMenuActions: ReadonlyArray<HeldMenuAction> = [];
  const windowCreationLock = yield* Semaphore.make(1);
  const stopMenuActionsListening = () => {
    listeningBeforeNavigation = null;
    menuActionsListening = false;
  };

  const createWindow = Effect.fn("desktop.window.createWindow")(function* (
    backendHttpUrl: URL,
  ): Effect.fn.Return<Electron.BrowserWindow, DesktopWindowError> {
    const iconPaths = yield* assets.iconPaths;
    const iconOption = getIconOption(iconPaths);
    const windowColors = windowAppearanceColors(
      yield* electronTheme.shouldUseDarkColors,
      yield* themeAppearance.colors,
    );
    const windowStatePath = environment.path.join(
      environment.stateDir,
      MAIN_WINDOW_STATE_FILE_NAME,
    );
    const openingWorkArea = yield* electronWindow.workAreaSize;
    const persistedWindowState = environment.marketingCaptureMode
      ? Option.none<PersistedMainWindowState>()
      : yield* loadPersistedMainWindowState(fileSystem, windowStatePath, openingWorkArea);
    const persistedWindowOptions = environment.marketingCaptureMode
      ? {
          ...MARKETING_CAPTURE_CONTENT_SIZE,
          useContentSize: true,
        }
      : Option.isSome(persistedWindowState)
        ? {
            width: persistedWindowState.value.width,
            height: persistedWindowState.value.height,
          }
        : defaultMainWindowSize(openingWorkArea);
    let minimumSize = minimumMainWindowSize(openingWorkArea);
    const window = yield* electronWindow.create({
      ...persistedWindowOptions,
      minWidth: minimumSize.width,
      minHeight: minimumSize.height,
      show: false,
      autoHideMenuBar: true,
      backgroundColor: windowColors.windowBackground,
      ...iconOption,
      title: environment.displayName,
      ...getWindowTitleBarOptions(windowColors, environment.marketingCaptureMode),
      ...(environment.marketingCaptureMode
        ? {
            frame: false,
            fullscreenable: false,
            hasShadow: false,
            maximizable: false,
            resizable: false,
          }
        : {}),
      webPreferences: {
        preload: environment.preloadPath,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        // The in-app browser preview is a <webview> in the renderer, which
        // keeps it inside normal CSS layout instead of a native view floating
        // over the window. `will-attach-webview` below is what makes enabling
        // this safe.
        webviewTag: true,
      },
    });

    if (environment.marketingCaptureMode) {
      window.setContentSize(
        MARKETING_CAPTURE_CONTENT_SIZE.width,
        MARKETING_CAPTURE_CONTENT_SIZE.height,
      );
      window.setResizable(false);
      window.center();
      if (environment.platform === "darwin") {
        window.setWindowButtonVisibility(false);
      }
    }

    // The window can move to a smaller screen, and its screen can shrink under
    // it (a new resolution or scale, a monitor unplugged). The minimum follows
    // the screen it is on, or its bottom edge could not be reached.
    const followWorkArea = (options: { readonly shrink: boolean }) => {
      if (window.isDestroyed()) return;
      const workArea = Effect.runSync(electronWindow.workAreaOf(window));
      const minimum = minimumMainWindowSize(workArea);
      if (minimum.width !== minimumSize.width || minimum.height !== minimumSize.height) {
        minimumSize = minimum;
        window.setMinimumSize(minimum.width, minimum.height);
      }
      if (!options.shrink || window.isMaximized() || window.isFullScreen()) return;
      const fitted = boundsWithinWorkArea(window.getBounds(), workArea);
      if (fitted !== null) window.setBounds(fitted);
    };
    if (!environment.marketingCaptureMode) {
      // Dragging across screens only changes the minimum: the size stays theirs.
      window.on("move", () => followWorkArea({ shrink: false }));
      // Its size from before it filled the screen may be from a larger one.
      window.on("unmaximize", () => followWorkArea({ shrink: true }));
      const stopFollowingDisplays = yield* electronWindow.onDisplaysChanged(() =>
        followWorkArea({ shrink: true }),
      );
      window.once("closed", stopFollowingDisplays);
    }

    // Preview content is untrusted: no Node, no custom preload, and it must run
    // in a preview partition (its project's own, or the one its environment's
    // projects share) rather than the app's own session.
    //
    // The partition is enforced, not assigned. Electron resolves the guest's
    // session from the element's `partition` attribute before this fires, so
    // assigning `params.partition` here silently does nothing and the guest
    // would inherit the default session -- sharing cookies with Threadlines.
    // Refusing the attach is the only way to make the renderer's attribute
    // load-bearing.
    //
    // The session is configured here too, synchronously: the guest is created
    // from it as soon as this returns, and a session nobody configured yet
    // would grant every permission. If it cannot be configured, the guest
    // does not attach.
    //
    // Last, the page's project (see `PreviewScopes.ts`): named by the renderer
    // in `webpreferences`, it must be one the desktop handed out with this
    // partition, or the guest does not attach. It is bound to the guest as
    // Electron creates it, right after this returns.
    window.webContents.on("will-attach-webview", (event, webPreferences, params) => {
      delete webPreferences.preload;
      webPreferences.nodeIntegration = false;
      webPreferences.contextIsolation = true;
      webPreferences.sandbox = true;
      // Not one of Electron's own keys, so read and taken out as a plain one.
      const named: unknown = Reflect.get(webPreferences, PREVIEW_PROFILE_SCOPE_PREFERENCE);
      Reflect.deleteProperty(webPreferences, PREVIEW_PROFILE_SCOPE_PREFERENCE);
      // The guest is created from the merged preferences, where a
      // `webpreferences` attribute can name a partition of its own; the one
      // checked must be the one used.
      const partition = webPreferences.partition ?? params.partition;
      if (!isPreviewPartition(partition) || partition !== params.partition) {
        event.preventDefault();
        return;
      }
      const configured = runSyncExit(previewSession.getSession(partition));
      if (Exit.isFailure(configured)) {
        event.preventDefault();
        void runPromise(
          logWindowWarning("refused a preview tab whose session could not be configured", {
            partition,
            cause: String(configured.cause),
          }),
        );
        return;
      }
      if (
        previewScopes.expectGuest(partition, typeof named === "string" ? named : undefined) === null
      ) {
        event.preventDefault();
        void runPromise(
          logWindowWarning("refused a preview tab whose project was not handed out with it", {
            partition,
          }),
        );
      }
    });

    // Composer dictation is the only thing here that asks for a device. Grant
    // audio-only capture (behind the OS prompt on macOS) and leave every other
    // permission on the answer Electron gives today.
    window.webContents.session.setPermissionRequestHandler(
      (_contents, permission, callback, details) => {
        const mediaTypes = "mediaTypes" in details ? (details.mediaTypes ?? []) : [];
        const audioOnly =
          permission === "media" &&
          mediaTypes.length > 0 &&
          mediaTypes.every((mediaType) => mediaType === "audio");
        if (!audioOnly || environment.platform !== "darwin") {
          callback(true);
          return;
        }
        void Electron.systemPreferences
          .askForMediaAccess("microphone")
          .then((granted) => callback(granted))
          .catch(() => callback(false));
      },
    );

    const shouldRestoreMaximized =
      !environment.marketingCaptureMode &&
      Option.isSome(persistedWindowState) &&
      persistedWindowState.value.isMaximized;
    // On Windows, `window.maximize()` calls Win32 `ShowWindow(SW_MAXIMIZE)`,
    // which immediately reveals a `show: false` window before its first frame
    // paints. Defer maximize until reveal there; keep it eager off Windows.
    if (shouldRestoreMaximized && environment.platform !== "win32") {
      window.maximize();
    }

    // Browser panel pages this window muted when closing hid it, so showing
    // it gives back only the sound it took. A page an agent opens while it is
    // hidden starts muted too.
    let hiddenByClose = false;
    const guestsMutedWhileHidden = new Set<number>();
    const muteGuest = (guest: Electron.WebContents) => {
      if (guest.isDestroyed() || guest.isAudioMuted()) return;
      guest.setAudioMuted(true);
      guestsMutedWhileHidden.add(guest.id);
    };
    const muteGuestsWhileHidden = electronWindow
      .guestsOf(window)
      .pipe(Effect.flatMap((guests) => Effect.sync(() => guests.forEach(muteGuest))));
    window.webContents.on("did-attach-webview", (_event, guest) => {
      if (hiddenByClose) muteGuest(guest);
    });
    const syncDialogVisibility = () => {
      void runPromise(previewAutomation.refreshWindowVisibility(window)).catch(() => {});
    };
    window.on("show", () => {
      hiddenByClose = false;
      syncDialogVisibility();
      if (guestsMutedWhileHidden.size === 0) return;
      void runPromise(
        electronWindow.guestsOf(window).pipe(
          Effect.flatMap((guests) =>
            Effect.sync(() => {
              for (const guest of guests) {
                if (guestsMutedWhileHidden.has(guest.id)) guest.setAudioMuted(false);
              }
              guestsMutedWhileHidden.clear();
            }),
          ),
        ),
      );
    });
    window.on("hide", syncDialogVisibility);
    window.on("minimize", syncDialogVisibility);
    window.on("restore", syncDialogVisibility);

    window.on("close", (event) => {
      if (environment.marketingCaptureMode) {
        return;
      }
      const closingForQuit = mainWindowCloseAllowed || Effect.runSync(Ref.get(state.quitting));
      // Windows and Linux keep running in the tray when the user asked for it
      // ("Keep running in the background"); macOS always does, the Dock
      // bringing the window back.
      const backgroundWithWayBack =
        environment.platform === "darwin" || Effect.runSync(Ref.get(state.runInBackground));
      // While the page waits to quit after moves it must keep running, since
      // it answers the quit question once they're done. With no tray icon to
      // bring a hidden window back, closing minimizes it instead.
      if (quitAfterMovesBatchId !== null && !closingForQuit && !backgroundWithWayBack) {
        event.preventDefault();
        window.minimize();
        return;
      }
      const hideToBackground = quitAfterMovesBatchId !== null || backgroundWithWayBack;
      if (hideToBackground && !closingForQuit) {
        // Closing the window hides it and the page keeps running, so the
        // status item's count, the badge when work finishes, the quit
        // question, scheduled tasks and the browser panel agents drive all
        // stay live. The page goes away only when the app quits.
        event.preventDefault();
        hiddenByClose = true;
        hideMainWindow(window);
        void runPromise(muteGuestsWhileHidden);
      } else if (
        !hideToBackground &&
        !closingForQuit &&
        (Effect.runSync(Ref.get(state.localRunningThreadCount)) > 0 ||
          Effect.runSync(Ref.get(state.localBusyTerminalCount)) > 0)
      ) {
        event.preventDefault();
        void runPromise(electronApp.quit);
      }
      const bounds = getPersistableMainWindowBounds(window);
      const width = normalizeRestoredDimension(bounds.width, minimumSize.width);
      const height = normalizeRestoredDimension(bounds.height, minimumSize.height);
      if (width === null || height === null) {
        return;
      }

      void runPromise(
        savePersistedMainWindowState(fileSystem, path, windowStatePath, {
          width,
          height,
          isMaximized: window.isMaximized(),
        }).pipe(
          Effect.catch((error) =>
            logWindowWarning("failed to persist main window state", {
              error: String(error),
              path: windowStatePath,
            }),
          ),
        ),
      );
    });

    // The edit menu for a right-click in the app or in a guest preview page:
    // spelling suggestions, link and image copies, then cut/copy/paste. The
    // edit actions call the clicked contents directly rather than using menu
    // roles, which act on whichever contents has focus and would miss a guest.
    // A page that handles contextmenu itself cancels the event, and Electron
    // then never reports it here, so its own menu is left alone.
    let contextMenuRequestVersion = 0;
    const showEditContextMenu = (
      menuWindow: Electron.BrowserWindow,
      contents: Electron.WebContents,
      isGone: () => boolean,
      params: Electron.ContextMenuParams,
      /** Given for a guest page, whose links can also open as a panel tab. */
      openLinkInTab?: (url: string) => void,
    ) => {
      const requestVersion = ++contextMenuRequestVersion;

      void runPromise(
        Effect.gen(function* () {
          const menuTemplate: Electron.MenuItemConstructorOptions[] = [];

          if (params.misspelledWord) {
            // Chromium hands us empty dictionarySuggestions for words the
            // macOS checker flags only from sentence context (capitalization,
            // contractions). Recover the OS spellchecker's own guesses before
            // settling for "No suggestions".
            const suggestions =
              params.dictionarySuggestions.length > 0
                ? params.dictionarySuggestions
                : yield* electronSpelling.platformSuggestionsFor(params.misspelledWord);
            if (requestVersion !== contextMenuRequestVersion) {
              return;
            }
            for (const suggestion of suggestions.slice(0, 5)) {
              menuTemplate.push({
                label: suggestion,
                click: () => {
                  if (requestVersion !== contextMenuRequestVersion) {
                    return;
                  }
                  contents.replaceMisspelling(suggestion);
                  contents.focus();
                },
              });
            }
            if (suggestions.length === 0) {
              menuTemplate.push({ label: "No suggestions", enabled: false });
            }
            menuTemplate.push({ type: "separator" });
          }

          if (menuWindow.isDestroyed() || isGone()) {
            return;
          }

          const linkUrl = ElectronShell.parseSafeExternalUrl(params.linkURL);
          if (Option.isSome(linkUrl)) {
            if (openLinkInTab !== undefined) {
              menuTemplate.push(
                {
                  label: "Open Link in New Tab",
                  click: () => openLinkInTab(linkUrl.value),
                },
                {
                  label: "Open Link in Default Browser",
                  click: () => {
                    void runPromise(electronShell.openExternal(linkUrl.value));
                  },
                },
              );
            }
            menuTemplate.push(
              {
                label: "Copy Link",
                click: () => {
                  void runPromise(electronShell.copyText(params.linkURL));
                },
              },
              { type: "separator" },
            );
          }

          if (params.mediaType === "image") {
            menuTemplate.push({
              label: "Copy Image",
              click: () => contents.copyImageAt(params.x, params.y),
            });
            menuTemplate.push({ type: "separator" });
          }

          menuTemplate.push(
            {
              label: "Cut",
              accelerator: "CmdOrCtrl+X",
              registerAccelerator: false,
              enabled: params.editFlags.canCut,
              click: () => contents.cut(),
            },
            {
              label: "Copy",
              accelerator: "CmdOrCtrl+C",
              registerAccelerator: false,
              enabled: params.editFlags.canCopy,
              click: () => contents.copy(),
            },
            {
              label: "Paste",
              accelerator: "CmdOrCtrl+V",
              registerAccelerator: false,
              enabled: params.editFlags.canPaste,
              click: () => contents.paste(),
            },
            {
              label: "Select All",
              accelerator: "CmdOrCtrl+A",
              registerAccelerator: false,
              enabled: params.editFlags.canSelectAll,
              click: () => contents.selectAll(),
            },
          );

          yield* electronMenu.popupTemplate({
            window: menuWindow,
            template: menuTemplate,
            frame: params.frame,
            sourceType: params.menuSourceType,
          });
        }),
      );
    };

    window.webContents.on("context-menu", (event, params) => {
      event.preventDefault();
      showEditContextMenu(window, window.webContents, () => false, params);
    });

    const windowOpenBudget = makeWindowOpenBudget();
    // Pages and pop-ups are counted by project, not session: with sign-ins
    // shared, one project's burst must not spend another's allowance. A page
    // without a project (never expected) counts alone.
    const projectOf = (contents: Electron.WebContents) =>
      previewScopes.scopeOf(contents) ?? `page:${contents.id}`;

    // The question a sign-in pop-up asks before it opens a site the project has
    // not allowed. A sheet on the pop-up, where the user is looking; the panel's
    // approval line is behind it. Taken back, it closes as if cancelled.
    const askAboutPopupSite = (
      popup: Electron.BrowserWindow,
      site: string,
      openerSite: string,
      signal: AbortSignal,
    ): Effect.Effect<SignInPopupAnswer> =>
      electronDialog
        .showMessageBox(
          {
            type: "question",
            message: `Open ${site}?`,
            detail: `${openerSite === "" ? "This page" : openerSite} wants to show this site in a sign-in window. Allowing it remembers the site for this project.`,
            buttons: ["Allow Site", "Allow All Sites", "Not Now"],
            defaultId: 0,
            // Escape, or the window going away, is a no.
            cancelId: 2,
            noLink: true,
          },
          popup,
        )
        .pipe(
          Effect.map(({ response }): SignInPopupAnswer =>
            response === 0 ? "allowSite" : response === 1 ? "allowAllSites" : "decline",
          ),
          Effect.raceFirst(
            Effect.callback<SignInPopupAnswer>((resume) => {
              const withdraw = () => resume(Effect.succeed("decline"));
              if (signal.aborted) withdraw();
              else signal.addEventListener("abort", withdraw, { once: true });
            }),
          ),
        );
    const askAboutPopupCertificate = (
      popup: Electron.BrowserWindow,
      host: string,
      error: string,
      signal: AbortSignal,
    ): Effect.Effect<boolean> =>
      electronDialog
        .showMessageBox(
          {
            type: "warning",
            message: `Trust certificate for ${host}?`,
            detail: `This local or private-network server presented a certificate the system does not trust (${error}). Trusting it remembers this certificate for this project.`,
            buttons: ["Trust Certificate", "Cancel"],
            defaultId: 1,
            cancelId: 1,
            noLink: true,
          },
          popup,
        )
        .pipe(
          Effect.map(({ response }) => response === 0),
          Effect.raceFirst(
            Effect.callback<boolean>((resume) => {
              const withdraw = () => resume(Effect.succeed(false));
              if (signal.aborted) withdraw();
              else signal.addEventListener("abort", withdraw, { once: true });
            }),
          ),
        );
    window.webContents.on("did-attach-webview", (_event, guest) => {
      // Now rather than when the panel asks: the debugger is what tells a
      // page which browser this is (`previewIdentity.ts`), and its first page
      // is already on its way. The panel's own attach then finds it started.
      void runPromise(previewAutomation.attachAhead(guest.id)).catch(() => {});
      // Browser shortcuts pressed inside a guest page never reach the
      // renderer: the guest keeps its keystrokes, and the application menu's
      // reload/zoom accelerators would otherwise act on the whole app. Seen
      // here first, they are taken from both and forwarded as commands for
      // the preview panel to act on.
      guest.on("before-input-event", (event, input) => {
        const primary =
          process.platform === "darwin"
            ? input.meta && !input.control
            : input.control && !input.meta;
        if (input.type !== "keyDown" || !primary || input.alt) {
          return;
        }
        const key = input.key.toLowerCase();
        const command =
          key === "f" && !input.shift
            ? "find"
            : key === "l" && !input.shift
              ? "address"
              : key === "r"
                ? input.shift
                  ? "hard-reload"
                  : "reload"
                : key === "w" && !input.shift
                  ? "close-tab"
                  : key === "=" || key === "+"
                    ? "zoom-in"
                    : key === "-" && !input.shift
                      ? "zoom-out"
                      : key === "0" && !input.shift
                        ? "zoom-reset"
                        : null;
        if (command === null || window.webContents.isDestroyed()) {
          return;
        }
        event.preventDefault();
        window.webContents.send(IpcChannels.PREVIEW_BROWSER_COMMAND_CHANNEL, command);
      });

      // A page never gets a window of its own. Its new tabs and windows -- a
      // `target="_blank"` link, `window.open`, a Cmd-click or middle click --
      // go to the panel as tabs instead, where the site approvals and the
      // agent can reach them. The renderer creates guests with `allowpopups`
      // so these requests reach this handler at all: without it Chromium
      // drops them before asking, and the link silently does nothing.
      // `about:blank` from a bare `window.open()` has no address to open.
      const openInTab = (url: string, background: boolean) => {
        const webUrl = ElectronShell.parseSafeExternalUrl(url);
        if (Option.isNone(webUrl) || guest.isDestroyed() || window.webContents.isDestroyed()) {
          return;
        }
        const request: DesktopPreviewOpenTab = {
          webContentsId: guest.id,
          url: webUrl.value,
          background,
        };
        window.webContents.send(IpcChannels.PREVIEW_OPEN_TAB_CHANNEL, request);
      };
      const openInTabWithinBudget = (url: string, background: boolean) => {
        if (
          Option.isSome(ElectronShell.parseSafeExternalUrl(url)) &&
          windowOpenBudget.take(projectOf(guest))
        ) {
          openInTab(url, background);
        }
      };

      // The one exception: a sign-in pop-up gets a real window, so it can send
      // its result back to the page. See `signInPopups.ts`.
      const handlePopupWindowOpen = (
        details: Electron.HandlerDetails,
      ): Electron.WindowOpenHandlerResponse => {
        if (isSignInPopupRequest(details)) {
          const project = projectOf(guest);
          if (
            previewPopups.countForProject(project) >= MAX_SIGN_IN_POPUPS ||
            !windowOpenBudget.take(project)
          ) {
            return { action: "deny" };
          }
          return {
            action: "allow",
            createWindow: (options) =>
              openSignInPopup(options, details.url, {
                postBody: details.postBody,
                referrer: details.referrer,
              }),
          };
        }
        openInTabWithinBudget(details.url, details.disposition === "background-tab");
        return { action: "deny" };
      };

      const openSignInPopup = (
        requested: SignInPopupWindowOptions,
        url: string,
        initialRequest?: {
          readonly postBody?: Electron.PostBody | null | undefined;
          readonly referrer?: Electron.Referrer | null | undefined;
        },
      ) => {
        const deferShow = previewPopups.isHoldingAbovePopups(window);
        const created = runSyncExit(
          electronWindow.create(signInPopupWindowOptions(requested, window, { deferShow })),
        );
        if (Exit.isFailure(created)) {
          throw new Error(`Could not open the sign-in window: ${String(created.cause)}`);
        }
        const popup = created.value;
        const project = projectOf(guest);
        previewPopups.register({
          popup,
          parent: window,
          project,
          openerWebContentsId: guest.id,
        });
        presentIdentityInWindow(popup.webContents, browserIdentity(Electron.app));
        watchPopupPasskeys(popup.webContents, (stuck) => {
          if (guest.isDestroyed() || window.webContents.isDestroyed()) return;
          const trouble = passkeyTroubleOf(guest, stuck);
          if (trouble !== null) {
            window.webContents.send(IpcChannels.PREVIEW_PASSKEY_TROUBLE_CHANNEL, trouble);
          }
        });
        setUpSignInPopup(
          popup,
          url,
          {
            guard: (contents, onRefused, onUntrustedCertificate) => {
              if (
                Exit.isFailure(
                  runSyncExit(
                    previewAutomation.guardPopup(
                      guest.id,
                      contents,
                      onRefused,
                      onUntrustedCertificate,
                    ),
                  ),
                )
              ) {
                // Its page is gone, and with it the sites it may visit.
                popup.destroy();
              }
            },
            ask: (popupWindow, site, signal) =>
              runPromise(askAboutPopupSite(popupWindow, site, siteOf(guest.getURL()), signal)),
            askCertificate: (popupWindow, host, error, signal) =>
              runPromise(askAboutPopupCertificate(popupWindow, host, error, signal)),
            allow: (site, allowAll) => {
              runSyncExit(previewAutomation.allowSite(guest.id, site, allowAll));
              if (window.webContents.isDestroyed()) return;
              const allowed: DesktopPreviewSiteAllowed = {
                webContentsId: guest.id,
                host: site,
                allowAll,
              };
              window.webContents.send(IpcChannels.PREVIEW_SITE_ALLOWED_CHANNEL, allowed);
            },
            trustCertificate: (host, fingerprint) => {
              runSyncExit(previewAutomation.trustCertificate(guest.id, host, fingerprint));
              if (window.webContents.isDestroyed()) return;
              const trusted: DesktopPreviewCertificateTrusted = {
                webContentsId: guest.id,
                host,
                fingerprint,
              };
              window.webContents.send(IpcChannels.PREVIEW_CERTIFICATE_TRUSTED_CHANNEL, trusted);
            },
            openPopup: handlePopupWindowOpen,
            openInTab: openInTabWithinBudget,
            showContextMenu: (contents, params) =>
              showEditContextMenu(
                popup,
                contents,
                () => contents.isDestroyed(),
                params,
                (link) => openInTab(link, true),
              ),
            report: (popupId, requestedUrl, open) => {
              if (window.webContents.isDestroyed()) return;
              const event: DesktopPreviewPopup = {
                webContentsId: guest.id,
                popupId,
                url: requestedUrl,
                open,
              };
              window.webContents.send(IpcChannels.PREVIEW_POPUP_CHANNEL, event);
            },
          },
          initialRequest,
        );
        return popup.webContents;
      };

      guest.setWindowOpenHandler(handlePopupWindowOpen);

      guest.on("context-menu", (event, params) => {
        event.preventDefault();
        // From the menu it opens behind, as it does in Chrome: you were
        // reading this page when you asked.
        showEditContextMenu(
          window,
          guest,
          () => guest.isDestroyed(),
          params,
          (url) => openInTab(url, true),
        );
      });
    });

    // The mouse's back and forward buttons arrive as window-level app
    // commands on Windows, wherever the pointer was -- including over a
    // guest page, which keeps the raw button events to itself. Only the
    // renderer knows what "back" means (the preview panel's active tab), so
    // the command is forwarded rather than acted on.
    window.on("app-command", (_event, command) => {
      const direction =
        command === "browser-backward"
          ? ("back" as const)
          : command === "browser-forward"
            ? ("forward" as const)
            : null;
      if (direction !== null && !window.webContents.isDestroyed()) {
        window.webContents.send(IpcChannels.PREVIEW_BROWSER_COMMAND_CHANNEL, direction);
      }
    });

    let printScreenShortcutRegistered = false;
    let printScreenShortcutRegistering = false;
    let printScreenShortcutFocused = false;

    window.webContents.on("before-input-event", (event, input) => {
      if (
        environment.platform !== "win32" ||
        printScreenShortcutRegistered ||
        !isBarePrintScreenInput(input)
      ) {
        return;
      }

      event.preventDefault();
      void runPromise(openWindowsScreenClip(electronShell));
    });

    if (environment.platform === "win32") {
      const unregisterPrintScreenShortcut = () => {
        printScreenShortcutFocused = false;
        if (!printScreenShortcutRegistered) {
          return;
        }

        printScreenShortcutRegistered = false;
        void runPromise(electronGlobalShortcut.unregister(PRINT_SCREEN_ACCELERATOR));
      };

      const registerPrintScreenShortcut = () => {
        printScreenShortcutFocused = true;
        if (printScreenShortcutRegistered || printScreenShortcutRegistering) {
          return;
        }

        printScreenShortcutRegistering = true;
        void runPromise(
          electronGlobalShortcut
            .register(PRINT_SCREEN_ACCELERATOR, () => {
              void runPromise(openWindowsScreenClip(electronShell));
            })
            .pipe(
              Effect.flatMap((registered) => {
                printScreenShortcutRegistering = false;
                if (!registered) {
                  return logWindowWarning("failed to register Windows PrintScreen shortcut");
                }

                if (!printScreenShortcutFocused) {
                  return electronGlobalShortcut.unregister(PRINT_SCREEN_ACCELERATOR);
                }

                printScreenShortcutRegistered = true;
                return Effect.void;
              }),
            ),
        );
      };

      window.on("focus", registerPrintScreenShortcut);
      window.on("blur", unregisterPrintScreenShortcut);
      window.on("closed", unregisterPrintScreenShortcut);
    }

    window.webContents.setWindowOpenHandler(({ url }) => {
      if (Option.isSome(ElectronShell.parseSafeExternalUrl(url))) {
        void runPromise(electronShell.openExternal(url));
      }
      return { action: "deny" };
    });

    // An embedded srcdoc frame (an agent page, a Codex visualization) never
    // leaves its own document: navigating itself away is a way to carry what
    // it shows to a server of its own. The web frame stops one after the fact;
    // here it never gets there. Its links go through the app instead.
    window.webContents.on("will-frame-navigate", (details) => {
      if (details.isMainFrame) return;
      const current = details.frame?.url ?? "";
      if (current.startsWith("about:srcdoc") && !details.url.startsWith("about:srcdoc")) {
        details.preventDefault();
      }
    });

    window.on("page-title-updated", (event) => {
      event.preventDefault();
      window.setTitle(environment.displayName);
    });
    // The page asks the window whether it has focus: inside the page, focus
    // moving into a browser panel (<webview>) reads as the window losing it.
    const sendWindowFocus = () => {
      if (
        !window.isDestroyed() &&
        !window.webContents.isDestroyed() &&
        !window.webContents.isCrashed()
      ) {
        window.webContents.send(IpcChannels.WINDOW_FOCUS_CHANNEL, window.isFocused());
      }
    };
    window.on("focus", sendWindowFocus);
    window.on("blur", sendWindowFocus);
    window.webContents.on("did-finish-load", () => {
      window.setTitle(environment.displayName);
      sendWindowFocus();
    });
    window.webContents.on(
      "did-fail-load",
      (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
        if (!isMainFrame) {
          return;
        }
        // An aborted navigation leaves the page in place; any other failure
        // replaces it with an error page, which has no app shell.
        if (errorCode !== NAVIGATION_ABORTED_ERROR_CODE) {
          stopMenuActionsListening();
        }
        void runPromise(
          logWindowWarning("main window failed to load", {
            errorCode,
            errorDescription,
            url: validatedURL,
          }),
        );
      },
    );
    // The app's own route changes stay in one document and don't count.
    window.webContents.on("did-start-navigation", (details) => {
      if (!details.isMainFrame || details.isSameDocument) return;
      listeningBeforeNavigation ??= menuActionsListening;
      menuActionsListening = false;
    });
    // A new document committed.
    window.webContents.on("did-navigate", () => {
      stopMenuActionsListening();
      void runPromise(quitAfterMovesPageGone("a new page replaced the one waiting"));
    });
    window.webContents.on("did-stop-loading", () => {
      // A navigation that never committed: the page and its shell stayed.
      if (listeningBeforeNavigation !== null) {
        menuActionsListening = listeningBeforeNavigation;
        listeningBeforeNavigation = null;
      }
      void runPromise(flushHeldMenuActions);
    });
    if (
      environment.platform === "win32" &&
      !environment.isDevelopment &&
      !environment.marketingCaptureMode
    ) {
      bindMainWindowRecovery(window, {
        available: () =>
          !mainWindowCloseAllowed &&
          Option.getOrUndefined(Effect.runSync(electronWindow.main)) === window &&
          !Effect.runSync(Ref.get(state.quitting)) &&
          Option.isNone(Effect.runSync(Ref.get(pendingQuitConfirmation))),
        backendHome: async () => {
          const config = await runPromise(serverExposure.backendConfig);
          return Effect.runSync(Ref.get(state.backendReady)) ? config.httpBaseUrl.href : undefined;
        },
        ask: (options, signal) =>
          runPromise(electronDialog.showMessageBox(options, window), { signal }),
        failed: (stage) => {
          void runPromise(logWindowWarning("main window recovery failed", { stage }));
        },
      });
    }
    window.webContents.on("render-process-gone", (_event, details) => {
      stopMenuActionsListening();
      void runPromise(
        logWindowWarning("main window render process gone", {
          reason: details.reason,
          exitCode: details.exitCode,
        }).pipe(Effect.andThen(quitAfterMovesPageGone("the page's process is gone"))),
      );
    });

    const revealSubscribers: RevealSubscription[] = [(fire) => window.once("ready-to-show", fire)];
    if (process.platform === "linux") {
      revealSubscribers.push((fire) => window.webContents.once("did-finish-load", fire));
    }
    bindFirstRevealTrigger(revealSubscribers, () => {
      void runPromise(
        Effect.sync(() => {
          if (shouldRestoreMaximized && environment.platform === "win32" && !window.isDestroyed()) {
            window.maximize();
          }
        }).pipe(
          Effect.andThen(electronWindow.reveal(window)),
          Effect.andThen(startupStatusWindow.close),
        ),
      );
    });

    if (environment.isDevelopment) {
      const devServerUrl = yield* resolveDesktopDevServerUrl(environment);
      void window.loadURL(devServerUrl);
      if (environment.openDevToolsInDevelopment) {
        window.webContents.openDevTools({ mode: "detach" });
      }
    } else {
      void window.loadURL(backendHttpUrl.href);
    }

    window.on("closed", () => {
      stopMenuActionsListening();
      void runPromise(
        electronWindow
          .clearMain(Option.some(window))
          .pipe(Effect.andThen(startupStatusWindow.close)),
      );
    });

    return window;
  });

  const createMain = Effect.gen(function* () {
    const backendConfig = yield* serverExposure.backendConfig;
    const window = yield* createWindow(backendConfig.httpBaseUrl);
    yield* electronWindow.setMain(window);
    yield* Ref.set(state.mainWindowOpened, true);
    yield* logWindowInfo("main window created");
    return window;
  }).pipe(Effect.withSpan("desktop.window.createMain"));

  // Creating a window reads its saved size first, so two callers that both
  // found none (backend readiness and a link at startup, say) would each open
  // one. They take turns, and the second finds the first's window.
  const ensureMain = windowCreationLock
    .withPermits(1)(
      Effect.gen(function* () {
        const existingWindow = yield* electronWindow.currentMainOrFirst;
        if (Option.isSome(existingWindow)) {
          return existingWindow.value;
        }
        return yield* createMain;
      }),
    )
    .pipe(Effect.withSpan("desktop.window.ensureMain"));

  const revealOrCreateMain = Effect.gen(function* () {
    const window = yield* ensureMain;
    yield* electronWindow.reveal(window);
    return window;
  }).pipe(Effect.withSpan("desktop.window.revealOrCreateMain"));

  const createMainIfBackendReady = windowCreationLock
    .withPermits(1)(
      Effect.gen(function* () {
        const backendReady = yield* Ref.get(state.backendReady);
        if (!backendReady || !(yield* Deferred.isDone(mainWindowOpenAllowed))) return;
        const existingWindow = yield* electronWindow.currentMainOrFirst;
        if (Option.isSome(existingWindow)) return;
        yield* createMain;
      }),
    )
    .pipe(Effect.withSpan("desktop.window.createMainIfBackendReady"));

  // The backend can come back on a different port when its previous one was
  // taken while it was down, which leaves an open window loaded from an origin
  // that no longer answers.
  const repointMainWindowIfBackendMoved = Effect.gen(function* () {
    const existingWindow = yield* electronWindow.currentMainOrFirst;
    if (Option.isNone(existingWindow)) return;

    const window = existingWindow.value;
    if (window.isDestroyed()) return;

    const backendConfig = yield* serverExposure.backendConfig;
    const shouldRepoint = shouldRepointMainWindow({
      isDevelopment: environment.isDevelopment,
      currentUrl: window.webContents.getURL(),
      backendHttpBaseUrl: backendConfig.httpBaseUrl,
    });
    if (!shouldRepoint) return;

    yield* logWindowInfo("reloading main window at relocated backend", {
      url: backendConfig.httpBaseUrl.href,
    });
    yield* Effect.sync(() => {
      void window.loadURL(backendConfig.httpBaseUrl.href);
    });
  }).pipe(Effect.withSpan("desktop.window.repointMainWindowIfBackendMoved"));

  const sendMenuAction = (
    window: Electron.BrowserWindow,
    action: string,
    payload: DesktopMenuActionPayload | undefined,
  ) =>
    Effect.gen(function* () {
      if (window.isDestroyed()) return;
      window.webContents.send(IpcChannels.MENU_ACTION_CHANNEL, action, payload);
      yield* electronWindow.reveal(window);
    });

  /** Delivers the actions that waited, once the page's shell listens. */
  const flushHeldMenuActions = Effect.gen(function* () {
    if (!menuActionsListening || heldMenuActions.length === 0) return;
    const window = yield* electronWindow.currentMainOrFirst;
    if (Option.isNone(window)) return;
    const held = heldMenuActions;
    heldMenuActions = [];
    const now = yield* Clock.currentTimeMillis;
    const ttlMillis = Duration.toMillis(HELD_MENU_ACTION_TTL);
    for (const entry of held) {
      if (now - entry.heldAtMillis > ttlMillis) continue;
      yield* sendMenuAction(window.value, entry.action, entry.payload);
    }
  }).pipe(Effect.withSpan("desktop.window.flushHeldMenuActions"));

  const setMenuActionsListening = Effect.fn("desktop.window.setMenuActionsListening")(function* (
    listening: boolean,
  ) {
    // Mid-navigation, only the outgoing page can be talking: the new one has
    // no scripts until it commits. Its word counts if the navigation fails.
    if (listeningBeforeNavigation !== null) {
      listeningBeforeNavigation = listening;
      return;
    }
    menuActionsListening = listening;
    yield* flushHeldMenuActions;
    if (listening) yield* quitAfterMovesPageBack;
  });

  const resolveQuitConfirmation = (confirmed: boolean) =>
    Ref.get(pendingQuitConfirmation).pipe(
      Effect.flatMap(
        Option.match({
          onNone: () => Effect.void,
          onSome: (pending) => Deferred.succeed(pending.answer, confirmed).pipe(Effect.asVoid),
        }),
      ),
    );

  const quitConfirmationShown = (requestId: string) =>
    Ref.get(pendingQuitConfirmation).pipe(
      Effect.flatMap((pending) =>
        Option.isSome(pending) && pending.value.requestId === requestId
          ? Deferred.succeed(pending.value.shown, undefined).pipe(Effect.asVoid)
          : Effect.void,
      ),
    );

  // Harmless with no quit question pending (a late call after it was
  // answered, or a page that never got one): there is nothing to hold open.
  const startQuitAfterMoves = Effect.fn("desktop.window.startQuitAfterMoves")(function* (
    batchId: string,
  ) {
    if (Option.isNone(yield* Ref.get(pendingQuitConfirmation))) {
      yield* logWindowInfo("no quit question to hold for moves", { batchId });
      return;
    }
    quitAfterMovesBatchId = batchId;
    yield* logWindowInfo("waiting to quit after moves", { batchId });
  });

  // Never opens a window to ask: a fresh page needs seconds to load and sign
  // in, and a question sent before it listens is lost. With no window the
  // caller asks natively.
  const requestQuitConfirmation = Effect.fn("desktop.window.requestQuitConfirmation")(function* (
    work: DesktopQuitConfirmationWork,
  ) {
    const existingWindow = yield* electronWindow.currentMainOrFirst;
    if (Option.isNone(existingWindow) || existingWindow.value.isDestroyed()) {
      return yield* new DesktopWindowQuitConfirmationError({
        cause: "no window is open",
        windowOpen: false,
      });
    }
    const window = existingWindow.value;
    const answer = yield* Deferred.make<boolean>();

    // Closing the window while it asks keeps the app running; on macOS
    // closing hides it. While the page waits to quit after moves, hiding
    // leaves the question open for the page to answer.
    const cancelOnWindowClosed = () => {
      void runPromise(Deferred.succeed(answer, false));
    };
    const cancelOnWindowHidden = () => {
      if (quitAfterMovesBatchId !== null) return;
      cancelOnWindowClosed();
    };
    window.on("closed", cancelOnWindowClosed);
    window.on("hide", cancelOnWindowHidden);
    const cleanup = endQuitAfterMoves("the quit question ended").pipe(
      Effect.andThen(Ref.set(pendingQuitConfirmation, Option.none())),
      Effect.andThen(
        Effect.try({
          try: () => {
            if (window.isDestroyed()) return;
            window.removeListener("closed", cancelOnWindowClosed);
            window.removeListener("hide", cancelOnWindowHidden);
            // Take the question back, so a page that took it late does not
            // keep showing a dialog whose answer nobody waits for.
            window.webContents.send(IpcChannels.QUIT_CONFIRMATION_REQUEST_CHANNEL, null);
          },
          catch: (cause) => new DesktopWindowQuitConfirmationError({ cause, windowOpen: true }),
        }),
      ),
      Effect.ignore,
    );

    // Each pass sends the question once. It ends with the answer, or loops
    // when quit is asked for again, so a page that lost the dialog gets it back.
    const askOnce = Effect.gen(function* () {
      const delivery: QuitConfirmationDelivery = {
        requestId: yield* randomUUIDv4,
        shown: yield* Deferred.make<void>(),
        askedAgain: yield* Deferred.make<void>(),
        answer,
      };
      yield* Ref.set(pendingQuitConfirmation, Option.some(delivery));
      yield* electronWindow.reveal(window);
      yield* Effect.try({
        try: () => {
          window.webContents.send(IpcChannels.QUIT_CONFIRMATION_REQUEST_CHANNEL, {
            requestId: delivery.requestId,
            runningThreadCount: work.runningThreadCount,
            busyTerminalCount: work.busyTerminalCount,
            ...(work.activeScheduledTaskCount > 0
              ? { activeScheduledTaskCount: work.activeScheduledTaskCount }
              : {}),
            // A page loaded since the moves started picks their progress up.
            ...(quitAfterMovesBatchId !== null
              ? { quitAfterMoves: { batchId: quitAfterMovesBatchId } }
              : {}),
          });
        },
        catch: (cause) => new DesktopWindowQuitConfirmationError({ cause, windowOpen: true }),
      });
      const heldByPage = Deferred.await(delivery.shown).pipe(
        Effect.timeoutOrElse({
          duration: QUIT_CONFIRMATION_SHOWN_TIMEOUT,
          orElse: () =>
            Effect.fail(
              new DesktopWindowQuitConfirmationError({
                cause: "the window did not show the quit question in time",
                windowOpen: true,
              }),
            ),
        }),
        Effect.andThen(Deferred.await(delivery.askedAgain)),
        Effect.as(Option.none<boolean>()),
      );
      return yield* Effect.raceFirst(
        Deferred.await(answer).pipe(Effect.map(Option.some)),
        heldByPage,
      );
    });

    return yield* Effect.gen(function* () {
      while (true) {
        const outcome = yield* askOnce;
        if (Option.isSome(outcome)) return outcome.value;
      }
    }).pipe(Effect.ensuring(cleanup));
  });

  return DesktopWindow.of({
    createMain,
    ensureMain,
    revealOrCreateMain,
    activate: Effect.gen(function* () {
      const existingWindow = yield* electronWindow.currentMainOrFirst;
      if (Option.isSome(existingWindow)) {
        yield* electronWindow.reveal(existingWindow.value);
      } else if (yield* Ref.get(state.backendReady)) {
        yield* createMainIfBackendReady;
      } else if (
        !(yield* Ref.get(state.mainWindowOpened)) &&
        !(yield* Ref.get(state.startupFailurePromptOpen))
      ) {
        // Ordinary macOS launch fires `activate` before readiness; only focus
        // if the status window is already open so fast launches never flash it.
        yield* startupStatusWindow.focusIfOpen;
      }
    }).pipe(Effect.withSpan("desktop.window.activate")),
    handleSecondInstance: Effect.gen(function* () {
      const existingWindow = yield* electronWindow.currentMainOrFirst;
      if (Option.isSome(existingWindow)) {
        yield* electronWindow.reveal(existingWindow.value);
      } else if (yield* Ref.get(state.backendReady)) {
        yield* createMainIfBackendReady;
      } else if (
        !(yield* Ref.get(state.mainWindowOpened)) &&
        !(yield* Ref.get(state.startupFailurePromptOpen))
      ) {
        yield* startupStatusWindow.revealForActivation;
      }
    }).pipe(Effect.withSpan("desktop.window.handleSecondInstance")),
    createMainIfBackendReady,
    handleBackendReady: Effect.gen(function* () {
      yield* Ref.set(state.backendReady, true);
      yield* logWindowInfo("backend ready", { source: "http" });
      yield* Deferred.await(mainWindowOpenAllowed);
      yield* repointMainWindowIfBackendMoved;
      yield* createMainIfBackendReady;
    }).pipe(Effect.withSpan("desktop.window.handleBackendReady")),
    allowMainWindowOpen: Deferred.succeed(mainWindowOpenAllowed, void 0).pipe(Effect.asVoid),
    dispatchMenuAction: Effect.fn("desktop.window.dispatchMenuAction")(function* (action, payload) {
      if (action === OPEN_SCREEN_CLIP_MENU_ACTION) {
        yield* openWindowsScreenClip(electronShell);
        return;
      }
      if (action === RESET_THEME_MENU_ACTION) {
        // Its own channel, heard by the app root as soon as it loads: the
        // escape hatch must work even where the shell never subscribes to
        // menu actions (a theme that breaks the page), and must not count as
        // the shell listening.
        yield* electronWindow.sendAll(IpcChannels.RESET_THEME_CHANNEL);
        return;
      }

      yield* Effect.annotateCurrentSpan({ action });
      const existingWindow = yield* electronWindow.focusedMainOrFirst;
      if (
        Option.isSome(existingWindow) &&
        menuActionsListening &&
        !existingWindow.value.webContents.isLoadingMainFrame()
      ) {
        yield* sendMenuAction(existingWindow.value, action, payload);
        return;
      }

      // Sent now, it would reach a page that drops it: one still loading (the
      // shell subscribes well after the load event), one being replaced, or
      // none at all. A listening page that is loading gets it when it stops.
      const heldAtMillis = yield* Clock.currentTimeMillis;
      heldMenuActions = [...heldMenuActions, { action, payload, heldAtMillis }].slice(
        -HELD_MENU_ACTION_LIMIT,
      );
      yield* Effect.annotateCurrentSpan({ held: true });
      if (Option.isSome(existingWindow)) {
        // A page still loading shows itself when it is ready (or when the
        // action reaches it); shown sooner, it would flash empty.
        if (!existingWindow.value.webContents.isLoadingMainFrame()) {
          yield* electronWindow.reveal(existingWindow.value);
        }
      } else {
        // A window opens only for a backend that answers. One still starting
        // opens it when it does, and the action waits for that page.
        yield* createMainIfBackendReady;
      }
    }),
    setMenuActionsListening,
    allowMainWindowClose: Effect.sync(() => {
      mainWindowCloseAllowed = true;
    }),
    requestQuitConfirmation,
    quitConfirmationShown,
    resolveQuitConfirmation,
    repeatQuitConfirmation,
    startQuitAfterMoves,
    cancelQuitAfterMoves: endQuitAfterMoves("the page cancelled it"),
    showQuitAfterMoves: Effect.gen(function* () {
      if (quitAfterMovesBatchId === null) return;
      const existingWindow = yield* electronWindow.currentMainOrFirst;
      if (Option.isNone(existingWindow)) return;
      yield* logWindowInfo("the moves a quit waits for need the user", {
        batchId: quitAfterMovesBatchId,
      });
      yield* electronWindow.reveal(existingWindow.value);
    }).pipe(Effect.withSpan("desktop.window.showQuitAfterMoves")),
    syncAppearance: Effect.gen(function* () {
      const colors = windowAppearanceColors(
        yield* electronTheme.shouldUseDarkColors,
        yield* themeAppearance.colors,
      );
      yield* electronWindow.syncAllAppearance((window) =>
        syncWindowAppearance(window, colors, environment.marketingCaptureMode),
      );
      yield* startupStatusWindow.syncAppearance;
    }).pipe(Effect.withSpan("desktop.window.syncAppearance")),
  });
});

export const layer = Layer.effect(DesktopWindow, make);
