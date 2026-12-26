import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PlatformError from "effect/PlatformError";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Scope from "effect/Scope";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import { HttpClient } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { hideWindowsConsole } from "@threadlines/shared/childProcess";

import {
  DESKTOP_LAUNCH_ID_HEADER,
  DESKTOP_STARTUP_STEPS_HEADER,
  DesktopBackendBootstrap,
  type DesktopBackendBootstrap as DesktopBackendBootstrapValue,
  DesktopStartupSteps,
} from "@threadlines/contracts";

import * as DesktopBackendConfiguration from "./DesktopBackendConfiguration.ts";
import * as DesktopControlServer from "../computerUse/DesktopControlServer.ts";
import * as DesktopCrashReport from "../app/DesktopCrashReport.ts";
import * as DesktopObservability from "../app/DesktopObservability.ts";
import * as DesktopState from "../app/DesktopState.ts";
import * as DesktopStartupFailurePrompt from "../window/DesktopStartupFailurePrompt.ts";
import * as DesktopStartupStatusWindow from "../window/DesktopStartupStatusWindow.ts";
import * as DesktopWindow from "../window/DesktopWindow.ts";
import * as DesktopDatabaseRecovery from "./DesktopDatabaseRecovery.ts";
import {
  StartupMigrationTracker,
  type StartupMigrationSnapshot,
} from "./startupMigrationProgress.ts";

const INITIAL_RESTART_DELAY = Duration.millis(500);
const MAX_RESTART_DELAY = Duration.seconds(10);
// Failed spawns before the first successful readiness stop looping and become
// a visible startup-failure prompt. Once the backend has been ready this app
// session, restarts stay unbounded: the window exists, so a crash there is
// not an invisible wedge.
const MAX_STARTUP_ATTEMPTS = 3;
// Cap on the retained stdout+stderr needed for a useful crash report.
const OUTPUT_TAIL_MAX_CHARS = 8_192;
// How long a finished process's output drains may lag its exit.
const DRAIN_FLUSH_TIMEOUT = Duration.seconds(1);
// How long the report of a finished start may take before it is dropped.
const START_REPORT_TIMEOUT = Duration.seconds(3);
const DEFAULT_BACKEND_READINESS_TIMEOUT = Duration.minutes(1);
// A backend still alive at that deadline, with no window yet, is usually slow
// rather than stuck: a cold start on a busy Windows machine (a scan of the
// freshly updated app, a disk at full load) has taken more than a minute with
// the process healthy throughout, and killing it only made the user start the
// same slow work again. So it gets a visible "still starting" notice and this
// much longer before the run is given up on.
const SLOW_START_EXTRA_WAIT = Duration.minutes(4);
// A normal backend answers within a couple of seconds, and every poll gap is
// time the window could already be loading, so probe often at first. Past
// that the backend is migrating or wedged, and a slower pace is plenty.
const BACKEND_READINESS_FAST_INTERVAL = Duration.millis(25);
const BACKEND_READINESS_FAST_PHASE = Duration.seconds(5);
const BACKEND_READINESS_SLOW_INTERVAL = Duration.millis(100);
const DEFAULT_BACKEND_READINESS_REQUEST_TIMEOUT = Duration.seconds(1);
// Before the first window there is nothing on screen, so a migration still
// running after this long opens the quiet startup status window. Shorter ones
// finish before anyone wonders and never flash a splash window.
const MIGRATION_STATUS_DELAY = Duration.seconds(2);
// Non-migration slow starts (cold compile cache, antivirus scan) also get the
// status window after this delay, while keeping the 60s readiness deadline and
// 4-minute grace period intact.
const SLOW_START_STATUS_DELAY = Duration.seconds(8);
const STARTUP_STATUS_CHECK_INTERVAL = Duration.millis(200);
// Give the server's shutdown finalizers time to pause and persist active
// provider goals before falling back to a force kill.
const DEFAULT_BACKEND_TERMINATE_GRACE = Duration.seconds(8);
const BACKEND_READINESS_PATH = "/.well-known/threadlines/environment";

type BackendProcessLayerServices = ChildProcessSpawner.ChildProcessSpawner | HttpClient.HttpClient;

type BackendProcessRunRequirements = BackendProcessLayerServices | Scope.Scope;

export type BackendProcessOutputStream = "stdout" | "stderr";

export interface DesktopBackendStartConfig {
  readonly executablePath: string;
  readonly entryPath: string;
  readonly cwd: string;
  readonly env: Record<string, string | undefined>;
  readonly bootstrap: DesktopBackendBootstrapValue;
  readonly httpBaseUrl: URL;
  readonly captureOutput: boolean;
}

interface BackendProcessExit {
  readonly code: Option.Option<number>;
  readonly reason: string;
  readonly result: Result.Result<ChildProcessSpawner.ExitCode, PlatformError.PlatformError>;
}

export class BackendTimeoutError extends Data.TaggedError("BackendTimeoutError")<{
  readonly url: URL;
  readonly timeoutMs: number;
}> {
  override get message() {
    return `Timed out waiting ${this.timeoutMs}ms for backend readiness at ${this.url.href}.`;
  }
}

class BackendProcessBootstrapEncodeError extends Data.TaggedError(
  "BackendProcessBootstrapEncodeError",
)<{
  readonly cause: Schema.SchemaError;
}> {
  override get message() {
    return `Failed to encode desktop backend bootstrap payload: ${this.cause.message}`;
  }
}

class BackendProcessSpawnError extends Data.TaggedError("BackendProcessSpawnError")<{
  readonly cause: PlatformError.PlatformError;
}> {
  override get message() {
    return `Failed to spawn desktop backend process: ${this.cause.message}`;
  }
}

type BackendProcessError = BackendProcessBootstrapEncodeError | BackendProcessSpawnError;

/**
 * What to do when a readiness deadline passes: give up on this run, drop the
 * deadline and keep probing until the backend answers or the process dies, or
 * set one more deadline and be asked again when it passes too.
 */
export type BackendReadinessTimeoutDecision =
  | "give-up"
  | "keep-waiting"
  | { readonly waitAgainFor: Duration.Duration };

interface RunBackendProcessOptions extends DesktopBackendStartConfig {
  readonly readinessTimeout?: Duration.Duration;
  readonly onStarted?: (pid: number) => Effect.Effect<void>;
  /** `steps` is where the server says its start went, when it says so. */
  readonly onReady?: (steps: Option.Option<DesktopStartupSteps>) => Effect.Effect<void>;
  readonly onReadinessTimeout?: (
    error: BackendTimeoutError,
  ) => Effect.Effect<BackendReadinessTimeoutDecision>;
  readonly onOutput?: (
    streamName: BackendProcessOutputStream,
    chunk: Uint8Array,
  ) => Effect.Effect<void>;
  /**
   * Windows graceful shutdown signal: completing this deferred closes the
   * backend's stdin pipe so `runServer` runs all scope finalizers cleanly
   * before `TerminateProcess` fallback fires.
   */
  readonly gracefulShutdown?: Deferred.Deferred<void>;
  readonly onGracefulShutdownSupported?: () => Effect.Effect<void>;
}

