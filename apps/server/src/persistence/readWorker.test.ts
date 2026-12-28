// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFs from "node:fs/promises";
import * as NodeOs from "node:os";
import * as NodePath from "node:path";
import { Worker, type WorkerOptions } from "node:worker_threads";

import { assert, describe, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import * as Reactivity from "effect/reactivity/Reactivity";
import * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";

import * as NodeSqliteClient from "./NodeSqliteClient.ts";
import { makeReadWorker, type MakeReadWorkerOptions } from "./readWorker.ts";

/** A WAL database file with an `items` table and the main connection to it, both gone when the test ends. */
const makeDatabase = Effect.gen(function* () {
  const dir = yield* Effect.acquireRelease(
    Effect.promise(() =>
      NodeFs.mkdtemp(NodePath.join(NodeOs.tmpdir(), "threadlines-read-worker-")),
    ),
    (path) => Effect.promise(() => NodeFs.rm(path, { recursive: true, force: true })),
  );
  const dbPath = NodePath.join(dir, "state.sqlite");
  const main = yield* Layer.buildWithScope(
    NodeSqliteClient.layer({ filename: dbPath }),
    yield* Effect.scope,
  ).pipe(Effect.map((context) => Context.get(context, SqlClient.SqlClient)));
  yield* main`PRAGMA journal_mode = WAL`;
  yield* main`CREATE TABLE items (id INTEGER PRIMARY KEY, body TEXT, size INTEGER, data BLOB)`;
  return { dbPath, main };
});

/** A read worker on the database at `dbPath`, closed when the test ends. */
const startReader = (
  options: Partial<MakeReadWorkerOptions> & Pick<MakeReadWorkerOptions, "dbPath">,
) =>
  // The first version a worker is opened on, whatever SQLite this host has.
  makeReadWorker({ sqliteVersion: "3.51.3", ...options }).pipe(Effect.provide(Reactivity.layer));

/** Starts real workers and keeps each one with its exit code, for tests that count them or watch one end. */
const recordingWorkers = () => {
  const started: Array<Worker> = [];
  const exitCodes: Array<number> = [];
  const create = (script: string, options: WorkerOptions) => {
    const worker = new Worker(script, options);
    started.push(worker);
    worker.once("exit", (code) => exitCodes.push(code));
    return worker;
  };
  return { started, exitCodes, create };
};

/** Starts a real worker and holds this thread, as a long statement would, until its "ready" is sent and `holdMs` have passed. */
const startedWhileThisThreadIsHeld =
  (holdMs: number) => (script: string, options: WorkerOptions) => {
    // Cell 0: set by the worker once its "ready" is sent. Cell 1: never set, for a plain wait.
    const cells = new Int32Array(new SharedArrayBuffer(8));
    const worker = new Worker(
      `${script}\nAtomics.store(workerData.cells, 0, 1);\nAtomics.notify(workerData.cells, 0);`,
      { ...options, workerData: { ...options.workerData, cells } },
    );
    // In a microtask the caller has set its start timer, and no timer or message gets in before the hold.
    queueMicrotask(() => {
      Atomics.wait(cells, 0, 0, 10_000);
      Atomics.wait(cells, 1, 0, holdMs);
    });
    return worker;
  };

/** The parts of a failed statement's error that callers and logs read, with the driver's own codes. */
const describeFailure = (error: SqlError) => {
  const cause = error.reason.cause as Partial<Record<"code" | "errcode" | "errstr", unknown>>;
  return {
    reason: error.reason._tag,
    message: error.message,
    operation: error.reason.operation,
    cause: String(cause),
    code: cause.code,
    errcode: cause.errcode,
    errstr: cause.errstr,
  };
};

/** Keeps SQLite busy for a few hundred milliseconds without reading a table. */
const SLOW_STATEMENT = `
  WITH RECURSIVE counter(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM counter WHERE x < 3000000)
  SELECT count(*) AS n FROM counter
`;

/** A worker that starts, then ends without answering its first statement. */
const DIES_AT_FIRST_STATEMENT = `
  const { parentPort } = require("node:worker_threads");
  parentPort.on("message", (message) => {
    process.exit(message.type === "run" ? 42 : 0);
  });
  parentPort.postMessage({ type: "ready" });
`;

/** A worker that runs and never says it started. */
const NEVER_READY = `setInterval(() => {}, 1_000);`;

/** A worker that acknowledges startup but never answers a statement. */
const NEVER_ANSWERS = `
  const { parentPort } = require("node:worker_threads");
  parentPort.on("message", () => {});
  parentPort.postMessage({ type: "ready" });
`;

// Each case: a way the worker is lost before it answers, given the path of a real database.
const lostWorkers: ReadonlyArray<{
  readonly name: string;
  readonly options: (dbPath: string) => Parameters<typeof startReader>[0];
}> = [
  {
    name: "its thread cannot be started",
    options: (dbPath) => ({
      dbPath,
      createWorkerOverride: () => {
        throw new Error("no threads left");
      },
    }),
  },
  {
    name: "its worker does not say it started in time",
    options: (dbPath) => ({
      dbPath,
      workerScriptOverride: NEVER_READY,
      readyTimeoutMsOverride: 20,
    }),
  },
  {
    name: "its worker ends mid-read",
    options: (dbPath) => ({ dbPath, workerScriptOverride: DIES_AT_FIRST_STATEMENT }),
  },
  {
    name: "its worker stops answering after startup",
    options: (dbPath) => ({
      dbPath,
      workerScriptOverride: NEVER_ANSWERS,
      statementTimeoutMsOverride: 30,
    }),
  },
  {
    name: "the database cannot be opened",
    options: (dbPath) => ({ dbPath: `${dbPath}.missing` }),
  },
];

describe("read worker", () => {
  it.live("returns integer, text, blob and null values as the driver reads them", () =>
    Effect.gen(function* () {
      const { dbPath, main } = yield* makeDatabase;
      yield* main`
        INSERT INTO items (body, size, data) VALUES ('first', 12, x'010203'), (NULL, NULL, NULL)
      `;
      const reader = yield* startReader({ dbPath });

      const rows = yield* reader.sql`SELECT id, body, size, data FROM items ORDER BY id`;

      assert.deepStrictEqual(rows, [
        { id: 1, body: "first", size: 12, data: Uint8Array.of(1, 2, 3) },
        { id: 2, body: null, size: null, data: null },
      ]);
    }),
  );

  it.live("binds text, number and blob parameters", () =>
    Effect.gen(function* () {
      const { dbPath } = yield* makeDatabase;
      const reader = yield* startReader({ dbPath });

      const rows = yield* reader.sql`
        SELECT ${"a"} AS text, ${7} AS number, ${Uint8Array.of(1, 2)} AS blob
      `;

      assert.deepStrictEqual(rows, [{ text: "a", number: 7, blob: Uint8Array.of(1, 2) }]);
    }),
  );

  it.live("returns each row as an array for a values query", () =>
    Effect.gen(function* () {
      const { dbPath, main } = yield* makeDatabase;
      yield* main`INSERT INTO items (body) VALUES ('first'), ('second')`;
      const reader = yield* startReader({ dbPath });

      const rows = yield* reader.sql`SELECT id, body FROM items ORDER BY id`.values;

      assert.deepStrictEqual(rows, [
        [1, "first"],
        [2, "second"],
      ]);
    }),
  );

  it.live("returns objects again from a statement last read as arrays", () =>
    Effect.gen(function* () {
      const { dbPath, main } = yield* makeDatabase;
      yield* main`INSERT INTO items (body) VALUES ('first')`;
      const reader = yield* startReader({ dbPath });
      const read = reader.sql`SELECT id, body FROM items`;
      yield* read.values;

      const rows = yield* read;

      assert.deepStrictEqual(rows, [{ id: 1, body: "first" }]);
    }),
  );

  it.live("gives each caller of one cached statement its own choice of exact integers", () =>
    Effect.gen(function* () {
      const { dbPath, main } = yield* makeDatabase;
      yield* main`INSERT INTO items (size) VALUES (${Number.MAX_SAFE_INTEGER})`;
      const reader = yield* startReader({ dbPath });
      const read = reader.sql`SELECT size FROM items`;

      const sizes = yield* Effect.forEach([false, true, false], (exact) =>
        read.pipe(Effect.provideService(SqlClient.SafeIntegers, exact)),
      );

      assert.deepStrictEqual(sizes, [
        [{ size: Number.MAX_SAFE_INTEGER }],
        [{ size: BigInt(Number.MAX_SAFE_INTEGER) }],
        [{ size: Number.MAX_SAFE_INTEGER }],
      ]);
    }),
  );

  it.live("answers a raw statement that returns no rows with the driver's own result", () =>
    Effect.gen(function* () {
      const { dbPath } = yield* makeDatabase;
      const reader = yield* startReader({ dbPath });

      const result = yield* reader.sql`PRAGMA temp_store = MEMORY`.raw;

      assert.deepStrictEqual(result, { changes: 0, lastInsertRowid: 0 });
    }),
  );

  it.live("opens its connection with the settings a second reader needs", () =>
    Effect.gen(function* () {
      const { dbPath } = yield* makeDatabase;
      const reader = yield* startReader({ dbPath, cacheSizeKib: 4_096 });
      // One row per setting: its pragma, the column its value comes back in, and the value.
      const settings = [
        { pragma: "cache_size", column: "cache_size", want: -4_096 },
        { pragma: "mmap_size", column: "mmap_size", want: 0 },
        { pragma: "busy_timeout", column: "timeout", want: 5_000 },
      ];

      for (const setting of settings) {
        const [row] = yield* reader.sql.unsafe<Record<string, number>>(`PRAGMA ${setting.pragma}`);
        assert.strictEqual(row?.[setting.column], setting.want, setting.pragma);
      }
    }),
  );

  it.live("reports a statement SQLite rejects as the main connection does", () =>
    Effect.gen(function* () {
      const { dbPath, main } = yield* makeDatabase;
      const reader = yield* startReader({ dbPath });
      const onMain = yield* main`SELECT * FROM missing`.pipe(Effect.flip);

      const onWorker = yield* reader.sql`SELECT * FROM missing`.pipe(Effect.flip);

      assert.deepStrictEqual(describeFailure(onWorker), describeFailure(onMain));
    }),
  );

  it.live("refuses a write", () =>
    Effect.gen(function* () {
      const { dbPath } = yield* makeDatabase;
      const reader = yield* startReader({ dbPath });

      const error = yield* reader.sql`INSERT INTO items (body) VALUES ('from the worker')`.pipe(
        Effect.flip,
      );

      assert.deepStrictEqual(describeFailure(error), {
        reason: "UnknownError",
        message: "Failed to execute statement",
        operation: "execute",
        cause: "Error: attempt to write a readonly database",
        code: "ERR_SQLITE_ERROR",
        errcode: 8,
        errstr: "attempt to write a readonly database",
      });
    }),
  );

  it.live("answers the next read after one that failed", () =>
    Effect.gen(function* () {
      const { dbPath } = yield* makeDatabase;
      const reader = yield* startReader({ dbPath });
      yield* reader.sql`SELECT * FROM missing`.pipe(Effect.ignore);

      const rows = yield* reader.sql`SELECT 1 AS one`;

      assert.deepStrictEqual(rows, [{ one: 1 }]);
    }),
  );

  it.live("sees a write the main connection committed after its last read", () =>
    Effect.gen(function* () {
      const { dbPath, main } = yield* makeDatabase;
      const reader = yield* startReader({ dbPath });
      yield* reader.sql`SELECT body FROM items`;
      yield* main`INSERT INTO items (body) VALUES ('committed')`;

      const rows = yield* reader.sql`SELECT body FROM items`;

      assert.deepStrictEqual(rows, [{ body: "committed" }]);
    }),
  );

  it.live("does not see a write of a transaction still open on the main connection", () =>
    Effect.gen(function* () {
      const { dbPath, main } = yield* makeDatabase;
      const reader = yield* startReader({ dbPath });

      const rows = yield* main.withTransaction(
        Effect.gen(function* () {
          yield* main`INSERT INTO items (body) VALUES ('not committed yet')`;
          return yield* reader.sql`SELECT body FROM items`;
        }),
      );

      assert.deepStrictEqual(rows, []);
    }),
  );

  it.live("reads one snapshot for a whole transaction", () =>
    Effect.gen(function* () {
      const { dbPath, main } = yield* makeDatabase;
      const reader = yield* startReader({ dbPath });
      const countItems = reader.sql`SELECT count(*) AS n FROM items`;

      const counts = yield* reader.sql.withTransaction(
        Effect.gen(function* () {
          const before = yield* countItems;
          yield* main`INSERT INTO items (body) VALUES ('written meanwhile')`;
          return [before, yield* countItems];
        }),
      );

      assert.deepStrictEqual(counts, [[{ n: 0 }], [{ n: 0 }]]);
    }),
  );

  it.live("starts a new transaction after one that failed", () =>
    Effect.gen(function* () {
      const { dbPath } = yield* makeDatabase;
      const reader = yield* startReader({ dbPath });
      yield* reader.sql.withTransaction(reader.sql`SELECT * FROM missing`).pipe(Effect.ignore);

      const rows = yield* reader.sql.withTransaction(reader.sql`SELECT 1 AS one`);

      assert.deepStrictEqual(rows, [{ one: 1 }]);
    }),
  );

  it.live("starts a new transaction after one that was interrupted mid-read", () =>
    Effect.gen(function* () {
      const { dbPath } = yield* makeDatabase;
      const reader = yield* startReader({ dbPath });
      yield* reader.sql`SELECT 1`;
      const interrupted = yield* reader.sql
        .withTransaction(reader.sql.unsafe(SLOW_STATEMENT))
        .pipe(Effect.forkChild);
      // Long enough for the slow statement to be with the worker.
      yield* Effect.sleep("20 millis");
      yield* Fiber.interrupt(interrupted);

      const rows = yield* reader.sql.withTransaction(reader.sql`SELECT 1 AS one`);

      assert.deepStrictEqual(rows, [{ one: 1 }]);
    }),
  );

  it.live("retires a silent worker even when the caller cancels its only read", () =>
    Effect.gen(function* () {
      const { dbPath } = yield* makeDatabase;
      const posted = Promise.withResolvers<void>();
      const exited = Promise.withResolvers<void>();
      const reader = yield* startReader({
        dbPath,
        workerScriptOverride: NEVER_ANSWERS,
        statementTimeoutMsOverride: 100,
        createWorkerOverride: (script, options) => {
          const worker = new Worker(script, options);
          const post = worker.postMessage.bind(worker);
          worker.postMessage = (message) => {
            post(message);
            posted.resolve();
          };
          worker.once("exit", () => exited.resolve());
          return worker;
        },
      });
      const read = yield* reader.sql`SELECT 1`.pipe(Effect.forkChild);
      yield* Effect.promise(() => posted.promise);
      yield* Fiber.interrupt(read);

      yield* Effect.promise(() => exited.promise).pipe(Effect.timeout("3 seconds"));
      assert.equal(yield* reader.isUsable, false);
    }),
  );

  it.live("drops the answer to an interrupted read and gives the next read its own", () =>
    Effect.gen(function* () {
      const { dbPath } = yield* makeDatabase;
      const reader = yield* startReader({ dbPath });
      yield* reader.sql`SELECT 1`;
      const interrupted = yield* reader.sql.unsafe(SLOW_STATEMENT).pipe(Effect.forkChild);
      // Long enough for the slow statement to be with the worker.
      yield* Effect.sleep("20 millis");
      yield* Fiber.interrupt(interrupted);

      const rows = yield* reader.sql`SELECT 'next' AS body`;

      assert.deepStrictEqual(rows, [{ body: "next" }]);
    }),
  );

  it.live("leaves this thread free to run timers while a statement runs", () =>
    Effect.gen(function* () {
      const { dbPath } = yield* makeDatabase;
      const reader = yield* startReader({ dbPath });
      yield* reader.sql`SELECT 1`;
      let ticks = 0;
      yield* Effect.acquireRelease(
        Effect.sync(() =>
          setInterval(() => {
            ticks += 1;
          }, 1),
        ),
        (timer) => Effect.sync(() => clearInterval(timer)),
      );

      yield* reader.sql.unsafe(SLOW_STATEMENT);

      // A statement run on this thread lets no timer fire until it returns.
      assert.isAbove(ticks, 0);
    }),
  );

  it.live("answers reads that arrive together from one worker, each with its own rows", () =>
    Effect.gen(function* () {
      const { dbPath } = yield* makeDatabase;
      const workers = recordingWorkers();
      const reader = yield* startReader({ dbPath, createWorkerOverride: workers.create });

      const rows = yield* Effect.forEach([1, 2, 3], (id) => reader.sql`SELECT ${id} AS id`, {
        concurrency: "unbounded",
      });

      assert.deepStrictEqual(
        { rows, workers: workers.started.length },
        { rows: [[{ id: 1 }], [{ id: 2 }], [{ id: 3 }]], workers: 1 },
      );
    }),
  );

  it.live("starts no worker before the first read", () =>
    Effect.gen(function* () {
      const { dbPath } = yield* makeDatabase;
      const workers = recordingWorkers();

      const reader = yield* startReader({ dbPath, createWorkerOverride: workers.create });

      assert.deepStrictEqual(
        { workers: workers.started.length, usable: yield* reader.isUsable },
        { workers: 0, usable: true },
      );
    }),
  );

  it.live(
    "fails a read without starting a worker where SQLite is too old for a second connection",
    () =>
      Effect.gen(function* () {
        const { dbPath } = yield* makeDatabase;
        const workers = recordingWorkers();
        const reader = yield* startReader({
          dbPath,
          sqliteVersion: "3.51.2",
          createWorkerOverride: workers.create,
        });

        const error = yield* reader.sql`SELECT 1`.pipe(Effect.flip);

        assert.deepStrictEqual(
          {
            reason: error.reason._tag,
            workers: workers.started.length,
            usable: yield* reader.isUsable,
          },
          { reason: "ConnectionError", workers: 0, usable: false },
        );
      }),
  );

  it.live.each(lostWorkers)("fails the read and stops being usable when $name", (lost) =>
    Effect.gen(function* () {
      const { dbPath } = yield* makeDatabase;
      const reader = yield* startReader(lost.options(dbPath));

      const error = yield* reader.sql`SELECT 1`.pipe(Effect.flip);

      assert.deepStrictEqual(
        { reason: error.reason._tag, usable: yield* reader.isUsable },
        { reason: "ConnectionError", usable: false },
      );
    }),
  );

  it.live("fails a transaction with a connection error when its worker ends inside it", () =>
    Effect.gen(function* () {
      const { dbPath } = yield* makeDatabase;
      const workers = recordingWorkers();
      const reader = yield* startReader({ dbPath, createWorkerOverride: workers.create });
      const read = reader.sql`SELECT 1`;

      const error = yield* reader.sql
        .withTransaction(
          Effect.gen(function* () {
            yield* read;
            yield* Effect.promise(async () => {
              await workers.started[0]?.terminate();
            });
            return yield* read;
          }),
        )
        .pipe(Effect.flip);

      // A rollback sent to the lost worker would end this read with a defect, which no caller catches.
      assert.deepStrictEqual(
        { reason: error.reason._tag, usable: yield* reader.isUsable },
        { reason: "ConnectionError", usable: false },
      );
    }),
  );

  it.live(
    "keeps a worker that started in time while this thread was held past the start limit",
    () =>
      Effect.gen(function* () {
        const { dbPath } = yield* makeDatabase;
        const reader = yield* startReader({
          dbPath,
          readyTimeoutMsOverride: 50,
          createWorkerOverride: startedWhileThisThreadIsHeld(100),
        });

        const rows = yield* reader.sql`SELECT 1 AS one`;

        assert.deepStrictEqual(
          { rows, usable: yield* reader.isUsable },
          { rows: [{ one: 1 }], usable: true },
        );
      }),
  );

  it.live("settles a posted read when closing before its answer", () =>
    Effect.gen(function* () {
      const { dbPath } = yield* makeDatabase;
      const posted = Promise.withResolvers<void>();
      const scope = yield* Effect.acquireRelease(Scope.make(), (open) =>
        Scope.close(open, Exit.void),
      );
      const reader = yield* startReader({
        dbPath,
        workerScriptOverride: `
          const { parentPort } = require("node:worker_threads");
          parentPort.on("message", ({ type }) => {
            if (type === "close") parentPort.close();
            else parentPort.postMessage({ type: "posted" });
          });
          parentPort.postMessage({ type: "ready" });
        `,
        createWorkerOverride: (script, options) => {
          const worker = new Worker(script, options);
          worker.on("message", (msg) => {
            if (msg.type === "posted") posted.resolve();
          });
          return worker;
        },
      }).pipe(Scope.provide(scope));
      const read = yield* reader.sql`SELECT 1`.pipe(Effect.flip, Effect.forkChild);
      yield* Effect.promise(() => posted.promise);

      yield* Scope.close(scope, Exit.void);

      assert.equal((yield* Fiber.join(read)).reason._tag, "ConnectionError");
      assert.equal(yield* reader.isUsable, false);
    }),
  );

  it.live("closing during startup releases the first read before the worker exits", () =>
    Effect.gen(function* () {
      const { dbPath } = yield* makeDatabase;
      const workers = recordingWorkers();
      const starting = Promise.withResolvers<Worker>();
      const scope = yield* Effect.acquireRelease(Scope.make(), (open) =>
        Scope.close(open, Exit.void),
      );
      const reader = yield* startReader({
        dbPath,
        workerScriptOverride: NEVER_READY,
        createWorkerOverride: (script, options) => {
          const worker = workers.create(script, options);
          starting.resolve(worker);
          return worker;
        },
      }).pipe(Scope.provide(scope));
      const first = yield* reader.sql`SELECT 1`.pipe(Effect.flip, Effect.forkChild);
      const worker = yield* Effect.promise(() => starting.promise);

      const closing = yield* Scope.close(scope, Exit.void).pipe(Effect.forkChild);

      const error = yield* Fiber.join(first);
      assert.equal(error.reason._tag, "ConnectionError");
      assert.deepStrictEqual(workers.exitCodes, []);
      yield* Effect.promise(() => worker.terminate());
      yield* Fiber.join(closing);
    }),
  );

  it.live("ends its worker cleanly when its scope closes", () =>
    Effect.gen(function* () {
      const { dbPath } = yield* makeDatabase;
      const workers = recordingWorkers();
      const scope = yield* Effect.acquireRelease(Scope.make(), (open) =>
        Scope.close(open, Exit.void),
      );
      const reader = yield* startReader({ dbPath, createWorkerOverride: workers.create }).pipe(
        Scope.provide(scope),
      );
      yield* reader.sql`SELECT 1`;

      yield* Scope.close(scope, Exit.void);

      // Zero: the worker took the close message and left by itself. One that had to be stopped ends with 1.
      assert.deepStrictEqual(workers.exitCodes, [0]);
    }),
  );
});
