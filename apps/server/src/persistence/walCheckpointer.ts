// @effect-diagnostics nodeBuiltinImport:off
/**
 * Background SQLite WAL checkpointer.
 *
 * On Windows, SQLite's default synchronous `wal_autocheckpoint` flushes up to
 * ~8 MiB into a multi-GB `state.sqlite` inside `COMMIT` on the Node event loop,
 * causing multi-second `server froze` stalls during continuous multi-agent
 * streaming (when an idle-only checkpointer never gets a quiet window).
 *
 * When running on Node with SQLite >= 3.51.3 (which fixes SQLite's WAL-reset
 * corruption bug under concurrent checkpoints), this module runs
 * `PRAGMA wal_checkpoint(PASSIVE)` on a dedicated `worker_threads` connection
 * and sets `PRAGMA wal_autocheckpoint = 0` on the main connection. If the
 * worker is unavailable, fails to start, or exits unexpectedly, the main
 * connection keeps or immediately restores `PRAGMA wal_autocheckpoint = 2000`.
 *
 * @module walCheckpointer
 */
import { Worker, type WorkerOptions } from "node:worker_threads";

import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import type * as FileSystem from "effect/FileSystem";
import * as Queue from "effect/Queue";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import type * as SqlClient from "effect/sql/SqlClient";

/** Fallback synchronous autocheckpoint threshold (~8 MiB at 4 KiB pages). */
export const DEFAULT_WAL_AUTOCHECKPOINT_PAGES = 2000;
/** Default WAL size ceiling (32 MiB) used by both main and worker connections. */
export const DEFAULT_JOURNAL_SIZE_LIMIT_BYTES = 33_554_432;

/** Idle window after writes stop before draining the WAL. */
const DEFAULT_QUIET_MS = 10_000;
/** Maximum wait from the first uncheckpointed write during continuous streaming. */
const DEFAULT_MAX_ACTIVE_INTERVAL_MS = 15_000;
/** Minimum interval between active or burst checkpoints. */
const DEFAULT_MIN_CHECKPOINT_INTERVAL_MS = 5_000;
/** Skip idle/active checkpoints while the WAL file is smaller than 1 MiB. */
const DEFAULT_MIN_IDLE_WAL_BYTES = 1024 * 1024;
/** Trigger an early burst checkpoint once this many write statements accumulate. */
const DEFAULT_BURST_WRITE_THRESHOLD = 500;
/** Short delay after first write before spawning the worker so brief CLI/test runs skip it. */
const DEFAULT_WORKER_START_DELAY_MS = 100;
/** Spawn the worker immediately if this many writes land inside the startup debounce. */
const DEFAULT_WORKER_START_BURST_THRESHOLD = 200;
/** Bounded retries when PASSIVE returns incomplete before parking until the next write. */
const DEFAULT_MAX_INCOMPLETE_RETRIES = 3;
/** Short delay between retries of an incomplete explicit/post-vacuum PASSIVE checkpoint. */
const DEFAULT_MMAP_CHECKPOINT_RETRY_DELAY_MS = 25;

const WORKER_READY_TIMEOUT_MS = 5_000;
const WORKER_CLOSE_TIMEOUT_MS = 5_000;

/**
 * SQLite fixed the WAL-reset corruption bug under concurrent checkpoints in
 * 3.51.3 (bundled in Node >= 22.22.3 / >= 24.x). Older builds (such as Node
 * 22.22.2's SQLite 3.51.2) must stay single-connection.
 */
export function supportsSafeConcurrentWalCheckpoint(sqliteVersion: string): boolean {
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(sqliteVersion.trim());
  if (!match) {
    return false;
  }
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  if (!Number.isFinite(major) || !Number.isFinite(minor) || !Number.isFinite(patch)) {
    return false;
  }
  if (major !== 3) {
    return major > 3;
  }
  if (minor !== 51) {
    return minor > 51;
  }
  return patch >= 3;
}

export interface WalCheckpointResult {
  readonly busy: number;
  readonly log: number;
  readonly checkpointed: number;
}

/**
 * A PASSIVE checkpoint is incomplete when blocked (`busy !== 0`), when frame
 * counts could not be read (`< 0`), or when a concurrent reader held an older
 * snapshot so `checkpointed < log` even with `busy === 0`.
 */