function buildStatusUpdateFromSnapshot(
  snapshot: StartupMigrationSnapshot,
): DesktopStartupStatusWindow.StartupStatusUpdate {
  if (snapshot.compacting) {
    return { mode: "compacting" };
  }
  // A new computer has no data to update, only an empty database to create.
  if (snapshot.newDatabase) {
    return { mode: "firstStart" };
  }
  if (Option.isSome(snapshot.running)) {
    const running = snapshot.running.value;
    return {
      mode: "migrating",
      ...(running.step !== undefined ? { currentStep: running.step } : {}),
      ...(running.pendingTotal !== undefined ? { totalSteps: running.pendingTotal } : {}),
      migrationId: running.id,
      latestMigrationId: running.total,
    };
  }
  if (snapshot.allFinishedInCurrentRun && snapshot.completedInCurrentRun > 0) {
    return { mode: "finalizing" };
  }
  if (!snapshot.allFinishedInCurrentRun && snapshot.completedInCurrentRun > 0) {
    return {
      mode: "migrating",
      ...(snapshot.pendingTotal !== undefined
        ? {
            currentStep: Math.min(snapshot.completedInCurrentRun + 1, snapshot.pendingTotal),
            totalSteps: snapshot.pendingTotal,
          }
        : {}),
    };
  }
  return { mode: "starting" };
}

export interface DesktopBackendSnapshot {
  readonly desiredRunning: boolean;
  readonly ready: boolean;
  readonly activePid: Option.Option<number>;
  readonly restartAttempt: number;
  readonly restartScheduled: boolean;
}

export interface DesktopBackendManagerShape {
  readonly start: Effect.Effect<void>;
  readonly stop: (options?: { readonly timeout?: Duration.Duration }) => Effect.Effect<void>;
  readonly currentConfig: Effect.Effect<Option.Option<DesktopBackendStartConfig>>;
  readonly snapshot: Effect.Effect<DesktopBackendSnapshot>;
}

export class DesktopBackendManager extends Context.Service<
  DesktopBackendManager,
  DesktopBackendManagerShape
>()("threadlines/desktop/BackendManager") {}

const {
  logInfo: logBackendManagerInfo,
  logWarning: logBackendManagerWarning,
  logError: logBackendManagerError,
} = DesktopObservability.makeComponentLogger("desktop-backend-manager");

interface ActiveBackendRun {
  readonly id: number;
  readonly scope: Scope.Closeable;
  readonly fiber: Option.Option<Fiber.Fiber<void, never>>;
  readonly pid: Option.Option<number>;
  readonly gracefulShutdown: Option.Option<Deferred.Deferred<void>>;
  readonly gracefulShutdownSupported: boolean;
}

interface BackendManagerState {
  readonly desiredRunning: boolean;
  /** Changes whenever an explicit start or stop supersedes automatic work. */
  readonly intentGeneration: number;
  readonly ready: boolean;
  /** True once any run reached readiness in this app session. */
  readonly everReady: boolean;
  readonly config: Option.Option<DesktopBackendStartConfig>;
  readonly active: Option.Option<ActiveBackendRun>;
  readonly restartAttempt: number;
  readonly restartFiber: Option.Option<Fiber.Fiber<void, never>>;
  /** Startup-failure dialog in flight; interrupted by stop(). */
  readonly promptFiber: Option.Option<Fiber.Fiber<void, never>>;
  /** Prevents an automatic recovery loop until the user explicitly retries. */
  readonly automaticDatabaseRecoveryAttempted: boolean;
  /** Shown only after the replacement database reaches readiness. */
  readonly pendingDatabaseRecoveryNotice: Option.Option<DesktopDatabaseRecovery.DesktopDatabaseRecoveryResult>;
  readonly nextRunId: number;
}

const initialState: BackendManagerState = {
  desiredRunning: false,
  intentGeneration: 0,
  ready: false,
  everReady: false,
  config: Option.none(),
  active: Option.none(),
  restartAttempt: 0,
  restartFiber: Option.none(),
  promptFiber: Option.none(),
  automaticDatabaseRecoveryAttempted: false,
  pendingDatabaseRecoveryNotice: Option.none(),
  nextRunId: 1,
};

const activePid = (active: Option.Option<ActiveBackendRun>): Option.Option<number> =>
  Option.flatMap(active, (run) => run.pid);

const withActiveRun =
  (runId: number, f: (run: ActiveBackendRun) => ActiveBackendRun) =>
  (state: BackendManagerState): BackendManagerState => ({
    ...state,
    active: Option.map(state.active, (run) => (run.id === runId ? f(run) : run)),
  });

const calculateRestartDelay = (attempt: number): Duration.Duration =>
  Duration.min(Duration.times(INITIAL_RESTART_DELAY, 2 ** attempt), MAX_RESTART_DELAY);

const WINDOWS_GRACEFUL_SHUTDOWN_MAX_GRACE = Duration.seconds(4);

const closeRun = (
  run: ActiveBackendRun,
  options?: { readonly timeout?: Duration.Duration },
): Effect.Effect<void> => {
  const waitForFiber = Option.match(run.fiber, {
    onNone: () => Effect.void,
    onSome: (fiber) => Fiber.await(fiber).pipe(Effect.asVoid),
  });
  const gracefulPhase =
    process.platform === "win32" &&
    run.gracefulShutdownSupported &&
    Option.isSome(run.gracefulShutdown)
      ? Deferred.succeed(run.gracefulShutdown.value, undefined).pipe(
          Effect.andThen(
            waitForFiber.pipe(
              Effect.timeoutOption(
                options?.timeout
                  ? Duration.min(options.timeout, WINDOWS_GRACEFUL_SHUTDOWN_MAX_GRACE)
                  : WINDOWS_GRACEFUL_SHUTDOWN_MAX_GRACE,
              ),
              Effect.asVoid,
            ),
          ),
          Effect.ignore,
        )
      : Effect.void;
  const close = gracefulPhase.pipe(
    Effect.andThen(Scope.close(run.scope, Exit.void)),
    Effect.andThen(waitForFiber),
  );

  return (
    options?.timeout ? close.pipe(Effect.timeoutOption(options.timeout), Effect.asVoid) : close
  ).pipe(Effect.ignore);
};

class BackendIdentityMismatchError extends Data.TaggedError("BackendIdentityMismatchError")<{
  readonly url: URL;
}> {
  override get message() {
    return `A server answered at ${this.url.href} without echoing this launch's id, so it is not the backend this desktop started.`;
  }
}

const decodeStartupSteps = Schema.decodeUnknownOption(Schema.fromJsonString(DesktopStartupSteps));

