import * as NodeServices from "@effect/platform-node/NodeServices";
import type { DesktopQuitConfirmationRequest } from "@threadlines/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";

import type * as Electron from "electron";
import { vi } from "vite-plus/test";

import * as DesktopAssets from "../app/DesktopAssets.ts";
import * as DesktopConfig from "../app/DesktopConfig.ts";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopState from "../app/DesktopState.ts";
import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronDialog from "../electron/ElectronDialog.ts";
import * as ElectronMenu from "../electron/ElectronMenu.ts";
import * as ElectronGlobalShortcut from "../electron/ElectronGlobalShortcut.ts";
import * as ElectronShell from "../electron/ElectronShell.ts";
import * as ElectronSpelling from "../electron/ElectronSpelling.ts";
import * as ElectronTheme from "../electron/ElectronTheme.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import * as DesktopServerExposure from "../backend/DesktopServerExposure.ts";
import * as IpcChannels from "../ipc/channels.ts";
import { PREVIEW_PROFILE_SCOPE_PREFERENCE } from "@threadlines/shared/preview";

import * as PreviewAutomation from "../preview/PreviewAutomation.ts";
import * as PreviewPopups from "../preview/PreviewPopups.ts";
import * as PreviewScopes from "../preview/PreviewScopes.ts";
import * as PreviewSession from "../preview/PreviewSession.ts";
import { previewProfilePartition, previewSharedPartition } from "../preview/previewPartitions.ts";
import * as DesktopThemeAppearance from "./DesktopThemeAppearance.ts";
import * as DesktopStartupStatusWindow from "./DesktopStartupStatusWindow.ts";
import * as DesktopWindow from "./DesktopWindow.ts";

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

function makeFakeBrowserWindow(input?: {
  readonly bounds?: Electron.Rectangle;
  readonly normalBounds?: Electron.Rectangle;
  readonly isMaximized?: boolean;
  readonly currentUrl?: string;
}) {
  const windowHandlers = new Map<string, Array<(...args: unknown[]) => void>>();
  const webContentsHandlers = new Map<string, Array<(...args: unknown[]) => void>>();
  let isMaximized = input?.isMaximized ?? false;
  const bounds = input?.bounds ?? { x: 0, y: 0, width: 1100, height: 780 };
  const normalBounds = input?.normalBounds ?? bounds;
  const webContents = {
    copyImageAt: vi.fn(),
    focus: vi.fn(),
    getURL: vi.fn(() => input?.currentUrl ?? ""),
    isDestroyed: vi.fn(() => false),
    isCrashed: vi.fn(() => false),
    isLoadingMainFrame: vi.fn(() => false),
    on: vi.fn((eventName: string, listener: (...args: unknown[]) => void) => {
      webContentsHandlers.set(eventName, [...(webContentsHandlers.get(eventName) ?? []), listener]);
      return webContents;
    }),
    once: vi.fn((eventName: string, listener: (...args: unknown[]) => void) => {
      const wrapped = (...args: unknown[]) => {
        windowHandlers.set(
          eventName,
          (windowHandlers.get(eventName) ?? []).filter((handler) => handler !== wrapped),
        );
        listener(...args);
      };
      windowHandlers.set(eventName, [...(windowHandlers.get(eventName) ?? []), wrapped]);
      return window;
    }),
    openDevTools: vi.fn(),
    replaceMisspelling: vi.fn(),
    send: vi.fn(),
    session: {
      setPermissionRequestHandler: vi.fn(),
    },
    setWindowOpenHandler: vi.fn(),
  };

  const window = {
    center: vi.fn(),
    focus: vi.fn(),
    getBounds: vi.fn(() => bounds),
    getChildWindows: vi.fn(() => []),
    getNormalBounds: vi.fn(() => normalBounds),
    hide: vi.fn(),
    isDestroyed: vi.fn(() => false),
    isFocused: vi.fn(() => false),
    isFullScreen: vi.fn(() => false),
    isMaximized: vi.fn(() => isMaximized),
    isMinimized: vi.fn(() => false),
    isVisible: vi.fn(() => true),
    loadURL: vi.fn(() => Promise.resolve()),
    maximize: vi.fn(() => {
      isMaximized = true;
    }),
    minimize: vi.fn(),
    on: vi.fn((eventName: string, listener: (...args: unknown[]) => void) => {
      windowHandlers.set(eventName, [...(windowHandlers.get(eventName) ?? []), listener]);
      return window;
    }),
    once: vi.fn((eventName: string, listener: (...args: unknown[]) => void) => {
      const wrapped = (...args: unknown[]) => {
        windowHandlers.set(
          eventName,
          (windowHandlers.get(eventName) ?? []).filter((handler) => handler !== wrapped),
        );
        listener(...args);
      };
      windowHandlers.set(eventName, [...(windowHandlers.get(eventName) ?? []), wrapped]);
      return window;
    }),
    removeListener: vi.fn((eventName: string, listener: (...args: unknown[]) => void) => {
      windowHandlers.set(
        eventName,
        (windowHandlers.get(eventName) ?? []).filter((handler) => handler !== listener),
      );
      return window;
    }),
    restore: vi.fn(),
    setBackgroundColor: vi.fn(),
    setBounds: vi.fn(),
    setContentSize: vi.fn(),
    setFullScreen: vi.fn(),
    setMinimumSize: vi.fn(),
    setResizable: vi.fn(),
    setTitle: vi.fn(),
    setTitleBarOverlay: vi.fn(),
    setWindowButtonVisibility: vi.fn(),
    show: vi.fn(),
    webContents,
  };

  return {
    window: window as unknown as Electron.BrowserWindow,
    hide: window.hide,
    minimize: window.minimize,
    loadURL: window.loadURL,
    maximize: window.maximize,
    center: window.center,
    setBounds: window.setBounds,
    setMinimumSize: window.setMinimumSize,
    setContentSize: window.setContentSize,
    setResizable: window.setResizable,
    setWindowButtonVisibility: window.setWindowButtonVisibility,
    webContentsFocus: webContents.focus,
    openDevTools: webContents.openDevTools,
    replaceMisspelling: webContents.replaceMisspelling,
    send: webContents.send,
    emitWebContents: (eventName: string, ...args: unknown[]) => {
      for (const listener of webContentsHandlers.get(eventName) ?? []) {
        listener(...args);
      }
    },
    emitWindow: (eventName: string, ...args: unknown[]) => {
      for (const listener of windowHandlers.get(eventName) ?? []) {
        listener(...args);
      }
    },
  };
}

const desktopAssetsLayer = Layer.succeed(DesktopAssets.DesktopAssets, {
  iconPaths: Effect.succeed({
    ico: Option.none<string>(),
    icns: Option.none<string>(),
    png: Option.none<string>(),
  }),
  resolveResourcePath: () => Effect.succeed(Option.none<string>()),
} satisfies DesktopAssets.DesktopAssetsShape);

const desktopServerExposureLayer = Layer.succeed(DesktopServerExposure.DesktopServerExposure, {
  getState: Effect.die("unexpected getState"),
  backendConfig: Effect.succeed({
    port: 3773,
    bindHost: "127.0.0.1",
    httpBaseUrl: new URL("http://127.0.0.1:3773"),
    portSelectedByScan: true,
    tailscaleServeEnabled: false,
    tailscaleServePort: 443,
  }),
  configureFromSettings: () => Effect.die("unexpected configureFromSettings"),
  setMode: () => Effect.die("unexpected setMode"),
  setTailscaleServeEnabled: () => Effect.die("unexpected setTailscaleServeEnabled"),
  getAdvertisedEndpoints: Effect.die("unexpected getAdvertisedEndpoints"),
} satisfies DesktopServerExposure.DesktopServerExposureShape);

const electronMenuLayer = Layer.succeed(ElectronMenu.ElectronMenu, {
  setApplicationMenu: () => Effect.void,
  popupTemplate: () => Effect.void,
  showContextMenu: () => Effect.succeed(Option.none()),
} satisfies ElectronMenu.ElectronMenuShape);

const electronGlobalShortcutLayer = Layer.succeed(ElectronGlobalShortcut.ElectronGlobalShortcut, {
  register: () => Effect.succeed(true),
  unregister: () => Effect.void,
} satisfies ElectronGlobalShortcut.ElectronGlobalShortcutShape);

const electronShellLayer = Layer.succeed(ElectronShell.ElectronShell, {
  openExternal: () => Effect.succeed(true),
  openPath: () => Effect.succeed(true),
  openScreenClip: () => Effect.succeed(true),
  openMacosPrivacySettings: () => Effect.succeed(true),
  copyText: () => Effect.void,
} satisfies ElectronShell.ElectronShellShape);

const electronThemeLayer = Layer.succeed(ElectronTheme.ElectronTheme, {
  shouldUseDarkColors: Effect.succeed(false),
  setSource: () => Effect.void,
  onUpdated: () => Effect.void,
} satisfies ElectronTheme.ElectronThemeShape);

function makeDesktopEnvironmentLayer(
  platform: NodeJS.Platform = "darwin",
  env: Readonly<Record<string, string | undefined>> = {},
) {
  return DesktopEnvironment.layer({ ...environmentInput, platform }).pipe(
    Layer.provide(
      Layer.mergeAll(
        NodeServices.layer,
        DesktopConfig.layerTest({
          T3CODE_PORT: "3773",
          VITE_DEV_SERVER_URL: "http://127.0.0.1:5733",
          ...env,
        }),
      ),
    ),
  );
}

