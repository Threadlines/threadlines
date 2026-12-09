import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import { afterEach, vi } from "vite-plus/test";

import type { DesktopMenuActionPayload } from "@threadlines/contracts";

import type * as Electron from "electron";

import * as DesktopConfig from "../app/DesktopConfig.ts";
import * as DesktopAssets from "../app/DesktopAssets.ts";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopState from "../app/DesktopState.ts";
import * as DesktopControlServer from "../computerUse/DesktopControlServer.ts";
import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronTray from "../electron/ElectronTray.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import * as DesktopStatusGlyphs from "./DesktopStatusGlyphs.ts";
import * as DesktopWindow from "./DesktopWindow.ts";
import * as DesktopStatusIndicator from "./DesktopStatusIndicator.ts";

const environmentInput = {
  dirname: "/repo/apps/desktop/dist-electron",
  homeDirectory: "/Users/alice",
  platform: "darwin",
  processArch: "arm64",
  appVersion: "1.2.3",
  appPath: "/repo",
  isPackaged: false,
  resourcesPath: "/repo/resources",
  runningUnderArm64Translation: false,
} satisfies DesktopEnvironment.MakeDesktopEnvironmentInput;

function makeFakeWindow(input?: { readonly focused?: boolean }) {
  const window = {
    flashFrame: vi.fn(),
    isDestroyed: vi.fn(() => false),
    isFocused: vi.fn(() => input?.focused === true),
    once: vi.fn(),
    setOverlayIcon: vi.fn(),
    setProgressBar: vi.fn(),
  };

  return window as unknown as Electron.BrowserWindow;
}

interface ElectronAppCalls {
  readonly bounceDock: Array<"critical" | "informational">;
  readonly cancelDockBounce: number[];
  readonly setDockBadge: string[];
}

interface TrayCalls {
  readonly buildMenu: Electron.MenuItemConstructorOptions[][];
  readonly contextMenu: Electron.Menu[];
  readonly createImages: (readonly ElectronTray.TrayImageRepresentation[])[];
  readonly createTemplateImages: (readonly ElectronTray.TrayImageRepresentation[])[];
  readonly images: Electron.NativeImage[];
  readonly lifecycle: Array<"create" | "destroy">;
  readonly titles: string[];
  readonly tooltips: string[];
}

const makeElectronAppLayer = (calls: ElectronAppCalls) =>
  Layer.succeed(ElectronApp.ElectronApp, {
    metadata: Effect.die("unexpected metadata read"),
    name: Effect.succeed("Threadlines"),
    whenReady: Effect.void,
    quit: Effect.void,
    exit: () => Effect.void,
    relaunch: () => Effect.void,
    setPath: () => Effect.void,
    setName: () => Effect.void,
    setAboutPanelOptions: () => Effect.void,
    setAppUserModelId: () => Effect.void,
    setDesktopName: () => Effect.void,
    setDockIcon: () => Effect.void,
    setDockBadge: (badge) =>
      Effect.sync(() => {
        calls.setDockBadge.push(badge);
      }),
    bounceDock: (type) =>
      Effect.sync(() => {
        calls.bounceDock.push(type);
        return Option.some(9);
      }),
    focus: Effect.void,
    cancelDockBounce: (id) =>
      Effect.sync(() => {
        calls.cancelDockBounce.push(id);
      }),
    appendCommandLineSwitch: () => Effect.void,
    setAsDefaultProtocolClient: () => Effect.succeed(true),
    on: () => Effect.void,
  } satisfies ElectronApp.ElectronAppShape);

