// @effect-diagnostics nodeBuiltinImport:off
/**
 * Off-thread SQLite reads.
 *
 * The driver is synchronous (`NodeSqliteClient.ts`), so a statement that waits
 * for the drive holds the Node event loop until it returns: one cold read of a
 * long chat froze the whole server for seconds. This module runs chosen reads
 * on a second, read-only connection owned by a `worker_threads` worker and
 * hands callers an ordinary `SqlClient` over it. The main thread only posts
 * the statement and takes the rows back.
 *
 * That client sees committed data only, never the writes of a transaction
 * still open on the main connection, so it is for reads that stand alone. If
 * the worker may not be opened, cannot start or is lost, every statement fails
 * and `isUsable` is false; callers then read on the main connection. A lost
 * worker is not started again.
 *
 * @module readWorker
 */
import { Worker, type WorkerOptions } from "node:worker_threads";

import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { identity } from "effect/Function";
import * as Queue from "effect/Queue";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import type * as Reactivity from "effect/reactivity/Reactivity";
import * as Client from "effect/sql/SqlClient";
import type { Connection } from "effect/sql/SqlConnection";
import { ConnectionError, SqlError, classifySqliteError } from "effect/sql/SqlError";
import * as Statement from "effect/sql/Statement";

import { supportsSafeConcurrentWalCheckpoint } from "./walCheckpointer.ts";

const ATTR_DB_SYSTEM_NAME = "db.system.name";
/** Tells the worker's statements from the main connection's in a trace. */
const ATTR_DB_CONNECTION = "db.connection";

/** How long the worker has to say it started. It opens no database until its first statement. */
const WORKER_READY_TIMEOUT_MS = 5_000;
const WORKER_CLOSE_TIMEOUT_MS = 5_000;
/** Allow slow disk reads but bound the wait for a worker that stays alive without replying. */
const WORKER_STATEMENT_TIMEOUT_MS = 60_000;
/** How long a statement waits for a lock, as on the main connection. */
const WORKER_BUSY_TIMEOUT_MS = 5_000;
/** Prepared statements the worker keeps. The reads sent here are a small fixed set of queries. */
const WORKER_STATEMENT_CACHE_SIZE = 256;

export interface SqliteReadWorkerShape {
  /** Runs each statement on the worker's connection, one at a time. */
  readonly sql: Client.SqlClient;
  /** False once the worker could not start or was lost: read on the main connection instead. */
  readonly isUsable: Effect.Effect<boolean>;
}

export class SqliteReadWorker extends Context.Service<SqliteReadWorker, SqliteReadWorkerShape>()(
  "threadlines/persistence/SqliteReadWorker",
) {}

export interface MakeReadWorkerOptions {
  readonly dbPath: string;
  /** SQLite's version as the main connection reports it. Too old for a second connection: no worker is opened. */
  readonly sqliteVersion: string;
  /** Page cache of the worker's connection, in KiB. Omitted: SQLite's default. */
  readonly cacheSizeKib?: number;
  readonly spanAttributes?: Record<string, unknown>;
  /** Test hooks. */
  readonly workerScriptOverride?: string;
  readonly createWorkerOverride?: (script: string, options: WorkerOptions) => Worker;
  readonly readyTimeoutMsOverride?: number;
  readonly statementTimeoutMsOverride?: number;
}