function makeTestLayer(input: {
  readonly window: Electron.BrowserWindow;
  readonly createCount: Ref.Ref<number>;
  readonly mainWindow: Ref.Ref<Option.Option<Electron.BrowserWindow>>;
  readonly platform?: NodeJS.Platform;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly createOptions?: Ref.Ref<ReadonlyArray<Electron.BrowserWindowConstructorOptions>>;
  readonly electronGlobalShortcut?: ElectronGlobalShortcut.ElectronGlobalShortcutShape;
  readonly electronMenu?: ElectronMenu.ElectronMenuShape;
  readonly electronShell?: ElectronShell.ElectronShellShape;
  readonly electronSpelling?: ElectronSpelling.ElectronSpellingShape;
  readonly appQuitCalls?: Ref.Ref<number>;
  readonly initialRunningThreadCount?: number;
  readonly previewSession?: PreviewSession.PreviewSessionShape;
  readonly previewScopes?: PreviewScopes.PreviewScopesShape;
  /** Leave the window gate shut, as if startup were still building menus and IPC. */
  readonly startupInProgress?: boolean;
  readonly guests?: ReadonlyArray<Electron.WebContents>;
  readonly previewAutomation?: Partial<PreviewAutomation.PreviewAutomation["Service"]>;
  readonly showMessageBox?: ElectronDialog.ElectronDialogShape["showMessageBox"];
  /** The app's state, for a test that changes it while the window lives. */
  readonly desktopState?: DesktopState.DesktopStateShape;
  readonly startupStatusWindow?: Partial<DesktopStartupStatusWindow.DesktopStartupStatusWindowShape>;
  readonly electronTheme?: ElectronTheme.ElectronThemeShape;
  /** The screen the window is on, and what tells the app it changed. */
  readonly screen?: { workArea: Electron.Rectangle; changed: () => void };
  /** Counts the times the window is brought back (shown and focused). */
  readonly reveals?: Ref.Ref<number>;
}) {
  const themeLayer = input.electronTheme
    ? Layer.succeed(ElectronTheme.ElectronTheme, input.electronTheme)
    : electronThemeLayer;
  const desktopStateLayer =
    input.desktopState !== undefined
      ? Layer.succeed(DesktopState.DesktopState, input.desktopState)
      : input.initialRunningThreadCount === undefined
        ? DesktopState.layer
        : Layer.effect(
            DesktopState.DesktopState,
            Effect.all({
              backendReady: Ref.make(false),
              mainWindowOpened: Ref.make(false),
              startupFailurePromptOpen: Ref.make(false),
              quitting: Ref.make(false),
              localRunningThreadCount: Ref.make(input.initialRunningThreadCount),
              activeScheduledTaskCount: Ref.make(0),
              workingScheduledRunCount: Ref.make(0),
              runInBackground: Ref.make(false),
              localBusyTerminalCount: Ref.make(0),
            }),
          );
  const electronWindowLayer = Layer.succeed(ElectronWindow.ElectronWindow, {
    workAreaSize: Effect.sync(() => input.screen?.workArea ?? { width: 1920, height: 1080 }),
    workAreaOf: () =>
      Effect.sync(() => input.screen?.workArea ?? { x: 0, y: 0, width: 1920, height: 1080 }),
    onDisplaysChanged: (listener) =>
      Effect.sync(() => {
        if (input.screen) input.screen.changed = listener;
        return () => {};
      }),
    create: (options) =>
      Effect.gen(function* () {
        yield* Ref.update(input.createCount, (count) => count + 1);
        if (input.createOptions) {
          yield* Ref.update(input.createOptions, (entries) => [...entries, options]);
        }
        return input.window;
      }),
    main: Ref.get(input.mainWindow),
    currentMainOrFirst: Ref.get(input.mainWindow),
    focusedMainOrFirst: Ref.get(input.mainWindow),
    setMain: (window) => Ref.set(input.mainWindow, Option.some(window)),
    clearMain: () => Ref.set(input.mainWindow, Option.none()),
    reveal: () =>
      input.reveals === undefined ? Effect.void : Ref.update(input.reveals, (count) => count + 1),
    guestsOf: () => Effect.succeed(input.guests ?? []),
    sendAll: () => Effect.void,
    destroyAll: Effect.void,
    syncAllAppearance: (sync) => sync(input.window),
  } satisfies ElectronWindow.ElectronWindowShape);

  const windowLayer = DesktopWindow.layer.pipe(
    Layer.provideMerge(
      input.startupStatusWindow
        ? Layer.succeed(DesktopStartupStatusWindow.DesktopStartupStatusWindow, {
            show: () => Effect.void,
            updateIfOpen: () => Effect.void,
            focusIfOpen: Effect.void,
            revealForActivation: Effect.void,
            close: Effect.void,
            syncAppearance: Effect.void,
            isOpen: Effect.succeed(false),
            ...input.startupStatusWindow,
          })
        : DesktopStartupStatusWindow.layerNoop,
    ),
    Layer.provideMerge(DesktopThemeAppearance.layerTest().pipe(Layer.provide(themeLayer))),
    Layer.provide(
      Layer.mergeAll(
        desktopAssetsLayer,
        makeDesktopEnvironmentLayer(input.platform, input.env),
        desktopServerExposureLayer,
        desktopStateLayer,
        NodeServices.layer,
        Layer.succeed(ElectronApp.ElectronApp, {
          metadata: Effect.die("unexpected metadata read"),
          name: Effect.succeed("Threadlines"),
          whenReady: Effect.void,
          quit: input.appQuitCalls
            ? Ref.update(input.appQuitCalls, (count) => count + 1)
            : Effect.void,
          exit: () => Effect.void,
          relaunch: () => Effect.void,
          setPath: () => Effect.void,
          setName: () => Effect.void,
          setAboutPanelOptions: () => Effect.void,
          setAppUserModelId: () => Effect.void,
          setDesktopName: () => Effect.void,
          setDockIcon: () => Effect.void,
          setDockBadge: () => Effect.void,
          bounceDock: () => Effect.die("unexpected dock bounce"),
          focus: Effect.void,
          cancelDockBounce: () => Effect.void,
          appendCommandLineSwitch: () => Effect.void,
          setAsDefaultProtocolClient: () => Effect.succeed(true),
          on: () => Effect.void,
        } satisfies ElectronApp.ElectronAppShape),
        input.electronMenu
          ? Layer.succeed(ElectronMenu.ElectronMenu, input.electronMenu)
          : electronMenuLayer,
        input.electronGlobalShortcut
          ? Layer.succeed(
              ElectronGlobalShortcut.ElectronGlobalShortcut,
              input.electronGlobalShortcut,
            )
          : electronGlobalShortcutLayer,
        input.electronShell
          ? Layer.succeed(ElectronShell.ElectronShell, input.electronShell)
          : electronShellLayer,
        Layer.succeed(
          ElectronSpelling.ElectronSpelling,
          input.electronSpelling ?? { platformSuggestionsFor: () => Effect.succeed([]) },
        ),
        themeLayer,
        electronWindowLayer,
        Layer.succeed(PreviewAutomation.PreviewAutomation, {
          // A new tab is attached to as it appears; these fake pages have no debugger.
          attachAhead: () => Effect.die("no debugger on a fake page"),
          refreshWindowVisibility: () => Effect.void,
          guardPopup: () => Effect.void,
          allowSite: () => Effect.void,
          trustCertificate: () => Effect.void,
          ...input.previewAutomation,
        } as PreviewAutomation.PreviewAutomation["Service"]),
        PreviewPopups.layer,
        Layer.succeed(ElectronDialog.ElectronDialog, {
          pickFolder: () => Effect.die("unexpected folder picker"),
          confirm: () => Effect.die("unexpected confirm"),
          showMessageBox: input.showMessageBox ?? (() => Effect.die("unexpected message box")),
          showErrorBox: () => Effect.void,
        } satisfies ElectronDialog.ElectronDialogShape),
        Layer.succeed(
          PreviewScopes.PreviewScopes,
          input.previewScopes ?? PreviewScopes.makePreviewScopeRegistry(),
        ),
        Layer.succeed(
          PreviewSession.PreviewSession,
          input.previewSession ?? {
            getSession: () => Effect.succeed({} as Electron.Session),
            clearCache: () => Effect.void,
            clearDiskCaches: () => Effect.void,
            activePartitions: Effect.succeed(new Set<string>()),
            clearBrowsingData: () => Effect.void,
            clearAllData: () => Effect.void,
            storedPartitions: Effect.succeed([]),
          },
        ),
      ),
    ),
  );
  if (input.startupInProgress) return windowLayer;
  const finishStartup = Layer.effectDiscard(
    Effect.gen(function* () {
      const desktopWindow = yield* DesktopWindow.DesktopWindow;
      yield* desktopWindow.allowMainWindowOpen;
    }),
  );
  return finishStartup.pipe(Layer.provideMerge(windowLayer));
}