const waitForHttpReady = Effect.fn("desktop.backendManager.waitForHttpReady")(function* (
  baseUrl: URL,
  timeout: Duration.Duration,
  expectedLaunchId: string | undefined,
): Effect.fn.Return<
  Option.Option<DesktopStartupSteps>,
  BackendTimeoutError,
  HttpClient.HttpClient
> {
  const readinessUrl = new URL(BACKEND_READINESS_PATH, baseUrl);
  const timeoutMs = Duration.toMillis(timeout);
  const client = (yield* HttpClient.HttpClient).pipe(
    HttpClient.filterStatusOk,
    // A 200 alone is not proof of life: an unrelated app on the same port (a
    // sibling fork's SPA fallback answers every GET) must keep reading as
    // "not ready yet", not open the window onto a foreign server.
    HttpClient.transformResponse((responseEffect) =>
      responseEffect.pipe(
        Effect.timeout(DEFAULT_BACKEND_READINESS_REQUEST_TIMEOUT),
        Effect.flatMap((response) =>
          expectedLaunchId === undefined ||
          response.headers[DESKTOP_LAUNCH_ID_HEADER] === expectedLaunchId
            ? Effect.succeed(response)
            : Effect.fail(new BackendIdentityMismatchError({ url: readinessUrl })),
        ),
      ),
    ),
    HttpClient.retry(
      Schedule.spaced(BACKEND_READINESS_FAST_INTERVAL).pipe(
        Schedule.upTo({ duration: BACKEND_READINESS_FAST_PHASE }),
        Schedule.concat(Schedule.spaced(BACKEND_READINESS_SLOW_INTERVAL)),
      ),
    ),
  );

  return yield* client.get(readinessUrl).pipe(
    Effect.withTracerEnabled(false),
    Effect.map((response) => decodeStartupSteps(response.headers[DESKTOP_STARTUP_STEPS_HEADER])),
    Effect.timeout(timeout),
    Effect.mapError(() => new BackendTimeoutError({ url: readinessUrl, timeoutMs })),
  );
});

function describeProcessExit(
  result: Result.Result<ChildProcessSpawner.ExitCode, PlatformError.PlatformError>,
): BackendProcessExit {
  if (Result.isSuccess(result)) {
    return {
      code: Option.some(result.success),
      reason: `code=${result.success}`,
      result,
    };
  }

  return {
    code: Option.none(),
    reason: result.failure.message,
    result,
  };
}

function drainBackendOutput(
  streamName: BackendProcessOutputStream,
  stream: Stream.Stream<Uint8Array, PlatformError.PlatformError>,
  onOutput: (streamName: BackendProcessOutputStream, chunk: Uint8Array) => Effect.Effect<void>,
): Effect.Effect<void> {
  return stream.pipe(
    Stream.runForEach((chunk) => onOutput(streamName, chunk)),
    Effect.ignore,
  );
}

const encodeBootstrapJson = Schema.encodeEffect(Schema.fromJsonString(DesktopBackendBootstrap));

const runBackendProcess = Effect.fn("runBackendProcess")(function* (
  options: RunBackendProcessOptions,
): Effect.fn.Return<
  { readonly exit: BackendProcessExit; readonly flushOutput: Effect.Effect<void> },
  BackendProcessError,
  BackendProcessRunRequirements
> {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const bootstrapJson = yield* encodeBootstrapJson({
    ...options.bootstrap,
    stopOnStdinEnd: true,
  }).pipe(Effect.mapError((cause) => new BackendProcessBootstrapEncodeError({ cause })));
  const onOutput = options.onOutput ?? (() => Effect.void);
  const command = ChildProcess.make(
    options.executablePath,
    // --base-dir repeats the bootstrap's home where the server's launcher can
    // see it: it keeps its compile cache there and runs before the bootstrap
    // is read. Same value, so the server's resolved home does not change.
    [options.entryPath, "--bootstrap-fd", "3", "--base-dir", options.bootstrap.threadlinesHome],
    hideWindowsConsole({
      cwd: options.cwd,
      env: options.env,
      extendEnv: true,
      // In Electron main, process.execPath points to the Electron binary.
      // Run the child in Node mode so this backend process does not become a GUI app instance.
      // Nothing is ever written to stdin. It stays open for as long as this
      // process lives, and the backend stops when it ends (stopOnStdinEnd), so
      // a crash here can't leave a backend running. On Windows closeRun also
      // ends it, for a clean stop instead of an immediate TerminateProcess.
      stdin: {
        stream: Stream.fromEffect(
          options.gracefulShutdown ? Deferred.await(options.gracefulShutdown) : Effect.never,
        ).pipe(Stream.flatMap(() => Stream.empty)),
        endOnDone: true,
      },
      stdout: options.captureOutput ? "pipe" : "inherit",
      stderr: options.captureOutput ? "pipe" : "inherit",
      killSignal: "SIGTERM",
      forceKillAfter: DEFAULT_BACKEND_TERMINATE_GRACE,
      additionalFds: {
        fd3: {
          type: "input",
          stream: Stream.encodeText(Stream.make(`${bootstrapJson}\n`)),
        },
      },
    }),
  );

  const handle = yield* spawner
    .spawn(command)
    .pipe(Effect.mapError((cause) => new BackendProcessSpawnError({ cause })));

  if (options.gracefulShutdown !== undefined && handle.stdin !== Sink.drain) {
    yield* options.onGracefulShutdownSupported?.() ?? Effect.void;
  }

  yield* options.onStarted?.(handle.pid) ?? Effect.void;
  const drainFibers: Array<Fiber.Fiber<void, never>> = [];
  if (options.captureOutput) {
    drainFibers.push(
      yield* drainBackendOutput("stdout", handle.stdout, onOutput).pipe(Effect.forkScoped),
      yield* drainBackendOutput("stderr", handle.stderr, onOutput).pipe(Effect.forkScoped),
    );
  }
  const awaitReady = (timeout: Duration.Duration) =>
    waitForHttpReady(options.httpBaseUrl, timeout, options.bootstrap.desktopLaunchId).pipe(
      Effect.flatMap((steps) => options.onReady?.(steps) ?? Effect.void),
    );
  const awaitReadyWithin = (
    timeout: Duration.Duration,
  ): Effect.Effect<void, never, HttpClient.HttpClient> =>
    awaitReady(timeout).pipe(
      Effect.catch((error) =>
        (
          options.onReadinessTimeout?.(error) ??
          Effect.succeed<BackendReadinessTimeoutDecision>("give-up")
        ).pipe(
          Effect.flatMap((decision) => {
            if (decision === "give-up") return Effect.void;
            // "keep-waiting" drops the deadline rather than the probe: if the
            // process dies meanwhile, the exit path below ends the run anyway.
            if (decision === "keep-waiting") {
              return awaitReady(Duration.infinity).pipe(Effect.ignore);
            }
            return awaitReadyWithin(decision.waitAgainFor);
          }),
        ),
      ),
    );
  yield* awaitReadyWithin(options.readinessTimeout ?? DEFAULT_BACKEND_READINESS_TIMEOUT).pipe(
    Effect.forkScoped,
  );

  const exit = describeProcessExit(yield* Effect.result(handle.exitCode));
  // Joining the drains here would delay finalization (and make a dead run
  // look active to start()), so the caller decides when to flush: bounded,
  // and only where the buffered tail is actually read.
  const flushOutput = Effect.forEach(drainFibers, (fiber) =>
    Fiber.await(fiber).pipe(Effect.timeoutOption(DRAIN_FLUSH_TIMEOUT), Effect.asVoid),
  ).pipe(Effect.asVoid);
  return { exit, flushOutput };
});

