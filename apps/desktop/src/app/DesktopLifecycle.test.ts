import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";

import type * as Electron from "electron";

import * as ElectronDialog from "../electron/ElectronDialog.ts";
import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronTheme from "../electron/ElectronTheme.ts";
import * as DesktopWindow from "../window/DesktopWindow.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import {
  confirmQuitWithRunningAgentSessions,
  describeRunningWorkForNativeQuit,
  DESKTOP_SHUTDOWN_FAILSAFE_DURATION,
  DesktopLifecycle,
  DesktopShutdown,
  layer as lifecycleLayer,
  layerShutdown,
  requestDesktopShutdownAndWaitWithFailsafe,
} from "./DesktopLifecycle.ts";
import * as DesktopState from "./DesktopState.ts";
import * as DesktopThreadLinks from "./DesktopThreadLinks.ts";
import { isHandoffAcknowledged } from "./singleInstanceGate.ts";

const makeElectronAppLayer = (
  exitCodes: Array<number>,
  on: ElectronApp.ElectronAppShape["on"] = () => Effect.void,
  relaunch: ElectronApp.ElectronAppShape["relaunch"] = () => Effect.void,
) =>
  Layer.succeed(ElectronApp.ElectronApp, {
    metadata: Effect.die("unexpected metadata read"),
    name: Effect.succeed("Threadlines"),
    whenReady: Effect.void,
    quit: Effect.void,
    exit: (code) =>
      Effect.sync(() => {
        exitCodes.push(code);
      }),
    relaunch,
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
    on,
  } satisfies ElectronApp.ElectronAppShape);

const makeElectronDialogLayer = (input: {
  readonly calls: Electron.MessageBoxOptions[];
  readonly response: number;
}) =>
  Layer.succeed(ElectronDialog.ElectronDialog, {
    pickFolder: () => Effect.die("unexpected pickFolder"),
    confirm: () => Effect.die("unexpected confirm"),
    showMessageBox: (options) =>
      Effect.sync(() => {
        input.calls.push(options);
        return { response: input.response, checkboxChecked: false };
      }),
    showErrorBox: () => Effect.die("unexpected showErrorBox"),
  } satisfies ElectronDialog.ElectronDialogShape);

const runHarness = (
  body: (
    exitCodes: ReadonlyArray<number>,
  ) => Effect.Effect<void, never, DesktopShutdown | ElectronApp.ElectronApp>,
): Effect.Effect<void> => {
  const exitCodes: Array<number> = [];
  return body(exitCodes).pipe(
    Effect.provide(
      Layer.mergeAll(layerShutdown, makeElectronAppLayer(exitCodes), TestClock.layer()),
    ),
  );
};