const makeElectronTrayLayer = (calls: TrayCalls) =>
  Layer.succeed(ElectronTray.ElectronTray, {
    createImage: (representations) =>
      Effect.sync(() => {
        calls.createImages.push(representations);
        return Option.some({ representations } as unknown as Electron.NativeImage);
      }),
    createTemplateImage: (representations) =>
      Effect.sync(() => {
        calls.createTemplateImages.push(representations);
        return Option.some({ representations } as unknown as Electron.NativeImage);
      }),
    createImageFromPath: (path) =>
      Effect.succeed(Option.some({ path } as unknown as Electron.NativeImage)),
    create: (initialImage) =>
      Effect.sync(() => {
        calls.lifecycle.push("create");
        return {
          destroy: () => calls.lifecycle.push("destroy"),
          on: () => undefined,
          setContextMenu: (menu: Electron.Menu) => calls.contextMenu.push(menu),
          setImage: (image: Electron.NativeImage) => calls.images.push(image),
          setTitle: (title: string) => calls.titles.push(title),
          setToolTip: (tooltip: string) => calls.tooltips.push(tooltip),
          initialImage,
        } as unknown as Electron.Tray;
      }),
    buildMenu: (template) =>
      Effect.sync(() => {
        calls.buildMenu.push([...template]);
        return { template } as unknown as Electron.Menu;
      }),
  } satisfies ElectronTray.ElectronTrayShape);

const makeElectronWindowLayer = (window: Electron.BrowserWindow) =>
  Layer.succeed(ElectronWindow.ElectronWindow, {
    workAreaSize: Effect.succeed({ width: 1920, height: 1080 }),
    create: () => Effect.die("unexpected create"),
    main: Effect.succeed(Option.some(window)),
    currentMainOrFirst: Effect.succeed(Option.some(window)),
    focusedMainOrFirst: Effect.succeed(Option.some(window)),
    setMain: () => Effect.void,
    clearMain: () => Effect.void,
    reveal: () => Effect.void,
    guestsOf: () => Effect.succeed([]),
    sendAll: () => Effect.void,
    destroyAll: Effect.void,
    syncAllAppearance: (sync) => sync(window),
  } satisfies ElectronWindow.ElectronWindowShape);

interface DispatchedMenuAction {
  readonly action: string;
  readonly payload?: DesktopMenuActionPayload;
}

const makeDesktopWindowLayer = (input: {
  readonly dispatchedActions: DispatchedMenuAction[];
  readonly window: Electron.BrowserWindow;
}) =>
  Layer.succeed(DesktopWindow.DesktopWindow, {
    createMain: Effect.die("unexpected createMain"),
    ensureMain: Effect.die("unexpected ensureMain"),
    revealOrCreateMain: Effect.succeed(input.window),
    activate: Effect.void,
    handleSecondInstance: Effect.void,
    createMainIfBackendReady: Effect.void,
    handleBackendReady: Effect.void,
    allowMainWindowOpen: Effect.void,
    allowMainWindowClose: Effect.void,
    requestQuitConfirmation: () => Effect.succeed(false),
    quitConfirmationShown: () => Effect.void,
    resolveQuitConfirmation: () => Effect.void,
    repeatQuitConfirmation: Effect.succeed(false),
    startQuitAfterMoves: () => Effect.void,
    cancelQuitAfterMoves: Effect.void,
    showQuitAfterMoves: Effect.void,
    dispatchMenuAction: (action, payload) =>
      Effect.sync(() => {
        input.dispatchedActions.push(payload === undefined ? { action } : { action, payload });
      }),
    setMenuActionsListening: () => Effect.void,
    syncAppearance: Effect.void,
  } satisfies DesktopWindow.DesktopWindowShape);

function makeFakeControlServer() {
  const listeners = new Set<DesktopControlServer.ActiveComputerControlListener>();
  const stopAllReasons: string[] = [];
  const layer = Layer.succeed(DesktopControlServer.DesktopControlServer, {
    endpoint: Effect.die("unexpected endpoint"),
    onBackendExited: Effect.void,
    stopAll: (reason) =>
      Effect.sync(() => {
        stopAllReasons.push(reason);
        return 1;
      }),
    subscribeActiveControl: (listener) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          listeners.add(listener);
          listener(DesktopControlServer.NO_ACTIVE_COMPUTER_CONTROL);
        }),
        () => Effect.sync(() => listeners.delete(listener)),
      ).pipe(Effect.asVoid),
  } satisfies DesktopControlServer.DesktopControlServerShape);
  const publish = (control: DesktopControlServer.ActiveComputerControl) =>
    Effect.gen(function* () {
      for (const listener of listeners) listener(control);
      // The tray applies each change in its own run.
      yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 0)));
    });
  return { layer, publish, stopAllReasons };
}