const makeDesktopBackendManager = Effect.fn("makeDesktopBackendManager")(function* () {
  const parentScope = yield* Scope.Scope;
  const fileSystem = yield* FileSystem.FileSystem;
  const configuration = yield* DesktopBackendConfiguration.DesktopBackendConfiguration;
  const backendOutputLog = yield* DesktopObservability.DesktopBackendOutputLog;
  const desktopState = yield* DesktopState.DesktopState;
  const desktopWindow = yield* DesktopWindow.DesktopWindow;
  const desktopControl = yield* Effect.serviceOption(DesktopControlServer.DesktopControlServer);
  const startupFailurePrompt = yield* DesktopStartupFailurePrompt.DesktopStartupFailurePrompt;
  const startupStatusWindow = yield* DesktopStartupStatusWindow.DesktopStartupStatusWindow;
  const databaseRecovery = yield* DesktopDatabaseRecovery.DesktopDatabaseRecovery;
  const crashReport = yield* DesktopCrashReport.DesktopCrashReport;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const httpClient = yield* HttpClient.HttpClient;
  const state = yield* Ref.make(initialState);
  const mutex = yield* Semaphore.make(1);
  // Persists across initial startup attempts until first readiness or an
  // explicit user retry, so committed migrations on attempt 1 are not lost from
  // `desktop.backend.started` if attempt 2 is the one that reaches readiness.
  const migrationTracker = new StartupMigrationTracker();
  const initialMigrationNoticeShownRef = yield* Ref.make(false);

  const updateActiveRun = (runId: number, f: (run: ActiveBackendRun) => ActiveBackendRun) =>
    Ref.update(state, withActiveRun(runId, f));

  const snapshot = Ref.get(state).pipe(
    Effect.map((current): DesktopBackendSnapshot => ({
      desiredRunning: current.desiredRunning,
      ready: current.ready,
      activePid: activePid(current.active),
      restartAttempt: current.restartAttempt,
      restartScheduled: Option.isSome(current.restartFiber),
    })),
  );
  const currentConfig = Ref.get(state).pipe(Effect.map((current) => current.config));

  const cancelRestart = Effect.gen(function* () {
    const restartFiber = yield* Ref.modify(state, (current) => [
      current.restartFiber,
      {
        ...current,
        restartFiber: Option.none(),
      },
    ]);

    yield* Option.match(restartFiber, {
      onNone: () => Effect.void,
      onSome: (fiber) => Fiber.interrupt(fiber).pipe(Effect.asVoid),
    });
  });

  const startIfDesired: Effect.Effect<void> = Effect.suspend(() =>
    mutex.withPermits(1)(
      Effect.gen(function* () {
        const current = yield* Ref.get(state);
        // Automatic work may only continue an existing run intent. If stop()
        // won first, do not turn the backend back on.
        if (!current.desiredRunning) {
          return;
        }
        if (Option.isSome(current.active)) {
          return;
        }

        const startIntentGeneration = current.intentGeneration;

        yield* Ref.set(desktopState.backendReady, false);
        const pendingRecovery = yield* Effect.result(databaseRecovery.completePendingRecovery);
        if (Result.isFailure(pendingRecovery)) {
          const shouldReport = yield* Ref.modify(state, (latest) =>
            latest.intentGeneration === startIntentGeneration
              ? ([true, { ...latest, desiredRunning: false }] as const)
              : ([false, latest] as const),
          );
          if (!shouldReport) {
            return;
          }
          yield* logBackendManagerError("pending database recovery could not be completed", {
            message: pendingRecovery.failure.message,
            backupDir: pendingRecovery.failure.backupDir,
          });
          yield* triggerStartupFailure({
            failureKind: "process-exit",
            attempts: 1,
            lastExitCode: Option.none(),
            lastReason: "database recovery could not be completed",
            outputTail: `[cause]: DesktopDatabaseRecoveryError: ${pendingRecovery.failure.message}`,
          });
          return;
        }
        if (Option.isSome(pendingRecovery.success)) {
          yield* logBackendManagerWarning("interrupted database recovery completed", {
            backupDir: pendingRecovery.success.value.backupDir,
            preservedFiles: pendingRecovery.success.value.preservedFiles.join(","),
          });
          yield* Ref.update(state, (latest) => ({
            ...latest,
            automaticDatabaseRecoveryAttempted: true,
            pendingDatabaseRecoveryNotice: pendingRecovery.success,
          }));
        }
        const config = yield* configuration.resolve;
        const entryExists = yield* fileSystem
          .exists(config.entryPath)
          .pipe(Effect.orElseSucceed(() => false));

        yield* cancelRestart;
        const shouldContinue = yield* Ref.modify(state, (latest) =>
          latest.intentGeneration === startIntentGeneration && latest.desiredRunning
            ? ([
                true,
                {
                  ...latest,
                  ready: false,
                  config: Option.some(config),
                },
              ] as const)
            : ([false, latest] as const),
        );
        if (!shouldContinue) {
          return;
        }

        if (!entryExists) {
          const reason = `missing server entry at ${config.entryPath}`;
          const latest = yield* Ref.get(state);
          // Same cap as a crashing spawn: a broken install must not retry
          // invisibly forever either.
          if (!latest.everReady && latest.restartAttempt >= MAX_STARTUP_ATTEMPTS - 1) {
            const shouldReport = yield* Ref.modify(state, (current) =>
              current.intentGeneration === startIntentGeneration
                ? ([true, { ...current, desiredRunning: false }] as const)
                : ([false, current] as const),
            );
            if (shouldReport) {
              yield* triggerStartupFailure({
                failureKind: "process-exit",
                attempts: latest.restartAttempt + 1,
                lastExitCode: Option.none(),
                lastReason: reason,
                outputTail: "",
              });
            }
            return;
          }
          yield* scheduleRestart(reason);
          return;
        }

        const runScope = yield* Scope.make("sequential");
        // Per-run crash-report inputs: the output tail carries the fatal
        // error when the process dies, the timeout marker reroutes a
        // killed-for-unresponsiveness exit away from the restart path. Both
        // streams feed the tail — the server's Effect logger reports fatal
        // causes on stdout, and field crash reports came back empty when
        // only stderr was kept.
        const outputTailRef = yield* Ref.make("");
        const stdoutDecoder = new TextDecoder();
        const stderrDecoder = new TextDecoder();
        const readinessTimeoutRef = yield* Ref.make(Option.none<BackendTimeoutError>());
        // When this run's process started (on the clock that never jumps),
        // how long readiness has been waited for across its deadlines, and
        // whether this run already consumed its 4-minute slow-start grace.
        const startedAtRef = yield* Ref.make(Option.none<bigint>());
        const runStartedAtMillis = yield* Clock.currentTimeMillis;
        const readinessWaitedMsRef = yield* Ref.make(0);
        const slowStartGraceUsedRef = yield* Ref.make(false);
        migrationTracker.beginAttempt();

        // Watches initial startup and opens the quiet status window only once a
        // migration runs past MIGRATION_STATUS_DELAY or a non-migration start
        // runs past SLOW_START_STATUS_DELAY. Compacting the database takes
        // minutes, so that opens it right away. Interrupted on readiness or run
        // end.
        const watchStartupStatus = Effect.gen(function* () {
          const migrationDelayMs = Duration.toMillis(MIGRATION_STATUS_DELAY);
          const slowStartDelayMs = Duration.toMillis(SLOW_START_STATUS_DELAY);
          let firstMigrationSeenAt: number | undefined;
          let lastShownKey: string | undefined;

          const showIfChanged = (update: DesktopStartupStatusWindow.StartupStatusUpdate) =>
            Effect.gen(function* () {
              const key = JSON.stringify(update);
              const alreadyOpen = yield* startupStatusWindow.isOpen;
              if (alreadyOpen && key === lastShownKey) return;
              lastShownKey = key;
              yield* startupStatusWindow.show(update);
            });

          while (true) {
            yield* Effect.sleep(STARTUP_STATUS_CHECK_INTERVAL);
            const now = yield* Clock.currentTimeMillis;
            const snap = migrationTracker.snapshot();
            const statusUpdate = buildStatusUpdateFromSnapshot(snap);

            if (snap.compacting) {
              yield* showIfChanged(statusUpdate);
              continue;
            }
            // Once a main window has existed, a later backend restart is already
            // visible. Minutes of compacting are not: the window only says that
            // it lost its connection.
            if ((yield* Ref.get(state)).everReady) continue;

            if (Option.isSome(snap.running)) {
              firstMigrationSeenAt ??= now;
              const openNow = yield* startupStatusWindow.isOpen;
              if (openNow || now - firstMigrationSeenAt >= migrationDelayMs) {
                if (!(yield* Ref.get(initialMigrationNoticeShownRef))) {
                  yield* Ref.set(initialMigrationNoticeShownRef, true);
                  yield* logBackendManagerInfo("backend still migrating before first readiness", {
                    migrationId: snap.running.value.id,
                    migrationName: snap.running.value.name,
                    totalMigrations: snap.running.value.total,
                    ...(snap.running.value.step !== undefined
                      ? { step: snap.running.value.step }
                      : {}),
                    ...(snap.running.value.pendingTotal !== undefined
                      ? { pendingTotal: snap.running.value.pendingTotal }
                      : {}),
                    elapsedMs: now - firstMigrationSeenAt,
                  });
                }
                yield* showIfChanged(statusUpdate);
              }
              continue;
            }

            if (snap.allFinishedInCurrentRun && snap.completedInCurrentRun > 0) {
              if (
                (yield* startupStatusWindow.isOpen) ||
                now - runStartedAtMillis >= slowStartDelayMs
              ) {
                yield* showIfChanged(statusUpdate);
              }
              continue;
            }

            if (now - runStartedAtMillis >= slowStartDelayMs) {
              if (!(yield* startupStatusWindow.isOpen)) {
                yield* showIfChanged(statusUpdate);
              }
            }
          }
        });

        const statusWatcherRef = yield* Ref.make(Option.none<Fiber.Fiber<void, never>>());
        const stopStatusWatcher = Ref.getAndSet(
          statusWatcherRef,
          Option.none<Fiber.Fiber<void, never>>(),
        ).pipe(
          Effect.flatMap(
            Option.match({
              onNone: () => Effect.void,
              onSome: (fiber) => Fiber.interrupt(fiber).pipe(Effect.asVoid),
            }),
          ),
        );
        const gracefulShutdown =
          process.platform === "win32"
            ? Option.some(yield* Deferred.make<void>())
            : Option.none<Deferred.Deferred<void>>();
        const runIdOption = yield* Ref.modify(state, (latest) =>
          latest.intentGeneration === startIntentGeneration && latest.desiredRunning
            ? ([
                Option.some(latest.nextRunId),
                {
                  ...latest,
                  active: Option.some({
                    id: latest.nextRunId,
                    scope: runScope,
                    fiber: Option.none(),
                    pid: Option.none(),
                    gracefulShutdown,
                    gracefulShutdownSupported: false,
                  } satisfies ActiveBackendRun),
                  nextRunId: latest.nextRunId + 1,
                },
              ] as const)
            : ([Option.none<number>(), latest] as const),
        );
        if (Option.isNone(runIdOption)) {
          yield* Scope.close(runScope, Exit.void).pipe(Effect.ignore);
          return;
        }
        const runId = runIdOption.value;

        const finalizeRun = Effect.fn("desktop.backendManager.finalizeRun")(function* (
          reason: string,
          exitCode: Option.Option<number>,
          flushOutput: Effect.Effect<void>,
        ) {
          yield* stopStatusWatcher;
          const restartAfterRecovery = yield* mutex.withPermits(1)(
            Effect.gen(function* () {
              const { isCurrentRun, nextState, pid } = yield* Ref.modify(
                state,
                (
                  latest,
                ): readonly [
                  {
                    readonly isCurrentRun: boolean;
                    readonly nextState: BackendManagerState;
                    readonly pid: Option.Option<number>;
                  },
                  BackendManagerState,
                ] => {
                  const currentRun = Option.getOrUndefined(latest.active);
                  if (currentRun?.id !== runId) {
                    return [
                      {
                        isCurrentRun: false,
                        nextState: latest,
                        pid: Option.none<number>(),
                      },
                      latest,
                    ] as const;
                  }

                  const next = {
                    ...latest,
                    active: Option.none<ActiveBackendRun>(),
                    ready: false,
                  };
                  return [
                    {
                      isCurrentRun: true,
                      nextState: next,
                      pid: currentRun.pid,
                    },
                    next,
                  ] as const;
                },
              );

              if (isCurrentRun) {
                if (Option.isSome(pid)) {
                  yield* backendOutputLog.writeSessionBoundary({
                    phase: "END",
                    details: `pid=${pid.value} ${reason}`,
                  });
                }
                yield* Ref.set(desktopState.backendReady, false);
                if (Option.isSome(desktopControl)) {
                  yield* desktopControl.value.onBackendExited;
                }
              }

              if (!isCurrentRun || !nextState.desiredRunning) {
                return false;
              }

              const readinessTimeout = yield* Ref.get(readinessTimeoutRef);
              const startupFailed =
                !nextState.everReady &&
                (Option.isSome(readinessTimeout) ||
                  nextState.restartAttempt >= MAX_STARTUP_ATTEMPTS - 1);
              if (!startupFailed) {
                if (!nextState.everReady) {
                  // Drain any remaining migration completion lines before retry
                  // so committed steps from this attempt stay in telemetry.
                  yield* flushOutput;
                  migrationTracker.flush();
                  yield* startupStatusWindow.updateIfOpen({ mode: "starting" });
                } else {
                  // It was only open for a compaction, which this exit ended.
                  yield* startupStatusWindow.close;
                }
                yield* scheduleRestart(reason);
                return false;
              }

              // Stop trying; the prompt fiber owns what happens next.
              yield* startupStatusWindow.close;
              yield* Ref.update(state, (latest) =>
                latest.intentGeneration === nextState.intentGeneration
                  ? { ...latest, desiredRunning: false }
                  : latest,
              );
              // Let buffered output land in the tail before reading it.
              yield* flushOutput;
              if ((yield* Ref.get(state)).intentGeneration !== nextState.intentGeneration) {
                return false;
              }
              const outputTail = yield* Ref.get(outputTailRef);
              let report: DesktopCrashReport.DesktopStartupFailureReport = {
                failureKind: Option.isSome(readinessTimeout) ? "readiness-timeout" : "process-exit",
                attempts: nextState.restartAttempt + 1,
                lastExitCode: exitCode,
                lastReason: Option.match(readinessTimeout, {
                  onNone: () => reason,
                  onSome: (timeout) => timeout.message,
                }),
                outputTail,
              };

              if (
                !nextState.automaticDatabaseRecoveryAttempted &&
                Option.isSome(DesktopDatabaseRecovery.databaseRecoveryReason(report))
              ) {
                yield* Ref.update(state, (latest) => ({
                  ...latest,
                  automaticDatabaseRecoveryAttempted: true,
                }));
                const recoveryResult = yield* Effect.result(databaseRecovery.recover(report));
                if (Result.isSuccess(recoveryResult)) {
                  const recovered = recoveryResult.success;
                  if (Option.isSome(recovered)) {
                    yield* logBackendManagerWarning(
                      "database that blocked startup preserved; restarting with fresh state",
                      {
                        reason: recovered.value.reason,
                        backupDir: recovered.value.backupDir,
                        preservedFiles: recovered.value.preservedFiles.join(","),
                      },
                    );
                    return yield* Ref.modify(state, (latest) => {
                      const intentIsCurrent =
                        latest.intentGeneration === nextState.intentGeneration;
                      return [
                        intentIsCurrent,
                        {
                          ...latest,
                          ...(intentIsCurrent ? { desiredRunning: true, restartAttempt: 0 } : {}),
                          pendingDatabaseRecoveryNotice: recovered,
                        },
                      ] as const;
                    });
                  }
                } else {
                  yield* logBackendManagerError("automatic database recovery failed", {
                    message: recoveryResult.failure.message,
                    backupDir: recoveryResult.failure.backupDir,
                  });
                  const recoveryDetail = `[cause]: DesktopDatabaseRecoveryError: ${recoveryResult.failure.message}`;
                  const combinedOutput = `${report.outputTail}\n${recoveryDetail}`;
                  report = {
                    ...report,
                    outputTail:
                      combinedOutput.length <= OUTPUT_TAIL_MAX_CHARS
                        ? combinedOutput
                        : combinedOutput.slice(combinedOutput.length - OUTPUT_TAIL_MAX_CHARS),
                  };
                }
              }

              if ((yield* Ref.get(state)).intentGeneration === nextState.intentGeneration) {
                yield* triggerStartupFailure(report);
              }
              return false;
            }),
          );
          if (restartAfterRecovery) {
            yield* startIfDesired;
          }
        });

        if (Option.isSome(desktopControl) && desktopControl.value.onBackendStarting) {
          yield* desktopControl.value.onBackendStarting(config.bootstrap.desktopLaunchId);
        }

        const program = runBackendProcess({
          ...config,
          ...(Option.isSome(gracefulShutdown)
            ? {
                gracefulShutdown: gracefulShutdown.value,
                onGracefulShutdownSupported: () =>
                  updateActiveRun(runId, (run) => ({
                    ...run,
                    gracefulShutdownSupported: true,
                  })),
              }
            : {}),
          onStarted: Effect.fn("desktop.backendManager.onStarted")(function* (pid) {
            yield* updateActiveRun(runId, (run) => ({
              ...run,
              pid: Option.some(pid),
            }));
            yield* Ref.set(startedAtRef, Option.some(yield* Clock.monotonicTimeNanos));
            yield* backendOutputLog.writeSessionBoundary({
              phase: "START",
              details: `pid=${pid} port=${config.bootstrap.port} cwd=${config.cwd}`,
            });
            // In the run's scope, so the watcher cannot outlive its process.
            const watcherFiber = yield* Effect.forkIn(watchStartupStatus, runScope);
            yield* Ref.set(statusWatcherRef, Option.some(watcherFiber));
          }),
          onReady: Effect.fn("desktop.backendManager.onReady")(function* (startupSteps) {
            const { isCurrentRun, recoveryNotice, firstStart } = yield* Ref.modify(
              state,
              (
                latest,
              ): readonly [
                {
                  readonly isCurrentRun: boolean;
                  readonly recoveryNotice: Option.Option<DesktopDatabaseRecovery.DesktopDatabaseRecoveryResult>;
                  /** Set for the app session's first readiness: how many processes it took. */
                  readonly firstStart: Option.Option<{ readonly attempts: number }>;
                },
                BackendManagerState,
              ] => {
                const activeRun = Option.getOrUndefined(latest.active);
                if (activeRun?.id !== runId) {
                  return [
                    {
                      isCurrentRun: false,
                      recoveryNotice:
                        Option.none<DesktopDatabaseRecovery.DesktopDatabaseRecoveryResult>(),
                      firstStart: Option.none(),
                    },
                    latest,
                  ] as const;
                }

                return [
                  {
                    isCurrentRun: true,
                    recoveryNotice: latest.pendingDatabaseRecoveryNotice,
                    firstStart: latest.everReady
                      ? Option.none()
                      : Option.some({ attempts: latest.restartAttempt + 1 }),
                  },
                  {
                    ...latest,
                    restartAttempt: 0,
                    ready: true,
                    everReady: true,
                    pendingDatabaseRecoveryNotice:
                      Option.none<DesktopDatabaseRecovery.DesktopDatabaseRecoveryResult>(),
                  },
                ] as const;
              },
            );
            if (!isCurrentRun) {
              return;
            }

            yield* stopStatusWatcher;
            yield* Ref.set(desktopState.backendReady, true);
            // How long the first start took, so the deadlines above can be
            // judged against real machines. Beside the window, never before it.
            const startedAt = yield* Ref.get(startedAtRef);
            if (Option.isSome(firstStart) && Option.isSome(startedAt)) {
              migrationTracker.flush();
              const { telemetry: migrationTelemetry, compactionMs } = migrationTracker.snapshot();
              const slowStart = yield* Ref.get(slowStartGraceUsedRef);
              const migrationNoticeShown = yield* Ref.get(initialMigrationNoticeShownRef);
              yield* Effect.forkIn(
                crashReport
                  .reportBackendStarted({
                    // The user asked for the compaction, so its minutes say
                    // nothing about how fast this computer starts.
                    startupMs: Math.max(
                      0,
                      Number(((yield* Clock.monotonicTimeNanos) - startedAt.value) / 1_000_000n) -
                        compactionMs,
                    ),
                    startupSteps: Option.getOrUndefined(
                      Option.map(startupSteps, (steps) => ({
                        ...steps,
                        servicesMs: Math.max(0, steps.servicesMs - compactionMs),
                      })),
                    ),
                    attempts: firstStart.value.attempts,
                    slowStart,
                    migrationNoticeShown,
                    migrationsRun: migrationTelemetry.migrationsRun,
                    ...(migrationTelemetry.migrationsRun > 0
                      ? {
                          migrationDurationMs: migrationTelemetry.migrationDurationMs,
                          ...(migrationTelemetry.slowestMigrationId !== undefined
                            ? { slowestMigrationId: migrationTelemetry.slowestMigrationId }
                            : {}),
                          ...(migrationTelemetry.slowestMigrationMs !== undefined
                            ? { slowestMigrationMs: migrationTelemetry.slowestMigrationMs }
                            : {}),
                        }
                      : {}),
                  })
                  .pipe(Effect.timeoutOption(START_REPORT_TIMEOUT), Effect.asVoid),
                parentScope,
              );
            }
            yield* desktopWindow.handleBackendReady.pipe(
              Effect.catch((error) =>
                logBackendManagerError("failed to open main window after backend readiness", {
                  message: error.message,
                }).pipe(
                  // No window appeared, so close the status window and keep the
                  // startup failure cap armed if the backend dies later.
                  Effect.andThen(startupStatusWindow.close),
                  Effect.andThen(Ref.update(state, (latest) => ({ ...latest, everReady: false }))),
                ),
              ),
            );
            // A first window closes the status window as it appears. One that was
            // already open does not.
            if (Option.isNone(firstStart)) {
              yield* startupStatusWindow.close;
            }
            if (Option.isSome(recoveryNotice)) {
              yield* Effect.forkIn(
                startupFailurePrompt.notifyDatabaseRecovery(recoveryNotice.value),
                parentScope,
              );
            }
          }),
          // Five ways a deadline can pass, and only the last is a failure.
          // Once a window exists, an unresponsive restart is visible and
          // recoverable, so keep probing quietly. Before the first window a
          // migration still running is healthy work that a kill would only
          // interrupt, so re-arm a finite deadline (never infinite, so a hang
          // after migrations finish still surfaces) and ensure the status
          // window is visible. Compacting the database is the same, and the time
          // it took does not count towards the first deadline afterwards. A
          // process that is alive and doing neither at the first deadline gets
          // the status window and one longer grace deadline. One that uses that
          // up too is killed so finalizeRun surfaces the failure prompt instead
          // of scheduling a restart.
          onReadinessTimeout: (error) =>
            Effect.gen(function* () {
              yield* logBackendManagerWarning("backend readiness check failed during bootstrap", {
                error: error.message,
              });
              const latest = yield* Ref.get(state);
              if (latest.everReady) {
                return "keep-waiting" as const;
              }
              const waitedMs = yield* Ref.updateAndGet(
                readinessWaitedMsRef,
                (waited) => waited + error.timeoutMs,
              );
              const snap = migrationTracker.snapshot();
              if (snap.compacting) {
                return { waitAgainFor: DEFAULT_BACKEND_READINESS_TIMEOUT };
              }
              if (Option.isSome(snap.running)) {
                yield* Ref.set(initialMigrationNoticeShownRef, true);
                yield* logBackendManagerInfo("backend still migrating at readiness deadline", {
                  migrationId: snap.running.value.id,
                  migrationName: snap.running.value.name,
                  totalMigrations: snap.running.value.total,
                });
                yield* startupStatusWindow.show(buildStatusUpdateFromSnapshot(snap));
                // Re-arm a finite deadline rather than waiting forever: while a
                // migration is still running at the next check we re-arm again;
                // once migrations finish, a subsequent hang still times out.
                return { waitAgainFor: DEFAULT_BACKEND_READINESS_TIMEOUT };
              }
              const slowStartGraceUsed = yield* Ref.get(slowStartGraceUsedRef);
              const ownTimeLeftMs =
                Duration.toMillis(DEFAULT_BACKEND_READINESS_TIMEOUT) -
                (waitedMs - snap.compactionMs);
              if (!slowStartGraceUsed && snap.compactionMs > 0 && ownTimeLeftMs > 0) {
                return { waitAgainFor: Duration.millis(ownTimeLeftMs) };
              }
              if (!slowStartGraceUsed) {
                yield* Ref.set(slowStartGraceUsedRef, true);
                yield* logBackendManagerInfo(
                  "backend alive but not ready at the readiness deadline; waiting longer",
                  { waitedMs, extraWaitMs: Duration.toMillis(SLOW_START_EXTRA_WAIT) },
                );
                yield* startupStatusWindow.show(buildStatusUpdateFromSnapshot(snap));
                return { waitAgainFor: SLOW_START_EXTRA_WAIT };
              }
              // The whole wait, not just its last stretch, is what failed.
              yield* Ref.set(
                readinessTimeoutRef,
                Option.some(new BackendTimeoutError({ url: error.url, timeoutMs: waitedMs })),
              );
              const run = Option.getOrUndefined(latest.active);
              if (run?.id === runId) {
                yield* Effect.forkIn(closeRun(run), parentScope);
              }
              return "give-up" as const;
            }),
          onOutput: (streamName, chunk) =>
            backendOutputLog.writeOutputChunk(streamName, chunk).pipe(
              Effect.andThen(
                Effect.gen(function* () {
                  const decoder = streamName === "stderr" ? stderrDecoder : stdoutDecoder;
                  const decoded = decoder.decode(chunk, { stream: true });
                  yield* Ref.update(outputTailRef, (tail) => {
                    const appended = tail + decoded;
                    return appended.length <= OUTPUT_TAIL_MAX_CHARS
                      ? appended
                      : appended.slice(appended.length - OUTPUT_TAIL_MAX_CHARS);
                  });
                  if (!(yield* Ref.get(state)).ready) {
                    const changed = migrationTracker.pushChunk(streamName, decoded);
                    if (changed) {
                      const snap = migrationTracker.snapshot();
                      const update = buildStatusUpdateFromSnapshot(snap);
                      if (
                        (update.mode === "migrating" || update.mode === "finalizing") &&
                        (yield* startupStatusWindow.isOpen)
                      ) {
                        yield* Ref.set(initialMigrationNoticeShownRef, true);
                      }
                      yield* startupStatusWindow.updateIfOpen(update);
                    }
                  }
                }),
              ),
            ),
        }).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.provideService(HttpClient.HttpClient, httpClient),
          Scope.provide(runScope),
          Effect.matchEffect({
            onFailure: (error) => finalizeRun(error.message, Option.none(), Effect.void),
            onSuccess: ({ exit, flushOutput }) => finalizeRun(exit.reason, exit.code, flushOutput),
          }),
          Effect.ensuring(Scope.close(runScope, Exit.void).pipe(Effect.ignore)),
        );

        const fiber = yield* Effect.forkIn(program, parentScope);
        yield* updateActiveRun(runId, (run) => ({
          ...run,
          fiber: Option.some(fiber),
        }));
      }),
    ),
  ).pipe(Effect.withSpan("desktop.backendManager.start"));

  const start = Ref.modify(state, (latest) => {
    if (Option.isSome(latest.active)) {
      return [false, latest] as const;
    }
    const intentGeneration = latest.intentGeneration + 1;
    return [
      true,
      {
        ...latest,
        desiredRunning: true,
        intentGeneration,
      },
    ] as const;
  }).pipe(Effect.flatMap((shouldStart) => (shouldStart ? startIfDesired : Effect.void)));

  const scheduleRestart = Effect.fn("desktop.backendManager.scheduleRestart")(function* (
    reason: string,
  ) {
    const scheduled = yield* Ref.modify(state, (latest) => {
      if (!latest.desiredRunning || Option.isSome(latest.restartFiber)) {
        return [Option.none<Duration.Duration>(), latest] as const;
      }

      const delay = calculateRestartDelay(latest.restartAttempt);
      return [
        Option.some(delay),
        {
          ...latest,
          restartAttempt: latest.restartAttempt + 1,
        },
      ] as const;
    });

    yield* Option.match(scheduled, {
      onNone: () => Effect.void,
      onSome: Effect.fn("desktop.backendManager.scheduleRestartFiber")(function* (delay) {
        yield* logBackendManagerError("backend exited unexpectedly; restart scheduled", {
          reason,
          delayMs: Duration.toMillis(delay),
        });
        const restartFiber = yield* Effect.forkIn(
          Effect.sleep(delay).pipe(
            Effect.andThen(
              Ref.modify(state, (latest) => {
                const shouldRestart = latest.desiredRunning;
                return [
                  shouldRestart,
                  {
                    ...latest,
                    restartFiber: Option.none(),
                  },
                ] as const;
              }),
            ),
            Effect.flatMap((shouldRestart) => (shouldRestart ? startIfDesired : Effect.void)),
            Effect.catchCause((cause) =>
              logBackendManagerError("desktop backend restart fiber failed", {
                cause: Cause.pretty(cause),
              }),
            ),
          ),
          parentScope,
        );
        yield* Ref.update(state, (latest) =>
          Option.isNone(latest.restartFiber)
            ? {
                ...latest,
                restartFiber: Option.some(restartFiber),
              }
            : latest,
        );
      }),
    });
  });

  // Forked so the (possibly minutes-long) dialog never blocks the manager
  // mutex. "quit" is handled inside the prompt; "retry" resets the failure
  // budget and starts over. The fiber is tracked in state so stop() can
  // cancel a pending dialog's consequences.
  const triggerStartupFailure = Effect.fn("desktop.backendManager.triggerStartupFailure")(
    function* (report: DesktopCrashReport.DesktopStartupFailureReport) {
      const promptFiber = yield* Effect.forkIn(
        Effect.gen(function* () {
          yield* logBackendManagerError("backend failed to start; showing startup failure prompt", {
            failureKind: report.failureKind,
            attempts: report.attempts,
            reason: report.lastReason,
          });
          yield* Ref.set(desktopState.startupFailurePromptOpen, true);
          const action = yield* startupFailurePrompt
            .handle(report)
            .pipe(Effect.ensuring(Ref.set(desktopState.startupFailurePromptOpen, false)));
          if (action !== "retry") {
            return;
          }
          // Someone may have started the backend while the dialog was open;
          // retry must not fight them.
          const shouldStart = yield* Ref.modify(state, (latest) =>
            latest.desiredRunning
              ? ([false, latest] as const)
              : ([
                  true,
                  {
                    ...latest,
                    restartAttempt: 0,
                    automaticDatabaseRecoveryAttempted: false,
                  },
                ] as const),
          );
          if (shouldStart) {
            migrationTracker.resetAll();
            yield* Ref.set(initialMigrationNoticeShownRef, false);
            yield* start;
          }
        }).pipe(
          Effect.catchCause((cause) =>
            logBackendManagerError("startup failure prompt failed", {
              cause: Cause.pretty(cause),
            }),
          ),
          Effect.ensuring(
            Ref.update(state, (latest) => ({
              ...latest,
              promptFiber: Option.none<Fiber.Fiber<void, never>>(),
            })),
          ),
        ),
        parentScope,
      );
      yield* Ref.update(state, (latest) => ({
        ...latest,
        promptFiber: Option.some(promptFiber),
      }));
    },
  );

  const stop = Effect.fn("desktop.backendManager.stop")(function* (options?: {
    readonly timeout?: Duration.Duration;
  }) {
    // Publish stop intent before waiting for the manager mutex. Recovery may
    // be holding it while copying files; its generation check must see quit
    // immediately and must not schedule a replacement backend afterward.
    yield* Ref.update(state, (latest) => ({
      ...latest,
      desiredRunning: false,
      intentGeneration: latest.intentGeneration + 1,
    }));
    const { active, restartFiber, promptFiber } = yield* mutex.withPermits(1)(
      Effect.gen(function* () {
        const result = yield* Ref.modify(state, (latest) => [
          {
            active: latest.active,
            restartFiber: latest.restartFiber,
            promptFiber: latest.promptFiber,
          },
          {
            ...latest,
            desiredRunning: false,
            ready: false,
            active: Option.none<ActiveBackendRun>(),
            restartFiber: Option.none<Fiber.Fiber<void, never>>(),
            promptFiber: Option.none<Fiber.Fiber<void, never>>(),
          },
        ]);
        yield* Ref.set(desktopState.backendReady, false);
        return result;
      }),
    );

    yield* Option.match(restartFiber, {
      onNone: () => Effect.void,
      onSome: (fiber) => Fiber.interrupt(fiber).pipe(Effect.asVoid),
    });
    // A stale startup-failure dialog must not resurrect the backend after a
    // stop; the OS dialog itself stays visible but its choice goes nowhere.
    yield* Option.match(promptFiber, {
      onNone: () => Effect.void,
      onSome: (fiber) => Fiber.interrupt(fiber).pipe(Effect.asVoid),
    });
    yield* startupStatusWindow.close;
    if (Option.isSome(desktopControl)) {
      yield* desktopControl.value.onBackendExited;
    }
    yield* Option.match(active, {
      onNone: () => Effect.void,
      onSome: (run) => closeRun(run, options),
    });
  });

  yield* Effect.addFinalizer(() => stop());

  return DesktopBackendManager.of({
    start,
    stop,
    currentConfig,
    snapshot,
  });
});

export const layer = Layer.effect(DesktopBackendManager, makeDesktopBackendManager());