const runConfirmHarness = (input: {
  readonly runningThreadCount: number;
  readonly activeScheduledTaskCount?: number;
  readonly runInBackground?: boolean;
  readonly busyTerminalCount?: number;
  readonly quitting?: boolean;
  readonly styledResponse?: boolean;
  readonly styledFailure?: { readonly windowOpen: boolean };
  readonly nativeResponse?: number;
  readonly body: (
    shouldQuit: boolean,
    styledCalls: ReadonlyArray<number>,
    dialogCalls: ReadonlyArray<Electron.MessageBoxOptions>,
  ) => Effect.Effect<void>;
}): Effect.Effect<void> => {
  const styledCalls: number[] = [];
  const dialogCalls: Electron.MessageBoxOptions[] = [];
  return Effect.gen(function* () {
    const state = yield* DesktopState.DesktopState;
    yield* Ref.set(state.localRunningThreadCount, input.runningThreadCount);
    yield* Ref.set(state.activeScheduledTaskCount, input.activeScheduledTaskCount ?? 0);
    yield* Ref.set(state.runInBackground, input.runInBackground ?? false);
    yield* Ref.set(state.localBusyTerminalCount, input.busyTerminalCount ?? 0);
    yield* Ref.set(state.quitting, input.quitting ?? false);
    const shouldQuit = yield* confirmQuitWithRunningAgentSessions();
    yield* input.body(shouldQuit, styledCalls, dialogCalls);
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        DesktopState.layer,
        makeElectronDialogLayer({ calls: dialogCalls, response: input.nativeResponse ?? 0 }),
        makeElectronAppLayer([]),
        Layer.succeed(DesktopWindow.DesktopWindow, {
          createMain: Effect.die("unexpected createMain"),
          ensureMain: Effect.die("unexpected ensureMain"),
          revealOrCreateMain: Effect.die("unexpected revealOrCreateMain"),
          activate: Effect.void,
          handleSecondInstance: Effect.void,
          createMainIfBackendReady: Effect.void,
          handleBackendReady: Effect.void,
          allowMainWindowOpen: Effect.void,
          allowMainWindowClose: Effect.void,
          requestQuitConfirmation: (work) =>
            Effect.sync(() => {
              styledCalls.push(work.runningThreadCount);
            }).pipe(
              Effect.andThen(
                input.styledFailure
                  ? Effect.fail(
                      new DesktopWindow.DesktopWindowQuitConfirmationError({
                        cause: "not shown",
                        windowOpen: input.styledFailure.windowOpen,
                      }),
                    )
                  : Effect.succeed(input.styledResponse ?? false),
              ),
            ),
          quitConfirmationShown: () => Effect.void,
          resolveQuitConfirmation: () => Effect.void,
          repeatQuitConfirmation: Effect.succeed(false),
          startQuitAfterMoves: () => Effect.void,
          cancelQuitAfterMoves: Effect.void,
          showQuitAfterMoves: Effect.void,
          dispatchMenuAction: () => Effect.void,
          setMenuActionsListening: () => Effect.void,
          syncAppearance: Effect.void,
        } satisfies DesktopWindow.DesktopWindowShape),
      ),
    ),
  );
};

describe("requestDesktopShutdownAndWaitWithFailsafe", () => {
  it.effect("forces the process down when shutdown never completes", () =>
    runHarness((exitCodes) =>
      Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(requestDesktopShutdownAndWaitWithFailsafe());
        yield* Effect.yieldNow;

        yield* TestClock.adjust(Duration.seconds(14));
        assert.deepEqual([...exitCodes], []);

        yield* TestClock.adjust(Duration.seconds(1));
        yield* Fiber.join(fiber);
        assert.deepEqual([...exitCodes], [1]);
      }),
    ),
  );

  it.effect("stays out of the way when shutdown completes in time", () =>
    runHarness((exitCodes) =>
      Effect.gen(function* () {
        const shutdown = yield* DesktopShutdown;
        const fiber = yield* Effect.forkChild(requestDesktopShutdownAndWaitWithFailsafe());
        yield* Effect.yieldNow;

        yield* shutdown.markComplete;
        yield* Fiber.join(fiber);

        yield* TestClock.adjust(DESKTOP_SHUTDOWN_FAILSAFE_DURATION);
        assert.deepEqual([...exitCodes], []);
      }),
    ),
  );
});