export function isIncompleteWalCheckpoint(result: WalCheckpointResult): boolean {
  return (
    result.busy !== 0 ||
    result.log < 0 ||
    result.checkpointed < 0 ||
    result.checkpointed < result.log
  );
}

export interface SqliteWalCheckpointerShape {
  /** Run a non-blocking PASSIVE checkpoint (off-thread when the worker is active). */
  readonly checkpointNow: Effect.Effect<WalCheckpointResult | null>;
  /**
   * Unmap the main connection (`PRAGMA mmap_size = 0`) across `body` and a
   * trailing PASSIVE checkpoint, then restore `mmap_size`. On Windows,
   * `winTruncate` ignores `ERROR_USER_MAPPED_FILE` if any connection still holds
   * a file mapping when `PRAGMA incremental_vacuum` tries to shrink the DB.
   */
  readonly withMmapSuspended: <A, E, R>(
    body: Effect.Effect<A, E, R>,
    options?: {
      readonly onCheckpoint?: (result: WalCheckpointResult | null, durationMillis: number) => void;
    },
  ) => Effect.Effect<A, E, R>;
  /** Whether the off-thread WAL checkpoint worker is currently active. */
  readonly isWorkerActive: Effect.Effect<boolean>;
}

export class SqliteWalCheckpointer extends Context.Service<
  SqliteWalCheckpointer,
  SqliteWalCheckpointerShape
>()("threadlines/persistence/SqliteWalCheckpointer") {}

export interface WalCheckpointerHandle {
  readonly notifyWrite: () => void;
  readonly start: (
    sql: SqlClient.SqlClient,
  ) => Effect.Effect<SqliteWalCheckpointerShape, never, Scope.Scope>;
}

export interface MakeWalCheckpointerOptions {
  readonly fs: FileSystem.FileSystem;
  readonly dbPath: string;
  readonly defaultMmapBytes: number;
  readonly journalSizeLimitBytes?: number;
  readonly enableWorker?: boolean;
  readonly quietMs?: number;
  readonly maxActiveIntervalMs?: number;
  readonly minCheckpointIntervalMs?: number;
  readonly minIdleWalBytes?: number;
  readonly burstWriteThreshold?: number;
  readonly workerStartDelayMs?: number;
  readonly workerStartBurstThreshold?: number;
  readonly maxIncompleteRetries?: number;
  readonly mmapCheckpointRetryDelayMs?: number;
  /** Test hooks. */
  readonly sqliteVersionOverride?: string;
  readonly workerScriptOverride?: string;
  readonly createWorkerOverride?: (script: string, options: WorkerOptions) => Worker;
}

const WAL_CHECKPOINT_WORKER_SCRIPT = `
"use strict";
const { parentPort, workerData } = require("node:worker_threads");
const { DatabaseSync } = require("node:sqlite");

if (!parentPort || !workerData || typeof workerData.dbPath !== "string") {
  process.exit(1);
}

const journalSizeLimitBytes =
  typeof workerData.journalSizeLimitBytes === "number" &&
  Number.isSafeInteger(workerData.journalSizeLimitBytes) &&
  workerData.journalSizeLimitBytes > 0
    ? workerData.journalSizeLimitBytes
    : ${DEFAULT_JOURNAL_SIZE_LIMIT_BYTES};

let db;
let checkpointStmt;
try {
  db = new DatabaseSync(workerData.dbPath);
  db.exec(
    "PRAGMA busy_timeout = 0;" +
      "PRAGMA synchronous = NORMAL;" +
      "PRAGMA wal_autocheckpoint = 0;" +
      "PRAGMA mmap_size = 0;" +
      "PRAGMA journal_size_limit = " +
      String(journalSizeLimitBytes) +
      ";",
  );
  checkpointStmt = db.prepare("PRAGMA wal_checkpoint(PASSIVE)");
  parentPort.postMessage({ type: "ready" });
} catch (error) {
  try {
    if (db) db.close();
  } catch {}
  parentPort.postMessage({
    type: "init-error",
    error: error instanceof Error ? error.message : String(error),
  });
  process.exit(1);
}

let closed = false;
parentPort.on("message", (message) => {
  if (!message || typeof message !== "object") {
    return;
  }
  if (message.type === "checkpoint") {
    if (closed) {
      parentPort.postMessage({
        type: "result",
        id: message.id,
        ok: false,
        error: "worker closed",
      });
      return;
    }
    try {
      const row = checkpointStmt.get();
      parentPort.postMessage({
        type: "result",
        id: message.id,
        ok: true,
        busy: Number(row && typeof row.busy === "number" ? row.busy : 0),
        log: Number(row && typeof row.log === "number" ? row.log : -1),
        checkpointed: Number(row && typeof row.checkpointed === "number" ? row.checkpointed : -1),
      });
    } catch (error) {
      parentPort.postMessage({
        type: "result",
        id: message.id,
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    return;
  }
  if (message.type === "close") {
    if (closed) return;
    closed = true;
    try {
      db.close();
    } finally {
      parentPort.postMessage({ type: "closed" });
      process.exit(0);
    }
  }
});
`;

