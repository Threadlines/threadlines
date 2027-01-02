import type {
  DesktopMenuActionPayload,
  DesktopTaskbarStatusInput,
  DesktopTaskbarThreadSummary,
} from "@threadlines/contracts";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Semaphore from "effect/Semaphore";
import type * as Electron from "electron";

import * as DesktopAssets from "../app/DesktopAssets.ts";
import * as DesktopState from "../app/DesktopState.ts";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopObservability from "../app/DesktopObservability.ts";
import * as DesktopControlServer from "../computerUse/DesktopControlServer.ts";
import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronTray from "../electron/ElectronTray.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import * as DesktopStatusGlyphs from "./DesktopStatusGlyphs.ts";
import * as DesktopWindow from "./DesktopWindow.ts";

const THREAD_COUNT_DISPLAY_MAX = 99;
const MACOS_TRAY_TITLE_OPTIONS = { fontType: "monospacedDigit" } as const;
const MACOS_TRAY_MENU_THREAD_LIMIT = 5;
const MACOS_TRAY_MENU_TITLE_MAX_LENGTH = 44;
export const STOP_COMPUTER_CONTROL_MENU_LABEL = "Stop agent computer control";
export const TRAY_STOP_COMPUTER_CONTROL_REASON = "TRAY_STOP";

export interface DesktopStatusIndicatorShape {
  readonly configure: Effect.Effect<void>;
  readonly setStatus: (input: DesktopTaskbarStatusInput) => Effect.Effect<void>;
  /**
   * Windows and Linux: a tray icon while the app keeps running in the
   * background ("Keep running in the background"), so a hidden window can
   * be shown again and the app quit. macOS always has its menu bar item.
   * While agents control apps or browser tabs the tray shows anyway, so its
   * Stop item stays in reach.
   */
  readonly setBackgroundTray: (enabled: boolean) => Effect.Effect<void>;
}

export class DesktopStatusIndicator extends Context.Service<
  DesktopStatusIndicator,
  DesktopStatusIndicatorShape
>()("threadlines/desktop/StatusIndicator") {}

type DesktopStatusIndicatorRuntimeServices = DesktopWindow.DesktopWindow | ElectronApp.ElectronApp;

interface MacTrayMenuIcons {
  readonly running: Electron.NativeImage;
  readonly completed: Electron.NativeImage;
}

interface MacTrayImages {
  readonly idle: Electron.NativeImage;
  workingFrames: readonly Electron.NativeImage[] | null;
  completedFrames: readonly Electron.NativeImage[] | null;
  menuIcons: MacTrayMenuIcons | null;
}

const { logWarning: logStatusWarning, logError: logStatusError } =
  DesktopObservability.makeComponentLogger("desktop-status");

function isUsableWindow(window: Electron.BrowserWindow): boolean {
  return !window.isDestroyed();
}

function normalizeRunningThreadCount(input: DesktopTaskbarStatusInput): number {
  const count = input.runningThreadCount;
  if (typeof count !== "number" || !Number.isFinite(count) || count <= 0) {
    return 0;
  }
  return Math.floor(count);
}

/**
 * The work quitting would stop. A page that does not split its count by
 * computer is taken to run everything here, so quitting still asks.
 */
function normalizeLocalRunningThreadCount(input: DesktopTaskbarStatusInput): number {
  if (input.status !== "working") return 0;
  const count = input.localRunningThreadCount;
  if (count === undefined) return Math.max(1, normalizeRunningThreadCount(input));
  if (!Number.isFinite(count) || count <= 0) return 0;
  return Math.floor(count);
}

/** Busy terminals on this computer, whatever the threads are doing. */
function normalizeLocalBusyTerminalCount(input: DesktopTaskbarStatusInput): number {
  const count = input.localBusyTerminalCount;
  if (count === undefined || !Number.isFinite(count) || count <= 0) return 0;
  return Math.floor(count);
}

/** Finished threads the user has not opened yet, whatever else is running. */
function normalizeUnreadThreadCount(input: DesktopTaskbarStatusInput): number {
  const count = input.completedThreadCount;
  if (typeof count !== "number" || !Number.isFinite(count) || count <= 0) {
    return 0;
  }
  return Math.floor(count);
}