function makeTestLayer(input: {
  readonly appCalls: ElectronAppCalls;
  readonly controlServerLayer?: Layer.Layer<DesktopControlServer.DesktopControlServer>;
  readonly dispatchedActions?: DispatchedMenuAction[];
  readonly platform?: NodeJS.Platform;
  readonly trayCalls: TrayCalls;
  readonly window: Electron.BrowserWindow;
}) {
  return DesktopStatusIndicator.layer.pipe(
    Layer.provideMerge(input.controlServerLayer ?? Layer.empty),
    Layer.provideMerge(DesktopState.layer),
    Layer.provideMerge(
      Layer.succeed(DesktopAssets.DesktopAssets, {
        iconPaths: Effect.succeed({
          ico: Option.some("/repo/resources/icon.ico"),
          icns: Option.none(),
          png: Option.some("/repo/resources/icon.png"),
        }),
        resolveResourcePath: () => Effect.succeed(Option.none()),
      }),
    ),
    Layer.provideMerge(makeElectronAppLayer(input.appCalls)),
    Layer.provideMerge(makeElectronTrayLayer(input.trayCalls)),
    Layer.provideMerge(makeElectronWindowLayer(input.window)),
    Layer.provideMerge(
      makeDesktopWindowLayer({
        dispatchedActions: input.dispatchedActions ?? [],
        window: input.window,
      }),
    ),
    Layer.provideMerge(
      DesktopEnvironment.layer({
        ...environmentInput,
        platform: input.platform ?? "darwin",
      }).pipe(Layer.provide(Layer.mergeAll(NodeServices.layer, DesktopConfig.layerTest({})))),
    ),
  );
}