describe("confirmQuitWithRunningAgentSessions", () => {
  it.effect("asks about scheduled tasks only where the app keeps running in the background", () =>
    Effect.gen(function* () {
      // An active schedule alone is no reason to ask at every quit.
      yield* runConfirmHarness({
        runningThreadCount: 0,
        activeScheduledTaskCount: 2,
        body: (shouldQuit, styledCalls) =>
          Effect.sync(() => {
            assert.equal(shouldQuit, true);
            assert.deepEqual(styledCalls, []);
          }),
      });
      // Kept running in the tray, quitting is a deliberate stop of them.
      yield* runConfirmHarness({
        runningThreadCount: 0,
        activeScheduledTaskCount: 2,
        runInBackground: true,
        styledFailure: { windowOpen: false },
        nativeResponse: 0,
        body: (shouldQuit, _styledCalls, dialogCalls) =>
          Effect.sync(() => {
            assert.equal(shouldQuit, false);
            assert.include(
              String(dialogCalls[0]?.message),
              "2 scheduled tasks won't run until you open Threadlines again.",
            );
          }),
      });
      // Asked for other work, the question still says what happens to them.
      yield* runConfirmHarness({
        runningThreadCount: 0,
        busyTerminalCount: 1,
        activeScheduledTaskCount: 1,
        styledFailure: { windowOpen: true },
        nativeResponse: 0,
        body: (shouldQuit, _styledCalls, dialogCalls) =>
          Effect.sync(() => {
            assert.equal(shouldQuit, false);
            assert.equal(
              dialogCalls[0]?.message,
              "A terminal command is still running. A scheduled task won't run until you open Threadlines again.",
            );
          }),
      });
    }),
  );

  it.effect("allows idle quit without showing a dialog", () =>
    runConfirmHarness({
      runningThreadCount: 0,
      body: (shouldQuit, styledCalls, dialogCalls) =>
        Effect.sync(() => {
          assert.equal(shouldQuit, true);
          assert.deepEqual(styledCalls, []);
          assert.deepEqual(dialogCalls, []);
        }),
    }),
  );

  it.effect("keeps the app open when the running-session warning is canceled", () =>
    runConfirmHarness({
      runningThreadCount: 1,
      styledResponse: false,
      body: (shouldQuit, styledCalls, dialogCalls) =>
        Effect.sync(() => {
          assert.equal(shouldQuit, false);
          assert.deepEqual(styledCalls, [1]);
          assert.deepEqual(dialogCalls, []);
        }),
    }),
  );

  it.effect("allows quit when the running-session warning is confirmed", () =>
    runConfirmHarness({
      runningThreadCount: 2,
      styledResponse: true,
      body: (shouldQuit, styledCalls, dialogCalls) =>
        Effect.sync(() => {
          assert.equal(shouldQuit, true);
          assert.deepEqual(styledCalls, [2]);
          assert.deepEqual(dialogCalls, []);
        }),
    }),
  );

  it.effect("does not prompt after a programmatic shutdown has started", () =>
    runConfirmHarness({
      runningThreadCount: 1,
      quitting: true,
      body: (shouldQuit, styledCalls, dialogCalls) =>
        Effect.sync(() => {
          assert.equal(shouldQuit, true);
          assert.deepEqual(styledCalls, []);
          assert.deepEqual(dialogCalls, []);
        }),
    }),
  );

  it.effect("falls back to a native warning when the app dialog cannot open", () =>
    runConfirmHarness({
      runningThreadCount: 1,
      styledFailure: { windowOpen: true },
      nativeResponse: 0,
      body: (shouldQuit, styledCalls, dialogCalls) =>
        Effect.sync(() => {
          assert.equal(shouldQuit, false);
          assert.deepEqual(styledCalls, [1]);
          assert.lengthOf(dialogCalls, 1);
          assert.equal(dialogCalls[0]?.type, "warning");
          assert.equal(dialogCalls[0]?.message, "An agent session is still running.");
          assert.deepEqual(dialogCalls[0]?.buttons, ["Keep Running", "Quit Anyway"]);
        }),
    }),
  );

  it.effect("asks when only a terminal is running something, naming both kinds of work", () =>
    runConfirmHarness({
      runningThreadCount: 0,
      busyTerminalCount: 1,
      styledFailure: { windowOpen: true },
      nativeResponse: 0,
      body: (shouldQuit, styledCalls, dialogCalls) =>
        Effect.sync(() => {
          assert.equal(shouldQuit, false);
          assert.deepEqual(styledCalls, [0]);
          assert.equal(dialogCalls[0]?.message, "A terminal command is still running.");
          assert.equal(
            describeRunningWorkForNativeQuit({ threadCount: 1, terminalCount: 2 }, true),
            "An agent session and 2 terminal commands are still running.",
          );
        }),
    }),
  );

  it.effect("quits from the native warning when no window is open to ask", () =>
    runConfirmHarness({
      runningThreadCount: 2,
      styledFailure: { windowOpen: false },
      nativeResponse: 1,
      body: (shouldQuit, _styledCalls, dialogCalls) =>
        Effect.sync(() => {
          assert.equal(shouldQuit, true);
          // The count is from the last window to close, so it is not stated as fact.
          assert.equal(dialogCalls[0]?.message, "2 agent sessions may still be running.");
        }),
    }),
  );
});