function normalizeCompletedThreadCount(input: DesktopTaskbarStatusInput): number {
  // A completed status always represents at least one finished thread.
  return Math.max(1, normalizeUnreadThreadCount(input));
}

/** A scheduled check can restore an old badge or report a finding after the session stops. */
export function shouldAlertOnCompletion(
  previous: DesktopTaskbarStatusInput,
  input: DesktopTaskbarStatusInput,
): boolean {
  return input.status === "completed" && (input.notifyCompletion ?? previous.status === "working");
}

/** A scheduled check can leave an existing flash or bounce alone until the reply is read. */
export function shouldKeepCompletionAlert(input: DesktopTaskbarStatusInput): boolean {
  return (
    input.status === "working" &&
    input.checkingOnly === true &&
    normalizeUnreadThreadCount(input) > 0
  );
}

function resolveStatusDescription(input: DesktopTaskbarStatusInput): string {
  const description = input.description?.trim();
  if (description) {
    return description;
  }

  switch (input.status) {
    case "working":
    case "completed":
      return resolveStatusMenuLabel(input);
    case "idle":
      return "No active agent sessions";
  }
}

function formatThreadCount(count: number): string {
  return count > THREAD_COUNT_DISPLAY_MAX ? `${THREAD_COUNT_DISPLAY_MAX}+` : String(count);
}

function resolveTrayTitle(input: DesktopTaskbarStatusInput): string {
  if (input.status === "working") {
    const count = normalizeRunningThreadCount(input);
    return count > 0 ? formatThreadCount(count) : "";
  }
  return "";
}

function resolveTrayTooltip(appName: string, input: DesktopTaskbarStatusInput): string {
  return `${appName}: ${resolveStatusMenuLabel(input)}`;
}

function resolveStatusMenuLabel(input: DesktopTaskbarStatusInput): string {
  switch (input.status) {
    case "working": {
      const count = normalizeRunningThreadCount(input);
      if (count === 1) return "1 thread running";
      if (count > 1) return `${count} threads running`;
      return "Threads running";
    }
    case "completed": {
      const count = normalizeCompletedThreadCount(input);
      return count > 1 ? `${count} threads completed` : "Thread completed";
    }
    case "idle":
      return "Ready";
  }
}

function resolveStatusMenuSublabel(input: DesktopTaskbarStatusInput): string {
  switch (input.status) {
    case "working":
      return "Coding agents are active";
    case "completed":
      return "Latest work finished";
    case "idle":
      return "No active agent sessions";
  }
}

function hasActiveComputerControl(control: DesktopControlServer.ActiveComputerControl): boolean {
  return control.apps > 0 || control.browserTabs > 0;
}

/** "Agents control 1 app", "Agents control 2 apps and 1 browser tab". */
export function describeActiveComputerControl(
  control: DesktopControlServer.ActiveComputerControl,
): string {
  const parts: string[] = [];
  if (control.apps > 0) parts.push(control.apps === 1 ? "1 app" : `${control.apps} apps`);
  if (control.browserTabs > 0) {
    parts.push(control.browserTabs === 1 ? "1 browser tab" : `${control.browserTabs} browser tabs`);
  }
  return `Agents control ${parts.join(" and ")}`;
}

function createDefaultStatus(): DesktopTaskbarStatusInput {
  return { status: "idle", description: "No active agent sessions" };
}

function describeThreadMenuState(thread: DesktopTaskbarThreadSummary): string {
  switch (thread.state) {
    case "running":
      return "running";
    case "waiting":
      return `waiting on ${thread.waitingOn ?? "background tasks"}`;
    case "completed":
      return "completed";
  }
}

function truncateThreadMenuLabel(title: string): string {
  const trimmed = title.trim();
  if (trimmed.length === 0) {
    return "Untitled thread";
  }
  if (trimmed.length <= MACOS_TRAY_MENU_TITLE_MAX_LENGTH) {
    return trimmed;
  }
  return `${trimmed.slice(0, MACOS_TRAY_MENU_TITLE_MAX_LENGTH - 1).trimEnd()}…`;
}