function makeCalls(): {
  readonly appCalls: ElectronAppCalls;
  readonly trayCalls: TrayCalls;
} {
  return {
    appCalls: {
      bounceDock: [],
      cancelDockBounce: [],
      setDockBadge: [],
    },
    trayCalls: {
      buildMenu: [],
      contextMenu: [],
      createImages: [],
      createTemplateImages: [],
      images: [],
      lifecycle: [],
      titles: [],
      tooltips: [],
    },
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("DesktopStatusIndicator", () => {
  it.effect(
    "animates macOS Dock and tray progress while working and marks completion natively",
    () =>
      Effect.gen(function* () {
        vi.useFakeTimers();
        const { appCalls, trayCalls } = makeCalls();
        const window = makeFakeWindow({ focused: false });

        yield* Effect.gen(function* () {
          const indicator = yield* DesktopStatusIndicator.DesktopStatusIndicator;
          yield* indicator.configure;
          // Startup only rasterizes the idle icon; animation frames and menu icons wait for first use.
          assert.lengthOf(trayCalls.createTemplateImages, 1);
          yield* indicator.setStatus({
            status: "working",
            description: "One chat is working",
            runningThreadCount: 1,
          });
          assert.lengthOf(
            trayCalls.createTemplateImages,
            1 + DesktopStatusGlyphs.makeMacWorkingTrayGlyphs().length,
          );
          vi.advanceTimersByTime(DesktopStatusGlyphs.TRAY_WORKING_FRAME_INTERVAL_MS * 4.5);
          yield* indicator.setStatus({
            status: "completed",
            description: "3 threads completed",
            completedThreadCount: 3,
          });

          // The completed pop plays once and then stops updating the image.
          const imagesAtCompletion = trayCalls.images.length;
          vi.advanceTimersByTime(
            DesktopStatusGlyphs.TRAY_COMPLETED_FRAME_INTERVAL_MS *
              (DesktopStatusGlyphs.makeMacTrayGlyphSet().completedFrames.length + 2),
          );
          const imagesAfterPop = trayCalls.images.length;
          assert.isAbove(imagesAfterPop, imagesAtCompletion);
          vi.advanceTimersByTime(1000);
          assert.equal(trayCalls.images.length, imagesAfterPop);
        }).pipe(Effect.provide(makeTestLayer({ appCalls, trayCalls, window })));

        const glyphs = DesktopStatusGlyphs.makeMacTrayGlyphSet();
        // idle + working + completed frames; menu thread-state icons stay lazy until threads are shown.
        const expectedGlyphCount = 1 + glyphs.workingFrames.length + glyphs.completedFrames.length;
        assert.lengthOf(trayCalls.createTemplateImages, expectedGlyphCount);
        assert.isTrue(
          trayCalls.createTemplateImages.every(
            (representations) =>
              representations.length === 2 &&
              representations[0]?.scaleFactor === 1 &&
              representations[1]?.scaleFactor === 2 &&
              representations.every((representation) =>
                representation.dataUrl.startsWith("data:image/png;base64,"),
              ),
          ),
        );
        assert.deepEqual(trayCalls.titles, ["", "1", ""]);
        assert.deepEqual(trayCalls.tooltips, [
          "Threadlines: Ready",
          "Threadlines: 1 thread running",
          "Threadlines: 3 threads completed",
        ]);
        assert.isTrue(new Set(trayCalls.images).size >= 4);
        assert.deepEqual(appCalls.setDockBadge, ["", "3"]);
        assert.deepEqual(appCalls.bounceDock, ["informational"]);
        // The Dock stays quiet while working; the menu bar item carries activity.
        const progressCalls = (window.setProgressBar as unknown as ReturnType<typeof vi.fn>).mock
          .calls;
        assert.lengthOf(progressCalls, 0);
        assert.deepEqual(trayCalls.createImages, []);
      }),
  );

  it.effect("keeps the macOS Dock count while work runs and bounces only as work finishes", () =>
    Effect.gen(function* () {
      const { appCalls, trayCalls } = makeCalls();
      const window = makeFakeWindow({ focused: false });

      yield* Effect.gen(function* () {
        const indicator = yield* DesktopStatusIndicator.DesktopStatusIndicator;
        yield* indicator.configure;
        // Unread work already waiting at launch: counted, no bounce.
        yield* indicator.setStatus({
          status: "completed",
          description: "1 thread completed",
          completedThreadCount: 1,
        });
        // A thread finished while another still runs: the count holds.
        yield* indicator.setStatus({
          status: "working",
          description: "1 thread is working",
          runningThreadCount: 1,
          completedThreadCount: 2,
        });
        yield* indicator.setStatus({
          status: "completed",
          description: "3 threads completed",
          completedThreadCount: 3,
        });
        // The user opened one, here or on another device.
        yield* indicator.setStatus({
          status: "completed",
          description: "2 threads completed",
          completedThreadCount: 2,
        });
        yield* indicator.setStatus({ status: "idle", description: "No threads are working" });
      }).pipe(Effect.provide(makeTestLayer({ appCalls, trayCalls, window })));

      assert.deepEqual(appCalls.setDockBadge, ["1", "2", "3", "2", ""]);
      assert.deepEqual(appCalls.bounceDock, ["informational"]);
    }),
  );

  it.effect("counts only this computer's threads toward the quit question", () =>
    Effect.gen(function* () {
      const { appCalls, trayCalls } = makeCalls();
      const window = makeFakeWindow({ focused: false });

      yield* Effect.gen(function* () {
        const indicator = yield* DesktopStatusIndicator.DesktopStatusIndicator;
        const state = yield* DesktopState.DesktopState;
        yield* indicator.configure;
        // Work only on other computers shows on the taskbar, but quitting
        // leaves it running, so it is no reason to ask.
        yield* indicator.setStatus({
          status: "working",
          description: "2 threads are working",
          runningThreadCount: 2,
          localRunningThreadCount: 0,
        });
        assert.equal(yield* Ref.get(state.localRunningThreadCount), 0);
        yield* indicator.setStatus({
          status: "working",
          description: "3 threads are working",
          runningThreadCount: 3,
          localRunningThreadCount: 1,
        });
        assert.equal(yield* Ref.get(state.localRunningThreadCount), 1);
        // A busy terminal makes quitting ask too, even with no thread working.
        yield* indicator.setStatus({ status: "idle", localBusyTerminalCount: 2 });
        assert.equal(yield* Ref.get(state.localRunningThreadCount), 0);
        assert.equal(yield* Ref.get(state.localBusyTerminalCount), 2);
      }).pipe(Effect.provide(makeTestLayer({ appCalls, trayCalls, window, platform: "win32" })));
    }),
  );

  it.effect("drives the Windows taskbar with count chips and native progress", () =>
    Effect.gen(function* () {
      const { appCalls, trayCalls } = makeCalls();
      const window = makeFakeWindow({ focused: false });

      yield* Effect.gen(function* () {
        const indicator = yield* DesktopStatusIndicator.DesktopStatusIndicator;
        const state = yield* DesktopState.DesktopState;
        yield* indicator.configure;
        yield* indicator.setStatus({
          status: "working",
          description: "2 threads are working",
          runningThreadCount: 2,
        });
        assert.equal(yield* Ref.get(state.localRunningThreadCount), 2);
        yield* indicator.setStatus({
          status: "working",
          description: "2 threads are working",
          runningThreadCount: 2,
        });
        yield* indicator.setStatus({
          status: "completed",
          description: "3 threads completed",
          completedThreadCount: 3,
        });
        assert.equal(yield* Ref.get(state.localRunningThreadCount), 0);
        // One of them opened: the chip follows, but the work did not just finish.
        yield* indicator.setStatus({
          status: "completed",
          description: "2 threads completed",
          completedThreadCount: 2,
        });
        yield* indicator.setStatus({ status: "idle", description: "No threads are working" });
      }).pipe(Effect.provide(makeTestLayer({ appCalls, trayCalls, window, platform: "win32" })));

      // No macOS status item on Windows; overlay chips are created once per
      // distinct label and reused.
      assert.deepEqual(trayCalls.createTemplateImages, []);
      assert.lengthOf(trayCalls.createImages, 3);
      assert.isTrue(
        trayCalls.createImages.every(
          (representations) =>
            representations[0]?.scaleFactor === 1 &&
            representations[1]?.scaleFactor === 2 &&
            representations.every((representation) =>
              representation.dataUrl.startsWith("data:image/png;base64,"),
            ),
        ),
      );

      const overlayCalls = (window.setOverlayIcon as unknown as ReturnType<typeof vi.fn>).mock
        .calls as [Electron.NativeImage | null, string][];
      // Repeated identical "working" status skips the redundant COM update.
      assert.lengthOf(overlayCalls, 4);
      assert.isNotNull(overlayCalls[0]?.[0]);
      assert.equal(overlayCalls[0]?.[1], "2 threads are working");
      assert.isNotNull(overlayCalls[1]?.[0]);
      assert.notEqual(overlayCalls[1]?.[0], overlayCalls[0]?.[0]);
      assert.equal(overlayCalls[1]?.[1], "3 threads completed");
      assert.equal(overlayCalls[2]?.[1], "2 threads completed");
      assert.deepEqual(overlayCalls[3], [null, ""]);

      const progressCalls = (window.setProgressBar as unknown as ReturnType<typeof vi.fn>).mock
        .calls;
      assert.deepEqual(progressCalls, [[2, { mode: "indeterminate" }], [-1], [-1], [-1]]);

      // Only the step out of working flashes, and looking at the window ends it.
      const flashCalls = (window.flashFrame as unknown as ReturnType<typeof vi.fn>).mock.calls;
      assert.deepEqual(flashCalls, [[false], [true], [false]]);
      const onceCalls = (window.once as unknown as ReturnType<typeof vi.fn>).mock.calls as [
        string,
        () => void,
      ][];
      assert.lengthOf(onceCalls, 1);
      assert.equal(onceCalls[0]?.[0], "focus");
      onceCalls[0]?.[1]();
      assert.deepEqual(flashCalls.at(-1), [false]);
      assert.deepEqual(appCalls.setDockBadge, []);
    }),
  );

  it.effect("routes the status menu Fleet action through the renderer bridge", () =>
    Effect.gen(function* () {
      const { appCalls, trayCalls } = makeCalls();
      const dispatchedActions: DispatchedMenuAction[] = [];
      const window = makeFakeWindow({ focused: true });

      yield* Effect.gen(function* () {
        const indicator = yield* DesktopStatusIndicator.DesktopStatusIndicator;
        yield* indicator.configure;

        const fleetItem = trayCalls.buildMenu.at(-1)?.find((item) => item.label === "Fleet");
        if (typeof fleetItem?.click !== "function") {
          throw new Error("Expected a Fleet tray item with a click handler.");
        }
        fleetItem.click({} as Electron.MenuItem, {} as Electron.BrowserWindow, {} as KeyboardEvent);
        yield* Effect.promise(() => Promise.resolve());
      }).pipe(Effect.provide(makeTestLayer({ appCalls, dispatchedActions, trayCalls, window })));

      assert.deepEqual(dispatchedActions, [{ action: "open-fleet" }]);
    }),
  );

  it.effect("flashes the Windows taskbar for each burst but ends it on one focus", () =>
    Effect.gen(function* () {
      const { appCalls, trayCalls } = makeCalls();
      const window = makeFakeWindow({ focused: false });

      yield* Effect.gen(function* () {
        const indicator = yield* DesktopStatusIndicator.DesktopStatusIndicator;
        for (const count of [1, 2]) {
          yield* indicator.setStatus({ status: "working", runningThreadCount: 1 });
          yield* indicator.setStatus({ status: "completed", completedThreadCount: count });
        }
      }).pipe(Effect.provide(makeTestLayer({ appCalls, trayCalls, window, platform: "win32" })));

      const flashCalls = (window.flashFrame as unknown as ReturnType<typeof vi.fn>).mock.calls;
      assert.deepEqual(flashCalls, [[false], [true], [false], [true]]);
      const onceCalls = (window.once as unknown as ReturnType<typeof vi.fn>).mock.calls;
      assert.lengthOf(onceCalls, 1);
    }),
  );

  it.effect("routes the macOS status menu New Thread action through the renderer bridge", () =>
    Effect.gen(function* () {
      const { appCalls, trayCalls } = makeCalls();
      const dispatchedActions: DispatchedMenuAction[] = [];
      const window = makeFakeWindow({ focused: true });

      yield* Effect.gen(function* () {
        const indicator = yield* DesktopStatusIndicator.DesktopStatusIndicator;
        yield* indicator.configure;

        const latestMenu = trayCalls.buildMenu.at(-1);
        assert.equal(latestMenu?.[0]?.label, "Ready");
        assert.equal(latestMenu?.[0]?.sublabel, "No active agent sessions");
        assert.equal(latestMenu?.at(-1)?.label, "Quit Threadlines");
        const newThreadItem = latestMenu?.find((item) => item.label === "New Thread");
        assert.isDefined(newThreadItem);
        if (typeof newThreadItem.click !== "function") {
          throw new Error("Expected New Thread tray item to have a click handler.");
        }

        newThreadItem.click(
          {} as Electron.MenuItem,
          {} as Electron.BrowserWindow,
          {} as KeyboardEvent,
        );
        yield* Effect.promise(() => Promise.resolve());
      }).pipe(Effect.provide(makeTestLayer({ appCalls, dispatchedActions, trayCalls, window })));

      assert.deepEqual(dispatchedActions, [{ action: "new-thread" }]);
    }),
  );

  it.effect("lists threads in the macOS status menu and opens them on click", () =>
    Effect.gen(function* () {
      const { appCalls, trayCalls } = makeCalls();
      const dispatchedActions: DispatchedMenuAction[] = [];
      const window = makeFakeWindow({ focused: false });

      yield* Effect.gen(function* () {
        const indicator = yield* DesktopStatusIndicator.DesktopStatusIndicator;
        yield* indicator.configure;
        yield* indicator.setStatus({
          status: "working",
          description: "1 thread is working",
          runningThreadCount: 1,
          threads: [
            {
              threadId: "thread-done",
              environmentId: "env-1",
              title: "Fix tray icons",
              state: "completed",
            },
            {
              threadId: "thread-live",
              environmentId: "env-2",
              title: `Refactor ${"x".repeat(60)}`,
              state: "running",
            },
          ],
        });

        const menu = trayCalls.buildMenu.at(-1);
        assert.isDefined(menu);
        assert.equal(menu[0]?.label, "1 thread running");
        assert.equal(menu[1]?.type, "separator");

        const completedItem = menu[2];
        const runningItem = menu[3];
        assert.equal(completedItem?.label, "Fix tray icons");
        assert.isDefined(completedItem?.icon);
        assert.isDefined(runningItem?.icon);
        assert.notEqual(completedItem?.icon, runningItem?.icon);
        assert.isTrue(runningItem?.label?.endsWith("…"));
        assert.isAtMost(runningItem?.label?.length ?? Number.POSITIVE_INFINITY, 44);
        assert.equal(menu[4]?.type, "separator");
        assert.equal(menu[5]?.label, "Show Threadlines");

        if (typeof completedItem?.click !== "function") {
          throw new Error("Expected thread tray item to have a click handler.");
        }
        completedItem.click(
          {} as Electron.MenuItem,
          {} as Electron.BrowserWindow,
          {} as KeyboardEvent,
        );
        yield* Effect.promise(() => Promise.resolve());

        // Overflow beyond the display limit collapses into a summary row.
        yield* indicator.setStatus({
          status: "working",
          description: "7 threads are working",
          runningThreadCount: 7,
          threads: Array.from({ length: 7 }, (_, index) => ({
            threadId: `thread-${index}`,
            environmentId: "env-1",
            title: `Thread ${index}`,
            state: "running" as const,
          })),
        });
        const overflowMenu = trayCalls.buildMenu.at(-1);
        assert.isDefined(overflowMenu);
        const overflowLabels = overflowMenu
          .map((item) => item.label)
          .filter((label) => label?.startsWith("Thread "));
        assert.lengthOf(overflowLabels, 5);
        assert.isDefined(overflowMenu.find((item) => item.label === "2 more threads"));
      }).pipe(Effect.provide(makeTestLayer({ appCalls, dispatchedActions, trayCalls, window })));

      assert.deepEqual(dispatchedActions, [
        {
          action: "open-thread",
          payload: { environmentId: "env-1", threadId: "thread-done" },
        },
      ]);
    }),
  );

  it.effect("shows a Stop item in the macOS status menu while agents control apps", () =>
    Effect.gen(function* () {
      const { appCalls, trayCalls } = makeCalls();
      const control = makeFakeControlServer();
      const window = makeFakeWindow({ focused: false });

      yield* Effect.gen(function* () {
        const indicator = yield* DesktopStatusIndicator.DesktopStatusIndicator;
        yield* indicator.configure;
        assert.isUndefined(
          trayCalls.buildMenu
            .at(-1)
            ?.find(
              (item) => item.label === DesktopStatusIndicator.STOP_COMPUTER_CONTROL_MENU_LABEL,
            ),
        );

        yield* control.publish({ apps: 1, browserTabs: 0 });
        const activeMenu = trayCalls.buildMenu.at(-1);
        assert.isDefined(activeMenu);
        assert.equal(activeMenu[0]?.label, "Agents control 1 app");
        assert.isFalse(activeMenu[0]?.enabled);
        const stopItem = activeMenu[1];
        assert.equal(stopItem?.label, DesktopStatusIndicator.STOP_COMPUTER_CONTROL_MENU_LABEL);
        assert.equal(activeMenu[2]?.type, "separator");
        assert.equal(activeMenu[3]?.label, "Ready");
        if (typeof stopItem?.click !== "function") {
          throw new Error("Expected the Stop item to have a click handler.");
        }
        stopItem.click({} as Electron.MenuItem, {} as Electron.BrowserWindow, {} as KeyboardEvent);
        yield* Effect.promise(() => Promise.resolve());
        assert.deepEqual(control.stopAllReasons, ["TRAY_STOP"]);

        yield* control.publish({ apps: 2, browserTabs: 1 });
        assert.equal(
          trayCalls.buildMenu.at(-1)?.[0]?.label,
          "Agents control 2 apps and 1 browser tab",
        );

        yield* control.publish({ apps: 0, browserTabs: 0 });
        const idleMenu = trayCalls.buildMenu.at(-1);
        assert.equal(idleMenu?.[0]?.label, "Ready");
        assert.isUndefined(
          idleMenu?.find(
            (item) => item.label === DesktopStatusIndicator.STOP_COMPUTER_CONTROL_MENU_LABEL,
          ),
        );
      }).pipe(
        Effect.provide(
          makeTestLayer({ appCalls, trayCalls, window, controlServerLayer: control.layer }),
        ),
      );
    }),
  );

  it.effect("shows the Windows tray while agents control browser tabs, then removes it", () =>
    Effect.gen(function* () {
      const { appCalls, trayCalls } = makeCalls();
      const control = makeFakeControlServer();
      const window = makeFakeWindow({ focused: false });

      yield* Effect.gen(function* () {
        const indicator = yield* DesktopStatusIndicator.DesktopStatusIndicator;
        yield* indicator.configure;
        assert.deepEqual(trayCalls.lifecycle, []);

        yield* control.publish({ apps: 0, browserTabs: 1 });
        assert.deepEqual(trayCalls.lifecycle, ["create"]);
        const activeMenu = trayCalls.buildMenu.at(-1);
        assert.equal(activeMenu?.[0]?.label, "Agents control 1 browser tab");
        assert.equal(
          activeMenu?.[1]?.label,
          DesktopStatusIndicator.STOP_COMPUTER_CONTROL_MENU_LABEL,
        );

        yield* control.publish({ apps: 0, browserTabs: 0 });
        assert.deepEqual(trayCalls.lifecycle, ["create", "destroy"]);

        // With "Keep running in the background" on, the tray stays and only the item goes.
        yield* indicator.setBackgroundTray(true);
        yield* control.publish({ apps: 0, browserTabs: 2 });
        assert.equal(trayCalls.buildMenu.at(-1)?.[0]?.label, "Agents control 2 browser tabs");
        yield* control.publish({ apps: 0, browserTabs: 0 });
        assert.deepEqual(trayCalls.lifecycle, ["create", "destroy", "create"]);
        assert.isUndefined(
          trayCalls.buildMenu
            .at(-1)
            ?.find(
              (item) => item.label === DesktopStatusIndicator.STOP_COMPUTER_CONTROL_MENU_LABEL,
            ),
        );
      }).pipe(
        Effect.provide(
          makeTestLayer({
            appCalls,
            trayCalls,
            window,
            platform: "win32",
            controlServerLayer: control.layer,
          }),
        ),
      );
    }),
  );
});