type WorkerMessage =
  | { readonly type: "ready" }
  | { readonly type: "init-error"; readonly error?: string }
  | {
      readonly type: "result";
      readonly id: number;
      readonly ok: boolean;
      readonly busy?: number;
      readonly log?: number;
      readonly checkpointed?: number;
      readonly error?: string;
    }
  | { readonly type: "closed" };

function parseCheckpointRow(
  rows: ReadonlyArray<{
    readonly busy?: number;
    readonly log?: number;
    readonly checkpointed?: number;
  }>,
): WalCheckpointResult {
  const row = rows[0];
  return {
    busy: typeof row?.busy === "number" ? row.busy : 0,
    log: typeof row?.log === "number" ? row.log : -1,
    checkpointed: typeof row?.checkpointed === "number" ? row.checkpointed : -1,
  };
}

export const makeWalCheckpointer = (input: MakeWalCheckpointerOptions) =>
  Effect.gen(function* () {
    const quietMs = input.quietMs ?? DEFAULT_QUIET_MS;
    const maxActiveIntervalMs = input.maxActiveIntervalMs ?? DEFAULT_MAX_ACTIVE_INTERVAL_MS;
    const minCheckpointIntervalMs =
      input.minCheckpointIntervalMs ?? DEFAULT_MIN_CHECKPOINT_INTERVAL_MS;
    const minIdleWalBytes = input.minIdleWalBytes ?? DEFAULT_MIN_IDLE_WAL_BYTES;
    const burstWriteThreshold = input.burstWriteThreshold ?? DEFAULT_BURST_WRITE_THRESHOLD;
    const workerStartDelayMs = input.workerStartDelayMs ?? DEFAULT_WORKER_START_DELAY_MS;
    const workerStartBurstThreshold =
      input.workerStartBurstThreshold ?? DEFAULT_WORKER_START_BURST_THRESHOLD;
    const maxIncompleteRetries = input.maxIncompleteRetries ?? DEFAULT_MAX_INCOMPLETE_RETRIES;
    const mmapCheckpointRetryDelayMs =
      input.mmapCheckpointRetryDelayMs ?? DEFAULT_MMAP_CHECKPOINT_RETRY_DELAY_MS;
    const journalSizeLimitBytes = input.journalSizeLimitBytes ?? DEFAULT_JOURNAL_SIZE_LIMIT_BYTES;
    const enableWorker = input.enableWorker ?? process.versions.bun === undefined;
    const workerScript = input.workerScriptOverride ?? WAL_CHECKPOINT_WORKER_SCRIPT;
    const createWorker =
      input.createWorkerOverride ??
      ((script: string, options: WorkerOptions) => new Worker(script, options));
    const walPath = `${input.dbPath}-wal`;

    const wakeSignal = yield* Queue.sliding<number>(1);
    const burstSignal = yield* Queue.sliding<number>(1);
    const startBurstSignal = yield* Queue.sliding<number>(1);
    const checkpointSemaphore = yield* Semaphore.make(1);
    const mmapSemaphore = yield* Semaphore.make(1);
    const startSemaphore = yield* Semaphore.make(1);

    let active = false;
    let writeGeneration = 0;
    let writesAtLastCheckpoint = 0;
    let burstSignaled = false;
    let startBurstSignaled = false;

    const notifyWrite = () => {
      if (!active) return;
      writeGeneration += 1;
      Queue.offerUnsafe(wakeSignal, writeGeneration);
      if (!startBurstSignaled && writeGeneration >= workerStartBurstThreshold) {
        startBurstSignaled = true;
        Queue.offerUnsafe(startBurstSignal, writeGeneration);
      }
      if (!burstSignaled && writeGeneration - writesAtLastCheckpoint >= burstWriteThreshold) {
        burstSignaled = true;
        Queue.offerUnsafe(burstSignal, writeGeneration);
      }
    };

    const start = (sql: SqlClient.SqlClient) =>
      Effect.gen(function* () {
        active = true;

        const sqliteVersion =
          input.sqliteVersionOverride ??
          (yield* sql<{ readonly version: string }>`SELECT sqlite_version() AS "version"`.pipe(
            Effect.map((rows) => rows[0]?.version ?? ""),
            Effect.orElseSucceed(() => ""),
          ));
        const workerAllowed = enableWorker && supportsSafeConcurrentWalCheckpoint(sqliteVersion);

        type WorkerState = "idle" | "starting" | "ready" | "closing" | "closed" | "failed";
        let workerState: WorkerState = workerAllowed ? "idle" : "failed";
        const currentWorkerState = (): WorkerState => workerState;
        let worker: Worker | null = null;
        let workerExitPromise: Promise<void> | null = null;
        let startPromise: Promise<boolean> | null = null;
        let nextRequestId = 1;
        let mmapSuspended = false;
        let lastMappedBytes = 0;

        const pendingCheckpoints = new Map<number, (result: WalCheckpointResult | null) => void>();
        const workerFailedQueue = yield* Queue.sliding<string>(1);

        const settlePendingCheckpoints = (value: WalCheckpointResult | null) => {
          for (const resolve of pendingCheckpoints.values()) {
            resolve(value);
          }
          pendingCheckpoints.clear();
        };

        const readDbFileBytes = input.fs.stat(input.dbPath).pipe(
          Effect.map((stat) => Number(stat.size)),
          Effect.orElseSucceed(() => 0),
        );

        if (input.defaultMmapBytes > 0) {
          const initialDbBytes = yield* readDbFileBytes;
          lastMappedBytes = Math.min(initialDbBytes, input.defaultMmapBytes);
        }

        const restoreMainAutocheckpoint = sql
          .unsafe(`PRAGMA wal_autocheckpoint = ${DEFAULT_WAL_AUTOCHECKPOINT_PAGES};`)
          .pipe(Effect.ignore);

        const refreshMmapIfGrown = Effect.gen(function* () {
          if (input.defaultMmapBytes <= 0 || mmapSuspended) {
            return;
          }
          yield* mmapSemaphore.withPermits(1)(
            Effect.gen(function* () {
              if (mmapSuspended) return;
              const dbBytes = yield* readDbFileBytes;
              const targetMappedBytes = Math.min(dbBytes, input.defaultMmapBytes);
              if (targetMappedBytes <= lastMappedBytes) {
                return;
              }
              yield* sql
                .unsafe(`PRAGMA mmap_size = ${input.defaultMmapBytes};`)
                .pipe(Effect.ignore);
              lastMappedBytes = targetMappedBytes;
            }),
          );
        });

        const notifyWorkerFailure = (reason: string) => {
          if (workerState === "closing" || workerState === "closed" || workerState === "failed") {
            return;
          }
          workerState = "failed";
          worker = null;
          settlePendingCheckpoints(null);
          Queue.offerUnsafe(workerFailedQueue, reason);
        };

        const spawnWorker = (): Promise<boolean> => {
          if (workerState === "ready") {
            return Promise.resolve(true);
          }
          if (workerState === "closing" || workerState === "closed" || workerState === "failed") {
            return Promise.resolve(false);
          }
          if (startPromise !== null) {
            return startPromise;
          }
          workerState = "starting";
          startPromise = new Promise<boolean>((resolve) => {
            let settled = false;
            let readyTimer: ReturnType<typeof setTimeout> | undefined;
            const finish = (ok: boolean) => {
              if (settled) return;
              settled = true;
              if (readyTimer !== undefined) {
                clearTimeout(readyTimer);
              }
              resolve(ok);
            };

            let spawned: Worker;
            try {
              spawned = createWorker(workerScript, {
                eval: true,
                workerData: {
                  dbPath: input.dbPath,
                  journalSizeLimitBytes,
                },
              });
            } catch (error) {
              notifyWorkerFailure(error instanceof Error ? error.message : String(error));
              finish(false);
              return;
            }

            worker = spawned;
            let resolveWorkerExit: (() => void) | undefined;
            workerExitPromise = new Promise<void>((resolveExit) => {
              resolveWorkerExit = resolveExit;
            });
            readyTimer = setTimeout(() => {
              if (workerState === "starting") {
                notifyWorkerFailure("WAL checkpoint worker timed out starting");
                void spawned.terminate().catch(() => undefined);
                finish(false);
              }
            }, WORKER_READY_TIMEOUT_MS);
            readyTimer.unref();

            spawned.on("message", (raw: unknown) => {
              if (!raw || typeof raw !== "object") return;
              const msg = raw as WorkerMessage;
              if (msg.type === "ready") {
                if (workerState === "closing" || workerState === "closed") {
                  try {
                    spawned.postMessage({ type: "close" });
                  } catch {
                    void spawned.terminate().catch(() => undefined);
                  }
                  finish(false);
                  return;
                }
                if (workerState === "starting") {
                  workerState = "ready";
                  finish(true);
                }
                return;
              }
              if (msg.type === "init-error") {
                notifyWorkerFailure(msg.error ?? "WAL checkpoint worker init failed");
                finish(false);
                return;
              }
              if (msg.type === "result") {
                if (!msg.ok) {
                  // PASSIVE returns busy=1 on lock contention rather than throwing;
                  // a worker exception means the worker connection is unhealthy, so
                  // fail over immediately and restore main-connection autocheckpointing.
                  notifyWorkerFailure(msg.error ?? "WAL checkpoint failed in worker");
                  void spawned.terminate().catch(() => undefined);
                  return;
                }
                const pending = pendingCheckpoints.get(msg.id);
                if (pending) {
                  pendingCheckpoints.delete(msg.id);
                  pending({
                    busy: msg.busy ?? 0,
                    log: msg.log ?? -1,
                    checkpointed: msg.checkpointed ?? -1,
                  });
                }
              }
            });

            spawned.on("error", (error) => {
              notifyWorkerFailure(error instanceof Error ? error.message : String(error));
              finish(false);
            });

            spawned.on("exit", (code) => {
              if (worker === spawned) {
                worker = null;
              }
              if (workerState !== "closing" && workerState !== "closed") {
                notifyWorkerFailure(`WAL checkpoint worker exited unexpectedly (code ${code})`);
              }
              resolveWorkerExit?.();
              finish(false);
            });

            // Must happen after registering the first `message` listener, which
            // otherwise re-refs the worker's MessagePort on Node.
            spawned.unref();
          });
          return startPromise;
        };

        const ensureWorkerReady = startSemaphore.withPermits(1)(
          Effect.gen(function* () {
            const stateBefore = currentWorkerState();
            if (
              !active ||
              !workerAllowed ||
              stateBefore === "failed" ||
              stateBefore === "closing" ||
              stateBefore === "closed"
            ) {
              return false;
            }
            if (stateBefore === "ready") {
              return true;
            }
            const ok = yield* Effect.promise(() => spawnWorker());
            if (!ok || !active || currentWorkerState() !== "ready") {
              return false;
            }
            // Disable synchronous main-thread autocheckpointing only after the
            // worker is open and ready; re-check afterward in case it exited
            // while the PRAGMA was running.
            const disabled = yield* sql.unsafe("PRAGMA wal_autocheckpoint = 0;").pipe(
              Effect.as(true),
              Effect.orElseSucceed(() => false),
            );
            if (!disabled || !active || currentWorkerState() !== "ready") {
              yield* restoreMainAutocheckpoint;
              return false;
            }
            return true;
          }),
        );

        const runWorkerCheckpointOnce = Effect.gen(function* () {
          const currentWorker = worker;
          if (workerState !== "ready" || currentWorker === null) {
            return null;
          }
          const requestId = nextRequestId++;
          return yield* Effect.callback<WalCheckpointResult | null>((resume) => {
            const onResult = (result: WalCheckpointResult | null) => {
              resume(Effect.succeed(result));
            };
            pendingCheckpoints.set(requestId, onResult);
            try {
              currentWorker.postMessage({ type: "checkpoint", id: requestId });
            } catch {
              pendingCheckpoints.delete(requestId);
              resume(Effect.succeed(null));
            }
            return Effect.sync(() => {
              pendingCheckpoints.delete(requestId);
            });
          });
        });

        const runMainFallbackCheckpoint = sql
          .unsafe<{
            readonly busy?: number;
            readonly log?: number;
            readonly checkpointed?: number;
          }>("PRAGMA wal_checkpoint(PASSIVE);")
          .pipe(
            Effect.map(parseCheckpointRow),
            Effect.orElseSucceed(() => null),
          );

        const runCheckpointSerialized = (options: {
          readonly allowFallbackToMain: boolean;
          readonly refreshMmap: boolean;
        }): Effect.Effect<WalCheckpointResult | null> =>
          checkpointSemaphore.withPermits(1)(
            Effect.gen(function* () {
              let result: WalCheckpointResult | null = null;
              if (workerState === "ready") {
                result = yield* runWorkerCheckpointOnce;
              }
              if (result === null && options.allowFallbackToMain) {
                result = yield* runMainFallbackCheckpoint;
              }
              if (options.refreshMmap && result !== null && result.checkpointed > 0) {
                yield* refreshMmapIfGrown;
              }
              return result;
            }),
          );

        const runCheckpointWithIncompleteRetries = (options: {
          readonly allowFallbackToMain: boolean;
          readonly refreshMmap: boolean;
        }): Effect.Effect<WalCheckpointResult | null> =>
          Effect.gen(function* () {
            const maxAttempts = Math.max(1, maxIncompleteRetries);
            let lastResult: WalCheckpointResult | null = null;
            for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
              lastResult = yield* runCheckpointSerialized(options);
              if (lastResult === null || !isIncompleteWalCheckpoint(lastResult)) {
                return lastResult;
              }
              if (attempt + 1 < maxAttempts) {
                if (mmapCheckpointRetryDelayMs > 0) {
                  yield* Effect.sleep(Duration.millis(mmapCheckpointRetryDelayMs));
                } else {
                  yield* Effect.yieldNow;
                }
              }
            }
            return lastResult;
          });

        const closeWorker = Effect.promise(async () => {
          workerState = "closing";
          settlePendingCheckpoints(null);
          const activeWorker = worker;
          const pendingExit = workerExitPromise;
          if (activeWorker === null) {
            if (pendingExit !== null) {
              await Promise.race([
                pendingExit,
                new Promise<void>((resolve) => {
                  const timer = setTimeout(resolve, WORKER_CLOSE_TIMEOUT_MS);
                  timer.unref();
                }),
              ]);
            }
            workerExitPromise = null;
            workerState = "closed";
            return;
          }
          await new Promise<void>((resolve) => {
            let done = false;
            const finish = () => {
              if (done) return;
              done = true;
              clearTimeout(closeTimer);
              worker = null;
              workerExitPromise = null;
              workerState = "closed";
              resolve();
            };

            if (pendingExit !== null) {
              void pendingExit.then(finish);
            } else {
              activeWorker.once("exit", finish);
            }
            const closeTimer = setTimeout(() => {
              void activeWorker.terminate().finally(finish);
            }, WORKER_CLOSE_TIMEOUT_MS);
            closeTimer.unref();

            try {
              activeWorker.postMessage({ type: "close" });
            } catch {
              void activeWorker.terminate().finally(finish);
            }
          });
        });

        // Watch for unexpected worker failure and immediately restore main-connection
        // autocheckpointing so the WAL can never grow unbounded.
        const failureWatcherFiber = yield* Effect.forkScoped(
          Effect.gen(function* () {
            const reason = yield* Queue.take(workerFailedQueue);
            if (!active) return;
            yield* restoreMainAutocheckpoint;
            yield* Effect.logWarning(
              "SQLite off-thread WAL checkpointer failed; restored main-connection wal_autocheckpoint",
              { reason, dbPath: input.dbPath },
            );
          }),
        );

        let lastCheckpointAtMs = Number.NEGATIVE_INFINITY;
        let lastHandledGeneration = 0;

        const loop = Effect.gen(function* () {
          if (!active) return;
          // Park with zero timers until an actual write occurs.
          if (writeGeneration <= lastHandledGeneration) {
            yield* Queue.take(wakeSignal);
          }
          if (!active) return;
          yield* Queue.clear(wakeSignal);

          // Lazily start the off-thread worker after the first post-migration
          // write (with a brief debounce so short-lived CLI/test DB writes skip
          // worker startup overhead unless a burst lands immediately).
          if (workerAllowed && workerState === "idle") {
            if (workerStartDelayMs > 0 && writeGeneration < workerStartBurstThreshold) {
              yield* Effect.raceFirst(
                Effect.sleep(Duration.millis(workerStartDelayMs)),
                Queue.take(startBurstSignal).pipe(Effect.asVoid),
              );
            }
            yield* ensureWorkerReady;
          }

          let dirtySinceMs = yield* Clock.currentTimeMillis;
          let incompleteRetries = 0;

          for (;;) {
            const observedGeneration = writeGeneration;
            const nowMs = yield* Clock.currentTimeMillis;
            const cooldownRemainingMs = Math.max(
              0,
              lastCheckpointAtMs + minCheckpointIntervalMs - nowMs,
            );

            if (workerState === "ready") {
              if (cooldownRemainingMs > 0) {
                yield* Effect.sleep(Duration.millis(cooldownRemainingMs));
              }
              const nowAfterCooldown = yield* Clock.currentTimeMillis;
              const burstDue = writeGeneration - writesAtLastCheckpoint >= burstWriteThreshold;
              const remainingMaxWaitMs = Math.max(
                0,
                dirtySinceMs + maxActiveIntervalMs - nowAfterCooldown,
              );
              const remainingQuietMs = Math.max(0, quietMs - (nowAfterCooldown - nowMs));
              const extraWaitMs = burstDue ? 0 : Math.min(remainingQuietMs, remainingMaxWaitMs);

              if (extraWaitMs > 0) {
                yield* Effect.raceFirst(
                  Effect.sleep(Duration.millis(extraWaitMs)),
                  Queue.take(burstSignal).pipe(Effect.asVoid),
                );
              }
              yield* Queue.clear(wakeSignal);
              yield* Queue.clear(burstSignal);

              const nowAfterWait = yield* Clock.currentTimeMillis;
              const isQuiet = writeGeneration === observedGeneration;
              const maxAgeReached = nowAfterWait - dirtySinceMs >= maxActiveIntervalMs;
              const isBurst = writeGeneration - writesAtLastCheckpoint >= burstWriteThreshold;

              if (!isQuiet && !maxAgeReached && !isBurst) {
                continue;
              }

              const walStat = yield* input.fs.stat(walPath).pipe(Effect.option);
              const walBytes = walStat._tag === "Some" ? Number(walStat.value.size) : 0;
              if (walBytes < minIdleWalBytes && !isBurst && incompleteRetries === 0) {
                if (isQuiet) {
                  lastHandledGeneration = observedGeneration;
                  break;
                }
                dirtySinceMs = nowAfterWait;
                writesAtLastCheckpoint = writeGeneration;
                burstSignaled = false;
                continue;
              }

              if (!active) return;
              const generationBeforeCheckpoint = writeGeneration;
              const result = yield* runCheckpointSerialized({
                allowFallbackToMain: false,
                refreshMmap: true,
              });
              lastCheckpointAtMs = yield* Clock.currentTimeMillis;
              writesAtLastCheckpoint = generationBeforeCheckpoint;
              burstSignaled = false;

              if (result === null) {
                if (currentWorkerState() === "failed" && active) {
                  dirtySinceMs = lastCheckpointAtMs;
                  incompleteRetries = 0;
                  continue;
                }
                lastHandledGeneration = generationBeforeCheckpoint;
                break;
              }
              if (writeGeneration !== generationBeforeCheckpoint) {
                dirtySinceMs = lastCheckpointAtMs;
                incompleteRetries = 0;
                continue;
              }
              if (isIncompleteWalCheckpoint(result) && incompleteRetries < maxIncompleteRetries) {
                incompleteRetries += 1;
                dirtySinceMs = lastCheckpointAtMs;
                continue;
              }
              lastHandledGeneration = generationBeforeCheckpoint;
              break;
            }

            // Fallback mode (SQLite < 3.51.3, Bun, or failed worker): run
            // passive checkpoints only during quiet gaps so we do not add extra
            // synchronous main-thread flushes mid-burst.
            yield* Effect.sleep(Duration.millis(Math.max(quietMs, cooldownRemainingMs)));
            yield* Queue.clear(wakeSignal);
            if (writeGeneration !== observedGeneration) {
              continue;
            }
            const walStat = yield* input.fs.stat(walPath).pipe(Effect.option);
            if (walStat._tag === "None" || Number(walStat.value.size) < minIdleWalBytes) {
              lastHandledGeneration = observedGeneration;
              break;
            }
            if (writeGeneration !== observedGeneration) {
              continue;
            }
            if (!active) return;
            yield* runCheckpointSerialized({
              allowFallbackToMain: true,
              refreshMmap: true,
            });
            lastCheckpointAtMs = yield* Clock.currentTimeMillis;
            writesAtLastCheckpoint = observedGeneration;
            burstSignaled = false;
            lastHandledGeneration = observedGeneration;
            break;
          }
        });

        const loopFiber = yield* Effect.forkScoped(Effect.forever(loop));

        yield* Effect.addFinalizer(() =>
          Effect.gen(function* () {
            active = false;
            yield* closeWorker;
            yield* Fiber.interrupt(loopFiber).pipe(Effect.ignore);
            yield* Fiber.interrupt(failureWatcherFiber).pipe(Effect.ignore);
          }),
        );

        const checkpointNow: SqliteWalCheckpointerShape["checkpointNow"] = Effect.gen(function* () {
          if (workerAllowed && (workerState === "idle" || workerState === "starting")) {
            yield* ensureWorkerReady;
          }
          const result = yield* runCheckpointWithIncompleteRetries({
            allowFallbackToMain: true,
            refreshMmap: true,
          });
          lastCheckpointAtMs = yield* Clock.currentTimeMillis;
          writesAtLastCheckpoint = writeGeneration;
          burstSignaled = false;
          return result;
        });

        const withMmapSuspended: SqliteWalCheckpointerShape["withMmapSuspended"] = (
          body,
          options,
        ) =>
          mmapSemaphore.withPermits(1)(
            Effect.gen(function* () {
              mmapSuspended = true;
              if (input.defaultMmapBytes > 0) {
                yield* sql.unsafe("PRAGMA mmap_size = 0;").pipe(Effect.ignore);
              }
              const value = yield* body;
              const checkpointStartedAtMs = yield* Clock.currentTimeMillis;
              if (workerAllowed && (workerState === "idle" || workerState === "starting")) {
                yield* ensureWorkerReady;
              }
              const checkpointResult = yield* runCheckpointWithIncompleteRetries({
                allowFallbackToMain: true,
                refreshMmap: false,
              });
              const checkpointEndedAtMs = yield* Clock.currentTimeMillis;
              options?.onCheckpoint?.(
                checkpointResult,
                Math.max(0, checkpointEndedAtMs - checkpointStartedAtMs),
              );
              lastCheckpointAtMs = checkpointEndedAtMs;
              writesAtLastCheckpoint = writeGeneration;
              burstSignaled = false;
              return value;
            }).pipe(
              Effect.ensuring(
                Effect.gen(function* () {
                  if (input.defaultMmapBytes > 0) {
                    yield* sql
                      .unsafe(`PRAGMA mmap_size = ${input.defaultMmapBytes};`)
                      .pipe(Effect.ignore);
                    const dbBytes = yield* readDbFileBytes;
                    lastMappedBytes = Math.min(dbBytes, input.defaultMmapBytes);
                  }
                  mmapSuspended = false;
                }),
              ),
            ),
          );

        const isWorkerActive: SqliteWalCheckpointerShape["isWorkerActive"] = Effect.sync(
          () => workerState === "ready",
        );

        return {
          checkpointNow,
          withMmapSuspended,
          isWorkerActive,
        } satisfies SqliteWalCheckpointerShape;
      });

    return { notifyWrite, start } satisfies WalCheckpointerHandle;
  });