describe("register", () => {
  it.effect("removes its listeners when the caller's scope closes", () => {
    const appListeners = new Set<string>();
    const themeListeners = new Set<() => void>();
    const track = <A>(set: Set<A>, value: A) =>
      Effect.acquireRelease(
        Effect.sync(() => set.add(value)),
        () => Effect.sync(() => set.delete(value)),
      ).pipe(Effect.asVoid);
    const services = Layer.mergeAll(
      layerShutdown,
      DesktopState.layer,
      Layer.succeed(DesktopEnvironment.DesktopEnvironment, {
        isDevelopment: false,
        platform: "linux",
      } as DesktopEnvironment.DesktopEnvironmentShape),
      Layer.succeed(DesktopWindow.DesktopWindow, {} as DesktopWindow.DesktopWindowShape),
      Layer.succeed(
        DesktopThreadLinks.DesktopThreadLinks,
        {} as DesktopThreadLinks.DesktopThreadLinksShape,
      ),
      makeElectronDialogLayer({ calls: [], response: 0 }),
      makeElectronAppLayer([], (eventName) => track(appListeners, eventName)),
      Layer.succeed(ElectronTheme.ElectronTheme, {
        onUpdated: (listener) => track(themeListeners, listener),
      } as ElectronTheme.ElectronThemeShape),
    );
    return Effect.gen(function* () {
      const lifecycle = yield* DesktopLifecycle;
      const sigterm = process.listenerCount("SIGTERM");
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* lifecycle.register;
          assert.isAbove(appListeners.size, 0);
          assert.strictEqual(themeListeners.size, 1);
          assert.strictEqual(process.listenerCount("SIGTERM"), sigterm + 1);
        }),
      );
      assert.strictEqual(appListeners.size, 0);
      assert.strictEqual(themeListeners.size, 0);
      assert.strictEqual(process.listenerCount("SIGTERM"), sigterm);
    }).pipe(Effect.provide(lifecycleLayer.pipe(Layer.provide(services))));
  });
});

