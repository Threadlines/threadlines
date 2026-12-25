import {
  DESKTOP_LAUNCH_ID_HEADER,
  DESKTOP_STARTUP_STEPS_HEADER,
  DesktopBackendBootstrap,
  FOREIGN_DATABASE_EXIT_CODE,
  type DesktopBackendBootstrap as DesktopBackendBootstrapValue,
} from "@threadlines/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import * as DesktopBackendManager from "./DesktopBackendManager.ts";
import * as DesktopBackendConfiguration from "./DesktopBackendConfiguration.ts";
import * as DesktopDatabaseRecovery from "./DesktopDatabaseRecovery.ts";
import * as DesktopCrashReport from "../app/DesktopCrashReport.ts";
import * as DesktopObservability from "../app/DesktopObservability.ts";
import * as DesktopState from "../app/DesktopState.ts";
import * as DesktopStartupFailurePrompt from "../window/DesktopStartupFailurePrompt.ts";
import * as DesktopStartupStatusWindow from "../window/DesktopStartupStatusWindow.ts";
import * as DesktopWindow from "../window/DesktopWindow.ts";

const decodeDesktopBackendBootstrap = Schema.decodeEffect(
  Schema.fromJsonString(DesktopBackendBootstrap),
);

const baseConfig: DesktopBackendManager.DesktopBackendStartConfig = {
  executablePath: "/electron",
  entryPath: "/server/bin.mjs",
  cwd: "/server",
  env: { ELECTRON_RUN_AS_NODE: "1" },
  bootstrap: {
    mode: "desktop",
    noBrowser: true,
    port: 3773,
    threadlinesHome: "/tmp/threadlines",
    host: "127.0.0.1",
    desktopBootstrapToken: "token",
    tailscaleServeEnabled: false,
    tailscaleServePort: 443,
  },
  httpBaseUrl: new URL("http://127.0.0.1:3773"),
  captureOutput: true,
};

const configWithObservability: DesktopBackendBootstrapValue = {
  ...baseConfig.bootstrap,
  tailscaleServeEnabled: true,
  otlpTracesUrl: "http://127.0.0.1:4318/v1/traces",
};

function makeProcess(options?: {
  readonly stdout?: Stream.Stream<Uint8Array>;
  readonly stderr?: Stream.Stream<Uint8Array>;
  readonly exitCode?: Effect.Effect<ChildProcessSpawner.ExitCode>;
  readonly kill?: ChildProcessSpawner.ChildProcessHandle["kill"];
}): ChildProcessSpawner.ChildProcessHandle {
  return ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(123),
    stdout: options?.stdout ?? Stream.empty,
    stderr: options?.stderr ?? Stream.empty,
    all: Stream.merge(options?.stdout ?? Stream.empty, options?.stderr ?? Stream.empty),
    exitCode: options?.exitCode ?? Effect.succeed(ChildProcessSpawner.ExitCode(0)),
    isRunning: Effect.succeed(false),
    kill: options?.kill ?? (() => Effect.void),
    stdin: Sink.drain,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
    unref: Effect.succeed(Effect.void),
  });
}

function responseForRequest(
  request: HttpClientRequest.HttpClientRequest,
  status: number,
): HttpClientResponse.HttpClientResponse {
  return HttpClientResponse.fromWeb(request, new Response(null, { status }));
}

function httpClientLayer(
  handler: (
    request: HttpClientRequest.HttpClientRequest,
  ) => Effect.Effect<HttpClientResponse.HttpClientResponse>,
) {
  return Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) => handler(request)),
  );
}

const healthyHttpClientLayer = httpClientLayer((request) =>
  Effect.succeed(responseForRequest(request, 200)),
);

function decodeBootstrap(raw: string) {
  return decodeDesktopBackendBootstrap(raw);
}

function makeManagerLayer(input: {
  readonly spawnerLayer: Layer.Layer<ChildProcessSpawner.ChildProcessSpawner>;
  readonly httpClientLayer?: Layer.Layer<HttpClient.HttpClient>;
  readonly backendOutputLog?: Partial<DesktopObservability.DesktopBackendOutputLogShape>;
  readonly desktopState?: DesktopState.DesktopStateShape;
  readonly desktopWindow?: Partial<DesktopWindow.DesktopWindowShape>;
  readonly config?: DesktopBackendManager.DesktopBackendStartConfig;
  readonly startupFailurePrompt?: Partial<DesktopStartupFailurePrompt.DesktopStartupFailurePromptShape>;
  readonly startupStatusWindow?: Partial<DesktopStartupStatusWindow.DesktopStartupStatusWindowShape>;
  readonly databaseRecovery?: Partial<DesktopDatabaseRecovery.DesktopDatabaseRecoveryShape>;
  readonly crashReport?: Partial<DesktopCrashReport.DesktopCrashReportShape>;
  readonly entryExists?: boolean;
}) {
  return DesktopBackendManager.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        FileSystem.layerNoop({
          exists: () => Effect.succeed(input.entryExists ?? true),
        }),
        Layer.succeed(DesktopBackendConfiguration.DesktopBackendConfiguration, {
          resolve: Effect.succeed(input.config ?? baseConfig),
        }),
        input.spawnerLayer,
        input.httpClientLayer ?? healthyHttpClientLayer,
        input.desktopState
          ? Layer.succeed(DesktopState.DesktopState, input.desktopState)
          : DesktopState.layer,
        Layer.succeed(DesktopObservability.DesktopBackendOutputLog, {
          writeSessionBoundary: () => Effect.void,
          writeOutputChunk: () => Effect.void,
          ...input.backendOutputLog,
        } satisfies DesktopObservability.DesktopBackendOutputLogShape),
        Layer.succeed(DesktopStartupFailurePrompt.DesktopStartupFailurePrompt, {
          handle: () => Effect.die("unexpected startup failure prompt"),
          notifyDatabaseRecovery: () => Effect.void,
          ...input.startupFailurePrompt,
        }),
        Layer.succeed(DesktopStartupStatusWindow.DesktopStartupStatusWindow, {
          show: () => Effect.void,
          updateIfOpen: () => Effect.void,
          focusIfOpen: Effect.void,
          revealForActivation: Effect.void,
          close: Effect.void,
          syncAppearance: Effect.void,
          isOpen: Effect.succeed(false),
          ...input.startupStatusWindow,
        }),
        Layer.succeed(DesktopCrashReport.DesktopCrashReport, {
          reportStartupFailure: () => Effect.void,
          reportBackendStarted: () => Effect.void,
          ...input.crashReport,
        }),
        Layer.succeed(DesktopDatabaseRecovery.DesktopDatabaseRecovery, {
          completePendingRecovery: Effect.succeed(Option.none()),
          recover: () => Effect.succeed(Option.none()),
          ...input.databaseRecovery,
        }),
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
          requestQuitConfirmation: () => Effect.succeed(false),
          quitConfirmationShown: () => Effect.void,
          resolveQuitConfirmation: () => Effect.void,
          repeatQuitConfirmation: Effect.succeed(false),
          startQuitAfterMoves: () => Effect.void,
          cancelQuitAfterMoves: Effect.void,
          showQuitAfterMoves: Effect.void,
          dispatchMenuAction: () => Effect.void,
          setMenuActionsListening: () => Effect.void,
          syncAppearance: Effect.void,
          ...input.desktopWindow,
        } satisfies DesktopWindow.DesktopWindowShape),
      ),
    ),
  );
}

const DATABASE_RECOVERY_SCENARIOS = [
  {
    name: "a corrupt database",
    output:
      "effect/sql/SqlError: Failed to prepare statement\n[cause]: Error: file is not a database\n",
    exitCode: 1,
    reason: "corrupt",
  },
  {
    name: "another app's database",
    output:
      "ForeignDatabaseError: The database at /tmp/threadlines/userdata/state.sqlite was made by another app\n",
    exitCode: FOREIGN_DATABASE_EXIT_CODE,
    reason: "foreign",
  },
] as const;