// The server is bundled and has no file of its own for a worker, so the
// worker's code travels as text.
const READ_WORKER_SCRIPT = `
"use strict";
const { parentPort, workerData } = require("node:worker_threads");
const { DatabaseSync } = require("node:sqlite");

if (!parentPort || !workerData || typeof workerData.dbPath !== "string") {
  process.exit(1);
}

const cacheSizeKib =
  typeof workerData.cacheSizeKib === "number" &&
  Number.isSafeInteger(workerData.cacheSizeKib) &&
  workerData.cacheSizeKib > 0
    ? workerData.cacheSizeKib
    : 0;

// Opened by the first statement, so a slow drive delays that read and not the start.
let db;
const open = () => {
  const opened = new DatabaseSync(workerData.dbPath, { readOnly: true });
  try {
    // No memory map: on Windows a mapped view keeps the main connection from
    // shrinking the file (withMmapSuspended in walCheckpointer.ts).
    opened.exec(
      "PRAGMA busy_timeout = ${WORKER_BUSY_TIMEOUT_MS};" +
        "PRAGMA temp_store = MEMORY;" +
        "PRAGMA mmap_size = 0;" +
        (cacheSizeKib > 0 ? "PRAGMA cache_size = -" + String(cacheSizeKib) + ";" : ""),
    );
  } catch (error) {
    try {
      opened.close();
    } catch {}
    throw error;
  }
  db = opened;
};

// SQL text to its prepared statement, least recently used first.
const statements = new Map();
const prepare = (sql) => {
  const statement = db.prepare(sql);
  return { statement, hasRows: statement.columns().length > 0, readBigInts: false };
};
const prepared = (sql) => {
  const cached = statements.get(sql);
  if (cached !== undefined) {
    statements.delete(sql);
    statements.set(sql, cached);
    return cached;
  }
  const entry = prepare(sql);
  if (statements.size >= ${WORKER_STATEMENT_CACHE_SIZE}) {
    statements.delete(statements.keys().next().value);
  }
  statements.set(sql, entry);
  return entry;
};

// An Error's own properties do not survive the copy to the main thread.
const describe = (error) =>
  error instanceof Error
    ? { message: error.message, code: error.code, errcode: error.errcode, errstr: error.errstr }
    : { message: String(error) };

const run = (message) => {
  if (db === undefined) {
    try {
      open();
    } catch (error) {
      return { ok: false, stage: "open", error: describe(error) };
    }
  }
  let entry;
  try {
    entry = message.cache ? prepared(message.sql) : prepare(message.sql);
  } catch (error) {
    return { ok: false, stage: "prepare", error: describe(error) };
  }
  try {
    if (entry.readBigInts !== message.bigints) {
      entry.statement.setReadBigInts(message.bigints);
      entry.readBigInts = message.bigints;
    }
    if (!entry.hasRows) {
      const result = entry.statement.run(...message.params);
      return { ok: true, rows: message.mode === "raw" ? result : [] };
    }
    if (message.mode !== "values") {
      return { ok: true, rows: entry.statement.all(...message.params) };
    }
    entry.statement.setReturnArrays(true);
    try {
      return { ok: true, rows: entry.statement.all(...message.params) };
    } finally {
      entry.statement.setReturnArrays(false);
    }
  } catch (error) {
    return { ok: false, stage: "execute", error: describe(error) };
  }
};

parentPort.on("message", (message) => {
  if (!message || typeof message !== "object") {
    return;
  }
  if (message.type === "run") {
    const reply = run(message);
    const inTransaction = db !== undefined && db.isTransaction;
    try {
      parentPort.postMessage({ type: "result", id: message.id, inTransaction, ...reply });
    } catch (error) {
      // The rows could not be copied. The statement still gets its answer.
      parentPort.postMessage({
        type: "result",
        id: message.id,
        inTransaction,
        ok: false,
        stage: "execute",
        error: describe(error),
      });
    }
    return;
  }
  if (message.type === "close") {
    try {
      if (db !== undefined) db.close();
    } finally {
      parentPort.postMessage({ type: "closed" });
      process.exit(0);
    }
  }
});

parentPort.postMessage({ type: "ready" });
`;

/** How the rows of a statement come back: as objects, as arrays, or as the driver's own result. */
type ReadMode = "rows" | "values" | "raw";

interface ResultMessage {
  readonly type: "result";
  readonly id: number;
  readonly ok: boolean;
  readonly inTransaction?: boolean;
  readonly rows?: unknown;
  /** Where a failed statement stopped. `open`: the worker has no connection. */
  readonly stage?: "open" | "prepare" | "execute";
  readonly error?: {
    readonly message?: string;
    readonly code?: unknown;
    readonly errcode?: unknown;
    readonly errstr?: unknown;
  };
}

type WorkerMessage = { readonly type: "ready" } | ResultMessage | { readonly type: "closed" };

/** The driver's error, rebuilt from what the worker could send of it. */
function statementError(reply: ResultMessage): SqlError {
  const cause = Object.assign(
    new Error(reply.error?.message ?? "SQLite read worker statement failed"),
    { code: reply.error?.code, errcode: reply.error?.errcode, errstr: reply.error?.errstr },
  );
  return new SqlError({
    reason: classifySqliteError(
      cause,
      reply.stage === "prepare"
        ? { message: "Failed to prepare statement", operation: "prepare" }
        : { message: "Failed to execute statement", operation: "execute" },
    ),
  });
}