const make = Effect.gen(function* () {
  const electronApp = yield* ElectronApp.ElectronApp;
  const electronTray = yield* ElectronTray.ElectronTray;
  const electronWindow = yield* ElectronWindow.ElectronWindow;
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const state = yield* DesktopState.DesktopState;
  const assets = yield* DesktopAssets.DesktopAssets;
  // Built beneath this service in the app; absent in tests that leave it out.
  const controlServer = yield* Effect.serviceOption(DesktopControlServer.DesktopControlServer);
  const context = yield* Effect.context<DesktopStatusIndicatorRuntimeServices>();
  const runPromise = Effect.runPromiseWith(context);
  const appName = environment.displayName;

  let currentStatus = createDefaultStatus();
  let tray: Electron.Tray | null = null;
  let macTrayImages: MacTrayImages | null = null;
  let macTrayAnimationTimer: ReturnType<typeof setInterval> | null = null;
  let macTrayRenderedStatus: DesktopTaskbarStatusInput["status"] | null = null;
  let macDockBounceId: number | null = null;
  const taskbarOverlayIcons = new Map<DesktopStatusGlyphs.TrayGlyph, Electron.NativeImage>();
  // Windows whose flash already ends on their next focus, so repeated bursts
  // of background work add no second listener.
  const windowsAwaitingFocus = new WeakSet<Electron.BrowserWindow>();
  // Last taskbar overlay/progress state applied per Windows window, avoiding
  // redundant cross-process COM calls to explorer.exe when unrelated fields
  // (e.g. thread titles or terminal counts) change.
  const windowsAppliedTaskbarKey = new WeakMap<Electron.BrowserWindow, string>();
  let nonMacTrayRenderKey: string | null = null;
  let backgroundTrayEnabled = false;
  let activeComputerControl = DesktopControlServer.NO_ACTIVE_COMPUTER_CONTROL;
  // The listener and the background setting both create or remove the
  // Windows and Linux tray; one at a time, so neither makes a second icon.
  const nonMacTrayLock = yield* Semaphore.make(1);

  const runTrayEffect = <E>(
    action: string,
    effect: Effect.Effect<void, E, DesktopStatusIndicatorRuntimeServices>,
  ) => {
    void runPromise(
      effect.pipe(
        Effect.annotateLogs({ action }),
        Effect.withSpan("desktop.status.trayAction"),
        Effect.catchCause((cause) =>
          logStatusError("tray action failed", {
            action,
            cause: Cause.pretty(cause),
          }),
        ),
      ),
    );
  };

  const dispatchRendererAction = (action: string, payload?: DesktopMenuActionPayload) =>
    Effect.gen(function* () {
      const desktopWindow = yield* DesktopWindow.DesktopWindow;
      yield* desktopWindow.dispatchMenuAction(action, payload);
    });

  const createTrayImageFrames = (glyphs: readonly DesktopStatusGlyphs.TrayGlyph[]) =>
    Effect.gen(function* () {
      const frames: Electron.NativeImage[] = [];
      for (const glyph of glyphs) {
        const frame = yield* electronTray.createTemplateImage(glyph.representations);
        if (Option.isNone(frame)) {
          return Option.none<Electron.NativeImage[]>();
        }
        frames.push(frame.value);
      }
      return Option.some(frames);
    });

  const createMacTrayImages = Effect.gen(function* () {
    const idle = yield* createTrayImageFrames([DesktopStatusGlyphs.makeMacIdleTrayGlyph()]);
    if (Option.isNone(idle) || idle.value[0] === undefined) {
      return Option.none<MacTrayImages>();
    }

    return Option.some<MacTrayImages>({
      idle: idle.value[0],
      workingFrames: null,
      completedFrames: null,
      menuIcons: null,
    });
  });

  const ensureMacWorkingFrames = Effect.gen(function* () {
    const images = macTrayImages;
    if (images === null || images.workingFrames !== null) {
      return;
    }
    const frames = yield* createTrayImageFrames(DesktopStatusGlyphs.makeMacWorkingTrayGlyphs());
    if (Option.isSome(frames)) {
      images.workingFrames = frames.value;
    }
  });

  const ensureMacCompletedFrames = Effect.gen(function* () {
    const images = macTrayImages;
    if (images === null || images.completedFrames !== null) {
      return;
    }
    const frames = yield* createTrayImageFrames(DesktopStatusGlyphs.makeMacCompletedTrayGlyphs());
    if (Option.isSome(frames)) {
      images.completedFrames = frames.value;
    }
  });

  const ensureMacMenuIcons = Effect.gen(function* () {
    const images = macTrayImages;
    if (images === null || images.menuIcons !== null) {
      return;
    }
    const menuGlyphs = DesktopStatusGlyphs.makeMacMenuStateGlyphs();
    const icons = yield* createTrayImageFrames([menuGlyphs.running, menuGlyphs.completed]);
    if (Option.isSome(icons) && icons.value[0] !== undefined && icons.value[1] !== undefined) {
      images.menuIcons = {
        running: icons.value[0],
        completed: icons.value[1],
      };
    }
  });

  const setMacTrayImage = (image: Electron.NativeImage) => {
    const currentTray = tray;
    if (currentTray === null) {
      return;
    }

    try {
      currentTray.setImage(image);
    } catch {
      clearMacTrayAnimation();
    }
  };

  const clearMacTrayAnimation = () => {
    if (macTrayAnimationTimer !== null) {
      clearInterval(macTrayAnimationTimer);
      macTrayAnimationTimer = null;
    }
  };

  const playMacTrayFrames = (
    frames: readonly Electron.NativeImage[],
    input: { readonly loop: boolean; readonly frameMs: number },
  ) => {
    clearMacTrayAnimation();
    const first = frames[0];
    if (first === undefined) {
      return;
    }

    setMacTrayImage(first);
    if (frames.length === 1) {
      return;
    }

    let frameIndex = 1;
    macTrayAnimationTimer = setInterval(() => {
      const frame = frames[frameIndex];
      if (frame === undefined || tray === null) {
        clearMacTrayAnimation();
        return;
      }

      setMacTrayImage(frame);
      frameIndex += 1;
      if (frameIndex >= frames.length) {
        if (input.loop) {
          frameIndex = 0;
        } else {
          clearMacTrayAnimation();
        }
      }
    }, input.frameMs);
  };

  const syncMacTrayImage = () => {
    const images = macTrayImages;
    if (tray === null || images === null) {
      return;
    }

    // Count or description updates within the same status must not restart the
    // running animation.
    if (currentStatus.status === macTrayRenderedStatus) {
      return;
    }
    const previousStatus = macTrayRenderedStatus;

    switch (currentStatus.status) {
      case "working":
        if (images.workingFrames === null) {
          macTrayRenderedStatus = null;
          clearMacTrayAnimation();
          setMacTrayImage(images.idle);
          return;
        }
        macTrayRenderedStatus = currentStatus.status;
        playMacTrayFrames(images.workingFrames, {
          loop: true,
          frameMs: DesktopStatusGlyphs.TRAY_WORKING_FRAME_INTERVAL_MS,
        });
        return;
      case "completed":
        if (images.completedFrames === null) {
          macTrayRenderedStatus = null;
          clearMacTrayAnimation();
          setMacTrayImage(images.idle);
          return;
        }
        macTrayRenderedStatus = currentStatus.status;
        // The check pops as work finishes. Unread work already waiting (at
        // launch, or after marking a thread unread) shows it at rest.
        playMacTrayFrames(
          previousStatus === "working" ? images.completedFrames : images.completedFrames.slice(-1),
          { loop: false, frameMs: DesktopStatusGlyphs.TRAY_COMPLETED_FRAME_INTERVAL_MS },
        );
        return;
      case "idle":
        macTrayRenderedStatus = currentStatus.status;
        clearMacTrayAnimation();
        setMacTrayImage(images.idle);
        return;
    }
  };

  const buildThreadMenuItems = (
    status: DesktopTaskbarStatusInput,
  ): Electron.MenuItemConstructorOptions[] => {
    const images = macTrayImages;
    const threads = status.threads ?? [];
    if (threads.length === 0 || images === null) {
      return [];
    }

    const menuIcons = images.menuIcons;
    const items: Electron.MenuItemConstructorOptions[] = threads
      .slice(0, MACOS_TRAY_MENU_THREAD_LIMIT)
      .map((thread) => ({
        label: truncateThreadMenuLabel(thread.title),
        ...(menuIcons !== null
          ? { icon: thread.state === "completed" ? menuIcons.completed : menuIcons.running }
          : {}),
        toolTip: `${thread.title.trim()} — ${describeThreadMenuState(thread)}`,
        click: () =>
          runTrayEffect(
            DesktopWindow.OPEN_THREAD_MENU_ACTION,
            dispatchRendererAction(DesktopWindow.OPEN_THREAD_MENU_ACTION, {
              environmentId: thread.environmentId,
              threadId: thread.threadId,
            }),
          ),
      }));

    const hiddenThreadCount = threads.length - items.length;
    if (hiddenThreadCount > 0) {
      items.push({
        label: hiddenThreadCount === 1 ? "1 more thread" : `${hiddenThreadCount} more threads`,
        enabled: false,
      });
    }

    return [...items, { type: "separator" }];
  };

  const buildComputerControlMenuItems = (): Electron.MenuItemConstructorOptions[] => {
    if (Option.isNone(controlServer) || !hasActiveComputerControl(activeComputerControl)) {
      return [];
    }
    const server = controlServer.value;
    return [
      { label: describeActiveComputerControl(activeComputerControl), enabled: false },
      {
        label: STOP_COMPUTER_CONTROL_MENU_LABEL,
        click: () =>
          runTrayEffect(
            "stop-computer-control",
            server.stopAll(TRAY_STOP_COMPUTER_CONTROL_REASON).pipe(Effect.asVoid),
          ),
      },
      { type: "separator" },
    ];
  };

  const buildTrayMenuTemplate = (
    status: DesktopTaskbarStatusInput,
  ): Electron.MenuItemConstructorOptions[] => [
    ...buildComputerControlMenuItems(),
    {
      label: resolveStatusMenuLabel(status),
      sublabel: resolveStatusMenuSublabel(status),
      enabled: false,
      toolTip: resolveStatusDescription(status),
    },
    { type: "separator" },
    ...buildThreadMenuItems(status),
    {
      label: "Show Threadlines",
      click: () =>
        runTrayEffect(
          "show-threadlines",
          Effect.gen(function* () {
            const desktopWindow = yield* DesktopWindow.DesktopWindow;
            yield* desktopWindow.revealOrCreateMain;
          }),
        ),
    },
    {
      label: "New Thread",
      click: () => runTrayEffect("new-thread", dispatchRendererAction("new-thread")),
    },
    {
      label: "Fleet",
      click: () =>
        runTrayEffect(
          DesktopWindow.OPEN_FLEET_MENU_ACTION,
          dispatchRendererAction(DesktopWindow.OPEN_FLEET_MENU_ACTION),
        ),
    },
    {
      label: "Scheduled",
      click: () =>
        runTrayEffect(
          DesktopWindow.OPEN_SCHEDULED_MENU_ACTION,
          dispatchRendererAction(DesktopWindow.OPEN_SCHEDULED_MENU_ACTION),
        ),
    },
    {
      label: "Settings…",
      click: () => runTrayEffect("open-settings", dispatchRendererAction("open-settings")),
    },
    { type: "separator" },
    {
      label: `Quit ${appName}`,
      click: () =>
        runTrayEffect(
          "quit",
          Effect.gen(function* () {
            const app = yield* ElectronApp.ElectronApp;
            yield* app.quit;
          }),
        ),
    },
  ];

  const updateTray = Effect.fn("desktop.status.updateTray")(function* () {
    if (tray === null) {
      return;
    }

    if (environment.platform === "darwin" && macTrayImages !== null) {
      if ((currentStatus.threads?.length ?? 0) > 0) {
        yield* ensureMacMenuIcons;
      }
      if (currentStatus.status !== macTrayRenderedStatus) {
        if (currentStatus.status === "working") {
          yield* ensureMacWorkingFrames;
        } else if (currentStatus.status === "completed") {
          yield* ensureMacCompletedFrames;
        }
      }
    }

    if (environment.platform !== "darwin") {
      const nextKey = [
        resolveTrayTooltip(appName, currentStatus),
        resolveStatusMenuLabel(currentStatus),
        resolveStatusMenuSublabel(currentStatus) ?? "",
        resolveStatusDescription(currentStatus) ?? "",
        hasActiveComputerControl(activeComputerControl)
          ? describeActiveComputerControl(activeComputerControl)
          : "",
      ].join("\0");
      if (nonMacTrayRenderKey === nextKey) {
        return;
      }
      nonMacTrayRenderKey = nextKey;
    }

    const menu = yield* electronTray.buildMenu(buildTrayMenuTemplate(currentStatus));
    yield* Effect.sync(() => {
      if (tray === null) {
        return;
      }
      if (environment.platform === "darwin") {
        tray.setTitle(resolveTrayTitle(currentStatus), MACOS_TRAY_TITLE_OPTIONS);
      }
      tray.setToolTip(resolveTrayTooltip(appName, currentStatus));
      tray.setContextMenu(menu);
      if (environment.platform === "darwin") syncMacTrayImage();
    });
  });

  const syncNonMacTray = Effect.fn("desktop.status.syncNonMacTray")(function* () {
    if (environment.platform === "darwin") return;
    const enabled = backgroundTrayEnabled || hasActiveComputerControl(activeComputerControl);
    if (!enabled) {
      if (tray !== null) {
        const current = tray;
        tray = null;
        nonMacTrayRenderKey = null;
        yield* Effect.sync(() => current.destroy());
      }
      return;
    }
    if (tray !== null) return;
    nonMacTrayRenderKey = null;
    const iconPaths = yield* assets.iconPaths;
    const iconPath = environment.platform === "win32" ? iconPaths.ico : iconPaths.png;
    const image = Option.isSome(iconPath)
      ? yield* electronTray.createImageFromPath(iconPath.value)
      : Option.none<Electron.NativeImage>();
    if (Option.isNone(image)) {
      yield* logStatusWarning("tray skipped because the app icon could not be loaded");
      return;
    }
    const created = yield* electronTray.create(image.value);
    tray = created;
    // A click on the tray icon shows the window; the menu has the rest.
    yield* Effect.sync(() =>
      created.on("click", () =>
        runTrayEffect(
          "show-threadlines",
          Effect.gen(function* () {
            const desktopWindow = yield* DesktopWindow.DesktopWindow;
            yield* desktopWindow.revealOrCreateMain;
          }),
        ),
      ),
    );
    yield* updateTray();
  });

  const setBackgroundTray = Effect.fn("desktop.status.setBackgroundTray")(function* (
    enabled: boolean,
  ) {
    if (environment.platform === "darwin") return;
    backgroundTrayEnabled = enabled;
    yield* nonMacTrayLock.withPermit(syncNonMacTray());
  });

  const syncComputerControl = Effect.gen(function* () {
    if (environment.platform !== "darwin") {
      yield* nonMacTrayLock.withPermit(syncNonMacTray());
    }
    yield* updateTray();
  });

  const cancelMacDockBounce = Effect.gen(function* () {
    if (macDockBounceId === null) {
      return;
    }

    const bounceId = macDockBounceId;
    macDockBounceId = null;
    yield* electronApp.cancelDockBounce(bounceId);
  });

  const getTaskbarOverlayIcon = (input: DesktopStatusGlyphs.TaskbarOverlayChipInput) =>
    Effect.gen(function* () {
      const glyph = DesktopStatusGlyphs.makeTaskbarOverlayChip(input);
      const cached = taskbarOverlayIcons.get(glyph);
      if (cached !== undefined) {
        return Option.some(cached);
      }
      const icon = yield* electronTray.createImage(glyph.representations);
      if (Option.isSome(icon)) {
        taskbarOverlayIcons.set(glyph, icon.value);
      }
      return icon;
    });

  const applyWindowsStatus = Effect.fn("desktop.status.applyWindows")(function* (
    input: DesktopTaskbarStatusInput,
    workJustFinished: boolean,
  ) {
    if (environment.platform !== "win32") {
      return;
    }

    const maybeWindow = yield* electronWindow.currentMainOrFirst;
    if (Option.isNone(maybeWindow)) {
      return;
    }

    const window = maybeWindow.value;
    if (!isUsableWindow(window)) {
      return;
    }

    const description = input.description ?? "";
    const count =
      input.status === "working"
        ? normalizeRunningThreadCount(input)
        : input.status === "completed"
          ? normalizeCompletedThreadCount(input)
          : 0;
    // A read on another device or a handover to ordinary work can end a flash
    // without changing the running count. Ignore title changes to spare Explorer.
    const keepAlert = shouldKeepCompletionAlert(input);
    const taskbarKey = `${input.status}\0${count}\0${keepAlert}`;
    const shouldFlash = input.status === "completed" && workJustFinished && !window.isFocused();
    if (!shouldFlash && windowsAppliedTaskbarKey.get(window) === taskbarKey) {
      return;
    }
    windowsAppliedTaskbarKey.set(window, taskbarKey);

    switch (input.status) {
      case "working": {
        const overlay =
          count > 0
            ? yield* getTaskbarOverlayIcon({ kind: "running", count })
            : Option.none<Electron.NativeImage>();
        yield* Effect.sync(() => {
          if (!keepAlert) window.flashFrame(false);
          window.setOverlayIcon(
            Option.getOrNull(overlay),
            Option.isSome(overlay) ? description : "",
          );
          window.setProgressBar(2, { mode: "indeterminate" });
        });
        return;
      }
      case "completed": {
        const overlay = yield* getTaskbarOverlayIcon({
          kind: "completed",
          count,
        });
        yield* Effect.sync(() => {
          window.setProgressBar(-1);
          window.setOverlayIcon(Option.getOrNull(overlay), description);
          // The chip stays until the threads are opened; the flash is only for
          // the moment the work finishes, and ends once the user looks.
          if (shouldFlash) {
            window.flashFrame(true);
            if (!windowsAwaitingFocus.has(window)) {
              windowsAwaitingFocus.add(window);
              window.once("focus", () => {
                windowsAwaitingFocus.delete(window);
                if (isUsableWindow(window)) window.flashFrame(false);
              });
            }
          }
        });
        return;
      }
      case "idle":
        yield* Effect.sync(() => {
          window.flashFrame(false);
          window.setOverlayIcon(null, "");
          window.setProgressBar(-1);
        });
        return;
    }
  });

  const applyMacStatus = Effect.fn("desktop.status.applyMac")(function* (
    input: DesktopTaskbarStatusInput,
    workJustFinished: boolean,
  ) {
    if (environment.platform !== "darwin") {
      return;
    }

    const maybeWindow = yield* electronWindow.currentMainOrFirst;
    const window = Option.getOrNull(maybeWindow);

    // The menu bar status item is the macOS activity surface. The Dock badge
    // counts finished threads the user has not opened, like Mail's unread
    // count: it holds while other work runs and drops as each one is opened.
    switch (input.status) {
      case "working": {
        if (!shouldKeepCompletionAlert(input)) yield* cancelMacDockBounce;
        const unreadCount = normalizeUnreadThreadCount(input);
        yield* electronApp.setDockBadge(unreadCount > 0 ? formatThreadCount(unreadCount) : "");
        return;
      }
      case "completed": {
        yield* electronApp.setDockBadge(formatThreadCount(normalizeCompletedThreadCount(input)));
        if (workJustFinished && window !== null && isUsableWindow(window) && !window.isFocused()) {
          yield* cancelMacDockBounce;
          const bounceId = yield* electronApp.bounceDock("informational");
          macDockBounceId = Option.getOrNull(bounceId);
        }
        return;
      }
      case "idle":
        yield* cancelMacDockBounce;
        yield* electronApp.setDockBadge("");
        return;
    }
  });

  const configure = Effect.gen(function* () {
    if (environment.platform !== "darwin" || tray !== null) {
      return;
    }

    const trayImages = yield* createMacTrayImages;
    if (Option.isNone(trayImages)) {
      yield* logStatusWarning(
        "macOS status item skipped because the generated tray icons could not be loaded",
      );
      return;
    }

    macTrayImages = trayImages.value;
    tray = yield* electronTray.create(trayImages.value.idle);
    yield* updateTray();
  }).pipe(Effect.withSpan("desktop.status.configure"));

  if (Option.isSome(controlServer)) {
    yield* controlServer.value.subscribeActiveControl((control) => {
      activeComputerControl = control;
      runTrayEffect("computer-control-changed", syncComputerControl);
    });
  }

  return DesktopStatusIndicator.of({
    configure,
    setBackgroundTray,
    setStatus: Effect.fn("desktop.status.setStatus")(function* (input) {
      const workJustFinished = shouldAlertOnCompletion(currentStatus, input);
      currentStatus = input;
      yield* Ref.set(state.localRunningThreadCount, normalizeLocalRunningThreadCount(input));
      yield* Ref.set(state.localBusyTerminalCount, normalizeLocalBusyTerminalCount(input));
      yield* applyWindowsStatus(input, workJustFinished);
      yield* applyMacStatus(input, workJustFinished);
      yield* updateTray();
    }),
  });
});

export const layer = Layer.effect(DesktopStatusIndicator, make);