describe("relaunch", () => {
  it.effect("starts again without the thread link that launched the app", () =>
    Effect.gen(function* () {
      const relaunched = yield* Deferred.make<Electron.RelaunchOptions>();
      const services = Layer.mergeAll(
        layerShutdown,
        DesktopState.layer,
        Layer.succeed(DesktopEnvironment.DesktopEnvironment, {
          isDevelopment: false,
          platform: "win32",
        } as DesktopEnvironment.DesktopEnvironmentShape),
        Layer.succeed(DesktopWindow.DesktopWindow, {} as DesktopWindow.DesktopWindowShape),
        Layer.succeed(
          DesktopThreadLinks.DesktopThreadLinks,
          {} as DesktopThreadLinks.DesktopThreadLinksShape,
        ),
        makeElectronDialogLayer({ calls: [], response: 0 }),
        makeElectronAppLayer([], undefined, (options) =>
          Deferred.succeed(relaunched, options).pipe(Effect.asVoid),
        ),
        Layer.succeed(ElectronTheme.ElectronTheme, {} as ElectronTheme.ElectronThemeShape),
      );
      // Windows starts the app with the link as an argument.
      const launchArgv = process.argv;
      process.argv = [
        "C:\\Threadlines\\Threadlines.exe",
        "--allow-file-access-from-files",
        "THREADLINES://open/env-1/thread-1",
        "threadlines-nightly://open/env-1/thread-2",
      ];

      yield* Effect.gen(function* () {
        const lifecycle = yield* DesktopLifecycle;
        const shutdown = yield* DesktopShutdown;
        yield* lifecycle.relaunch("server exposure changed");
        yield* shutdown.awaitRequest;
        yield* shutdown.markComplete;
        const options = yield* Deferred.await(relaunched);
        assert.deepStrictEqual(options.args, ["--allow-file-access-from-files"]);
      }).pipe(
        Effect.provide(lifecycleLayer.pipe(Layer.provideMerge(services))),
        Effect.ensuring(
          Effect.sync(() => {
            process.argv = launchArgv;
          }),
        ),
      );
    }),
  );

  it.effect(
    "acknowledges second-instance handoffs in userData and ignores window-all-closed before the main window opens",
    () =>
      Effect.gen(function* () {
        const listeners = new Map<string, (...args: ReadonlyArray<unknown>) => void>();
        const writtenFiles = new Map<string, string>();
        const activates = yield* Ref.make(0);
        const quits = yield* Ref.make(0);
        const ackWritten = yield* Deferred.make<void>();
        const quitCalled = yield* Deferred.make<void>();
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
        const services = Layer.mergeAll(
          layerShutdown,
          Layer.succeed(DesktopState.DesktopState, state),
          Layer.succeed(DesktopEnvironment.DesktopEnvironment, {
            isDevelopment: false,
            platform: "win32",
            userDataPath: "/tmp/user-data",
            path: { join: (...parts: ReadonlyArray<string>) => parts.join("/") },
          } as unknown as DesktopEnvironment.DesktopEnvironmentShape),
          Layer.succeed(DesktopWindow.DesktopWindow, {
            activate: Effect.void,
            handleSecondInstance: Ref.update(activates, (count) => count + 1),
            syncAppearance: Effect.void,
          } as unknown as DesktopWindow.DesktopWindowShape),
          Layer.succeed(DesktopThreadLinks.DesktopThreadLinks, {
            receive: () => Effect.void,
          } as unknown as DesktopThreadLinks.DesktopThreadLinksShape),
          makeElectronDialogLayer({ calls: [], response: 0 }),
          Layer.succeed(ElectronApp.ElectronApp, {
            metadata: Effect.die("unexpected metadata read"),
            name: Effect.succeed("Threadlines"),
            whenReady: Effect.void,
            quit: Ref.update(quits, (count) => count + 1).pipe(
              Effect.andThen(Deferred.succeed(quitCalled, void 0)),
              Effect.asVoid,
            ),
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
            on: (eventName, listener) =>
              Effect.sync(() => {
                listeners.set(eventName, listener as (...args: ReadonlyArray<unknown>) => void);
              }),
          } satisfies ElectronApp.ElectronAppShape),
          Layer.succeed(ElectronTheme.ElectronTheme, {
            shouldUseDarkColors: Effect.succeed(false),
            setSource: () => Effect.void,
            onUpdated: () => Effect.void,
          } satisfies ElectronTheme.ElectronThemeShape),
          FileSystem.layerNoop({
            makeDirectory: () => Effect.void,
            writeFileString: (filePath, content) =>
              Effect.sync(() => {
                writtenFiles.set(filePath, content);
              }).pipe(Effect.andThen(Deferred.succeed(ackWritten, void 0)), Effect.asVoid),
          }),
        );

        yield* Effect.scoped(
          Effect.gen(function* () {
            const lifecycle = yield* DesktopLifecycle;
            yield* lifecycle.register;

            // Programmatically closing the startup status window before the main
            // window opens must not quit the app on Windows.
            listeners.get("window-all-closed")?.();
            yield* Effect.yieldNow;
            assert.equal(yield* Ref.get(quits), 0);

            // Second-instance during startup activates and writes handoff-ack.json.
            const requestedAt = Date.now();
            listeners.get("second-instance")?.({}, []);
            yield* Deferred.await(ackWritten);
            assert.equal(yield* Ref.get(activates), 1);
            assert.isTrue(
              isHandoffAcknowledged(
                writtenFiles.get("/tmp/user-data/handoff-ack.json"),
                requestedAt,
              ),
            );

            // Once the main window has opened, window-all-closed quits on Windows.
            yield* Ref.set(state.mainWindowOpened, true);
            listeners.get("window-all-closed")?.();
            yield* Deferred.await(quitCalled);
            assert.equal(yield* Ref.get(quits), 1);
          }).pipe(Effect.provide(lifecycleLayer.pipe(Layer.provideMerge(services)))),
        );
      }),
  );
});