const waitForMockCalls = (mock: { readonly mock: { readonly calls: ReadonlyArray<unknown> } }) =>
  Effect.promise(async () => {
    for (let attempt = 0; attempt < 100 && mock.mock.calls.length === 0; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  });

const waitForMockCallCount = (
  mock: { readonly mock: { readonly calls: ReadonlyArray<unknown> } },
  count: number,
) =>
  Effect.promise(async () => {
    for (let attempt = 0; attempt < 100 && mock.mock.calls.length < count; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  });

/** The quit question in the nth message the window was sent. */
const quitQuestionAt = (
  send: { readonly mock: { readonly calls: ReadonlyArray<ReadonlyArray<unknown>> } },
  index: number,
) => {
  const call = send.mock.calls[index];
  assert.equal(call?.[0], "desktop:quit-confirmation-request");
  return call?.[1] as DesktopQuitConfirmationRequest;
};

describe("defaultMainWindowSize", () => {
  it("opens at most of the screen, which is where people drag it anyway", () => {
    assert.deepStrictEqual(DesktopWindow.defaultMainWindowSize({ width: 1920, height: 1080 }), {
      width: 1728,
      height: 972,
    });
  });

  it("does not give a very large display a window the size of a wall", () => {
    const onSixK = DesktopWindow.defaultMainWindowSize({ width: 6016, height: 3384 });

    assert.strictEqual(onSixK.width, 2200);
    assert.strictEqual(onSixK.height, 1400);
  });

  it("never opens smaller than the window's own minimum, or larger than the screen", () => {
    // A cramped external display would otherwise produce a size Electron
    // silently enlarges, which is a default that never applies.
    assert.deepStrictEqual(DesktopWindow.defaultMainWindowSize({ width: 500, height: 680 }), {
      width: 480,
      height: 620,
    });
    // 1366x768 at 125% leaves less than the usual minimum height.
    assert.deepStrictEqual(DesktopWindow.defaultMainWindowSize({ width: 1093, height: 575 }), {
      width: 984,
      height: 575,
    });
  });
});

describe("workAreaFor", () => {
  const display = (x: number, height: number) => ({
    bounds: { x, y: 0, width: 1000, height },
    workArea: { x, y: 0, width: 1000, height: height - 40 },
  });
  const displays = [display(0, 1000), display(1000, 600)];

  it("is the screen a window is on, or all of those it spans", () => {
    const at = (x: number) =>
      ElectronWindow.workAreaFor({ x, y: 0, width: 800, height: 700 }, displays, displays[0]!);
    assert.deepStrictEqual(at(1100), { x: 1000, y: 0, width: 1000, height: 560 });
    assert.deepStrictEqual(at(600), { x: 0, y: 0, width: 2000, height: 960 });
    // Left where a screen used to be: the nearest one.
    assert.deepStrictEqual(at(5000), { x: 0, y: 0, width: 1000, height: 960 });
  });
});

describe("shouldRepointMainWindow", () => {
  it("leaves a development window on the dev server", () => {
    assert.isFalse(
      DesktopWindow.shouldRepointMainWindow({
        isDevelopment: true,
        currentUrl: "http://127.0.0.1:5733/",
        backendHttpBaseUrl: new URL("http://127.0.0.1:3774"),
      }),
    );
  });

  it("does not reload when the backend came back on the same port", () => {
    assert.isFalse(
      DesktopWindow.shouldRepointMainWindow({
        isDevelopment: false,
        currentUrl: "http://127.0.0.1:3773/threads/abc",
        backendHttpBaseUrl: new URL("http://127.0.0.1:3773"),
      }),
    );
  });

  it("reloads a window stranded on the backend's previous port", () => {
    assert.isTrue(
      DesktopWindow.shouldRepointMainWindow({
        isDevelopment: false,
        currentUrl: "http://127.0.0.1:3773/threads/abc",
        backendHttpBaseUrl: new URL("http://127.0.0.1:3774"),
      }),
    );
  });

  it("leaves a window that has not committed a URL yet alone", () => {
    assert.isFalse(
      DesktopWindow.shouldRepointMainWindow({
        isDevelopment: false,
        currentUrl: "",
        backendHttpBaseUrl: new URL("http://127.0.0.1:3774"),
      }),
    );
  });
});

describe("DesktopWindow", () => {
  /** A focused release window with two independently controlled native dialog replies. */
  const recoveryFixture = Effect.gen(function* () {
    const fake = makeFakeBrowserWindow({ currentUrl: "https://example.invalid/private" });
    vi.mocked(fake.window.isFocused).mockReturnValue(true);
    const crashed = vi.mocked(fake.window.webContents.isCrashed);
    const createCount = yield* Ref.make(0);
    const appQuitCalls = yield* Ref.make(0);
    const mainWindow = yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none());
    const desktopState = yield* Effect.gen(function* () {
      return yield* DesktopState.DesktopState;
    }).pipe(Effect.provide(DesktopState.layer));
    const first = Promise.withResolvers<Electron.MessageBoxReturnValue>();
    const second = Promise.withResolvers<Electron.MessageBoxReturnValue>();
    const signals: AbortSignal[] = [];
    const showMessageBox = vi.fn<ElectronDialog.ElectronDialogShape["showMessageBox"]>(() =>
      Effect.promise((signal) => {
        signals.push(signal);
        return signals.length === 1 ? first.promise : second.promise;
      }),
    );
    const layer = makeTestLayer({
      window: fake.window,
      platform: "win32",
      env: { VITE_DEV_SERVER_URL: undefined },
      desktopState,
      appQuitCalls,
      createCount,
      mainWindow,
      showMessageBox,
    });
    const open = Effect.gen(function* () {
      const desktop = yield* DesktopWindow.DesktopWindow;
      yield* desktop.handleBackendReady;
      fake.emitWebContents("did-finish-load");
      fake.loadURL.mockClear();
      fake.send.mockClear();
      crashed.mockReturnValue(true);
      return desktop;
    });
    const gone = (reason = "crashed") =>
      fake.emitWebContents("render-process-gone", {}, { reason, exitCode: 9 });
    return {
      fake,
      crashed,
      first,
      second,
      signals,
      showMessageBox,
      layer,
      open,
      gone,
      appQuitCalls,
      createCount,
      mainWindow,
      desktopState,
    };
  });
  const settle = Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 0)));

  // Each row describes a native reply and what changed before it arrived.
  it.effect.each([
    { name: "reloads only the main page on request", reply: 1, change: "none", loads: 1 },
    { name: "leaves the window alone on Cancel", reply: 0, change: "none", loads: 0 },
    { name: "drops the reply after navigation", reply: 1, change: "navigated", loads: 0 },
    { name: "drops the reply after closing", reply: 1, change: "closed", loads: 0 },
    { name: "drops the reply during shutdown", reply: 1, change: "stopping", loads: 0 },
    { name: "drops the reply for a replaced window", reply: 1, change: "replaced", loads: 0 },
    { name: "drops the reply after the renderer returns", reply: 1, change: "healthy", loads: 0 },
  ] as const)("after a Windows renderer exit, $name", (scenario) =>
    Effect.gen(function* () {
      const {
        fake,
        crashed,
        first,
        showMessageBox,
        layer,
        open,
        gone,
        appQuitCalls,
        createCount,
        mainWindow,
      } = yield* recoveryFixture;
      yield* Effect.gen(function* () {
        const desktop = yield* open;
        gone();
        // A second notice and the dialog taking focus must not open another box.
        gone();
        fake.emitWindow("blur");
        yield* waitForMockCalls(showMessageBox);
        const changes = {
          none: () => {},
          closed: () => fake.emitWindow("closed"),
          stopping: () => Effect.runSync(desktop.allowMainWindowClose),
          replaced: () => Effect.runSync(Ref.set(mainWindow, Option.none())),
          healthy: () => crashed.mockReturnValue(false),
          navigated: () =>
            fake.emitWebContents("did-start-navigation", {
              isMainFrame: true,
              isSameDocument: false,
            }),
        };
        changes[scenario.change]();

        first.resolve({ response: scenario.reply, checkboxChecked: false });
        yield* settle;

        assert.equal(showMessageBox.mock.calls.length, 1);
        const [options, owner] = showMessageBox.mock.calls[0]!;
        assert.equal(owner, fake.window);
        assert.equal(options.cancelId, 0);
        assert.equal(options.defaultId, 0);
        assert.deepEqual(options.buttons, ["Cancel", "Reload Window"]);
        assert.include(options.detail ?? "", "crashed");
        assert.include(options.detail ?? "", "9");
        assert.notInclude(JSON.stringify(options), "private");
        assert.deepEqual(
          fake.loadURL.mock.calls,
          [["http://127.0.0.1:3773/"]].slice(0, scenario.loads),
        );
        assert.equal(yield* Ref.get(appQuitCalls), 0);
        assert.equal(yield* Ref.get(createCount), 1);
        assert.equal(fake.send.mock.calls.length, 0);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect.each(["clean-exit", "launch-failed", "integrity-failure"])(
    "does not offer renderer recovery for %s",
    (reason) =>
      Effect.gen(function* () {
        const { fake, showMessageBox, layer, open, gone } = yield* recoveryFixture;
        yield* Effect.gen(function* () {
          yield* open;

          gone(reason);
          yield* settle;

          assert.equal(showMessageBox.mock.calls.length, 0);
          assert.equal(fake.loadURL.mock.calls.length, 0);
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect.each([
    { pause: "hide", resume: "show" },
    { pause: "minimize", resume: "restore" },
  ])("reoffers recovery once after $pause interrupts the question", ({ pause, resume }) =>
    Effect.gen(function* () {
      const { fake, first, second, signals, showMessageBox, layer, open, gone } =
        yield* recoveryFixture;
      yield* Effect.gen(function* () {
        yield* open;
        gone();
        yield* waitForMockCalls(showMessageBox);

        fake.emitWindow(pause);
        yield* settle;
        assert.equal(signals[0]?.aborted, true);
        assert.equal(showMessageBox.mock.calls.length, 1);
        fake.emitWindow(resume);
        fake.emitWindow("focus");
        first.resolve({ response: 1, checkboxChecked: false });
        yield* waitForMockCallCount(showMessageBox, 2);
        assert.equal(fake.loadURL.mock.calls.length, 0);
        second.resolve({ response: 0, checkboxChecked: false });
        yield* settle;
        fake.emitWindow("focus");

        assert.equal(showMessageBox.mock.calls.length, 2);
        assert.equal(fake.loadURL.mock.calls.length, 0);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect.each([
    { name: "waits for Retry before loading again", reply: 1, loads: 2 },
    { name: "stops on Cancel", reply: 0, loads: 1 },
  ])("after a failed recovery, $name", ({ reply, loads }) =>
    Effect.gen(function* () {
      const { fake, crashed, first, second, showMessageBox, layer, open, gone } =
        yield* recoveryFixture;
      yield* Effect.gen(function* () {
        yield* open;
        // Chromium can finish loading its own error page before rejecting the reload.
        fake.loadURL.mockImplementationOnce(() => {
          crashed.mockReturnValue(false);
          fake.emitWebContents("did-start-navigation", {
            isMainFrame: true,
            isSameDocument: false,
            url: "http://127.0.0.1:3773/",
          });
          fake.emitWebContents("did-finish-load");
          return Promise.reject(new Error("private failure"));
        });
        gone();
        first.resolve({ response: 1, checkboxChecked: false });
        yield* waitForMockCallCount(showMessageBox, 2);
        assert.equal(showMessageBox.mock.calls.length, 2);
        const [options, owner] = showMessageBox.mock.calls[1]!;
        assert.equal(owner, fake.window);
        assert.equal(options.defaultId, 0);
        assert.equal(options.cancelId, 0);
        assert.include(options.message, "couldn't reload");
        assert.notInclude(JSON.stringify(options), "private");
        assert.deepEqual(options.buttons, ["Cancel", "Retry"]);
        assert.equal(fake.loadURL.mock.calls.length, 1);

        second.resolve({ response: reply, checkboxChecked: false });
        yield* settle;

        assert.equal(fake.loadURL.mock.calls.length, loads);
        assert.equal(showMessageBox.mock.calls.length, 2);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("waits for a new answer if the backend went away before the reload", () =>
    Effect.gen(function* () {
      const { fake, first, second, showMessageBox, layer, open, gone, desktopState } =
        yield* recoveryFixture;
      yield* Effect.gen(function* () {
        yield* open;
        gone();
        yield* Ref.set(desktopState.backendReady, false);
        first.resolve({ response: 1, checkboxChecked: false });
        yield* waitForMockCallCount(showMessageBox, 2);
        assert.equal(showMessageBox.mock.calls.length, 2);
        assert.equal(fake.loadURL.mock.calls.length, 0);
        yield* Ref.set(desktopState.backendReady, true);

        second.resolve({ response: 1, checkboxChecked: false });
        yield* settle;

        assert.deepEqual(fake.loadURL.mock.calls, [["http://127.0.0.1:3773/"]]);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("does not open a development window until the backend is ready", () =>
    Effect.gen(function* () {
      const fakeWindow = makeFakeBrowserWindow();
      const createCount = yield* Ref.make(0);
      const mainWindow = yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none());
      const layer = makeTestLayer({
        window: fakeWindow.window,
        createCount,
        mainWindow,
      });

      yield* Effect.gen(function* () {
        const desktopWindow = yield* DesktopWindow.DesktopWindow;
        yield* desktopWindow.activate;
        assert.equal(yield* Ref.get(createCount), 0);

        yield* desktopWindow.handleBackendReady;
        assert.equal(yield* Ref.get(createCount), 1);
        assert.deepEqual(fakeWindow.loadURL.mock.calls[0], ["http://127.0.0.1:5733/"]);
        assert.equal(fakeWindow.openDevTools.mock.calls.length, 0);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect(
    "keeps a custom theme's window colors through a native appearance change, and System follows the OS",
    () =>
      Effect.gen(function* () {
        const fakeWindow = makeFakeBrowserWindow();
        const createCount = yield* Ref.make(0);
        const mainWindow = yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none());
        const sources: string[] = [];
        let osDark = false;
        const layer = makeTestLayer({
          window: fakeWindow.window,
          createCount,
          mainWindow,
          electronTheme: {
            shouldUseDarkColors: Effect.sync(() => osDark),
            setSource: (source) => Effect.sync(() => void sources.push(source)),
            onUpdated: () => Effect.void,
          },
        });
        const lastBackground = () =>
          (fakeWindow.window.setBackgroundColor as ReturnType<typeof vi.fn>).mock.calls.at(-1)?.[0];

        yield* Effect.gen(function* () {
          const desktopWindow = yield* DesktopWindow.DesktopWindow;
          const appearance = yield* DesktopThemeAppearance.DesktopThemeAppearance;
          yield* desktopWindow.handleBackendReady;

          // A dark custom theme sets its base and its own colors.
          yield* appearance.set({
            nativeSource: "dark",
            colors: { windowBackground: "#0a1029", titleBarSymbol: "#e7ecff" },
          });
          // The OS flips to light: the window keeps the theme's colors.
          yield* desktopWindow.syncAppearance;
          assert.equal(lastBackground(), "#0a1029");

          // Built-in System again: the OS drives the look.
          yield* appearance.set({ nativeSource: "system" });
          osDark = true;
          yield* desktopWindow.syncAppearance;
          assert.equal(lastBackground(), "#0a0a0a");
          assert.deepEqual(sources, ["dark", "system"]);
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect("holds a ready backend's window until startup allows it", () =>
    Effect.gen(function* () {
      const fakeWindow = makeFakeBrowserWindow();
      const createCount = yield* Ref.make(0);
      const mainWindow = yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none());
      const layer = makeTestLayer({
        window: fakeWindow.window,
        createCount,
        mainWindow,
        startupInProgress: true,
      });

      yield* Effect.gen(function* () {
        const desktopWindow = yield* DesktopWindow.DesktopWindow;
        // The backend answers while menus and IPC handlers are still being set up.
        const ready = yield* Effect.forkChild(desktopWindow.handleBackendReady);
        yield* Effect.yieldNow;
        yield* desktopWindow.activate;
        assert.equal(yield* Ref.get(createCount), 0);

        yield* desktopWindow.allowMainWindowOpen;
        yield* Fiber.join(ready);
        assert.equal(yield* Ref.get(createCount), 1);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("opens development DevTools only when explicitly requested", () =>
    Effect.gen(function* () {
      const fakeWindow = makeFakeBrowserWindow();
      const createCount = yield* Ref.make(0);
      const mainWindow = yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none());
      const layer = makeTestLayer({
        window: fakeWindow.window,
        createCount,
        mainWindow,
        env: {
          T3CODE_DESKTOP_OPEN_DEVTOOLS: "true",
        },
      });

      yield* Effect.gen(function* () {
        const desktopWindow = yield* DesktopWindow.DesktopWindow;
        yield* desktopWindow.handleBackendReady;

        assert.equal(fakeWindow.openDevTools.mock.calls.length, 1);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("uses exact frameless content geometry in marketing capture mode", () =>
    Effect.gen(function* () {
      const fakeWindow = makeFakeBrowserWindow();
      const createCount = yield* Ref.make(0);
      const createOptions = yield* Ref.make<
        ReadonlyArray<Electron.BrowserWindowConstructorOptions>
      >([]);
      const mainWindow = yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none());
      const layer = makeTestLayer({
        window: fakeWindow.window,
        createCount,
        createOptions,
        mainWindow,
        env: {
          THREADLINES_DESKTOP_MARKETING_CAPTURE: "true",
        },
      });

      yield* Effect.gen(function* () {
        const desktopWindow = yield* DesktopWindow.DesktopWindow;
        yield* desktopWindow.handleBackendReady;

        const [options] = yield* Ref.get(createOptions);
        assert.equal(options?.width, DesktopWindow.MARKETING_CAPTURE_CONTENT_SIZE.width);
        assert.equal(options?.height, DesktopWindow.MARKETING_CAPTURE_CONTENT_SIZE.height);
        assert.equal(options?.useContentSize, true);
        assert.equal(options?.frame, false);
        assert.equal(options?.resizable, false);
        assert.equal(options?.hasShadow, false);
        assert.deepEqual(fakeWindow.setContentSize.mock.calls, [
          [
            DesktopWindow.MARKETING_CAPTURE_CONTENT_SIZE.width,
            DesktopWindow.MARKETING_CAPTURE_CONTENT_SIZE.height,
          ],
        ]);
        assert.deepEqual(fakeWindow.setResizable.mock.calls, [[false]]);
        assert.equal(fakeWindow.center.mock.calls.length, 1);
        assert.deepEqual(fakeWindow.setWindowButtonVisibility.mock.calls, [[false]]);
        assert.equal(fakeWindow.maximize.mock.calls.length, 0);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("applies an accepted spellcheck suggestion without renderer notifications", () =>
    Effect.gen(function* () {
      const fakeWindow = makeFakeBrowserWindow();
      const createCount = yield* Ref.make(0);
      const mainWindow = yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none());
      const frame = {} as Electron.WebFrameMain;
      const popupTemplate = vi.fn((input: ElectronMenu.ElectronMenuTemplateInput) =>
        Effect.sync(() => {
          const [firstItem] = input.template;
          if (!firstItem?.click) {
            throw new Error("Expected first context menu item to accept the spelling suggestion.");
          }
          firstItem.click({} as Electron.MenuItem, fakeWindow.window, {} as KeyboardEvent);
        }),
      );
      const layer = makeTestLayer({
        window: fakeWindow.window,
        createCount,
        mainWindow,
        electronMenu: {
          setApplicationMenu: () => Effect.void,
          popupTemplate,
          showContextMenu: () => Effect.succeed(Option.none()),
        },
      });

      yield* Effect.gen(function* () {
        const desktopWindow = yield* DesktopWindow.DesktopWindow;
        yield* desktopWindow.handleBackendReady;

        const preventDefault = vi.fn();
        fakeWindow.emitWebContents("context-menu", { preventDefault }, {
          misspelledWord: "speeling",
          dictionarySuggestions: ["spelling"],
          linkURL: "",
          mediaType: "none",
          editFlags: {
            canUndo: false,
            canRedo: false,
            canCut: true,
            canCopy: true,
            canPaste: true,
            canDelete: false,
            canSelectAll: true,
            canEditRichly: false,
          },
          frame,
          menuSourceType: "mouse",
        } satisfies Partial<Electron.ContextMenuParams>);
        yield* waitForMockCalls(popupTemplate);

        assert.equal(preventDefault.mock.calls.length, 1);
        assert.equal(popupTemplate.mock.calls.length, 1);
        assert.equal(popupTemplate.mock.calls[0]?.[0].frame, frame);
        assert.equal(popupTemplate.mock.calls[0]?.[0].sourceType, "mouse");
        assert.deepEqual(fakeWindow.replaceMisspelling.mock.calls, [["spelling"]]);
        assert.equal(fakeWindow.webContentsFocus.mock.calls.length, 1);
        assert.deepEqual(fakeWindow.send.mock.calls, []);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("recovers platform spelling suggestions when Chromium provides none", () =>
    Effect.gen(function* () {
      const fakeWindow = makeFakeBrowserWindow();
      const createCount = yield* Ref.make(0);
      const mainWindow = yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none());
      const platformSuggestionsFor = vi.fn((_word: string) =>
        Effect.succeed<ReadonlyArray<string>>(["I've", "Ive"]),
      );
      const popupTemplate = vi.fn((input: ElectronMenu.ElectronMenuTemplateInput) =>
        Effect.sync(() => {
          const [firstItem] = input.template;
          if (!firstItem?.click) {
            throw new Error("Expected first context menu item to accept the spelling suggestion.");
          }
          firstItem.click({} as Electron.MenuItem, fakeWindow.window, {} as KeyboardEvent);
        }),
      );
      const layer = makeTestLayer({
        window: fakeWindow.window,
        createCount,
        mainWindow,
        electronMenu: {
          setApplicationMenu: () => Effect.void,
          popupTemplate,
          showContextMenu: () => Effect.succeed(Option.none()),
        },
        electronSpelling: { platformSuggestionsFor },
      });

      yield* Effect.gen(function* () {
        const desktopWindow = yield* DesktopWindow.DesktopWindow;
        yield* desktopWindow.handleBackendReady;

        fakeWindow.emitWebContents("context-menu", { preventDefault: vi.fn() }, {
          misspelledWord: "ive",
          dictionarySuggestions: [],
          linkURL: "",
          mediaType: "none",
          editFlags: {
            canUndo: false,
            canRedo: false,
            canCut: true,
            canCopy: true,
            canPaste: true,
            canDelete: false,
            canSelectAll: true,
            canEditRichly: false,
          },
          frame: {} as Electron.WebFrameMain,
          menuSourceType: "mouse",
        } satisfies Partial<Electron.ContextMenuParams>);
        yield* waitForMockCalls(popupTemplate);

        assert.deepEqual(platformSuggestionsFor.mock.calls, [["ive"]]);
        assert.equal(popupTemplate.mock.calls.length, 1);
        const template = popupTemplate.mock.calls[0]?.[0].template ?? [];
        assert.equal(template[0]?.label, "I've");
        assert.equal(template[1]?.label, "Ive");
        assert.isFalse(template.some((item) => item.label === "No suggestions"));
        assert.deepEqual(fakeWindow.replaceMisspelling.mock.calls, [["I've"]]);
        assert.equal(fakeWindow.webContentsFocus.mock.calls.length, 1);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("only opens the newest spelling menu when platform lookups overlap", () =>
    Effect.gen(function* () {
      const fakeWindow = makeFakeBrowserWindow();
      const createCount = yield* Ref.make(0);
      const mainWindow = yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none());
      const firstSuggestions = yield* Deferred.make<ReadonlyArray<string>>();
      const secondSuggestions = yield* Deferred.make<ReadonlyArray<string>>();
      const platformSuggestionsFor = vi.fn((word: string) =>
        Deferred.await(word === "firstt" ? firstSuggestions : secondSuggestions),
      );
      const popupTemplate = vi.fn((_input: ElectronMenu.ElectronMenuTemplateInput) => Effect.void);
      const layer = makeTestLayer({
        window: fakeWindow.window,
        createCount,
        mainWindow,
        electronMenu: {
          setApplicationMenu: () => Effect.void,
          popupTemplate,
          showContextMenu: () => Effect.succeed(Option.none()),
        },
        electronSpelling: { platformSuggestionsFor },
      });

      yield* Effect.gen(function* () {
        const desktopWindow = yield* DesktopWindow.DesktopWindow;
        yield* desktopWindow.handleBackendReady;

        const contextMenuParams = (misspelledWord: string) =>
          ({
            misspelledWord,
            dictionarySuggestions: [],
            linkURL: "",
            mediaType: "none",
            editFlags: {
              canUndo: false,
              canRedo: false,
              canCut: true,
              canCopy: true,
              canPaste: true,
              canDelete: false,
              canSelectAll: true,
              canEditRichly: false,
            },
            frame: {} as Electron.WebFrameMain,
            menuSourceType: "mouse",
          }) satisfies Partial<Electron.ContextMenuParams>;

        fakeWindow.emitWebContents(
          "context-menu",
          { preventDefault: vi.fn() },
          contextMenuParams("firstt"),
        );
        fakeWindow.emitWebContents(
          "context-menu",
          { preventDefault: vi.fn() },
          contextMenuParams("secondd"),
        );

        yield* Deferred.succeed(secondSuggestions, ["second"]);
        yield* waitForMockCalls(popupTemplate);
        assert.equal(popupTemplate.mock.calls.length, 1);
        assert.equal(popupTemplate.mock.calls[0]?.[0].template[0]?.label, "second");

        yield* Deferred.succeed(firstSuggestions, ["first"]);
        yield* Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, 0)));
        assert.equal(popupTemplate.mock.calls.length, 1);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("falls back to No suggestions when the platform has none either", () =>
    Effect.gen(function* () {
      const fakeWindow = makeFakeBrowserWindow();
      const createCount = yield* Ref.make(0);
      const mainWindow = yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none());
      const popupTemplate = vi.fn((_input: ElectronMenu.ElectronMenuTemplateInput) => Effect.void);
      const layer = makeTestLayer({
        window: fakeWindow.window,
        createCount,
        mainWindow,
        electronMenu: {
          setApplicationMenu: () => Effect.void,
          popupTemplate,
          showContextMenu: () => Effect.succeed(Option.none()),
        },
        electronSpelling: { platformSuggestionsFor: () => Effect.succeed([]) },
      });

      yield* Effect.gen(function* () {
        const desktopWindow = yield* DesktopWindow.DesktopWindow;
        yield* desktopWindow.handleBackendReady;

        fakeWindow.emitWebContents("context-menu", { preventDefault: vi.fn() }, {
          misspelledWord: "ive",
          dictionarySuggestions: [],
          linkURL: "",
          mediaType: "none",
          editFlags: {
            canUndo: false,
            canRedo: false,
            canCut: true,
            canCopy: true,
            canPaste: true,
            canDelete: false,
            canSelectAll: true,
            canEditRichly: false,
          },
          frame: {} as Electron.WebFrameMain,
          menuSourceType: "mouse",
        } satisfies Partial<Electron.ContextMenuParams>);
        yield* waitForMockCalls(popupTemplate);

        const template = popupTemplate.mock.calls[0]?.[0].template ?? [];
        assert.equal(template[0]?.label, "No suggestions");
        assert.equal(template[0]?.enabled, false);
        assert.deepEqual(fakeWindow.replaceMisspelling.mock.calls, []);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("offers copy for text selected in a preview page and copies from that page", () =>
    Effect.gen(function* () {
      const fakeWindow = makeFakeBrowserWindow();
      const createCount = yield* Ref.make(0);
      const mainWindow = yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none());
      const popupTemplate = vi.fn((input: ElectronMenu.ElectronMenuTemplateInput) =>
        Effect.sync(() => {
          const copy = input.template.find((item) => item.label === "Copy");
          copy?.click?.({} as Electron.MenuItem, fakeWindow.window, {} as KeyboardEvent);
        }),
      );
      const layer = makeTestLayer({
        window: fakeWindow.window,
        createCount,
        mainWindow,
        electronMenu: {
          setApplicationMenu: () => Effect.void,
          popupTemplate,
          showContextMenu: () => Effect.succeed(Option.none()),
        },
      });

      yield* Effect.gen(function* () {
        const desktopWindow = yield* DesktopWindow.DesktopWindow;
        yield* desktopWindow.handleBackendReady;

        const guestHandlers = new Map<string, (...args: unknown[]) => void>();
        const guest = {
          on: vi.fn((eventName: string, listener: (...args: unknown[]) => void) => {
            guestHandlers.set(eventName, listener);
          }),
          isDestroyed: () => false,
          copy: vi.fn(),
          setWindowOpenHandler: vi.fn(),
        };
        fakeWindow.emitWebContents("did-attach-webview", {}, guest);

        const preventDefault = vi.fn();
        guestHandlers.get("context-menu")?.({ preventDefault }, {
          misspelledWord: "",
          dictionarySuggestions: [],
          linkURL: "",
          mediaType: "none",
          editFlags: {
            canUndo: false,
            canRedo: false,
            canCut: false,
            canCopy: true,
            canPaste: false,
            canDelete: false,
            canSelectAll: true,
            canEditRichly: false,
          },
          frame: {} as Electron.WebFrameMain,
          menuSourceType: "mouse",
        } satisfies Partial<Electron.ContextMenuParams>);
        yield* waitForMockCalls(popupTemplate);

        assert.equal(preventDefault.mock.calls.length, 1);
        const template = popupTemplate.mock.calls[0]?.[0].template ?? [];
        assert.equal(template.find((item) => item.label === "Copy")?.enabled, true);
        assert.equal(template.find((item) => item.label === "Paste")?.enabled, false);
        assert.equal(guest.copy.mock.calls.length, 1);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("turns a preview page's new windows into panel tabs and never opens one", () =>
    Effect.gen(function* () {
      const fakeWindow = makeFakeBrowserWindow();
      const createCount = yield* Ref.make(0);
      const mainWindow = yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none());
      const popupTemplate = vi.fn((input: ElectronMenu.ElectronMenuTemplateInput) =>
        Effect.sync(() => {
          const openInTab = input.template.find((item) => item.label === "Open Link in New Tab");
          openInTab?.click?.({} as Electron.MenuItem, fakeWindow.window, {} as KeyboardEvent);
        }),
      );
      const layer = makeTestLayer({
        window: fakeWindow.window,
        createCount,
        mainWindow,
        electronMenu: {
          setApplicationMenu: () => Effect.void,
          popupTemplate,
          showContextMenu: () => Effect.succeed(Option.none()),
        },
      });

      yield* Effect.gen(function* () {
        const desktopWindow = yield* DesktopWindow.DesktopWindow;
        yield* desktopWindow.handleBackendReady;

        const guestHandlers = new Map<string, (...args: unknown[]) => void>();
        let windowOpenHandler: Parameters<
          Electron.WebContents["setWindowOpenHandler"]
        >[0] = () => ({ action: "allow" });
        const guest = {
          id: 7,
          session: {},
          on: vi.fn((eventName: string, listener: (...args: unknown[]) => void) => {
            guestHandlers.set(eventName, listener);
          }),
          isDestroyed: () => false,
          setWindowOpenHandler: vi.fn((handler: typeof windowOpenHandler) => {
            windowOpenHandler = handler;
          }),
        };
        fakeWindow.emitWebContents("did-attach-webview", {}, guest);

        const pageOpens = (
          url: string,
          disposition: Electron.HandlerDetails["disposition"],
          features = "",
        ) =>
          windowOpenHandler({
            url,
            disposition,
            frameName: "",
            features,
            referrer: { url: "", policy: "default" },
          });
        // A sign-in pop-up, asked for with window features, gets a window of
        // its own so it can answer the page; it never becomes a tab.
        const signIn = pageOpens(
          "https://accounts.example.com/o/auth",
          "new-window",
          "width=500,height=600",
        );
        assert.equal(signIn.action, "allow");
        assert.equal(typeof (signIn as { createWindow?: unknown }).createWindow, "function");
        assert.deepEqual(pageOpens("https://example.com/docs", "foreground-tab"), {
          action: "deny",
        });
        assert.deepEqual(pageOpens("https://example.com/later", "background-tab"), {
          action: "deny",
        });
        // A Shift-click (new-window without features or custom name) is still a
        // panel tab, while an about:blank window.open() gets a real pop-up window
        // so sign-in libraries can redirect it after an async fetch.
        assert.deepEqual(pageOpens("https://example.com/sign-in", "new-window"), {
          action: "deny",
        });
        const blankPopup = pageOpens("about:blank", "foreground-tab");
        assert.equal(blankPopup.action, "allow");
        assert.equal(typeof (blankPopup as { createWindow?: unknown }).createWindow, "function");
        // A page opening tabs in a loop gets a burst, not one per call: five
        // went above (two pop-ups + three tabs), so one more and then nothing.
        for (let index = 0; index < 20; index += 1) {
          pageOpens(`https://example.com/loop-${index}`, "foreground-tab");
        }

        guestHandlers.get("context-menu")?.({ preventDefault: vi.fn() }, {
          misspelledWord: "",
          dictionarySuggestions: [],
          linkURL: "https://example.com/menu",
          mediaType: "none",
          editFlags: {
            canUndo: false,
            canRedo: false,
            canCut: false,
            canCopy: false,
            canPaste: false,
            canDelete: false,
            canSelectAll: true,
            canEditRichly: false,
          },
          frame: {} as Electron.WebFrameMain,
          menuSourceType: "mouse",
        } satisfies Partial<Electron.ContextMenuParams>);
        yield* waitForMockCalls(popupTemplate);

        const opened = fakeWindow.send.mock.calls
          .filter(([channel]) => channel === IpcChannels.PREVIEW_OPEN_TAB_CHANNEL)
          .map(([, request]) => request);
        assert.deepEqual(opened, [
          { webContentsId: 7, url: "https://example.com/docs", background: false },
          { webContentsId: 7, url: "https://example.com/later", background: true },
          { webContentsId: 7, url: "https://example.com/sign-in", background: false },
          { webContentsId: 7, url: "https://example.com/loop-0", background: false },
          // The menu is the user asking, so it never runs out.
          { webContentsId: 7, url: "https://example.com/menu", background: true },
        ]);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("restores maximized windows from persisted state", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "threadlines-window-state-",
      });
      const stateDir = path.join(baseDir, "dev");
      const windowStatePath = path.join(stateDir, "window-state.json");
      const fakeWindow = makeFakeBrowserWindow({
        bounds: { x: 0, y: 0, width: 1920, height: 1040 },
        normalBounds: { x: 120, y: 80, width: 960, height: 720 },
        isMaximized: true,
      });
      const createCount = yield* Ref.make(0);
      const createOptions = yield* Ref.make<
        ReadonlyArray<Electron.BrowserWindowConstructorOptions>
      >([]);
      const mainWindow = yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none());
      const layer = makeTestLayer({
        window: fakeWindow.window,
        createCount,
        createOptions,
        mainWindow,
        env: {
          THREADLINES_HOME: baseDir,
        },
      });

      yield* Effect.gen(function* () {
        const desktopWindow = yield* DesktopWindow.DesktopWindow;
        yield* fileSystem.makeDirectory(stateDir, { recursive: true });
        yield* fileSystem.writeFileString(
          windowStatePath,
          `{"width":960,"height":720,"isMaximized":true}`,
        );

        yield* desktopWindow.handleBackendReady;
        const [options] = yield* Ref.get(createOptions);
        assert.equal(options?.width, 960);
        assert.equal(options?.height, 720);
        assert.equal(fakeWindow.maximize.mock.calls.length, 1);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("keeps the window inside a small screen, also when the screen changes", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "threadlines-window-state-small-",
      });
      const stateDir = path.join(baseDir, "dev");
      const fakeWindow = makeFakeBrowserWindow({
        bounds: { x: 100, y: 60, width: 900, height: 900 },
      });
      const createCount = yield* Ref.make(0);
      const createOptions = yield* Ref.make<
        ReadonlyArray<Electron.BrowserWindowConstructorOptions>
      >([]);
      const mainWindow = yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none());
      const small = { x: 0, y: 0, width: 1093, height: 575 };
      const screen = { workArea: small, changed: () => {} };
      const layer = makeTestLayer({
        window: fakeWindow.window,
        createCount,
        createOptions,
        mainWindow,
        screen,
        env: { THREADLINES_HOME: baseDir },
      });

      yield* Effect.gen(function* () {
        const desktopWindow = yield* DesktopWindow.DesktopWindow;
        yield* fileSystem.makeDirectory(stateDir, { recursive: true });
        // Saved on a larger screen.
        yield* fileSystem.writeFileString(
          path.join(stateDir, "window-state.json"),
          `{"width":960,"height":1000,"isMaximized":false}`,
        );
        yield* desktopWindow.handleBackendReady;
        const [options] = yield* Ref.get(createOptions);
        assert.deepInclude(options, { width: 960, height: 575, minWidth: 480, minHeight: 575 });

        // Dragged to a larger screen: the usual minimum is back, the size stays.
        screen.workArea = { x: 0, y: 0, width: 1920, height: 1040 };
        fakeWindow.emitWindow("move");
        assert.deepEqual(fakeWindow.setMinimumSize.mock.calls, [[480, 620]]);
        assert.equal(fakeWindow.setBounds.mock.calls.length, 0);

        // That screen is scaled up under it.
        screen.workArea = small;
        screen.changed();
        assert.deepEqual(fakeWindow.setMinimumSize.mock.lastCall, [480, 575]);
        assert.deepEqual(fakeWindow.setBounds.mock.calls, [
          [{ x: 100, y: 0, width: 900, height: 575 }],
        ]);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("defers maximize until ready-to-show on Windows so show: false is preserved", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "threadlines-window-state-win-",
      });
      const stateDir = path.join(baseDir, "dev");
      const windowStatePath = path.join(stateDir, "window-state.json");
      const fakeWindow = makeFakeBrowserWindow({
        bounds: { x: 0, y: 0, width: 1920, height: 1040 },
        normalBounds: { x: 120, y: 80, width: 960, height: 720 },
        isMaximized: true,
      });
      const createCount = yield* Ref.make(0);
      const mainWindow = yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none());
      const layer = makeTestLayer({
        window: fakeWindow.window,
        createCount,
        mainWindow,
        platform: "win32",
        env: {
          THREADLINES_HOME: baseDir,
        },
      });

      yield* Effect.gen(function* () {
        const desktopWindow = yield* DesktopWindow.DesktopWindow;
        yield* fileSystem.makeDirectory(stateDir, { recursive: true });
        yield* fileSystem.writeFileString(
          windowStatePath,
          `{"width":960,"height":720,"isMaximized":true}`,
        );

        yield* desktopWindow.handleBackendReady;
        assert.equal(fakeWindow.maximize.mock.calls.length, 0);
        fakeWindow.emitWindow("ready-to-show");
        yield* Effect.yieldNow;
        assert.equal(fakeWindow.maximize.mock.calls.length, 1);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("keeps the main window open while a running-session quit is confirmed", () =>
    Effect.gen(function* () {
      const fakeWindow = makeFakeBrowserWindow({
        bounds: { x: 0, y: 0, width: Number.NaN, height: 780 },
      });
      const createCount = yield* Ref.make(0);
      const mainWindow = yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none());
      const appQuitCalls = yield* Ref.make(0);
      const layer = makeTestLayer({
        window: fakeWindow.window,
        createCount,
        mainWindow,
        appQuitCalls,
        initialRunningThreadCount: 1,
        platform: "win32",
      });

      yield* Effect.gen(function* () {
        const desktopWindow = yield* DesktopWindow.DesktopWindow;
        yield* desktopWindow.handleBackendReady;

        const blockedClose = { preventDefault: vi.fn() };
        fakeWindow.emitWindow("close", blockedClose);
        yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 0)));

        assert.equal(blockedClose.preventDefault.mock.calls.length, 1);
        assert.equal(yield* Ref.get(appQuitCalls), 1);

        yield* desktopWindow.allowMainWindowClose;
        const allowedClose = { preventDefault: vi.fn() };
        fakeWindow.emitWindow("close", allowedClose);
        assert.equal(allowedClose.preventDefault.mock.calls.length, 0);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("round-trips a styled quit confirmation through the renderer", () =>
    Effect.gen(function* () {
      const fakeWindow = makeFakeBrowserWindow();
      const createCount = yield* Ref.make(0);
      const mainWindow = yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none());
      const layer = makeTestLayer({ window: fakeWindow.window, createCount, mainWindow });

      yield* Effect.gen(function* () {
        const desktopWindow = yield* DesktopWindow.DesktopWindow;
        yield* desktopWindow.handleBackendReady;
        const confirmation = yield* Effect.forkChild(
          desktopWindow.requestQuitConfirmation({
            runningThreadCount: 2,
            busyTerminalCount: 0,
            activeScheduledTaskCount: 0,
          }),
        );
        yield* waitForMockCallCount(fakeWindow.send, 1);

        const question = quitQuestionAt(fakeWindow.send, 0);
        assert.equal(question.runningThreadCount, 2);

        yield* desktopWindow.quitConfirmationShown(question.requestId);
        yield* desktopWindow.resolveQuitConfirmation(true);
        assert.equal(yield* Fiber.join(confirmation), true);
        // Settled: the page is told to drop the question.
        assert.deepEqual(fakeWindow.send.mock.calls.at(-1), [
          "desktop:quit-confirmation-request",
          null,
        ]);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("hides the window on macOS instead of closing it, until the app quits", () =>
    Effect.gen(function* () {
      const fakeWindow = makeFakeBrowserWindow();
      const createCount = yield* Ref.make(0);
      const mainWindow = yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none());
      const layer = makeTestLayer({
        window: fakeWindow.window,
        createCount,
        mainWindow,
        platform: "darwin",
      });

      yield* Effect.gen(function* () {
        const desktopWindow = yield* DesktopWindow.DesktopWindow;
        yield* desktopWindow.handleBackendReady;

        const close = { preventDefault: vi.fn() };
        fakeWindow.emitWindow("close", close);
        assert.equal(close.preventDefault.mock.calls.length, 1);
        assert.equal(fakeWindow.hide.mock.calls.length, 1);

        yield* desktopWindow.allowMainWindowClose;
        const quitClose = { preventDefault: vi.fn() };
        fakeWindow.emitWindow("close", quitClose);
        assert.equal(quitClose.preventDefault.mock.calls.length, 0);
        assert.equal(fakeWindow.hide.mock.calls.length, 1);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect(
    "on Windows, closing hides to the tray only when asked, and a quit or update install still closes",
    () =>
      Effect.gen(function* () {
        const fakeWindow = makeFakeBrowserWindow();
        const createCount = yield* Ref.make(0);
        const mainWindow = yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none());
        const state: DesktopState.DesktopStateShape = {
          backendReady: yield* Ref.make(false),
          mainWindowOpened: yield* Ref.make(false),
          startupFailurePromptOpen: yield* Ref.make(false),
          quitting: yield* Ref.make(false),
          localRunningThreadCount: yield* Ref.make(0),
          activeScheduledTaskCount: yield* Ref.make(0),
          workingScheduledRunCount: yield* Ref.make(0),
          runInBackground: yield* Ref.make(false),
          localBusyTerminalCount: yield* Ref.make(0),
        };
        const layer = makeTestLayer({
          window: fakeWindow.window,
          createCount,
          mainWindow,
          platform: "win32",
          desktopState: state,
        });

        yield* Effect.gen(function* () {
          const desktopWindow = yield* DesktopWindow.DesktopWindow;
          yield* desktopWindow.handleBackendReady;

          // Not asked: closing the window closes it, as it always has.
          const plain = { preventDefault: vi.fn() };
          fakeWindow.emitWindow("close", plain);
          assert.equal(plain.preventDefault.mock.calls.length, 0);
          assert.equal(fakeWindow.hide.mock.calls.length, 0);

          // "Keep running in the background": closing hides it instead.
          yield* Ref.set(state.runInBackground, true);
          const hidden = { preventDefault: vi.fn() };
          fakeWindow.emitWindow("close", hidden);
          assert.equal(hidden.preventDefault.mock.calls.length, 1);
          assert.equal(fakeWindow.hide.mock.calls.length, 1);

          // Quitting from the tray, or installing an update, sets quitting:
          // the close goes through.
          yield* Ref.set(state.quitting, true);
          const quitting = { preventDefault: vi.fn() };
          fakeWindow.emitWindow("close", quitting);
          assert.equal(quitting.preventDefault.mock.calls.length, 0);
          assert.equal(fakeWindow.hide.mock.calls.length, 1);
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect("mutes the browser panel while hidden and gives back only the sound it took", () =>
    Effect.gen(function* () {
      const makeGuest = (id: number, muted: boolean) => {
        let audioMuted = muted;
        const setAudioMuted = vi.fn((next: boolean) => {
          audioMuted = next;
        });
        return {
          guest: {
            id,
            isAudioMuted: () => audioMuted,
            isDestroyed: () => false,
            on: vi.fn(),
            setAudioMuted,
            setWindowOpenHandler: vi.fn(),
          } as unknown as Electron.WebContents,
          setAudioMuted,
        };
      };
      const playing = makeGuest(1, false);
      const mutedByUser = makeGuest(2, true);
      const fakeWindow = makeFakeBrowserWindow();
      const createCount = yield* Ref.make(0);
      const mainWindow = yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none());
      const layer = makeTestLayer({
        window: fakeWindow.window,
        createCount,
        mainWindow,
        platform: "darwin",
        guests: [playing.guest, mutedByUser.guest],
      });

      yield* Effect.gen(function* () {
        const desktopWindow = yield* DesktopWindow.DesktopWindow;
        yield* desktopWindow.handleBackendReady;

        fakeWindow.emitWindow("close", { preventDefault: vi.fn() });
        yield* waitForMockCallCount(playing.setAudioMuted, 1);
        assert.deepEqual(playing.setAudioMuted.mock.calls, [[true]]);
        // A page an agent opens while the window is hidden starts muted.
        const openedWhileHidden = makeGuest(3, false);
        fakeWindow.emitWebContents("did-attach-webview", {}, openedWhileHidden.guest);
        assert.deepEqual(openedWhileHidden.setAudioMuted.mock.calls, [[true]]);

        fakeWindow.emitWindow("show");
        yield* waitForMockCallCount(playing.setAudioMuted, 2);
        assert.deepEqual(playing.setAudioMuted.mock.calls, [[true], [false]]);
        assert.equal(mutedByUser.setAudioMuted.mock.calls.length, 0);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("keeps the app running when the window hides while it asks to quit", () =>
    Effect.gen(function* () {
      const fakeWindow = makeFakeBrowserWindow();
      const createCount = yield* Ref.make(0);
      const mainWindow = yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none());
      const layer = makeTestLayer({ window: fakeWindow.window, createCount, mainWindow });

      yield* Effect.gen(function* () {
        const desktopWindow = yield* DesktopWindow.DesktopWindow;
        yield* desktopWindow.handleBackendReady;
        const confirmation = yield* Effect.forkChild(
          desktopWindow.requestQuitConfirmation({
            runningThreadCount: 1,
            busyTerminalCount: 0,
            activeScheduledTaskCount: 0,
          }),
        );
        yield* waitForMockCallCount(fakeWindow.send, 1);
        yield* desktopWindow.quitConfirmationShown(quitQuestionAt(fakeWindow.send, 0).requestId);

        fakeWindow.emitWindow("hide");
        assert.equal(yield* Fiber.join(confirmation), false);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("holds the quit question open while the page moves threads before quitting", () =>
    Effect.gen(function* () {
      const fakeWindow = makeFakeBrowserWindow();
      const createCount = yield* Ref.make(0);
      const mainWindow = yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none());
      const appQuitCalls = yield* Ref.make(0);
      const reveals = yield* Ref.make(0);
      const layer = makeTestLayer({
        window: fakeWindow.window,
        createCount,
        mainWindow,
        appQuitCalls,
        initialRunningThreadCount: 1,
        platform: "win32",
        reveals,
      });

      yield* Effect.gen(function* () {
        const desktopWindow = yield* DesktopWindow.DesktopWindow;
        yield* desktopWindow.handleBackendReady;
        const confirmation = yield* Effect.forkChild(
          desktopWindow.requestQuitConfirmation({
            runningThreadCount: 1,
            busyTerminalCount: 0,
            activeScheduledTaskCount: 0,
          }),
        );
        yield* waitForMockCallCount(fakeWindow.send, 1);
        yield* desktopWindow.quitConfirmationShown(quitQuestionAt(fakeWindow.send, 0).requestId);
        yield* desktopWindow.startQuitAfterMoves("batch-1");

        // On Windows without the tray there'd be no way back to a hidden
        // window: closing minimizes it, and neither that nor a hide answers
        // the question.
        const close = { preventDefault: vi.fn() };
        fakeWindow.emitWindow("close", close);
        fakeWindow.emitWindow("hide");
        yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 0)));
        assert.equal(close.preventDefault.mock.calls.length, 1);
        assert.equal(fakeWindow.minimize.mock.calls.length, 1);
        assert.equal(fakeWindow.hide.mock.calls.length, 0);
        assert.equal(yield* Ref.get(appQuitCalls), 0);
        assert.equal(confirmation.pollUnsafe(), undefined);

        // A move didn't go: the page brings the window back to show why.
        const revealsBefore = yield* Ref.get(reveals);
        yield* desktopWindow.showQuitAfterMoves;
        assert.equal(yield* Ref.get(reveals), revealsBefore + 1);

        // A second quit brings the question back to the same page.
        assert.equal(yield* desktopWindow.repeatQuitConfirmation, true);
        yield* waitForMockCallCount(fakeWindow.send, 2);
        yield* desktopWindow.quitConfirmationShown(quitQuestionAt(fakeWindow.send, 1).requestId);

        // Every move is final: the page answers.
        yield* desktopWindow.resolveQuitConfirmation(true);
        assert.equal(yield* Fiber.join(confirmation), true);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("hides the waiting window on macOS, and raises it only while it waits", () =>
    Effect.gen(function* () {
      const fakeWindow = makeFakeBrowserWindow();
      const createCount = yield* Ref.make(0);
      const mainWindow = yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none());
      const reveals = yield* Ref.make(0);
      const layer = makeTestLayer({
        window: fakeWindow.window,
        createCount,
        mainWindow,
        platform: "darwin",
        reveals,
      });

      yield* Effect.gen(function* () {
        const desktopWindow = yield* DesktopWindow.DesktopWindow;
        yield* desktopWindow.handleBackendReady;
        // No wait: a page can't raise the window this way.
        const revealsAtStart = yield* Ref.get(reveals);
        yield* desktopWindow.showQuitAfterMoves;
        assert.equal(yield* Ref.get(reveals), revealsAtStart);

        const confirmation = yield* Effect.forkChild(
          desktopWindow.requestQuitConfirmation({
            runningThreadCount: 1,
            busyTerminalCount: 0,
            activeScheduledTaskCount: 0,
          }),
        );
        yield* waitForMockCallCount(fakeWindow.send, 1);
        yield* desktopWindow.quitConfirmationShown(quitQuestionAt(fakeWindow.send, 0).requestId);
        yield* desktopWindow.startQuitAfterMoves("batch-mac");
        // The Dock brings it back: closing hides it, as always on macOS.
        const close = { preventDefault: vi.fn() };
        fakeWindow.emitWindow("close", close);
        assert.equal(close.preventDefault.mock.calls.length, 1);
        assert.equal(fakeWindow.hide.mock.calls.length, 1);
        assert.equal(fakeWindow.minimize.mock.calls.length, 0);
        yield* desktopWindow.resolveQuitConfirmation(false);
        assert.equal(yield* Fiber.join(confirmation), false);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("answers no on hide once the wait is cancelled, and keeps it through a reload", () =>
    Effect.gen(function* () {
      const fakeWindow = makeFakeBrowserWindow();
      const createCount = yield* Ref.make(0);
      const mainWindow = yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none());
      const layer = makeTestLayer({ window: fakeWindow.window, createCount, mainWindow });

      yield* Effect.gen(function* () {
        const desktopWindow = yield* DesktopWindow.DesktopWindow;
        yield* desktopWindow.handleBackendReady;
        const ask = desktopWindow.requestQuitConfirmation({
          runningThreadCount: 1,
          busyTerminalCount: 0,
          activeScheduledTaskCount: 0,
        });

        // Cancelled by the page.
        const cancelled = yield* Effect.forkChild(ask);
        yield* waitForMockCallCount(fakeWindow.send, 1);
        yield* desktopWindow.quitConfirmationShown(quitQuestionAt(fakeWindow.send, 0).requestId);
        yield* desktopWindow.startQuitAfterMoves("batch-1");
        yield* desktopWindow.cancelQuitAfterMoves;
        fakeWindow.emitWindow("hide");
        assert.equal(yield* Fiber.join(cancelled), false);

        // The page reloads mid-wait: the wait and its batch stay, and the page
        // that comes back is asked again with the batch, to show its progress.
        const reloaded = yield* Effect.forkChild(ask);
        yield* waitForMockCallCount(fakeWindow.send, 3);
        const before = quitQuestionAt(fakeWindow.send, 2);
        assert.isUndefined(before.quitAfterMoves);
        yield* desktopWindow.quitConfirmationShown(before.requestId);
        yield* desktopWindow.startQuitAfterMoves("batch-2");
        fakeWindow.emitWebContents("render-process-gone", {}, { reason: "crashed", exitCode: 1 });
        yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 0)));
        // Nothing to ask until a page listens.
        assert.equal(fakeWindow.send.mock.calls.length, 3);
        yield* desktopWindow.setMenuActionsListening(true);
        yield* waitForMockCallCount(fakeWindow.send, 4);
        const again = quitQuestionAt(fakeWindow.send, 3);
        assert.notEqual(again.requestId, before.requestId);
        assert.deepEqual(again.quitAfterMoves, { batchId: "batch-2" });
        yield* desktopWindow.quitConfirmationShown(again.requestId);
        // Still waiting: a hide doesn't answer, and the new page answers once moved.
        fakeWindow.emitWindow("hide");
        assert.equal(reloaded.pollUnsafe(), undefined);
        yield* desktopWindow.resolveQuitConfirmation(true);
        assert.equal(yield* Fiber.join(reloaded), true);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("does not open a window just to ask whether to quit", () =>
    Effect.gen(function* () {
      const fakeWindow = makeFakeBrowserWindow();
      const createCount = yield* Ref.make(0);
      const mainWindow = yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none());
      const layer = makeTestLayer({ window: fakeWindow.window, createCount, mainWindow });

      yield* Effect.gen(function* () {
        const desktopWindow = yield* DesktopWindow.DesktopWindow;
        const error = yield* Effect.flip(
          desktopWindow.requestQuitConfirmation({
            runningThreadCount: 1,
            busyTerminalCount: 0,
            activeScheduledTaskCount: 0,
          }),
        );

        assert.equal(error.windowOpen, false);
        assert.equal(yield* Ref.get(createCount), 0);
        assert.equal(fakeWindow.send.mock.calls.length, 0);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("gives up on a page that never takes the quit question", () =>
    Effect.gen(function* () {
      const fakeWindow = makeFakeBrowserWindow();
      const createCount = yield* Ref.make(0);
      const mainWindow = yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none());
      const layer = makeTestLayer({ window: fakeWindow.window, createCount, mainWindow });

      yield* Effect.gen(function* () {
        const desktopWindow = yield* DesktopWindow.DesktopWindow;
        yield* desktopWindow.handleBackendReady;
        const confirmation = yield* Effect.forkChild(
          Effect.flip(
            desktopWindow.requestQuitConfirmation({
              runningThreadCount: 1,
              busyTerminalCount: 0,
              activeScheduledTaskCount: 0,
            }),
          ),
        );
        yield* waitForMockCallCount(fakeWindow.send, 1);

        yield* TestClock.adjust(DesktopWindow.QUIT_CONFIRMATION_SHOWN_TIMEOUT);
        const error = yield* Fiber.join(confirmation);
        assert.equal(error.windowOpen, true);
        assert.deepEqual(fakeWindow.send.mock.calls.at(-1), [
          "desktop:quit-confirmation-request",
          null,
        ]);
      }).pipe(Effect.provide(Layer.merge(layer, TestClock.layer())));
    }),
  );

  it.effect("asks again when quit is repeated, and gives up if the page lost it", () =>
    Effect.gen(function* () {
      const fakeWindow = makeFakeBrowserWindow();
      const createCount = yield* Ref.make(0);
      const mainWindow = yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none());
      const layer = makeTestLayer({ window: fakeWindow.window, createCount, mainWindow });

      yield* Effect.gen(function* () {
        const desktopWindow = yield* DesktopWindow.DesktopWindow;
        yield* desktopWindow.handleBackendReady;
        const confirmation = yield* Effect.forkChild(
          Effect.flip(
            desktopWindow.requestQuitConfirmation({
              runningThreadCount: 1,
              busyTerminalCount: 0,
              activeScheduledTaskCount: 0,
            }),
          ),
        );
        yield* waitForMockCallCount(fakeWindow.send, 1);
        const first = quitQuestionAt(fakeWindow.send, 0);
        yield* desktopWindow.quitConfirmationShown(first.requestId);

        // The page reloaded and dropped the dialog; the user presses Quit again.
        assert.equal(yield* desktopWindow.repeatQuitConfirmation, true);
        yield* waitForMockCallCount(fakeWindow.send, 2);
        const second = quitQuestionAt(fakeWindow.send, 1);
        assert.notEqual(second.requestId, first.requestId);

        // Word from the earlier asking does not count for this one.
        yield* desktopWindow.quitConfirmationShown(first.requestId);
        yield* TestClock.adjust(DesktopWindow.QUIT_CONFIRMATION_SHOWN_TIMEOUT);
        const error = yield* Fiber.join(confirmation);
        assert.equal(error.windowOpen, true);
        assert.equal(yield* desktopWindow.repeatQuitConfirmation, false);
      }).pipe(Effect.provide(Layer.merge(layer, TestClock.layer())));
    }),
  );

  it("uses normal bounds when a maximized window is persisted", () => {
    const fakeWindow = makeFakeBrowserWindow({
      bounds: { x: 0, y: 0, width: 1920, height: 1040 },
      normalBounds: { x: 120, y: 80, width: 960, height: 720 },
      isMaximized: true,
    });

    const bounds = DesktopWindow.getPersistableMainWindowBounds(fakeWindow.window);

    assert.equal(bounds.width, 960);
    assert.equal(bounds.height, 720);
  });

  it.effect("opens Windows screen clipping for bare PrintScreen", () =>
    Effect.gen(function* () {
      const fakeWindow = makeFakeBrowserWindow();
      const createCount = yield* Ref.make(0);
      const mainWindow = yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none());
      const openScreenClip = vi.fn(() => Effect.succeed(true));
      const layer = makeTestLayer({
        window: fakeWindow.window,
        createCount,
        mainWindow,
        platform: "win32",
        electronShell: {
          openExternal: () => Effect.succeed(true),
          openPath: () => Effect.succeed(true),
          openScreenClip,
          openMacosPrivacySettings: () => Effect.succeed(true),
          copyText: () => Effect.void,
        },
      });

      yield* Effect.gen(function* () {
        const desktopWindow = yield* DesktopWindow.DesktopWindow;
        yield* desktopWindow.handleBackendReady;

        const preventDefault = vi.fn();
        fakeWindow.emitWebContents("before-input-event", { preventDefault }, {
          type: "keyDown",
          key: "PrintScreen",
          code: "PrintScreen",
          alt: false,
          control: false,
          meta: false,
          shift: false,
        } satisfies Partial<Electron.Input>);
        yield* Effect.promise(() => Promise.resolve());

        assert.equal(preventDefault.mock.calls.length, 1);
        assert.equal(openScreenClip.mock.calls.length, 1);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("registers PrintScreen while the Windows window is focused", () =>
    Effect.gen(function* () {
      const fakeWindow = makeFakeBrowserWindow();
      const createCount = yield* Ref.make(0);
      const mainWindow = yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none());
      const openScreenClip = vi.fn(() => Effect.succeed(true));
      const unregister = vi.fn(() => Effect.void);
      let shortcutCallback: (() => void) | null = null;
      const register = vi.fn((accelerator: string, callback: () => void) => {
        shortcutCallback = callback;
        return Effect.succeed(accelerator === "PrintScreen");
      });
      const layer = makeTestLayer({
        window: fakeWindow.window,
        createCount,
        mainWindow,
        platform: "win32",
        electronGlobalShortcut: {
          register,
          unregister,
        },
        electronShell: {
          openExternal: () => Effect.succeed(true),
          openPath: () => Effect.succeed(true),
          openScreenClip,
          openMacosPrivacySettings: () => Effect.succeed(true),
          copyText: () => Effect.void,
        },
      });

      yield* Effect.gen(function* () {
        const desktopWindow = yield* DesktopWindow.DesktopWindow;
        yield* desktopWindow.handleBackendReady;

        fakeWindow.emitWindow("focus");
        yield* Effect.promise(() => Promise.resolve());
        assert.deepEqual(
          register.mock.calls.map(([accelerator]) => accelerator),
          ["PrintScreen"],
        );

        shortcutCallback?.();
        yield* Effect.promise(() => Promise.resolve());
        assert.equal(openScreenClip.mock.calls.length, 1);

        fakeWindow.emitWindow("blur");
        yield* Effect.promise(() => Promise.resolve());
        assert.deepEqual(unregister.mock.calls, [["PrintScreen"]]);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("opens Windows screen clipping from the menu action", () =>
    Effect.gen(function* () {
      const fakeWindow = makeFakeBrowserWindow();
      const createCount = yield* Ref.make(0);
      const mainWindow = yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none());
      const openScreenClip = vi.fn(() => Effect.succeed(true));
      const layer = makeTestLayer({
        window: fakeWindow.window,
        createCount,
        mainWindow,
        platform: "win32",
        electronShell: {
          openExternal: () => Effect.succeed(true),
          openPath: () => Effect.succeed(true),
          openScreenClip,
          openMacosPrivacySettings: () => Effect.succeed(true),
          copyText: () => Effect.void,
        },
      });

      yield* Effect.gen(function* () {
        const desktopWindow = yield* DesktopWindow.DesktopWindow;
        yield* desktopWindow.dispatchMenuAction(DesktopWindow.OPEN_SCREEN_CLIP_MENU_ACTION);

        assert.equal(openScreenClip.mock.calls.length, 1);
        assert.equal(fakeWindow.send.mock.calls.length, 0);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("holds menu actions until the page's app shell listens, and drops stale ones", () =>
    Effect.gen(function* () {
      const fakeWindow = makeFakeBrowserWindow();
      const createCount = yield* Ref.make(0);
      const mainWindow = yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none());
      const layer = makeTestLayer({ window: fakeWindow.window, createCount, mainWindow });
      const menuActions = () =>
        fakeWindow.send.mock.calls.filter((call) => call[0] === IpcChannels.MENU_ACTION_CHANNEL);
      const thread = { environmentId: "env-1", threadId: "thread-1" };

      yield* Effect.gen(function* () {
        const desktopWindow = yield* DesktopWindow.DesktopWindow;
        // A link that launched the app: the backend isn't up, so no window yet.
        yield* desktopWindow.dispatchMenuAction(DesktopWindow.OPEN_THREAD_MENU_ACTION, thread);
        assert.equal(yield* Ref.get(createCount), 0);

        // The window opens and loads, but its shell hasn't subscribed.
        yield* desktopWindow.handleBackendReady;
        assert.equal(yield* Ref.get(createCount), 1);
        assert.deepEqual(menuActions(), []);

        yield* desktopWindow.setMenuActionsListening(true);
        assert.deepEqual(menuActions(), [
          [IpcChannels.MENU_ACTION_CHANNEL, DesktopWindow.OPEN_THREAD_MENU_ACTION, thread],
        ]);
        yield* desktopWindow.dispatchMenuAction(DesktopWindow.OPEN_FLEET_MENU_ACTION);
        assert.equal(menuActions().length, 2);

        // A reload starts a page without the shell; what comes meanwhile waits,
        // and a click from minutes ago doesn't fire once it finally listens.
        fakeWindow.emitWebContents("did-navigate");
        yield* desktopWindow.dispatchMenuAction(DesktopWindow.OPEN_USAGE_MENU_ACTION);
        yield* TestClock.adjust(Duration.minutes(3));
        yield* desktopWindow.setMenuActionsListening(true);
        assert.equal(menuActions().length, 2);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("holds menu actions from the moment a new page starts loading until it listens", () =>
    Effect.gen(function* () {
      const fakeWindow = makeFakeBrowserWindow();
      const createCount = yield* Ref.make(0);
      const mainWindow = yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none());
      const layer = makeTestLayer({ window: fakeWindow.window, createCount, mainWindow });
      const loading = vi.mocked(fakeWindow.window.webContents.isLoadingMainFrame);
      const lastMenuAction = () =>
        fakeWindow.send.mock.calls
          .filter((call) => call[0] === IpcChannels.MENU_ACTION_CHANNEL)
          .map((call) => call[1])
          .at(-1);
      const startNavigation = (isSameDocument: boolean) =>
        fakeWindow.emitWebContents("did-start-navigation", { isMainFrame: true, isSameDocument });
      const stopLoading = Effect.gen(function* () {
        loading.mockReturnValue(false);
        fakeWindow.emitWebContents("did-stop-loading");
        yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 0)));
      });

      yield* Effect.gen(function* () {
        const desktopWindow = yield* DesktopWindow.DesktopWindow;
        yield* desktopWindow.handleBackendReady;
        yield* desktopWindow.setMenuActionsListening(true);

        // The app's own route changes keep its page.
        startNavigation(true);
        yield* desktopWindow.dispatchMenuAction(DesktopWindow.OPEN_FLEET_MENU_ACTION);
        assert.equal(lastMenuAction(), DesktopWindow.OPEN_FLEET_MENU_ACTION);

        // A reload starts. The outgoing page still listens, but would drop it.
        loading.mockReturnValue(true);
        startNavigation(false);
        yield* desktopWindow.dispatchMenuAction(DesktopWindow.OPEN_USAGE_MENU_ACTION);
        fakeWindow.emitWebContents("did-navigate");
        yield* stopLoading;
        assert.equal(lastMenuAction(), DesktopWindow.OPEN_FLEET_MENU_ACTION);
        // The new page's shell takes it.
        yield* desktopWindow.setMenuActionsListening(true);
        assert.equal(lastMenuAction(), DesktopWindow.OPEN_USAGE_MENU_ACTION);

        // A navigation that never commits (a download, say) keeps the page,
        // which gets what waited once loading stops.
        loading.mockReturnValue(true);
        startNavigation(false);
        yield* desktopWindow.dispatchMenuAction(DesktopWindow.OPEN_SCHEDULED_MENU_ACTION);
        assert.equal(lastMenuAction(), DesktopWindow.OPEN_USAGE_MENU_ACTION);
        yield* stopLoading;
        assert.equal(lastMenuAction(), DesktopWindow.OPEN_SCHEDULED_MENU_ACTION);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("does not override modified PrintScreen shortcuts", () =>
    Effect.gen(function* () {
      const fakeWindow = makeFakeBrowserWindow();
      const createCount = yield* Ref.make(0);
      const mainWindow = yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none());
      const openScreenClip = vi.fn(() => Effect.succeed(true));
      const layer = makeTestLayer({
        window: fakeWindow.window,
        createCount,
        mainWindow,
        platform: "win32",
        electronShell: {
          openExternal: () => Effect.succeed(true),
          openPath: () => Effect.succeed(true),
          openScreenClip,
          openMacosPrivacySettings: () => Effect.succeed(true),
          copyText: () => Effect.void,
        },
      });

      yield* Effect.gen(function* () {
        const desktopWindow = yield* DesktopWindow.DesktopWindow;
        yield* desktopWindow.handleBackendReady;

        const preventDefault = vi.fn();
        fakeWindow.emitWebContents("before-input-event", { preventDefault }, {
          type: "keyDown",
          key: "PrintScreen",
          code: "PrintScreen",
          alt: true,
          control: false,
          meta: false,
          shift: false,
        } satisfies Partial<Electron.Input>);
        yield* Effect.promise(() => Promise.resolve());

        assert.equal(preventDefault.mock.calls.length, 0);
        assert.equal(openScreenClip.mock.calls.length, 0);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("attaches a browser tab only in a preview partition, configured first", () =>
    Effect.gen(function* () {
      const fakeWindow = makeFakeBrowserWindow();
      const createCount = yield* Ref.make(0);
      const mainWindow = yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none());
      const brokenPartition = previewProfilePartition("environment-1", "project-broken");
      const getSession = vi.fn((partition: string) =>
        partition === brokenPartition
          ? Effect.fail(new PreviewSession.PreviewSessionCreationError({ partition, cause: null }))
          : Effect.succeed({} as Electron.Session),
      );
      const previewScopes = PreviewScopes.makePreviewScopeRegistry();
      const layer = makeTestLayer({
        window: fakeWindow.window,
        createCount,
        mainWindow,
        previewSession: {
          getSession,
          clearCache: () => Effect.void,
          clearDiskCaches: () => Effect.void,
          activePartitions: Effect.succeed(new Set<string>()),
          clearBrowsingData: () => Effect.void,
          clearAllData: () => Effect.void,
          storedPartitions: Effect.succeed([]),
        },
        previewScopes,
      });

      yield* Effect.gen(function* () {
        const desktopWindow = yield* DesktopWindow.DesktopWindow;
        yield* desktopWindow.handleBackendReady;

        const attach = (
          partition: string | undefined,
          preferredPartition?: string,
          scope?: string,
        ) => {
          const preventDefault = vi.fn();
          const webPreferences: Electron.WebPreferences = {
            preload: "/tmp/evil-preload.js",
            nodeIntegration: true,
            contextIsolation: false,
            sandbox: false,
            ...(preferredPartition === undefined ? {} : { partition: preferredPartition }),
            ...(scope === undefined ? {} : { [PREVIEW_PROFILE_SCOPE_PREFERENCE]: scope }),
          };
          fakeWindow.emitWebContents(
            "will-attach-webview",
            { preventDefault },
            webPreferences,
            partition === undefined ? {} : { partition },
          );
          return { refused: preventDefault.mock.calls.length > 0, webPreferences };
        };

        const projectPartition = previewProfilePartition("environment-1", "project-1");
        const project = attach(projectPartition);
        assert.isFalse(project.refused);
        assert.deepEqual(getSession.mock.calls, [[projectPartition]]);
        assert.deepEqual(project.webPreferences, {
          nodeIntegration: false,
          contextIsolation: true,
          sandbox: true,
        });
        assert.isFalse(attach("persist:threadlines-preview").refused);

        // The app's own session, someone else's partition, or none at all.
        getSession.mockClear();
        for (const partition of [
          undefined,
          "",
          "persist:threadlines",
          "persist:threadlines-preview-not-a-hash",
          `${projectPartition}0`,
        ]) {
          assert.isTrue(attach(partition).refused, `expected ${String(partition)} to be refused`);
        }
        // A `webpreferences` attribute naming another session behind an
        // accepted `partition` attribute: the guest would be built from it.
        assert.isTrue(attach(projectPartition, "persist:threadlines").refused);
        assert.deepEqual(getSession.mock.calls, []);

        // A session that cannot be configured would grant every permission.
        assert.isTrue(attach(brokenPartition).refused);

        // A project's own partition has no other project's pages in it.
        const otherProject = previewProfilePartition("environment-1", "project-2");
        assert.isTrue(attach(projectPartition, undefined, otherProject).refused);

        // A shared partition takes only the projects handed out with it, and
        // the project's name never reaches the guest's preferences.
        const sharedPartition = previewSharedPartition("environment-1");
        assert.isTrue(attach(sharedPartition).refused);
        assert.isTrue(attach(sharedPartition, undefined, projectPartition).refused);
        previewScopes.issue(sharedPartition, projectPartition);
        const shared = attach(sharedPartition, undefined, projectPartition);
        assert.isFalse(shared.refused);
        assert.notProperty(shared.webPreferences, PREVIEW_PROFILE_SCOPE_PREFERENCE);
        assert.isTrue(attach(sharedPartition, undefined, otherProject).refused);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect(
    "only focuses an open status window on activate, reveals on second-instance, and closes on main reveal",
    () =>
      Effect.gen(function* () {
        const fakeWindow = makeFakeBrowserWindow();
        const createCount = yield* Ref.make(0);
        const mainWindow = yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none());
        const statusFocuses = yield* Ref.make(0);
        const statusReveals = yield* Ref.make(0);
        const statusCloses = yield* Ref.make(0);
        const statusClosedDeferred = yield* Deferred.make<void>();
        const state: DesktopState.DesktopStateShape = {
          backendReady: yield* Ref.make(false),
          mainWindowOpened: yield* Ref.make(false),
          startupFailurePromptOpen: yield* Ref.make(false),
          quitting: yield* Ref.make(false),
          localRunningThreadCount: yield* Ref.make(0),
          activeScheduledTaskCount: yield* Ref.make(0),
          workingScheduledRunCount: yield* Ref.make(0),
          runInBackground: yield* Ref.make(false),
          localBusyTerminalCount: yield* Ref.make(0),
        };
        const layer = makeTestLayer({
          window: fakeWindow.window,
          createCount,
          mainWindow,
          desktopState: state,
          startupStatusWindow: {
            focusIfOpen: Ref.update(statusFocuses, (count) => count + 1),
            revealForActivation: Ref.update(statusReveals, (count) => count + 1),
            close: Ref.update(statusCloses, (count) => count + 1).pipe(
              Effect.andThen(Deferred.succeed(statusClosedDeferred, void 0)),
              Effect.asVoid,
            ),
          },
        });

        yield* Effect.gen(function* () {
          const desktopWindow = yield* DesktopWindow.DesktopWindow;

          // Ordinary macOS activate before readiness only focuses if already open (never creates).
          yield* desktopWindow.activate;
          assert.equal(yield* Ref.get(statusFocuses), 1);
          assert.equal(yield* Ref.get(statusReveals), 0);

          // Explicit second-instance launch reveals/opens the startup status window.
          yield* desktopWindow.handleSecondInstance;
          assert.equal(yield* Ref.get(statusReveals), 1);

          // While a fatal failure prompt is open, neither activate nor second-instance reopens it.
          yield* Ref.set(state.startupFailurePromptOpen, true);
          yield* desktopWindow.handleSecondInstance;
          assert.equal(yield* Ref.get(statusReveals), 1);
          yield* Ref.set(state.startupFailurePromptOpen, false);

          // Creating the main window does not close the status window until ready-to-show fires.
          yield* desktopWindow.allowMainWindowOpen;
          yield* desktopWindow.handleBackendReady;
          assert.equal(yield* Ref.get(createCount), 1);
          assert.isTrue(yield* Ref.get(state.mainWindowOpened));
          assert.equal(yield* Ref.get(statusCloses), 0);

          fakeWindow.emitWindow("ready-to-show");
          yield* Deferred.await(statusClosedDeferred);
          assert.equal(yield* Ref.get(statusCloses), 1);
        }).pipe(Effect.provide(layer));
      }),
  );
});
