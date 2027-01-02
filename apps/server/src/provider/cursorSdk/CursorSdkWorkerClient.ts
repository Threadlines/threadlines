// @effect-diagnostics nodeBuiltinImport:off - manages long-lived Node child process via stdio NDJSON
/**
 * CursorSdkWorkerClient — Effect-managed client for one per-instance
 * `@cursor/sdk` Node worker process.
 *
 * Lazily spawns the worker on first request using the leased `ManagedNode` and
 * leased `@cursor/sdk` installation (`CursorSdkRuntime.acquire`), keeping one
 * warm worker across all repos, worktrees, threads, and text generation calls
 * for that instance. Closing the enclosing scope cleanly shuts down the worker
 * and releases the runtime lease.
 *
 * @module provider/cursorSdk/CursorSdkWorkerClient
 */
import { type ChildProcess, type SpawnOptions, spawn } from "node:child_process";
import * as NodeReadline from "node:readline";

import { hideWindowsConsole } from "@threadlines/shared/childProcess";
import * as Clock from "effect/Clock";
import * as Data from "effect/Data";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import { cursorSdkCompileCacheDir, cursorSdkInstancePaths } from "./CursorSdkPaths.ts";
import type {
  CursorSdkMethod,
  CursorSdkRateLimit,
  CursorSdkRequestMap,
  CursorSdkWireError,
  CursorSdkWorkerEvent,
  CursorSdkWorkerInboundFrame,
} from "./CursorSdkProtocol.ts";
import type { CursorSdkManagedRuntime } from "./CursorSdkRuntime.ts";
import {
  CURSOR_SDK_WORKER_CONFIG_ENV,
  type CursorSdkWorkerBootConfig,
  materializeCursorSdkWorker,
} from "./CursorSdkWorkerSource.ts";

export class CursorSdkWorkerError extends Data.TaggedError("CursorSdkWorkerError")<{
  readonly method: string;
  readonly message: string;
  readonly code?: string;
  readonly status?: number;
  readonly isRetryable?: boolean;
  readonly requestId?: string;
  readonly retryAfterMs?: number;
  readonly rateLimit?: CursorSdkRateLimit;
  readonly errorName?: string;
  readonly cause?: unknown;
}> {}

export interface CursorSdkWorkerRequestOptions {
  readonly timeout?: Duration.Input;
  /** Called with the wire request id immediately after dispatch (used to cancel logins). */
  readonly onRequestId?: (requestId: string) => void;
  /**
   * Defaults to `true` (marks the worker as used for work and refreshes its
   * idle timeout). Pass `false` for background status checks so they never
   * keep an unused worker running or extend an active cooldown.
   */
  readonly keepWarm?: boolean;
}