export const makeReadWorker = (
  input: MakeReadWorkerOptions,
): Effect.Effect<SqliteReadWorkerShape, never, Scope.Scope | Reactivity.Reactivity> =>
  Effect.gen(function* () {
    const workerScript = input.workerScriptOverride ?? READ_WORKER_SCRIPT;
    const createWorker =
      input.createWorkerOverride ??
      ((script: string, options: WorkerOptions) => new Worker(script, options));

    // The checkpoint worker's rule for a second connection to the file. It
    // may be stricter than a connection that only reads needs: SQLite's
    // WAL-reset bug took two connections writing or checkpointing at once.
    const enabled =
      process.versions.bun === undefined &&
      supportsSafeConcurrentWalCheckpoint(input.sqliteVersion);

    type WorkerState = "idle" | "starting" | "ready" | "closing" | "closed" | "failed";
    let workerState: WorkerState = enabled ? "idle" : "failed";
    const currentWorkerState = (): WorkerState => workerState;
    /** Why statements fail, once they do. */
    let lostBecause = enabled ? "" : "SQLite read worker is off for this database";
    let worker: Worker | null = null;
    let workerExitPromise: Promise<void> | null = null;
    let startPromise: Promise<boolean> | null = null;
    // Closing must also release the first borrower if startup never responds.
    let cancelStartup: (() => void) | undefined;
    let nextRequestId = 1;
    // Whether the worker's connection is inside a transaction, as of its last answer.
    let inTransaction = false;

    /** Statements waiting for their answer. Null: the worker is gone. */
    const pendingStatements = new Map<number, (reply: ResultMessage | null) => void>();
    const workerFailedQueue = yield* Queue.sliding<string>(1);

    const settlePendingStatements = () => {
      for (const settle of pendingStatements.values()) {
        settle(null);
      }
      pendingStatements.clear();
    };

    const workerLost = () =>
      new SqlError({
        reason: new ConnectionError({
          message: "SQLite read worker is not available",
          operation: "connect",
          cause: lostBecause,
        }),
      });

    const notifyWorkerFailure = (reason: string) => {
      if (workerState === "closing" || workerState === "closed" || workerState === "failed") {
        return;
      }
      workerState = "failed";
      lostBecause = reason;
      worker = null;
      inTransaction = false;
      settlePendingStatements();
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
          cancelStartup = undefined;
          if (readyTimer !== undefined) {
            clearTimeout(readyTimer);
          }
          resolve(ok);
        };
        cancelStartup = () => finish(false);

        let spawned: Worker;
        try {
          spawned = createWorker(workerScript, {
            eval: true,
            workerData: {
              dbPath: input.dbPath,
              cacheSizeKib: input.cacheSizeKib ?? 0,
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
          // A statement on this thread can outlast the whole wait, and Node
          // then runs this timer before it takes in a "ready" sent long ago.
          // One more turn of the loop lets that message arrive first.
          setImmediate(() => {
            if (workerState !== "starting") return;
            notifyWorkerFailure("SQLite read worker timed out starting");
            void spawned.terminate().catch(() => undefined);
            finish(false);
          });
        }, input.readyTimeoutMsOverride ?? WORKER_READY_TIMEOUT_MS);
        readyTimer.unref();

        spawned.on("message", (raw: unknown) => {
          if (!raw || typeof raw !== "object") return;
          const msg = raw as WorkerMessage;
          if (msg.type === "ready") {
            if (workerState === "closing" || workerState === "closed") {
              try {
                // oxlint-disable-next-line unicorn/require-post-message-target-origin -- a worker has no origin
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
          if (msg.type === "result" && worker === spawned) {
            if (!msg.ok && msg.stage === "open") {
              // Without a connection nothing sent to this worker can succeed.
              notifyWorkerFailure(
                msg.error?.message ?? "SQLite read worker could not open the database",
              );
              void spawned.terminate().catch(() => undefined);
              return;
            }
            inTransaction = msg.inTransaction === true;
            const settle = pendingStatements.get(msg.id);
            if (settle) {
              pendingStatements.delete(msg.id);
              settle(msg);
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
            notifyWorkerFailure(`SQLite read worker exited unexpectedly (code ${code})`);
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

    const closeWorker = Effect.promise(async () => {
      workerState = "closing";
      lostBecause = "SQLite read worker is closed";
      cancelStartup?.();
      inTransaction = false;
      settlePendingStatements();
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
        // A native read can delay termination. Stop waiting at the close deadline.
        const closeTimer = setTimeout(() => {
          void activeWorker.terminate().catch(() => undefined);
          finish();
        }, WORKER_CLOSE_TIMEOUT_MS);
        closeTimer.unref();

        try {
          // oxlint-disable-next-line unicorn/require-post-message-target-origin -- a worker has no origin
          activeWorker.postMessage({ type: "close" });
        } catch {
          void activeWorker.terminate().then(finish, finish);
        }
      });
    });

    /** Posts one statement and waits for its answer. An interrupted wait drops the answer. */
    const send = (statement: {
      readonly sql: string;
      readonly params: ReadonlyArray<unknown>;
      readonly mode: ReadMode;
      readonly cache: boolean;
    }): Effect.Effect<any, SqlError> =>
      Effect.withFiber((fiber) =>
        Effect.callback<any, SqlError>((resume) => {
          // Effect treats failed rollback as a defect. A lost read-only connection
          // cannot be reused and has nothing left to roll back. Keep real SQLite
          // failures and the original read error intact so callers can retry.
          const onLoss = () =>
            !statement.cache && statement.sql === "ROLLBACK"
              ? Effect.succeed([])
              : Effect.fail(workerLost());
          const activeWorker = worker;
          if (workerState !== "ready" || activeWorker === null) {
            resume(onLoss());
            return;
          }
          const requestId = nextRequestId++;
          const deadline = setTimeout(() => {
            // A delayed main loop may already have the reply waiting in its message queue.
            setImmediate(() => {
              if (worker !== activeWorker || !pendingStatements.has(requestId)) return;
              notifyWorkerFailure("SQLite read worker timed out answering a statement");
              void activeWorker.terminate().catch(() => undefined);
            });
          }, input.statementTimeoutMsOverride ?? WORKER_STATEMENT_TIMEOUT_MS);
          deadline.unref();
          pendingStatements.set(requestId, (reply) => {
            clearTimeout(deadline);
            if (reply === null) {
              resume(onLoss());
            } else if (reply.ok) {
              resume(Effect.succeed(reply.rows));
            } else {
              resume(Effect.fail(statementError(reply)));
            }
          });
          const request = {
            type: "run",
            id: requestId,
            ...statement,
            bigints: Boolean(Context.get(fiber.context, Client.SafeIntegers)),
          };
          try {
            // oxlint-disable-next-line unicorn/require-post-message-target-origin -- a worker has no origin
            activeWorker.postMessage(request);
          } catch (cause) {
            // A parameter that cannot be copied to the worker.
            clearTimeout(deadline);
            pendingStatements.delete(requestId);
            resume(
              Effect.fail(
                new SqlError({
                  reason: classifySqliteError(cause, {
                    message: "Failed to execute statement",
                    operation: "execute",
                  }),
                }),
              ),
            );
            return;
          }
          return Effect.sync(() => {
            // Interrupting the caller cannot cancel SQLite's native read.
            // Drop its callback but keep the deadline until the worker answers.
            if (pendingStatements.has(requestId)) {
              pendingStatements.set(requestId, () => clearTimeout(deadline));
            }
          });
        }),
      );

    interface ReadConnection extends Connection {
      readonly isTransaction: () => boolean;
    }

    const connection = identity<ReadConnection>({
      isTransaction: () => inTransaction,
      execute(sql, params, rowTransform) {
        const rows = send({ sql, params, mode: "rows", cache: true });
        return rowTransform ? Effect.map(rows, rowTransform) : rows;
      },
      executeRaw(sql, params) {
        return send({ sql, params, mode: "raw", cache: true });
      },
      executeValues(sql, params) {
        return send({ sql, params, mode: "values", cache: true });
      },
      executeValuesUnprepared(sql, params) {
        return send({ sql, params: params ?? [], mode: "values", cache: false });
      },
      executeUnprepared(sql, params, rowTransform) {
        const rows = send({ sql, params: params ?? [], mode: "rows", cache: false });
        return rowTransform ? Effect.map(rows, rowTransform) : rows;
      },
      executeStream(_sql, _params) {
        return Stream.die("executeStream not implemented");
      },
    });

    // The first statement starts the worker, so short-lived runs never pay for one.
    const startedConnection = Effect.suspend((): Effect.Effect<ReadConnection, SqlError> =>
      currentWorkerState() === "ready"
        ? Effect.succeed(connection)
        : Effect.flatMap(
            Effect.promise(() => spawnWorker()),
            (started) => (started ? Effect.succeed(connection) : Effect.fail(workerLost())),
          ),
    );

    const semaphore = yield* Semaphore.make(1);
    const { acquirer, borrower, isTransaction, onCommitFailure, transactionAcquirer } =
      Client.makeSqliteAcquirers({
        connection: startedConnection,
        semaphore,
        isTransaction: (conn) => conn.isTransaction(),
      });

    const sql = yield* Client.make({
      driver: "sqlite-node",
      acquirer,
      borrower,
      compiler: Statement.makeCompilerSqlite(),
      transactionAcquirer,
      onCommitFailure,
      isTransaction,
      prepareTransactionControls: true,
      releaseSavepoint: (name) => `RELEASE SAVEPOINT ${name}`,
      spanAttributes: [
        ...(input.spanAttributes ? Object.entries(input.spanAttributes) : []),
        [ATTR_DB_SYSTEM_NAME, "sqlite"],
        [ATTR_DB_CONNECTION, "read-worker"],
      ],
    });

    // Said once: from then on every read here is answered by the main connection.
    yield* Effect.forkScoped(
      Effect.gen(function* () {
        const reason = yield* Queue.take(workerFailedQueue);
        yield* Effect.logWarning(
          "SQLite read worker was lost; its reads go back to the main connection",
          { reason, dbPath: input.dbPath },
        );
      }),
    );
    yield* Effect.addFinalizer(() => closeWorker);

    return {
      sql,
      isUsable: Effect.sync(() => {
        const state = currentWorkerState();
        return state === "idle" || state === "starting" || state === "ready";
      }),
    } satisfies SqliteReadWorkerShape;
  });