describe("DesktopBackendManager", () => {
  it.effect("spawns the backend with fd3 bootstrap JSON and reports HTTP readiness", () =>
    Effect.gen(function* () {
      let spawnedCommand: ChildProcess.Command | undefined;
      let bootstrapJson = "";
      let readyCount = 0;
      const ready = yield* Deferred.make<void>();
      const exited = yield* Queue.unbounded<void>();

      const spawnerLayer = Layer.succeed(
        ChildProcessSpawner.ChildProcessSpawner,
        ChildProcessSpawner.make((command) =>
          Effect.gen(function* () {
            spawnedCommand = command;
            if (command._tag === "StandardCommand") {
              const fd3 = command.options.additionalFds?.fd3;
              if (fd3?.type === "input" && fd3.stream) {
                bootstrapJson = yield* fd3.stream.pipe(Stream.decodeText(), Stream.mkString);
              }
            }

            return makeProcess({
              exitCode: Deferred.await(ready).pipe(Effect.as(ChildProcessSpawner.ExitCode(0))),
            });
          }),
        ),
      );

      const managerLayer = makeManagerLayer({
        config: {
          ...baseConfig,
          bootstrap: configWithObservability,
        },
        spawnerLayer,
        desktopWindow: {
          handleBackendReady: Effect.sync(() => {
            readyCount += 1;
          }).pipe(Effect.andThen(Deferred.succeed(ready, void 0))),
        },
        backendOutputLog: {
          writeSessionBoundary: ({ phase }) =>
            phase === "END" ? Queue.offer(exited, void 0).pipe(Effect.asVoid) : Effect.void,
        },
      });

      yield* Effect.gen(function* () {
        const manager = yield* DesktopBackendManager.DesktopBackendManager;
        yield* manager.start;
        yield* Queue.take(exited);

        assert.equal(readyCount, 1);
        assert.isDefined(spawnedCommand);
        if (spawnedCommand._tag !== "StandardCommand") {
          throw new Error("Expected backend to spawn a standard command.");
        }

        assert.equal(spawnedCommand.command, "/electron");
        assert.deepEqual(spawnedCommand.args, [
          "/server/bin.mjs",
          "--bootstrap-fd",
          "3",
          "--base-dir",
          "/tmp/threadlines",
        ]);
        assert.equal(spawnedCommand.options.cwd, "/server");
        assert.equal(spawnedCommand.options.extendEnv, true);
        assert.equal(spawnedCommand.options.stdout, "pipe");
        assert.equal(spawnedCommand.options.stderr, "pipe");
        assert.equal(spawnedCommand.options.killSignal, "SIGTERM");
        assert.isDefined(spawnedCommand.options.forceKillAfter);
        assert.equal(
          Duration.toMillis(Duration.fromInputUnsafe(spawnedCommand.options.forceKillAfter)),
          8_000,
        );

        // The two go together: told to stop when stdin ends, a backend with no
        // open stdin would stop as soon as it had started.
        assert.deepEqual(yield* decodeBootstrap(bootstrapJson), {
          ...configWithObservability,
          stopOnStdinEnd: true,
        });
        assert.isObject(spawnedCommand.options.stdin);
      }).pipe(Effect.provide(managerLayer));
    }),
  );

  it.effect("retries HTTP readiness before reporting the backend ready", () =>
    Effect.gen(function* () {
      const requestUrls: Array<string> = [];
      const statuses = [503, 200];
      let readyCount = 0;
      const firstRequest = yield* Deferred.make<void>();
      const ready = yield* Deferred.make<void>();
      const exited = yield* Queue.unbounded<void>();

      const spawnerLayer = Layer.succeed(
        ChildProcessSpawner.ChildProcessSpawner,
        ChildProcessSpawner.make(() =>
          Effect.succeed(
            makeProcess({
              exitCode: Deferred.await(ready).pipe(Effect.as(ChildProcessSpawner.ExitCode(0))),
            }),
          ),
        ),
      );

      const managerLayer = makeManagerLayer({
        spawnerLayer,
        httpClientLayer: httpClientLayer((request) =>
          Effect.gen(function* () {
            const status = statuses.shift();
            assert.isDefined(status);
            requestUrls.push(request.url);
            yield* Deferred.succeed(firstRequest, void 0);
            return responseForRequest(request, status);
          }),
        ),
        desktopWindow: {
          handleBackendReady: Effect.sync(() => {
            readyCount += 1;
          }).pipe(Effect.andThen(Deferred.succeed(ready, void 0))),
        },
        backendOutputLog: {
          writeSessionBoundary: ({ phase }) =>
            phase === "END" ? Queue.offer(exited, void 0).pipe(Effect.asVoid) : Effect.void,
        },
      });

      yield* Effect.gen(function* () {
        const manager = yield* DesktopBackendManager.DesktopBackendManager;
        yield* manager.start;
        yield* Deferred.await(firstRequest);

        assert.equal(readyCount, 0);
        assert.deepEqual(requestUrls, [
          "http://127.0.0.1:3773/.well-known/threadlines/environment",
        ]);

        yield* TestClock.adjust(Duration.millis(100));
        yield* Queue.take(exited);

        assert.equal(readyCount, 1);
        assert.deepEqual(requestUrls, [
          "http://127.0.0.1:3773/.well-known/threadlines/environment",
          "http://127.0.0.1:3773/.well-known/threadlines/environment",
        ]);
      }).pipe(Effect.provide(Layer.merge(TestClock.layer(), managerLayer)));
    }),
  );

  it.effect("treats a 200 without the expected launch id as not ready", () =>
    Effect.gen(function* () {
      // The T3 Code collision: an unrelated server answering on our port
      // returns 200 for every GET but cannot echo this spawn's launch id.
      const responses: Array<{ readonly status: number; readonly launchId?: string }> = [
        { status: 200 },
        { status: 200, launchId: "launch-1" },
      ];
      let readyCount = 0;
      const firstRequest = yield* Deferred.make<void>();
      const ready = yield* Deferred.make<void>();
      const exited = yield* Queue.unbounded<void>();

      const spawnerLayer = Layer.succeed(
        ChildProcessSpawner.ChildProcessSpawner,
        ChildProcessSpawner.make(() =>
          Effect.succeed(
            makeProcess({
              exitCode: Deferred.await(ready).pipe(Effect.as(ChildProcessSpawner.ExitCode(0))),
            }),
          ),
        ),
      );

      const managerLayer = makeManagerLayer({
        spawnerLayer,
        config: {
          ...baseConfig,
          bootstrap: { ...baseConfig.bootstrap, desktopLaunchId: "launch-1" },
        },
        httpClientLayer: httpClientLayer((request) =>
          Effect.gen(function* () {
            const next = responses.shift();
            assert.isDefined(next);
            yield* Deferred.succeed(firstRequest, void 0);
            return HttpClientResponse.fromWeb(
              request,
              new Response(null, {
                status: next.status,
                // Steps the desktop cannot read must not hold up the window.
                headers:
                  next.launchId === undefined
                    ? {}
                    : {
                        [DESKTOP_LAUNCH_ID_HEADER]: next.launchId,
                        [DESKTOP_STARTUP_STEPS_HEADER]: "{not json",
                      },
              }),
            );
          }),
        ),
        desktopWindow: {
          handleBackendReady: Effect.sync(() => {
            readyCount += 1;
          }).pipe(Effect.andThen(Deferred.succeed(ready, void 0))),
        },
        backendOutputLog: {
          writeSessionBoundary: ({ phase }) =>
            phase === "END" ? Queue.offer(exited, void 0).pipe(Effect.asVoid) : Effect.void,
        },
      });

      yield* Effect.gen(function* () {
        const manager = yield* DesktopBackendManager.DesktopBackendManager;
        yield* manager.start;
        yield* Deferred.await(firstRequest);

        assert.equal(readyCount, 0);

        yield* TestClock.adjust(Duration.millis(100));
        yield* Queue.take(exited);

        assert.equal(readyCount, 1);
        assert.equal(responses.length, 0);
      }).pipe(Effect.provide(Layer.merge(TestClock.layer(), managerLayer)));
    }),
  );

  it("includes the readiness timeout in backend timeout messages", () => {
    const error = new DesktopBackendManager.BackendTimeoutError({
      url: new URL("http://127.0.0.1:3773/.well-known/threadlines/environment"),
      timeoutMs: 1_500,
    });

    assert.equal(
      error.message,
      "Timed out waiting 1500ms for backend readiness at http://127.0.0.1:3773/.well-known/threadlines/environment.",
    );
  });

  it.effect("starts the configured backend and closes the scoped process on stop", () =>
    Effect.gen(function* () {
      let startCount = 0;
      let closedCount = 0;
      const closed = yield* Deferred.make<void>();
      const startedPids = yield* Queue.unbounded<number>();
      const ready = yield* Deferred.make<void>();
      const backendReady = yield* Ref.make(false);
      const quitting = yield* Ref.make(false);
      const runningThreadCount = yield* Ref.make(0);
      const busyTerminalCount = yield* Ref.make(0);

      const spawnerLayer = Layer.succeed(
        ChildProcessSpawner.ChildProcessSpawner,
        ChildProcessSpawner.make(() =>
          Effect.gen(function* () {
            const scope = yield* Scope.Scope;
            startCount += 1;
            yield* Queue.offer(startedPids, 123);
            const close = Effect.sync(() => {
              closedCount += 1;
            }).pipe(Effect.andThen(Deferred.succeed(closed, void 0)), Effect.asVoid);

            yield* Scope.addFinalizer(scope, close);

            return makeProcess({
              exitCode: Deferred.await(closed).pipe(Effect.as(ChildProcessSpawner.ExitCode(0))),
              kill: () => close,
            });
          }),
        ),
      );

      const managerLayer = makeManagerLayer({
        spawnerLayer,
        desktopState: {
          backendReady,
          mainWindowOpened: yield* Ref.make(false),
          startupFailurePromptOpen: yield* Ref.make(false),
          quitting,
          localRunningThreadCount: runningThreadCount,
          activeScheduledTaskCount: yield* Ref.make(0),
          workingScheduledRunCount: yield* Ref.make(0),
          runInBackground: yield* Ref.make(false),
          localBusyTerminalCount: busyTerminalCount,
        },
        desktopWindow: {
          handleBackendReady: Deferred.succeed(ready, void 0).pipe(Effect.asVoid),
        },
      });

      yield* Effect.gen(function* () {
        const manager = yield* DesktopBackendManager.DesktopBackendManager;
        assert.isTrue(Option.isNone(yield* manager.currentConfig));

        yield* manager.start;
        assert.equal(yield* Queue.take(startedPids), 123);
        yield* Deferred.await(ready);
        assert.isTrue(yield* Ref.get(backendReady));
        assert.deepEqual(yield* manager.currentConfig, Option.some(baseConfig));

        const runningSnapshot = yield* manager.snapshot;
        assert.equal(runningSnapshot.ready, true);
        assert.deepEqual(runningSnapshot.activePid, Option.some(123));

        yield* manager.stop();
        assert.equal(startCount, 1);
        assert.equal(closedCount, 1);

        const stoppedSnapshot = yield* manager.snapshot;
        assert.isFalse(yield* Ref.get(backendReady));
        assert.equal(stoppedSnapshot.desiredRunning, false);
        assert.equal(stoppedSnapshot.ready, false);
        assert.equal(Option.isNone(stoppedSnapshot.activePid), true);
      }).pipe(Effect.provide(managerLayer));
    }),
  );

  it.effect(
    "restarts a backend that dies before readiness, then caps at three attempts with a prompt",
    () =>
      Effect.gen(function* () {
        const starts = yield* Queue.unbounded<number>();
        const promptReports =
          yield* Queue.unbounded<DesktopStartupFailurePrompt.DesktopStartupFailureReport>();
        const promptAction =
          yield* Ref.make<DesktopStartupFailurePrompt.DesktopStartupFailureAction>("retry");
        let startCount = 0;

        const spawnerLayer = Layer.succeed(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make(() =>
            Effect.sync(() => {
              startCount += 1;
              return makeProcess({
                exitCode: Queue.offer(starts, startCount).pipe(
                  Effect.as(ChildProcessSpawner.ExitCode(1)),
                ),
              });
            }),
          ),
        );

        const managerLayer = makeManagerLayer({
          spawnerLayer,
          httpClientLayer: httpClientLayer(() => Effect.never),
          startupFailurePrompt: {
            handle: (report) =>
              Queue.offer(promptReports, report).pipe(Effect.andThen(Ref.get(promptAction))),
          },
        });

        yield* Effect.gen(function* () {
          const manager = yield* DesktopBackendManager.DesktopBackendManager;
          yield* manager.start;

          assert.equal(yield* Queue.take(starts), 1);

          yield* TestClock.adjust(Duration.millis(499));
          assert.equal(yield* Queue.size(starts), 0);
          yield* TestClock.adjust(Duration.millis(1));
          assert.equal(yield* Queue.take(starts), 2);

          yield* TestClock.adjust(Duration.millis(999));
          assert.equal(yield* Queue.size(starts), 0);
          yield* TestClock.adjust(Duration.millis(1));
          assert.equal(yield* Queue.take(starts), 3);

          // The third failed attempt surfaces the prompt instead of a fourth
          // silent restart.
          const firstReport = yield* Queue.take(promptReports);
          assert.equal(firstReport.failureKind, "process-exit");
          assert.equal(firstReport.attempts, 3);
          assert.deepEqual(firstReport.lastExitCode, Option.some(1));

          // "Try Again" resets the failure budget: a full new round of three.
          assert.equal(yield* Queue.take(starts), 4);
          yield* Ref.set(promptAction, "quit");
          yield* TestClock.adjust(Duration.millis(500));
          assert.equal(yield* Queue.take(starts), 5);
          yield* TestClock.adjust(Duration.seconds(1));
          assert.equal(yield* Queue.take(starts), 6);

          const secondReport = yield* Queue.take(promptReports);
          assert.equal(secondReport.attempts, 3);

          // "Quit" leaves the manager idle: no further spawns on any delay.
          yield* TestClock.adjust(Duration.seconds(30));
          assert.equal(yield* Queue.size(starts), 0);
        }).pipe(Effect.provide(Layer.merge(TestClock.layer(), managerLayer)));
      }),
  );

  it.effect.each(DATABASE_RECOVERY_SCENARIOS)(
    "preserves $name once and starts with fresh state",
    (scenario) =>
      Effect.gen(function* () {
        const starts = yield* Queue.unbounded<number>();
        const recoveryReports =
          yield* Queue.unbounded<DesktopStartupFailurePrompt.DesktopStartupFailureReport>();
        const recoveryNotices =
          yield* Queue.unbounded<DesktopDatabaseRecovery.DesktopDatabaseRecoveryResult>();
        const finalExit = yield* Deferred.make<void>();
        const ready = yield* Deferred.make<void>();
        const promptCount = yield* Ref.make(0);
        let startCount = 0;

        const spawnerLayer = Layer.succeed(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make(() =>
            Effect.gen(function* () {
              startCount += 1;
              yield* Queue.offer(starts, startCount);
              if (startCount <= 3) {
                return makeProcess({
                  stdout: Stream.make(new TextEncoder().encode(scenario.output)),
                  exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(scenario.exitCode)),
                });
              }
              const scope = yield* Scope.Scope;
              yield* Scope.addFinalizer(
                scope,
                Deferred.succeed(finalExit, void 0).pipe(Effect.asVoid),
              );
              return makeProcess({
                exitCode: Deferred.await(finalExit).pipe(
                  Effect.as(ChildProcessSpawner.ExitCode(0)),
                ),
                kill: () => Deferred.succeed(finalExit, void 0).pipe(Effect.asVoid),
              });
            }),
          ),
        );

        const managerLayer = makeManagerLayer({
          spawnerLayer,
          httpClientLayer: httpClientLayer((request) =>
            startCount >= 4 ? Effect.succeed(responseForRequest(request, 200)) : Effect.never,
          ),
          databaseRecovery: {
            recover: (report) =>
              Queue.offer(recoveryReports, report).pipe(
                Effect.as(
                  Option.some({
                    reason: scenario.reason,
                    backupDir: "/tmp/threadlines/userdata/recovery/database-test",
                    databasePath: "/tmp/threadlines/userdata/state.sqlite",
                    preservedFiles: ["state.sqlite"],
                  }),
                ),
              ),
          },
          startupFailurePrompt: {
            handle: () => Ref.update(promptCount, (count) => count + 1).pipe(Effect.as("quit")),
            notifyDatabaseRecovery: (result) => Queue.offer(recoveryNotices, result),
          },
          desktopWindow: {
            handleBackendReady: Deferred.succeed(ready, void 0).pipe(Effect.asVoid),
          },
        });

        yield* Effect.gen(function* () {
          const manager = yield* DesktopBackendManager.DesktopBackendManager;
          yield* manager.start;
          assert.equal(yield* Queue.take(starts), 1);
          yield* TestClock.adjust(Duration.millis(500));
          assert.equal(yield* Queue.take(starts), 2);
          yield* TestClock.adjust(Duration.seconds(1));
          assert.equal(yield* Queue.take(starts), 3);

          const report = yield* Queue.take(recoveryReports);
          assert.deepEqual(report.lastExitCode, Option.some(scenario.exitCode));
          assert.include(report.outputTail, scenario.output.trim());
          assert.equal(yield* Queue.take(starts), 4);
          yield* Deferred.await(ready);

          const notice = yield* Queue.take(recoveryNotices);
          assert.equal(notice.reason, scenario.reason);
          assert.equal(notice.backupDir, "/tmp/threadlines/userdata/recovery/database-test");
          assert.equal(yield* Ref.get(promptCount), 0);
          assert.equal(yield* Queue.size(recoveryReports), 0);

          const snapshot = yield* manager.snapshot;
          assert.isTrue(snapshot.ready);
          assert.equal(snapshot.restartAttempt, 0);
          yield* manager.stop();
        }).pipe(Effect.provide(Layer.merge(TestClock.layer(), managerLayer)));
      }),
  );

  it.effect("does not loop automatic recovery when fresh state also fails", () =>
    Effect.gen(function* () {
      const starts = yield* Queue.unbounded<number>();
      const promptReports =
        yield* Queue.unbounded<DesktopStartupFailurePrompt.DesktopStartupFailureReport>();
      const recoveryCount = yield* Ref.make(0);
      let startCount = 0;

      const spawnerLayer = Layer.succeed(
        ChildProcessSpawner.ChildProcessSpawner,
        ChildProcessSpawner.make(() =>
          Effect.sync(() => {
            startCount += 1;
            return makeProcess({
              stdout: Stream.make(
                new TextEncoder().encode("[cause]: Error: file is not a database\n"),
              ),
              exitCode: Queue.offer(starts, startCount).pipe(
                Effect.as(ChildProcessSpawner.ExitCode(1)),
              ),
            });
          }),
        ),
      );
      const managerLayer = makeManagerLayer({
        spawnerLayer,
        httpClientLayer: httpClientLayer(() => Effect.never),
        databaseRecovery: {
          recover: () =>
            Ref.update(recoveryCount, (count) => count + 1).pipe(
              Effect.as(
                Option.some({
                  reason: "corrupt" as const,
                  backupDir: "/tmp/threadlines/userdata/recovery/database-test",
                  databasePath: "/tmp/threadlines/userdata/state.sqlite",
                  preservedFiles: ["state.sqlite"],
                }),
              ),
            ),
        },
        startupFailurePrompt: {
          handle: (report) => Queue.offer(promptReports, report).pipe(Effect.as("quit")),
        },
      });

      yield* Effect.gen(function* () {
        const manager = yield* DesktopBackendManager.DesktopBackendManager;
        yield* manager.start;
        assert.equal(yield* Queue.take(starts), 1);
        yield* TestClock.adjust(Duration.millis(500));
        assert.equal(yield* Queue.take(starts), 2);
        yield* TestClock.adjust(Duration.seconds(1));
        assert.equal(yield* Queue.take(starts), 3);

        // Successful preservation starts a fresh database immediately.
        assert.equal(yield* Queue.take(starts), 4);
        yield* TestClock.adjust(Duration.millis(500));
        assert.equal(yield* Queue.take(starts), 5);
        yield* TestClock.adjust(Duration.seconds(1));
        assert.equal(yield* Queue.take(starts), 6);

        const report = yield* Queue.take(promptReports);
        assert.equal(report.attempts, 3);
        assert.equal(yield* Ref.get(recoveryCount), 1);
        yield* TestClock.adjust(Duration.seconds(30));
        assert.equal(yield* Queue.size(starts), 0);
      }).pipe(Effect.provide(Layer.merge(TestClock.layer(), managerLayer)));
    }),
  );

  it.effect("does not restart a recovered backend when quit is already waiting", () =>
    Effect.gen(function* () {
      const starts = yield* Queue.unbounded<number>();
      const recoveryStarted = yield* Deferred.make<void>();
      const allowRecovery = yield* Deferred.make<void>();
      let startCount = 0;

      const spawnerLayer = Layer.succeed(
        ChildProcessSpawner.ChildProcessSpawner,
        ChildProcessSpawner.make(() =>
          Effect.sync(() => {
            startCount += 1;
            return makeProcess({
              stdout: Stream.make(
                new TextEncoder().encode("[cause]: Error: file is not a database\n"),
              ),
              exitCode: Queue.offer(starts, startCount).pipe(
                Effect.as(ChildProcessSpawner.ExitCode(1)),
              ),
            });
          }),
        ),
      );
      const managerLayer = makeManagerLayer({
        spawnerLayer,
        httpClientLayer: httpClientLayer(() => Effect.never),
        databaseRecovery: {
          recover: () =>
            Deferred.succeed(recoveryStarted, void 0).pipe(
              Effect.andThen(Deferred.await(allowRecovery)),
              Effect.as(
                Option.some({
                  reason: "corrupt" as const,
                  backupDir: "/tmp/threadlines/userdata/recovery/database-test",
                  databasePath: "/tmp/threadlines/userdata/state.sqlite",
                  preservedFiles: ["state.sqlite"],
                }),
              ),
            ),
        },
      });

      yield* Effect.gen(function* () {
        const manager = yield* DesktopBackendManager.DesktopBackendManager;
        yield* manager.start;
        assert.equal(yield* Queue.take(starts), 1);
        yield* TestClock.adjust(Duration.millis(500));
        assert.equal(yield* Queue.take(starts), 2);
        yield* TestClock.adjust(Duration.seconds(1));
        assert.equal(yield* Queue.take(starts), 3);
        yield* Deferred.await(recoveryStarted);

        // stop() is queued on the manager mutex while recovery finishes. It
        // must win over the internal restart and keep the backend stopped.
        const stopFiber = yield* Effect.forkChild(manager.stop());
        yield* Effect.yieldNow;
        yield* Deferred.succeed(allowRecovery, void 0);
        yield* Fiber.join(stopFiber);
        yield* Effect.yieldNow;

        assert.equal(yield* Queue.size(starts), 0);
        const snapshot = yield* manager.snapshot;
        assert.isFalse(snapshot.desiredRunning);
        assert.isTrue(Option.isNone(snapshot.activePid));
      }).pipe(Effect.provide(Layer.merge(TestClock.layer(), managerLayer)));
    }),
  );

  it.effect("does not spawn when an interrupted recovery cannot be verified", () =>
    Effect.gen(function* () {
      const promptReports =
        yield* Queue.unbounded<DesktopStartupFailurePrompt.DesktopStartupFailureReport>();
      let spawnCount = 0;
      const spawnerLayer = Layer.succeed(
        ChildProcessSpawner.ChildProcessSpawner,
        ChildProcessSpawner.make(() =>
          Effect.sync(() => {
            spawnCount += 1;
            return makeProcess();
          }),
        ),
      );
      const managerLayer = makeManagerLayer({
        spawnerLayer,
        databaseRecovery: {
          completePendingRecovery: Effect.fail(
            new DesktopDatabaseRecovery.DesktopDatabaseRecoveryError({
              backupDir: "/tmp/threadlines/userdata/recovery/database-test",
              cause: new Error("the preserved copy could not be verified"),
            }),
          ),
        },
        startupFailurePrompt: {
          handle: (failureReport) =>
            Queue.offer(promptReports, failureReport).pipe(Effect.as("quit")),
        },
      });

      yield* Effect.gen(function* () {
        const manager = yield* DesktopBackendManager.DesktopBackendManager;
        yield* manager.start;
        const failureReport = yield* Queue.take(promptReports);

        assert.equal(spawnCount, 0);
        assert.include(failureReport.outputTail, "preserved copy could not be verified");
        assert.isFalse((yield* manager.snapshot).desiredRunning);
      }).pipe(Effect.provide(managerLayer));
    }),
  );

  it.effect("caps missing-entry retries with the same startup failure prompt", () =>
    Effect.gen(function* () {
      const promptReports =
        yield* Queue.unbounded<DesktopStartupFailurePrompt.DesktopStartupFailureReport>();
      let spawnCount = 0;

      const spawnerLayer = Layer.succeed(
        ChildProcessSpawner.ChildProcessSpawner,
        ChildProcessSpawner.make(() =>
          Effect.sync(() => {
            spawnCount += 1;
            return makeProcess();
          }),
        ),
      );

      const managerLayer = makeManagerLayer({
        spawnerLayer,
        entryExists: false,
        startupFailurePrompt: {
          handle: (report) => Queue.offer(promptReports, report).pipe(Effect.as("quit" as const)),
        },
      });

      yield* Effect.gen(function* () {
        const manager = yield* DesktopBackendManager.DesktopBackendManager;
        yield* manager.start;

        yield* TestClock.adjust(Duration.millis(500));
        yield* TestClock.adjust(Duration.seconds(1));

        const report = yield* Queue.take(promptReports);
        assert.equal(report.attempts, 3);
        assert.include(report.lastReason, "missing server entry");
        assert.equal(spawnCount, 0);

        yield* TestClock.adjust(Duration.seconds(30));
        assert.equal(yield* Queue.size(promptReports), 0);
      }).pipe(Effect.provide(Layer.merge(TestClock.layer(), managerLayer)));
    }),
  );

  it.effect(
    "kills and reports a backend that never answers readiness before the first window",
    () =>
      Effect.gen(function* () {
        const starts = yield* Queue.unbounded<number>();
        const promptReports =
          yield* Queue.unbounded<DesktopStartupFailurePrompt.DesktopStartupFailureReport>();
        let startCount = 0;

        const spawnerLayer = Layer.succeed(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make(() =>
            Effect.gen(function* () {
              startCount += 1;
              yield* Queue.offer(starts, startCount);
              const scope = yield* Scope.Scope;
              const closed = yield* Deferred.make<void>();
              const close = Deferred.succeed(closed, void 0).pipe(Effect.asVoid);
              yield* Scope.addFinalizer(scope, close);
              return makeProcess({
                // The fatal cause lands on stdout, like the server's Effect
                // logger; stderr carries a secondary line. Both must reach
                // the crash-report tail. The migration that ran here already
                // reported finishing, so it must not buy this run more time.
                stdout: Stream.make(
                  new TextEncoder().encode(
                    "[00:00:01.100] INFO (#42): Running migration 50_ProjectionTranscriptEventSequence (50 of 51)\n" +
                      "[00:00:09.244] INFO (#42): Finished migration 50_ProjectionTranscriptEventSequence in 8s 144ms\n" +
                      "[FATAL] EADDRINUSE: port already bound\n",
                  ),
                ),
                stderr: Stream.make(new TextEncoder().encode("node exited\n")),
                exitCode: Deferred.await(closed).pipe(Effect.as(ChildProcessSpawner.ExitCode(143))),
                kill: () => close,
              });
            }),
          ),
        );

        const statusWindowOpen = yield* Ref.make(false);
        const statusUpdates: Array<DesktopStartupStatusWindow.StartupStatusUpdate> = [];
        const statusCloses = yield* Ref.make(0);
        const managerLayer = makeManagerLayer({
          spawnerLayer,
          httpClientLayer: httpClientLayer(() => Effect.never),
          startupFailurePrompt: {
            handle: (report) => Queue.offer(promptReports, report).pipe(Effect.as("quit" as const)),
          },
          startupStatusWindow: {
            show: (update) =>
              Ref.set(statusWindowOpen, true).pipe(
                Effect.andThen(
                  Effect.sync(() => {
                    statusUpdates.push(update);
                  }),
                ),
              ),
            updateIfOpen: (update) =>
              Ref.get(statusWindowOpen).pipe(
                Effect.flatMap((open) =>
                  open
                    ? Effect.sync(() => {
                        statusUpdates.push(update);
                      })
                    : Effect.void,
                ),
              ),
            close: Ref.set(statusWindowOpen, false).pipe(
              Effect.andThen(Ref.update(statusCloses, (count) => count + 1)),
            ),
            isOpen: Ref.get(statusWindowOpen),
          },
        });

        yield* Effect.gen(function* () {
          const manager = yield* DesktopBackendManager.DesktopBackendManager;
          yield* manager.start;
          assert.equal(yield* Queue.take(starts), 1);

          // At 10s the status window appears quietly, without consuming the 60s
          // readiness deadline or its 4-minute grace period.
          yield* TestClock.adjust(Duration.seconds(10));
          assert.isTrue(yield* Ref.get(statusWindowOpen));
          assert.equal(yield* Queue.size(promptReports), 0);

          // The 60s readiness budget elapses without a single healthy answer.
          // The process is still alive, so it gets four more minutes.
          yield* TestClock.adjust(Duration.seconds(50));
          assert.equal(yield* Queue.size(promptReports), 0);

          // The longer wait runs out as well, and now it is a failure. The
          // status window closes before the failure dialog opens, and the
          // report names the whole wait, not just its last stretch.
          yield* TestClock.adjust(Duration.minutes(4));
          const report = yield* Queue.take(promptReports);
          assert.equal(report.failureKind, "readiness-timeout");
          assert.equal(report.attempts, 1);
          assert.include(report.lastReason, "Timed out waiting 300000ms");
          assert.isFalse(yield* Ref.get(statusWindowOpen));
          assert.isAtLeast(yield* Ref.get(statusCloses), 1);
          assert.include(report.outputTail, "EADDRINUSE");
          assert.include(report.outputTail, "node exited");

          // The unresponsive process was killed and nothing respawns.
          yield* TestClock.adjust(Duration.seconds(30));
          assert.equal(yield* Queue.size(starts), 0);
        }).pipe(Effect.provide(Layer.merge(TestClock.layer(), managerLayer)));
      }),
  );

  it.effect(
    "keeps a slow first start alive past the deadline, shows status without skewing slowStart before 60s, and opens when it answers",
    () =>
      Effect.gen(function* () {
        const statusShown = yield* Deferred.make<void>();
        const statusOpen = yield* Ref.make(false);
        const windowOpened = yield* Deferred.make<void>();
        const answersReadiness = yield* Ref.make(false);
        const startupSteps = {
          loadMs: 900,
          databaseMs: 60,
          chatsMs: 148_000,
          servicesMs: 1_000,
          firstRunSinceReboot: true,
        };
        const terminations = yield* Ref.make(0);
        const failurePrompts = yield* Ref.make(0);
        const startReports =
          yield* Queue.unbounded<DesktopCrashReport.DesktopBackendStartedReport>();

        const spawnerLayer = Layer.succeed(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make(() =>
            Effect.gen(function* () {
              const scope = yield* Scope.Scope;
              const closed = yield* Deferred.make<void>();
              const close = Ref.update(terminations, (count) => count + 1).pipe(
                Effect.andThen(Deferred.succeed(closed, void 0)),
                Effect.asVoid,
              );
              yield* Scope.addFinalizer(scope, close);
              return makeProcess({
                // What the field reports looked like: migrations long done,
                // then silence.
                stdout: Stream.make(
                  new TextEncoder().encode(
                    "[14:57:03.975] INFO (#34): Running all migrations...\n" +
                      "[14:57:04.083] INFO (#34): Migrations ran successfully\n",
                  ),
                ),
                exitCode: Deferred.await(closed).pipe(Effect.as(ChildProcessSpawner.ExitCode(0))),
                kill: () => close,
              });
            }),
          ),
        );

        const managerLayer = makeManagerLayer({
          spawnerLayer,
          httpClientLayer: httpClientLayer((request) =>
            Effect.flatMap(Ref.get(answersReadiness), (ready) =>
              ready
                ? Effect.succeed(
                    HttpClientResponse.fromWeb(
                      request,
                      new Response(null, {
                        status: 200,
                        headers: { [DESKTOP_STARTUP_STEPS_HEADER]: JSON.stringify(startupSteps) },
                      }),
                    ),
                  )
                : Effect.never,
            ),
          ),
          startupFailurePrompt: {
            handle: () =>
              Ref.update(failurePrompts, (count) => count + 1).pipe(Effect.as("quit" as const)),
          },
          startupStatusWindow: {
            show: () =>
              Ref.set(statusOpen, true).pipe(
                Effect.andThen(Deferred.succeed(statusShown, void 0)),
                Effect.asVoid,
              ),
            isOpen: Ref.get(statusOpen),
          },
          crashReport: {
            reportBackendStarted: (report) => Queue.offer(startReports, report).pipe(Effect.asVoid),
          },
          desktopWindow: {
            handleBackendReady: Deferred.succeed(windowOpened, void 0).pipe(Effect.asVoid),
          },
        });

        yield* Effect.gen(function* () {
          const manager = yield* DesktopBackendManager.DesktopBackendManager;
          yield* manager.start;

          // After 8s the status window appears; at 60s the backend still gets
          // its extra wait instead of being killed.
          yield* TestClock.adjust(Duration.seconds(9));
          yield* Deferred.await(statusShown);
          yield* TestClock.adjust(Duration.seconds(51));
          assert.equal(yield* Ref.get(terminations), 0);
          assert.equal(yield* Ref.get(failurePrompts), 0);

          // It answers a minute and a half later. The window opens and nobody
          // was asked to try again.
          yield* TestClock.adjust(Duration.seconds(90));
          yield* Ref.set(answersReadiness, true);
          yield* TestClock.adjust(Duration.seconds(2));
          yield* Deferred.await(windowOpened);
          assert.equal(yield* Ref.get(terminations), 0);
          assert.equal(yield* Ref.get(failurePrompts), 0);
          assert.isTrue((yield* manager.snapshot).ready);

          // And how long it took is reported, marked as a slow start with zero migrations.
          const report = yield* Queue.take(startReports);
          assert.equal(report.slowStart, true);
          assert.equal(report.migrationNoticeShown, false);
          assert.equal(report.migrationsRun, 0);
          assert.equal(report.attempts, 1);
          assert.isAtLeast(report.startupMs, 150_000);
          assert.isAtMost(report.startupMs, 153_000);
          assert.deepEqual(report.startupSteps, startupSteps);
        }).pipe(Effect.provide(Layer.merge(TestClock.layer(), managerLayer)));
      }),
  );

  it.effect(
    "updates the status window live across migration steps, re-arms a finite deadline after migrations finish, and reports migration telemetry",
    () =>
      Effect.gen(function* () {
        const output = yield* Queue.unbounded<Uint8Array>();
        const statusOpen = yield* Ref.make(false);
        const statusUpdates =
          yield* Queue.unbounded<DesktopStartupStatusWindow.StartupStatusUpdate>();
        const windowOpened = yield* Deferred.make<void>();
        const answersReadiness = yield* Ref.make(false);
        const terminations = yield* Ref.make(0);
        const startReports =
          yield* Queue.unbounded<DesktopCrashReport.DesktopBackendStartedReport>();

        const spawnerLayer = Layer.succeed(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make(() =>
            Effect.gen(function* () {
              const scope = yield* Scope.Scope;
              const closed = yield* Deferred.make<void>();
              const close = Ref.update(terminations, (count) => count + 1).pipe(
                Effect.andThen(Deferred.succeed(closed, void 0)),
                Effect.asVoid,
              );
              yield* Scope.addFinalizer(scope, close);
              return makeProcess({
                stdout: Stream.fromQueue(output),
                exitCode: Deferred.await(closed).pipe(Effect.as(ChildProcessSpawner.ExitCode(0))),
                kill: () => close,
              });
            }),
          ),
        );

        const managerLayer = makeManagerLayer({
          spawnerLayer,
          httpClientLayer: httpClientLayer((request) =>
            Effect.flatMap(Ref.get(answersReadiness), (ready) =>
              ready ? Effect.succeed(responseForRequest(request, 200)) : Effect.never,
            ),
          ),
          startupStatusWindow: {
            show: (update) =>
              Ref.set(statusOpen, true).pipe(
                Effect.andThen(Queue.offer(statusUpdates, update)),
                Effect.asVoid,
              ),
            updateIfOpen: (update) =>
              Ref.get(statusOpen).pipe(
                Effect.flatMap((open) => (open ? Queue.offer(statusUpdates, update) : Effect.void)),
                Effect.asVoid,
              ),
            isOpen: Ref.get(statusOpen),
          },
          crashReport: {
            reportBackendStarted: (report) => Queue.offer(startReports, report).pipe(Effect.asVoid),
          },
          desktopWindow: {
            handleBackendReady: Deferred.succeed(windowOpened, void 0).pipe(Effect.asVoid),
          },
        });

        yield* Effect.gen(function* () {
          const manager = yield* DesktopBackendManager.DesktopBackendManager;
          yield* manager.start;

          yield* Queue.offer(
            output,
            new TextEncoder().encode(
              "[00:00:00.500] INFO (#42): Running migration 126_DropRedundantIndexes (126 of 127) [step 1 of 2]\n",
            ),
          );

          // Fast migrations under 2s do not open the status window.
          yield* TestClock.adjust(Duration.seconds(1));
          assert.isFalse(yield* Ref.get(statusOpen));

          // Past 2s, the status window opens on step 1 of 2.
          yield* TestClock.adjust(Duration.seconds(2));
          assert.isTrue(yield* Ref.get(statusOpen));
          const firstUpdate = yield* Queue.take(statusUpdates);
          assert.equal(firstUpdate.mode, "migrating");
          assert.equal(firstUpdate.currentStep, 1);
          assert.equal(firstUpdate.totalSteps, 2);

          // Still migrating past the 60s readiness deadline: survives without kill.
          yield* TestClock.adjust(Duration.minutes(1));
          assert.equal(yield* Ref.get(terminations), 0);

          // Step 1 finishes, step 2 runs and finishes, then migrations complete.
          yield* Queue.offer(
            output,
            new TextEncoder().encode(
              "[00:01:05.000] INFO (#42): Finished migration 126_DropRedundantIndexes in 64s 500ms (64500ms, CPU 840ms)\n" +
                "[00:01:05.001] INFO (#42): Running migration 127_ProjectionRoomMainParticipant (127 of 127) [step 2 of 2]\n",
            ),
          );
          yield* TestClock.adjust(Duration.millis(250));
          const seenUpdates: Array<DesktopStartupStatusWindow.StartupStatusUpdate> = [];
          while ((yield* Queue.size(statusUpdates)) > 0) {
            seenUpdates.push(yield* Queue.take(statusUpdates));
          }
          assert.isTrue(
            seenUpdates.some(
              (u) => u.mode === "migrating" && u.currentStep === 2 && u.totalSteps === 2,
            ),
            "expected live update to step 2 of 2",
          );

          yield* Queue.offer(
            output,
            new TextEncoder().encode(
              "[00:01:05.010] INFO (#42): Finished migration 127_ProjectionRoomMainParticipant in 9ms (9ms, CPU 5ms)\n" +
                "[00:01:05.011] INFO (#42): Migrations ran successfully in 64s 511ms\n",
            ),
          );
          yield* TestClock.adjust(Duration.millis(250));
          const finalizingUpdates: Array<DesktopStartupStatusWindow.StartupStatusUpdate> = [];
          while ((yield* Queue.size(statusUpdates)) > 0) {
            finalizingUpdates.push(yield* Queue.take(statusUpdates));
          }
          assert.isTrue(
            finalizingUpdates.some((u) => u.mode === "finalizing"),
            "expected live transition to finalizing",
          );

          yield* Ref.set(answersReadiness, true);
          yield* TestClock.adjust(Duration.seconds(1));
          yield* Deferred.await(windowOpened);

          const report = yield* Queue.take(startReports);
          assert.equal(report.slowStart, false);
          assert.equal(report.migrationNoticeShown, true);
          assert.equal(report.migrationsRun, 2);
          assert.equal(report.migrationDurationMs, 64509);
          assert.equal(report.slowestMigrationId, 126);
          assert.equal(report.slowestMigrationMs, 64500);
        }).pipe(Effect.provide(Layer.merge(TestClock.layer(), managerLayer)));
      }),
  );

  it.effect(
    "re-arms a finite deadline after a long migration finishes so a subsequent hang still times out",
    () =>
      Effect.gen(function* () {
        const output = yield* Queue.unbounded<Uint8Array>();
        const promptReports =
          yield* Queue.unbounded<DesktopStartupFailurePrompt.DesktopStartupFailureReport>();
        const statusOpen = yield* Ref.make(false);

        const spawnerLayer = Layer.succeed(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make(() =>
            Effect.gen(function* () {
              const scope = yield* Scope.Scope;
              const closed = yield* Deferred.make<void>();
              const close = Deferred.succeed(closed, void 0).pipe(Effect.asVoid);
              yield* Scope.addFinalizer(scope, close);
              return makeProcess({
                stdout: Stream.fromQueue(output),
                exitCode: Deferred.await(closed).pipe(Effect.as(ChildProcessSpawner.ExitCode(143))),
                kill: () => close,
              });
            }),
          ),
        );

        const managerLayer = makeManagerLayer({
          spawnerLayer,
          httpClientLayer: httpClientLayer(() => Effect.never),
          startupFailurePrompt: {
            handle: (report) => Queue.offer(promptReports, report).pipe(Effect.as("quit" as const)),
          },
          startupStatusWindow: {
            show: () => Ref.set(statusOpen, true),
            close: Ref.set(statusOpen, false),
            isOpen: Ref.get(statusOpen),
          },
        });

        yield* Effect.gen(function* () {
          const manager = yield* DesktopBackendManager.DesktopBackendManager;
          yield* manager.start;

          yield* Queue.offer(
            output,
            new TextEncoder().encode(
              "[00:00:01.000] INFO (#42): Running migration 126_DropRedundantIndexes (126 of 127) [step 1 of 1]\n",
            ),
          );

          // Crosses 60s while migrating -> stays alive and re-arms a finite 60s check.
          yield* TestClock.adjust(Duration.minutes(1));
          assert.equal(yield* Queue.size(promptReports), 0);

          // Migration finishes, then backend hangs before HTTP readiness.
          yield* Queue.offer(
            output,
            new TextEncoder().encode(
              "[00:01:05.000] INFO (#42): Finished migration 126_DropRedundantIndexes in 64s (64000ms, CPU 800ms)\n" +
                "[00:01:05.001] INFO (#42): Migrations ran successfully in 64s\n",
            ),
          );
          yield* TestClock.adjust(Duration.seconds(1));

          // Re-armed 60s deadline + 4m slow-start grace elapse -> fails cleanly.
          yield* TestClock.adjust(Duration.minutes(1));
          assert.equal(yield* Queue.size(promptReports), 0);
          yield* TestClock.adjust(Duration.minutes(4));
          const report = yield* Queue.take(promptReports);
          assert.equal(report.failureKind, "readiness-timeout");
          assert.isFalse(yield* Ref.get(statusOpen));
        }).pipe(Effect.provide(Layer.merge(TestClock.layer(), managerLayer)));
      }),
  );

  /** Its first starts crash, each when its deferred says so. */
  const compactingBackend = (
    options: { readonly crashes?: ReadonlyArray<Deferred.Deferred<void>> } = {},
  ) =>
    Effect.gen(function* () {
      const output = yield* Queue.unbounded<Uint8Array>();
      const modes = yield* Ref.make<ReadonlyArray<string>>([]);
      const statusOpen = yield* Ref.make(false);
      let starts = 0;
      const spawnerLayer = Layer.succeed(
        ChildProcessSpawner.ChildProcessSpawner,
        ChildProcessSpawner.make(() =>
          Effect.gen(function* () {
            const crash = options.crashes?.[starts];
            starts += 1;
            const scope = yield* Scope.Scope;
            const closed = yield* Deferred.make<void>();
            const close = Deferred.succeed(closed, void 0).pipe(Effect.asVoid);
            yield* Scope.addFinalizer(scope, close);
            return makeProcess({
              stdout: Stream.fromQueue(output),
              exitCode: Effect.race(
                Deferred.await(closed).pipe(Effect.as(ChildProcessSpawner.ExitCode(143))),
                crash === undefined
                  ? Effect.never
                  : Deferred.await(crash).pipe(Effect.as(ChildProcessSpawner.ExitCode(1))),
              ),
              kill: () => close,
            });
          }),
        ),
      );
      return {
        spawnerLayer,
        print: (line: string) => Queue.offer(output, new TextEncoder().encode(`${line}\n`)),
        lastMode: Ref.get(modes).pipe(Effect.map((shown) => shown.at(-1))),
        statusOpen: Ref.get(statusOpen),
        startupStatusWindow: {
          show: (update: DesktopStartupStatusWindow.StartupStatusUpdate) =>
            Ref.set(statusOpen, true).pipe(
              Effect.andThen(Ref.update(modes, (shown) => [...shown, update.mode])),
            ),
          updateIfOpen: (update: DesktopStartupStatusWindow.StartupStatusUpdate) =>
            Ref.update(modes, (shown) => [...shown, update.mode]),
          close: Ref.set(statusOpen, false),
          isOpen: Ref.get(statusOpen),
        },
      };
    });

  it.effect("waits ten minutes for a compaction and reports a normal start", () =>
    Effect.gen(function* () {
      const backend = yield* compactingBackend();
      const answers = yield* Ref.make(false);
      const reports = yield* Queue.unbounded<DesktopCrashReport.DesktopBackendStartedReport>();
      const managerLayer = makeManagerLayer({
        ...backend,
        // Refusing each check at once would mean thousands of them in the ten minutes,
        // which took a busy CI machine longer than the test may run.
        httpClientLayer: httpClientLayer((request) =>
          Ref.get(answers).pipe(
            Effect.flatMap((ready) =>
              ready ? Effect.succeed(responseForRequest(request, 200)) : Effect.never,
            ),
          ),
        ),
        crashReport: {
          reportBackendStarted: (report) => Queue.offer(reports, report).pipe(Effect.asVoid),
        },
      });

      yield* Effect.gen(function* () {
        const manager = yield* DesktopBackendManager.DesktopBackendManager;
        yield* manager.start;
        yield* backend.print("Compacting the database before opening it");
        yield* TestClock.adjust(Duration.seconds(1));
        assert.isTrue(yield* backend.statusOpen);
        assert.equal(yield* backend.lastMode, "compacting");

        yield* TestClock.adjust(Duration.minutes(10));
        yield* backend.print("Finished compacting the database in 10m 1s (601000ms)");
        yield* TestClock.adjust(Duration.seconds(20));
        assert.equal(yield* backend.lastMode, "starting");
        yield* Ref.set(answers, true);
        // The check still waiting has to time out before the next one is answered.
        yield* TestClock.adjust(Duration.seconds(2));

        const report = yield* Queue.take(reports);
        assert.isFalse(report.slowStart);
        assert.isFalse(report.migrationNoticeShown);
        assert.equal(report.migrationsRun, 0);
        assert.equal(report.attempts, 1);
        assert.isBelow(report.startupMs, 60_000);
      }).pipe(Effect.provide(Layer.merge(TestClock.layer(), managerLayer)));
    }),
  );

  it.effect("gives up on a backend that hangs after its compaction", () =>
    Effect.gen(function* () {
      const backend = yield* compactingBackend();
      const prompts =
        yield* Queue.unbounded<DesktopStartupFailurePrompt.DesktopStartupFailureReport>();
      const managerLayer = makeManagerLayer({
        ...backend,
        httpClientLayer: httpClientLayer(() => Effect.never),
        startupFailurePrompt: {
          handle: (report) => Queue.offer(prompts, report).pipe(Effect.as("quit" as const)),
        },
      });

      yield* Effect.gen(function* () {
        const manager = yield* DesktopBackendManager.DesktopBackendManager;
        yield* manager.start;
        yield* backend.print("Compacting the database before opening it");
        yield* TestClock.adjust(Duration.minutes(10));
        yield* backend.print("Finished compacting the database in 10m (600000ms)");
        // The usual minute, then the usual four more.
        yield* TestClock.adjust(Duration.seconds(290));
        assert.equal(yield* Queue.size(prompts), 0);
        yield* TestClock.adjust(Duration.seconds(20));
        assert.equal((yield* Queue.take(prompts)).failureKind, "readiness-timeout");
      }).pipe(Effect.provide(Layer.merge(TestClock.layer(), managerLayer)));
    }),
  );

  it.effect("says so when a backend that crashed comes back compacting, until that crashes", () =>
    Effect.gen(function* () {
      const crash = yield* Deferred.make<void>();
      const crashAgain = yield* Deferred.make<void>();
      const backend = yield* compactingBackend({ crashes: [crash, crashAgain] });
      const answers = yield* Ref.make(true);
      const managerLayer = makeManagerLayer({
        ...backend,
        httpClientLayer: httpClientLayer((request) =>
          Ref.get(answers).pipe(
            Effect.map((ready) => responseForRequest(request, ready ? 200 : 503)),
          ),
        ),
      });

      yield* Effect.gen(function* () {
        const manager = yield* DesktopBackendManager.DesktopBackendManager;
        yield* manager.start;
        while (!(yield* manager.snapshot).ready) yield* Effect.yieldNow;
        yield* Ref.set(answers, false);
        yield* Deferred.succeed(crash, void 0);
        yield* TestClock.adjust(Duration.seconds(1));
        yield* backend.print("Compacting the database before opening it");
        yield* TestClock.adjust(Duration.seconds(1));
        assert.isTrue(yield* backend.statusOpen);
        assert.equal(yield* backend.lastMode, "compacting");

        // The next start doesn't try it again, so nothing would change these words.
        yield* Deferred.succeed(crashAgain, void 0);
        yield* TestClock.adjust(Duration.millis(10));
        assert.isFalse(yield* backend.statusOpen);

        yield* TestClock.adjust(Duration.seconds(5));
        yield* backend.print("Compacting the database before opening it");
        yield* TestClock.adjust(Duration.seconds(1));
        assert.isTrue(yield* backend.statusOpen);
        yield* backend.print("Finished compacting the database in 1s (1000ms)");
        yield* Ref.set(answers, true);
        yield* TestClock.adjust(Duration.seconds(1));
        assert.isTrue((yield* manager.snapshot).ready);
        assert.isFalse(yield* backend.statusOpen);
      }).pipe(Effect.provide(Layer.merge(TestClock.layer(), managerLayer)));
    }),
  );

  it.effect("preserves committed migration telemetry across an automatic startup retry", () =>
    Effect.gen(function* () {
      const startReports = yield* Queue.unbounded<DesktopCrashReport.DesktopBackendStartedReport>();
      const windowOpened = yield* Deferred.make<void>();
      let attempt = 0;

      const spawnerLayer = Layer.succeed(
        ChildProcessSpawner.ChildProcessSpawner,
        ChildProcessSpawner.make(() =>
          Effect.gen(function* () {
            attempt += 1;
            if (attempt === 1) {
              return makeProcess({
                stdout: Stream.make(
                  new TextEncoder().encode(
                    "[00:00:00.500] INFO (#42): Running migration 126_DropRedundantIndexes (126 of 127) [step 1 of 1]\n" +
                      "[00:00:05.500] INFO (#42): Finished migration 126_DropRedundantIndexes in 5s (5000ms, CPU 500ms)\n",
                  ),
                ),
                exitCode: Effect.sleep(Duration.millis(100)).pipe(
                  Effect.as(ChildProcessSpawner.ExitCode(1)),
                ),
              });
            }
            const scope = yield* Scope.Scope;
            const closed = yield* Deferred.make<void>();
            const close = Deferred.succeed(closed, void 0).pipe(Effect.asVoid);
            yield* Scope.addFinalizer(scope, close);
            return makeProcess({
              stdout: Stream.make(
                new TextEncoder().encode(
                  "[00:00:06.000] INFO (#42): Migrations ran successfully\n",
                ),
              ),
              exitCode: Deferred.await(closed).pipe(Effect.as(ChildProcessSpawner.ExitCode(0))),
              kill: () => close,
            });
          }),
        ),
      );

      const managerLayer = makeManagerLayer({
        spawnerLayer,
        httpClientLayer: httpClientLayer((request) =>
          attempt >= 2 ? Effect.succeed(responseForRequest(request, 200)) : Effect.never,
        ),
        crashReport: {
          reportBackendStarted: (report) => Queue.offer(startReports, report).pipe(Effect.asVoid),
        },
        desktopWindow: {
          handleBackendReady: Deferred.succeed(windowOpened, void 0).pipe(Effect.asVoid),
        },
      });

      yield* Effect.gen(function* () {
        const manager = yield* DesktopBackendManager.DesktopBackendManager;
        yield* manager.start;
        yield* TestClock.adjust(Duration.seconds(2));
        yield* Deferred.await(windowOpened);

        const report = yield* Queue.take(startReports);
        assert.equal(report.attempts, 2);
        assert.equal(report.migrationsRun, 1);
        assert.equal(report.migrationDurationMs, 5000);
        assert.equal(report.slowestMigrationId, 126);
        assert.equal(report.slowestMigrationMs, 5000);
      }).pipe(Effect.provide(Layer.merge(TestClock.layer(), managerLayer)));
    }),
  );

  it.effect(
    "still opens the status window at 8s when a quick migration finished under 2s before a slow startup",
    () =>
      Effect.gen(function* () {
        const statusUpdates =
          yield* Queue.unbounded<DesktopStartupStatusWindow.StartupStatusUpdate>();
        const statusOpen = yield* Ref.make(false);

        const spawnerLayer = Layer.succeed(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make(() =>
            Effect.gen(function* () {
              const scope = yield* Scope.Scope;
              const closed = yield* Deferred.make<void>();
              const close = Deferred.succeed(closed, void 0).pipe(Effect.asVoid);
              yield* Scope.addFinalizer(scope, close);
              return makeProcess({
                stdout: Stream.make(
                  new TextEncoder().encode(
                    "[00:00:00.100] INFO (#42): Running migration 127_ProjectionRoomMainParticipant (127 of 127) [step 1 of 1]\n" +
                      "[00:00:00.150] INFO (#42): Finished migration 127_ProjectionRoomMainParticipant in 50ms (50ms, CPU 10ms)\n" +
                      "[00:00:00.160] INFO (#42): Migrations ran successfully in 60ms\n",
                  ),
                ),
                exitCode: Deferred.await(closed).pipe(Effect.as(ChildProcessSpawner.ExitCode(0))),
                kill: () => close,
              });
            }),
          ),
        );

        const managerLayer = makeManagerLayer({
          spawnerLayer,
          httpClientLayer: httpClientLayer(() => Effect.never),
          startupStatusWindow: {
            show: (update) =>
              Ref.set(statusOpen, true).pipe(
                Effect.andThen(Queue.offer(statusUpdates, update)),
                Effect.asVoid,
              ),
            isOpen: Ref.get(statusOpen),
          },
        });

        yield* Effect.gen(function* () {
          const manager = yield* DesktopBackendManager.DesktopBackendManager;
          yield* manager.start;

          // Under 8s: quick migration stayed below the 2s threshold, so nothing opened yet.
          yield* TestClock.adjust(Duration.seconds(7));
          assert.isFalse(yield* Ref.get(statusOpen));

          // Past 8s: the slow-start threshold opens the status window in finalizing mode.
          yield* TestClock.adjust(Duration.seconds(2));
          assert.isTrue(yield* Ref.get(statusOpen));
          const shown = yield* Queue.take(statusUpdates);
          assert.equal(shown.mode, "finalizing");

          yield* manager.stop();
        }).pipe(Effect.provide(Layer.merge(TestClock.layer(), managerLayer)));
      }),
  );

  it.effect("keeps restarting without a prompt once the backend has been ready", () =>
    Effect.gen(function* () {
      const starts = yield* Queue.unbounded<number>();
      const exitFirstRun = yield* Deferred.make<void>();
      let startCount = 0;
      let requestCount = 0;

      const spawnerLayer = Layer.succeed(
        ChildProcessSpawner.ChildProcessSpawner,
        ChildProcessSpawner.make(() =>
          Effect.gen(function* () {
            startCount += 1;
            yield* Queue.offer(starts, startCount);
            if (startCount === 1) {
              return makeProcess({
                exitCode: Deferred.await(exitFirstRun).pipe(
                  Effect.as(ChildProcessSpawner.ExitCode(1)),
                ),
              });
            }
            const scope = yield* Scope.Scope;
            const closed = yield* Deferred.make<void>();
            yield* Scope.addFinalizer(scope, Deferred.succeed(closed, void 0).pipe(Effect.asVoid));
            return makeProcess({
              exitCode: Deferred.await(closed).pipe(Effect.as(ChildProcessSpawner.ExitCode(0))),
            });
          }),
        ),
      );

      // First run answers healthy; every later run never answers, which after
      // readiness must stay a logged warning, not a kill or a prompt.
      const managerLayer = makeManagerLayer({
        spawnerLayer,
        httpClientLayer: httpClientLayer((request) =>
          Effect.suspend(() => {
            requestCount += 1;
            return requestCount === 1
              ? Effect.succeed(responseForRequest(request, 200))
              : Effect.never;
          }),
        ),
      });

      yield* Effect.gen(function* () {
        const manager = yield* DesktopBackendManager.DesktopBackendManager;
        yield* manager.start;
        assert.equal(yield* Queue.take(starts), 1);

        // Wait for readiness, then crash the first run.
        yield* Effect.gen(function* () {
          while (!(yield* manager.snapshot).ready) {
            yield* Effect.yieldNow;
          }
        });
        yield* Deferred.succeed(exitFirstRun, void 0);

        yield* TestClock.adjust(Duration.millis(500));
        assert.equal(yield* Queue.take(starts), 2);

        // The second run never becomes ready; the 60s readiness timeout must
        // leave it running instead of surfacing a startup failure.
        yield* TestClock.adjust(Duration.minutes(2));
        const snapshot = yield* manager.snapshot;
        assert.equal(Option.isSome(snapshot.activePid), true);
      }).pipe(Effect.provide(Layer.merge(TestClock.layer(), managerLayer)));
    }),
  );

  it.effect("cancels a scheduled restart when start is requested manually", () =>
    Effect.gen(function* () {
      const starts = yield* Queue.unbounded<number>();
      const secondClosed = yield* Deferred.make<void>();
      let startCount = 0;

      const spawnerLayer = Layer.succeed(
        ChildProcessSpawner.ChildProcessSpawner,
        ChildProcessSpawner.make(() =>
          Effect.gen(function* () {
            startCount += 1;
            yield* Queue.offer(starts, startCount);

            if (startCount === 1) {
              return makeProcess({
                exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(1)),
              });
            }

            const scope = yield* Scope.Scope;
            const close = Deferred.succeed(secondClosed, void 0).pipe(Effect.asVoid);
            yield* Scope.addFinalizer(scope, close);
            return makeProcess({
              exitCode: Deferred.await(secondClosed).pipe(
                Effect.as(ChildProcessSpawner.ExitCode(0)),
              ),
              kill: () => close,
            });
          }),
        ),
      );

      const managerLayer = makeManagerLayer({
        spawnerLayer,
        httpClientLayer: httpClientLayer(() => Effect.never),
      });

      yield* Effect.gen(function* () {
        const manager = yield* DesktopBackendManager.DesktopBackendManager;
        yield* manager.start;

        assert.equal(yield* Queue.take(starts), 1);

        yield* manager.start;
        assert.equal(yield* Queue.take(starts), 2);

        yield* manager.stop();
        yield* TestClock.adjust(Duration.millis(500));

        assert.equal(yield* Queue.size(starts), 0);
      }).pipe(Effect.provide(Layer.merge(TestClock.layer(), managerLayer)));
    }),
  );

  it.effect("does not restart after stop cancels a scheduled restart", () =>
    Effect.gen(function* () {
      const starts = yield* Queue.unbounded<number>();
      let startCount = 0;

      const spawnerLayer = Layer.succeed(
        ChildProcessSpawner.ChildProcessSpawner,
        ChildProcessSpawner.make(() =>
          Effect.sync(() => {
            startCount += 1;
            return makeProcess({
              exitCode: Queue.offer(starts, startCount).pipe(
                Effect.as(ChildProcessSpawner.ExitCode(1)),
              ),
            });
          }),
        ),
      );

      const managerLayer = makeManagerLayer({
        spawnerLayer,
        httpClientLayer: httpClientLayer(() => Effect.never),
      });

      yield* Effect.gen(function* () {
        const manager = yield* DesktopBackendManager.DesktopBackendManager;
        yield* manager.start;
        assert.equal(yield* Queue.take(starts), 1);

        let restartScheduled = false;
        while (!restartScheduled) {
          restartScheduled = (yield* manager.snapshot).restartScheduled;
          if (!restartScheduled) {
            yield* Effect.yieldNow;
          }
        }

        yield* manager.stop();
        yield* TestClock.adjust(Duration.millis(500));

        assert.equal(yield* Queue.size(starts), 0);
        assert.equal((yield* manager.snapshot).desiredRunning, false);
      }).pipe(Effect.provide(Layer.merge(TestClock.layer(), managerLayer)));
    }),
  );
});