export interface CursorSdkWorkerClientShape {
  readonly request: <M extends CursorSdkMethod>(
    method: M,
    params: CursorSdkRequestMap[M]["params"],
    options?: CursorSdkWorkerRequestOptions,
  ) => Effect.Effect<CursorSdkRequestMap[M]["result"], CursorSdkWorkerError>;
  /** Keeps the worker from idling out until the caller's scope closes. */
  readonly lease: Effect.Effect<void, never, Scope.Scope>;
  /**
   * Runs a background status check without keeping an unused worker alive
   * afterwards. If nothing besides probes touched the worker, it stops as
   * soon as the check finishes; if it was already warm for work, its existing
   * idle deadline is preserved.
   */
  readonly withProbe: <A, E, R>(
    use: Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E, Exclude<R, Scope.Scope>>;
  /** True when a worker child process is currently alive. */
  readonly isRunning: Effect.Effect<boolean>;
  /** OS pid of the running worker child process, or `undefined` when stopped. */
  readonly pid: Effect.Effect<number | undefined>;
  /** Stops the running worker (if any); the next request spawns a fresh one. */
  readonly restart: Effect.Effect<void>;
  /** Stream of unsolicited events emitted by the worker (`run.delta`, `run.completed`, etc.). */
  readonly events: Stream.Stream<CursorSdkWorkerEvent>;
  /** Subscribe synchronously before dispatching a request that will emit events. */
  readonly subscribeEvents: Effect.Effect<
    PubSub.Subscription<CursorSdkWorkerEvent>,
    never,
    Scope.Scope
  >;
}

export interface MakeCursorSdkWorkerClientOptions {
  readonly stateDir: string;
  readonly instanceId: string;
  readonly isDefaultInstance: boolean;
  readonly apiEndpoint: string;
  readonly teamId?: number;
  readonly environment: NodeJS.ProcessEnv;
  readonly instanceEnvApiKey?: string;
  readonly runtime: CursorSdkManagedRuntime | undefined;
  /** How long a warmed worker stays alive after its last session or work request. */
  readonly idleTtl?: Duration.Input;
  /** Test seam: override worker script materialization. */
  readonly materializeWorker?: (stateDir: string) => Promise<string>;
}

const DEFAULT_REQUEST_TIMEOUT = Duration.seconds(60);
const DEFAULT_IDLE_TTL = Duration.minutes(10);
const SHUTDOWN_WAIT_MS = 2_000;
const MAX_STDERR_TAIL_LINES = 25;

interface ActiveWorkerProcess {
  readonly child: ChildProcess;
  readonly leaseScope: Scope.Closeable;
  readonly pending: Map<string, Deferred.Deferred<unknown, CursorSdkWorkerError>>;
  readonly stderrTail: Array<string>;
  usedForWork: boolean;
  idleDeadlineMs: number | undefined;
  closed: boolean;
}

const wireErrorToWorkerError = (method: string, error: CursorSdkWireError): CursorSdkWorkerError =>
  new CursorSdkWorkerError({
    method,
    message: error.message,
    errorName: error.name,
    ...(error.code !== undefined ? { code: error.code } : {}),
    ...(error.status !== undefined ? { status: error.status } : {}),
    ...(error.isRetryable !== undefined ? { isRetryable: error.isRetryable } : {}),
    ...(error.requestId !== undefined ? { requestId: error.requestId } : {}),
    ...(error.retryAfterMs !== undefined ? { retryAfterMs: error.retryAfterMs } : {}),
    ...(error.rateLimit !== undefined ? { rateLimit: error.rateLimit } : {}),
  });

const writeFrame = <M extends CursorSdkMethod>(
  worker: ActiveWorkerProcess,
  frame: {
    readonly id: string;
    readonly method: M;
    readonly params: CursorSdkRequestMap[M]["params"];
  },
): void => {
  const { child } = worker;
  if (
    !child.stdin ||
    child.stdin.destroyed ||
    !child.stdin.writable ||
    child.exitCode !== null ||
    child.signalCode !== null ||
    worker.closed
  ) {
    throw new Error("Cursor SDK worker stdin is closed.");
  }
  child.stdin.write(`${JSON.stringify(frame)}\n`);
};

export const makeCursorSdkWorkerClient = Effect.fn("makeCursorSdkWorkerClient")(function* (
  options: MakeCursorSdkWorkerClientOptions,
): Effect.fn.Return<CursorSdkWorkerClientShape, never, Scope.Scope> {
  const eventsPubSub = yield* Effect.acquireRelease(
    PubSub.unbounded<CursorSdkWorkerEvent>(),
    PubSub.shutdown,
  );
  // Lock order is strictly `bootLock` -> `leaseLock`. Lease acquire/release
  // only touches `leaseLock` (in microseconds) and never acquires `bootLock`
  // while holding `leaseLock`.
  const bootLock = yield* Semaphore.make(1);
  const leaseLock = yield* Semaphore.make(1);
  const parentScope = yield* Scope.Scope;
  const idleTtlMs = Math.max(
    0,
    Duration.toMillis(Duration.fromInputUnsafe(options.idleTtl ?? DEFAULT_IDLE_TTL)),
  );

  let activeWorker: ActiveWorkerProcess | null = null;
  let activeLeases = 0;
  let workLeases = 0;
  let idleFiber: Fiber.Fiber<void> | undefined;
  let idleToken = 0;
  let requestCounter = 0;

  const cancelIdleStop = Effect.suspend(() => {
    idleToken += 1;
    const previous = idleFiber;
    idleFiber = undefined;
    return previous ? Fiber.interrupt(previous) : Effect.void;
  });

  /** Fails what still waits on this worker and tells its sessions they are over. */
  const abandonWorker = (worker: ActiveWorkerProcess, reason: string, planned: boolean) => {
    for (const [id, deferred] of worker.pending.entries()) {
      worker.pending.delete(id);
      Deferred.doneUnsafe(
        deferred,
        Exit.fail(
          new CursorSdkWorkerError({
            method: "worker",
            message: reason,
            code: "worker_exited",
            isRetryable: true,
          }),
        ),
      );
    }
    PubSub.publishUnsafe(eventsPubSub, {
      type: "worker.exited",
      detail: reason,
      ...(planned ? { planned: true as const } : {}),
    });
  };

  const failPendingAndClose = (worker: ActiveWorkerProcess, reason: string) => {
    if (worker.closed) return;
    worker.closed = true;
    if (activeWorker === worker) {
      activeWorker = null;
    }
    abandonWorker(worker, reason, false);
    void Effect.runPromise(Scope.close(worker.leaseScope, Exit.void).pipe(Effect.ignore));
  };

  const stopWorker = (worker: ActiveWorkerProcess): Effect.Effect<void> =>
    Effect.gen(function* () {
      if (worker.closed) return;
      if (activeWorker === worker) activeWorker = null;
      worker.closed = true;

      // Best-effort graceful shutdown frame so the worker releases prewarm leases and stores.
      yield* Effect.try(() => {
        if (
          !worker.child.killed &&
          worker.child.exitCode === null &&
          worker.child.signalCode === null &&
          worker.child.stdin &&
          !worker.child.stdin.destroyed &&
          worker.child.stdin.writable
        ) {
          worker.child.stdin.write(
            `${JSON.stringify({ id: "shutdown", method: "shutdown", params: {} })}\n`,
          );
          worker.child.stdin.end();
        }
      }).pipe(Effect.ignore);

      yield* Effect.callback<void>((resume) => {
        if (worker.child.exitCode !== null || worker.child.signalCode !== null) {
          resume(Effect.void);
          return;
        }
        const onExit = () => {
          clearTimeout(timer);
          resume(Effect.void);
        };
        const timer = setTimeout(() => {
          worker.child.off("exit", onExit);
          try {
            worker.child.kill("SIGTERM");
          } catch {
            // Already exited.
          }
          resume(Effect.void);
        }, SHUTDOWN_WAIT_MS);
        timer.unref?.();
        worker.child.once("exit", onExit);
        return Effect.sync(() => {
          clearTimeout(timer);
          worker.child.off("exit", onExit);
        });
      });

      for (const [id, deferred] of worker.pending.entries()) {
        worker.pending.delete(id);
        Deferred.doneUnsafe(
          deferred,
          Exit.fail(
            new CursorSdkWorkerError({
              method: "worker",
              message: "Cursor SDK worker was stopped.",
              code: "worker_stopped",
            }),
          ),
        );
      }

      yield* Scope.close(worker.leaseScope, Exit.void).pipe(Effect.ignore);
    });

  const stopIfIdle = (
    target: ActiveWorkerProcess,
    options: { readonly requireUnused: boolean; readonly expectedIdleToken?: number },
  ): Effect.Effect<void> =>
    bootLock.withPermit(
      Effect.gen(function* () {
        const shouldStop = yield* leaseLock.withPermit(
          Effect.gen(function* () {
            if (activeLeases > 0 || activeWorker !== target || target.closed) {
              return false;
            }
            if (options.requireUnused && target.usedForWork) {
              return false;
            }
            if (
              options.expectedIdleToken !== undefined &&
              idleToken !== options.expectedIdleToken
            ) {
              return false;
            }
            if (options.expectedIdleToken !== undefined) {
              idleFiber = undefined;
            } else {
              yield* cancelIdleStop;
            }
            activeWorker = null;
            return true;
          }),
        );
        if (shouldStop) {
          yield* stopWorker(target);
        }
      }),
    );

  const scheduleIdleStopLocked = (target: ActiveWorkerProcess, delayMs: number) =>
    Effect.gen(function* () {
      const previous = idleFiber;
      const token = ++idleToken;
      const nextFiber = yield* Effect.sleep(Duration.millis(delayMs)).pipe(
        Effect.andThen(stopIfIdle(target, { requireUnused: false, expectedIdleToken: token })),
        Effect.forkIn(parentScope),
      );
      idleFiber = nextFiber;
      if (previous) yield* Fiber.interrupt(previous);
    });

  const acquireLease = (keepWarm: boolean): Effect.Effect<void> =>
    leaseLock.withPermit(
      Effect.gen(function* () {
        activeLeases += 1;
        if (keepWarm) {
          workLeases += 1;
          if (activeWorker && !activeWorker.closed) {
            activeWorker.usedForWork = true;
            activeWorker.idleDeadlineMs = undefined;
          }
        }
        yield* cancelIdleStop;
      }),
    );

  const releaseLease = (keepWarm: boolean): Effect.Effect<void> =>
    Effect.gen(function* () {
      const stopNow = yield* leaseLock.withPermit(
        Effect.gen(function* () {
          activeLeases = Math.max(0, activeLeases - 1);
          if (keepWarm) {
            workLeases = Math.max(0, workLeases - 1);
            // Anchor the idle deadline when the last real work lease releases
            // so an overlapping background probe cannot extend cooldown.
            if (workLeases === 0 && activeWorker && !activeWorker.closed) {
              activeWorker.idleDeadlineMs = (yield* Clock.currentTimeMillis) + idleTtlMs;
            }
          }
          if (activeLeases > 0 || !activeWorker || activeWorker.closed) {
            return null;
          }
          const target = activeWorker;
          if (!target.usedForWork) {
            return { target, requireUnused: true } as const;
          }
          const nowMs = yield* Clock.currentTimeMillis;
          let delayMs: number;
          if (target.idleDeadlineMs === undefined) {
            target.idleDeadlineMs = nowMs + idleTtlMs;
            delayMs = idleTtlMs;
          } else {
            delayMs = Math.max(0, target.idleDeadlineMs - nowMs);
          }
          if (delayMs === 0) {
            return { target, requireUnused: false } as const;
          }
          yield* scheduleIdleStopLocked(target, delayMs);
          return null;
        }),
      );
      if (stopNow !== null) {
        yield* stopIfIdle(stopNow.target, { requireUnused: stopNow.requireUnused });
      }
    });

  const makeLease = (keepWarm: boolean): Effect.Effect<void, never, Scope.Scope> =>
    Effect.acquireRelease(acquireLease(keepWarm), () => releaseLease(keepWarm));

  yield* Scope.addFinalizer(
    parentScope,
    Effect.gen(function* () {
      yield* cancelIdleStop;
      if (activeWorker) {
        yield* stopWorker(activeWorker);
      }
    }),
  );

  const ensureWorker: Effect.Effect<ActiveWorkerProcess, CursorSdkWorkerError> =
    bootLock.withPermit(
      Effect.gen(function* () {
        if (activeWorker && !activeWorker.closed) {
          return activeWorker;
        }
        if (!options.runtime) {
          return yield* new CursorSdkWorkerError({
            method: "boot",
            message: "Cursor SDK is not available on this platform.",
            code: "unsupported_platform",
          });
        }

        const leaseScope = yield* Scope.make();
        const installedResult = yield* options.runtime.acquire.pipe(
          Effect.provideService(Scope.Scope, leaseScope),
          Effect.result,
        );
        if (installedResult._tag === "Failure") {
          yield* Scope.close(leaseScope, Exit.void).pipe(Effect.ignore);
          return yield* new CursorSdkWorkerError({
            method: "boot",
            message: installedResult.failure.message,
            code: installedResult.failure.reason,
            cause: installedResult.failure,
          });
        }
        const installed = installedResult.success;

        const workerScriptPathResult = yield* Effect.tryPromise({
          try: () => (options.materializeWorker ?? materializeCursorSdkWorker)(options.stateDir),
          catch: (cause) =>
            new CursorSdkWorkerError({
              method: "boot",
              message: `Could not prepare Cursor SDK worker script: ${cause instanceof Error ? cause.message : String(cause)}`,
              code: "io",
              cause,
            }),
        }).pipe(Effect.result);

        if (workerScriptPathResult._tag === "Failure") {
          yield* Scope.close(leaseScope, Exit.void).pipe(Effect.ignore);
          return yield* workerScriptPathResult.failure;
        }

        const paths = cursorSdkInstancePaths(options.stateDir, options.instanceId);
        const compileCacheDir = cursorSdkCompileCacheDir(
          options.stateDir,
          installed.node.version,
          installed.version,
        );

        const bootConfig: CursorSdkWorkerBootConfig = {
          sdkEntryPath: installed.sdkEntryPath,
          sdkVersion: installed.version,
          authFilePath: paths.authFile,
          sessionsDir: paths.sessionsDir,
          compileCacheDir,
          apiEndpoint: options.apiEndpoint,
          ...(options.teamId !== undefined ? { teamId: options.teamId } : {}),
          isDefaultInstance: options.isDefaultInstance,
          ...(options.instanceEnvApiKey !== undefined
            ? { instanceEnvApiKey: options.instanceEnvApiKey }
            : {}),
        };

        const env: NodeJS.ProcessEnv = {
          ...options.environment,
          [CURSOR_SDK_WORKER_CONFIG_ENV]: JSON.stringify(bootConfig),
        };

        const spawnOptions: SpawnOptions = {
          ...hideWindowsConsole({ env, shell: false }),
          stdio: "pipe",
        };
        const child: ChildProcess = spawn(
          installed.node.node,
          [workerScriptPathResult.success],
          spawnOptions,
        );

        const worker: ActiveWorkerProcess = {
          child,
          leaseScope,
          pending: new Map(),
          stderrTail: [],
          usedForWork: false,
          idleDeadlineMs: undefined,
          closed: false,
        };

        child.stdin?.on("error", (err) => {
          // Shutdown writes can race with the worker exiting and closing stdin.
          if (worker.closed) return;
          const tail = worker.stderrTail.slice(-5).join(" | ").trim();
          const reason = `Cursor SDK worker stdin error: ${err.message}${tail ? ` (${tail})` : ""}.`;
          failPendingAndClose(worker, reason);
          if (child.exitCode === null && child.signalCode === null && !child.killed) {
            try {
              child.kill("SIGTERM");
            } catch {
              // Already exited.
            }
          }
        });

        if (child.stderr) {
          const errRl = NodeReadline.createInterface({ input: child.stderr, crlfDelay: Infinity });
          errRl.on("line", (line) => {
            worker.stderrTail.push(line);
            if (worker.stderrTail.length > MAX_STDERR_TAIL_LINES) {
              worker.stderrTail.shift();
            }
          });
        }

        if (child.stdout) {
          const outRl = NodeReadline.createInterface({ input: child.stdout, crlfDelay: Infinity });
          outRl.on("line", (line) => {
            const trimmed = line.trim();
            if (!trimmed) return;
            let frame: CursorSdkWorkerInboundFrame;
            try {
              frame = JSON.parse(trimmed) as CursorSdkWorkerInboundFrame;
            } catch {
              return;
            }
            if (frame.type === "event") {
              PubSub.publishUnsafe(eventsPubSub, frame.event);
              return;
            }
            if (frame.type === "response") {
              const deferred = worker.pending.get(frame.id);
              if (!deferred) return;
              worker.pending.delete(frame.id);
              if (frame.ok) {
                Deferred.doneUnsafe(deferred, Exit.succeed(frame.result));
              } else {
                Deferred.doneUnsafe(
                  deferred,
                  Exit.fail(wireErrorToWorkerError("rpc", frame.error)),
                );
              }
            }
          });
        }

        child.on("error", (err) => {
          failPendingAndClose(worker, `Cursor SDK worker process error: ${err.message}`);
        });

        child.on("exit", (code, signal) => {
          const tail = worker.stderrTail.slice(-5).join(" | ").trim();
          const reason = signal
            ? `Cursor SDK worker exited with signal ${signal}${tail ? ` (${tail})` : ""}.`
            : `Cursor SDK worker exited with code ${code ?? "unknown"}${tail ? ` (${tail})` : ""}.`;
          failPendingAndClose(worker, reason);
        });

        yield* leaseLock.withPermit(
          Effect.gen(function* () {
            worker.usedForWork = workLeases > 0 || activeLeases === 0;
            activeWorker = worker;
            if (activeLeases === 0 && idleTtlMs > 0) {
              const nowMs = yield* Clock.currentTimeMillis;
              worker.idleDeadlineMs = nowMs + idleTtlMs;
              yield* scheduleIdleStopLocked(worker, idleTtlMs);
            }
          }),
        );
        return worker;
      }),
    );

  const request: CursorSdkWorkerClientShape["request"] = (method, params, requestOptions) =>
    Effect.scoped(
      makeLease(requestOptions?.keepWarm !== false).pipe(
        Effect.andThen(
          Effect.gen(function* () {
            const worker = yield* ensureWorker;
            // Only the wait can be interrupted: once sent, a request is always answered or ended.
            return yield* Effect.uninterruptibleMask((restore) =>
              Effect.gen(function* () {
                const id = `req_${++requestCounter}`;
                const deferred = yield* Deferred.make<unknown, CursorSdkWorkerError>();
                worker.pending.set(id, deferred);

                const writeResult = yield* Effect.try({
                  try: () => writeFrame(worker, { id, method, params }),
                  catch: (cause) =>
                    new CursorSdkWorkerError({
                      method,
                      message: cause instanceof Error ? cause.message : String(cause),
                      code: "write_failed",
                      isRetryable: true,
                      cause,
                    }),
                }).pipe(Effect.result);

                if (writeResult._tag === "Failure") {
                  worker.pending.delete(id);
                  return yield* writeResult.failure;
                }

                requestOptions?.onRequestId?.(id);

                // Nobody waits for the answer any more. A generation would keep
                // running, and spending, in the shared worker, so it is ended there.
                const abandon = () => {
                  if (!worker.pending.delete(id) || method !== "textgen.run") return;
                  try {
                    writeFrame(worker, {
                      id: `${id}_cancel`,
                      method: "textgen.cancel",
                      params: { requestId: id },
                    });
                  } catch {
                    // The worker is gone, and the generation with it.
                  }
                };
                const timeout = requestOptions?.timeout ?? DEFAULT_REQUEST_TIMEOUT;
                const response = yield* restore(
                  Deferred.await(deferred).pipe(Effect.timeoutOption(timeout)),
                ).pipe(
                  Effect.onInterrupt(() => Effect.sync(abandon)),
                  Effect.flatMap(
                    Option.match({
                      onNone: () => {
                        abandon();
                        return Effect.fail(
                          new CursorSdkWorkerError({
                            method,
                            message: `Cursor SDK request '${method}' timed out.`,
                            code: "timeout",
                            isRetryable: true,
                          }),
                        );
                      },
                      onSome: Effect.succeed,
                    }),
                  ),
                  Effect.mapError((error) =>
                    error.method === "rpc" ? new CursorSdkWorkerError({ ...error, method }) : error,
                  ),
                );

                return response as CursorSdkRequestMap[typeof method]["result"];
              }),
            );
          }),
        ),
      ),
    );

  const lease = makeLease(true);

  const withProbe: CursorSdkWorkerClientShape["withProbe"] = (use) =>
    Effect.scoped(makeLease(false).pipe(Effect.andThen(use)));

  const restart: Effect.Effect<void> = bootLock.withPermit(
    Effect.gen(function* () {
      const target = yield* leaseLock.withPermit(
        Effect.gen(function* () {
          yield* cancelIdleStop;
          const current = activeWorker;
          activeWorker = null;
          return current;
        }),
      );
      if (target) {
        // The next worker knows none of this one's sessions, so end them before a message
        // reaches it.
        abandonWorker(
          target,
          "Grok Build restarted to load another version, so this turn ended early. Try again.",
          true,
        );
        yield* stopWorker(target);
      }
    }),
  );

  return {
    request,
    lease,
    withProbe,
    isRunning: Effect.sync(() => activeWorker !== null && !activeWorker.closed),
    pid: Effect.sync(() =>
      activeWorker !== null && !activeWorker.closed ? activeWorker.child.pid : undefined,
    ),
    restart,
    get events() {
      return Stream.fromPubSub(eventsPubSub);
    },
    get subscribeEvents() {
      return PubSub.subscribe(eventsPubSub);
    },
  };
});
