// @effect-diagnostics nodeBuiltinImport:off
/**
 * Which connection a chat read runs on when it may run off the server's
 * thread: the read worker's while that can answer, the main one otherwise.
 */
import * as NodeFs from "node:fs/promises";
import * as NodeOs from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { ThreadId, TurnId } from "@threadlines/contracts";
import { MAX_THREAD_MESSAGES } from "@threadlines/shared/threadLimits";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Reactivity from "effect/reactivity/Reactivity";
import type * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";

import {
  makeSqlitePersistenceLive,
  SqlitePersistenceMemory,
} from "../../persistence/Layers/Sqlite.ts";
import * as NodeSqliteClient from "../../persistence/NodeSqliteClient.ts";
import {
  makeReadWorker,
  type MakeReadWorkerOptions,
  SqliteReadWorker,
} from "../../persistence/readWorker.ts";
import { supportsSafeConcurrentWalCheckpoint } from "../../persistence/walCheckpointer.ts";
import { RepositoryIdentityResolverLive } from "../../project/Layers/RepositoryIdentityResolver.ts";
import { ProjectionSnapshotQuery } from "../Services/ProjectionSnapshotQuery.ts";
import { readThreadDetailSnapshot } from "../threadDetailSnapshot.ts";
import { ORCHESTRATION_PROJECTOR_NAMES } from "./ProjectionPipeline.ts";
import { OrchestrationProjectionSnapshotQueryLive } from "./ProjectionSnapshotQuery.ts";

const THREAD = ThreadId.make("thread-off-thread");
const TURN = TurnId.make("turn-1");
const AT = "2026-12-01T00:00:00.000Z";

/**
 * Writes one chat with one message and one step, and every projector's place
 * at `sequence`. The rows carry `label`, so a read shows where it came from.
 */
const seedChat = (sql: SqlClient.SqlClient, label: string, sequence: number) =>
  Effect.gen(function* () {
    yield* Effect.forEach(
      Object.values(ORCHESTRATION_PROJECTOR_NAMES),
      (projector) => sql`
        INSERT INTO projection_state (projector, last_applied_sequence, updated_at)
        VALUES (${projector}, ${sequence}, ${AT})
      `,
      { discard: true },
    );
    yield* sql`
      INSERT INTO projection_threads (
        thread_id, project_id, title, model_selection_json, created_at, updated_at
      ) VALUES (
        ${THREAD}, 'p', ${label}, '{"provider":"codex","model":"gpt-5-codex"}', ${AT}, ${AT}
      )
    `;
    yield* sql`
      INSERT INTO projection_thread_messages (
        message_id, thread_id, turn_id, role, text, is_streaming, created_at, updated_at
      ) VALUES ('message-1', ${THREAD}, ${TURN}, 'assistant', ${label}, 0, ${AT}, ${AT})
    `;
    yield* sql`
      INSERT INTO projection_thread_activities (
        activity_id, thread_id, turn_id, tone, kind, summary, payload_json, sequence, created_at
      ) VALUES ('step-1', ${THREAD}, ${TURN}, 'tool', 'tool.completed', ${label}, '{}', 1, ${AT})
    `;
  });

/** A migrated database apart from the test's own, holding the chat as "worker" at sequence 7. */
const workerDatabase = Effect.gen(function* () {
  const context = yield* Layer.build(Layer.fresh(SqlitePersistenceMemory));
  const sql = Context.get(context, SqlClient.SqlClient);
  yield* seedChat(sql, "worker", 7);
  return sql;
});

/** One more message than a recent read should return. */
const longChat = Effect.gen(function* () {
  const sql = yield* workerDatabase;
  yield* sql`
    WITH RECURSIVE ids(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM ids WHERE n < ${MAX_THREAD_MESSAGES})
    INSERT INTO projection_thread_messages (
      message_id, thread_id, turn_id, role, text, is_streaming, created_at, updated_at
    )
    SELECT 'extra-' || n, ${THREAD}, ${TURN}, 'user', 'worker', 0, ${AT}, ${AT} FROM ids
  `;
  return sql;
});

/** A database without the chat's tables, so every read of it fails. */
const emptyDatabase = Layer.build(NodeSqliteClient.layerMemory()).pipe(
  Effect.map((context) => Context.get(context, SqlClient.SqlClient)),
);

/** A stand-in for the read worker that reads `database`. */
const readerOn = <E>(
  database: Effect.Effect<SqlClient.SqlClient, E, Scope.Scope>,
  usable: boolean,
) =>
  Layer.effect(
    SqliteReadWorker,
    Effect.map(Effect.orDie(database), (sql) => ({ sql, isUsable: Effect.succeed(usable) })),
  );

/** A real read worker, opened whatever SQLite this host has. */
const realWorker = (options: Omit<MakeReadWorkerOptions, "sqliteVersion">) =>
  // The first version a worker is opened on.
  Layer.effect(SqliteReadWorker, makeReadWorker({ ...options, sqliteVersion: "3.51.3" })).pipe(
    Layer.provide(Reactivity.layer),
  );

/** The chat queries over `persistence`, with `reader` in place of any read worker it brings. */
const queries = <E, R>(
  persistence: Layer.Layer<SqlClient.SqlClient, E, R>,
  reader: Layer.Layer<never>,
) =>
  OrchestrationProjectionSnapshotQueryLive.pipe(
    Layer.provide(reader),
    Layer.provideMerge(RepositoryIdentityResolverLive),
    Layer.provideMerge(persistence),
    Layer.provideMerge(NodeServices.layer),
  );

/** The storage layer on a database file in a folder of its own, removed when the test ends. */
const fileDatabase = Effect.acquireRelease(
  Effect.promise(() => NodeFs.mkdtemp(NodePath.join(NodeOs.tmpdir(), "threadlines-off-thread-"))),
  (dir) => Effect.promise(() => NodeFs.rm(dir, { recursive: true, force: true })),
).pipe(
  Effect.map((dir) => {
    const dbPath = NodePath.join(dir, "state.sqlite");
    return {
      dbPath,
      persistence: makeSqlitePersistenceLive(dbPath, { backgroundWalCheckpoint: false }),
    };
  }),
);

/** Runs `write` once, just before the wrapped read sends its second statement. */
const beforeSecondStatement =
  <WriteError>(write: Effect.Effect<unknown, WriteError>) =>
  <A, E, R>(read: Effect.Effect<A, E, R>) => {
    // By then the first statement has fixed what a transaction sees.
    let statements = 0;
    return read.pipe(
      Effect.provideService(Statement.CurrentTransformer, (statement) => {
        statements += 1;
        return statements === 2
          ? Effect.as(Effect.orDie(write), statement)
          : Effect.succeed(statement);
      }),
    );
  };

/** What an open chat's feed brings while its history loads, or never needs to. */
const FEED_EVENTS = [
  "thread.message-sent",
  "thread.activity-appended",
  "thread.workflow-run-recorded",
  "thread.turn-diff-summary-updated",
  "thread.proposed-plan-upserted",
  "thread.page-published",
  "thread.command-requested",
  "thread.command-request-dismissed",
  "thread.command-run-started",
  "thread.command-run-updated",
  "thread.command-run-output-recorded",
];

/** Commit a reply and tool step after the worker has fixed its read transaction. */
const streamingChat = Effect.gen(function* () {
  const { dbPath, persistence } = yield* fileDatabase;
  const worker = Context.get(yield* Layer.build(realWorker({ dbPath })), SqliteReadWorker);
  let attempts = 0;
  const reader = Layer.succeed(SqliteReadWorker, {
    ...worker,
    isUsable: worker.isUsable.pipe(Effect.tap(() => Effect.sync(() => attempts++))),
  });
  const context = yield* Layer.build(queries(persistence, reader));
  const main = Context.get(context, SqlClient.SqlClient);
  yield* seedChat(main, "before", 1);
  const write = main.withTransaction(
    Effect.all([
      main`UPDATE projection_state SET last_applied_sequence = ${FEED_EVENTS.length + 1}`,
      main`UPDATE projection_thread_messages SET text = 'before more', is_streaming = 1`,
      main`UPDATE projection_thread_activities SET summary = 'done' WHERE activity_id = 'step-1'`,
      ...FEED_EVENTS.map(
        (type, index) => main`
          INSERT INTO orchestration_events (
            sequence, event_id, aggregate_kind, stream_id, stream_version, event_type,
            occurred_at, actor_kind, payload_json, metadata_json
          ) VALUES (
            ${index + 2}, ${type}, 'thread', ${THREAD}, ${index + 2}, ${type},
            ${AT}, 'provider', '{}', '{}'
          )
        `,
      ),
    ]),
  );
  return {
    query: Context.get(context, ProjectionSnapshotQuery),
    duringStream: beforeSecondStatement(write),
    workerAttempts: () => attempts,
  };
});

/**
 * The install's read worker, then the connection that must answer a read that
 * may run off the server's thread, and the sequence that connection's
 * database stands at (the test's own, "main", is seeded at 3).
 */
interface Route {
  readonly name: string;
  readonly reader: Layer.Layer<never>;
  readonly from: "main" | "worker";
  readonly sequence: number;
}

// The two ways any such read can go: the worker answers, or it cannot.
const eitherConnection: ReadonlyArray<Route> = [
  {
    name: "on the worker's connection",
    reader: readerOn(workerDatabase, true),
    from: "worker",
    sequence: 7,
  },
  {
    name: "on the main connection while the worker is not usable",
    reader: readerOn(workerDatabase, false),
    from: "main",
    sequence: 3,
  },
];

// Those two, then the other ways an install comes to have no answer from a worker.
const routes: ReadonlyArray<Route> = [
  ...eitherConnection,
  {
    name: "on the main connection when the worker's read fails",
    reader: readerOn(emptyDatabase, true),
    from: "main",
    sequence: 3,
  },
  {
    name: "on the main connection when the worker's thread cannot be started",
    reader: realWorker({
      dbPath: "unopened.sqlite",
      createWorkerOverride: () => {
        throw new Error("no threads left");
      },
    }),
    from: "main",
    sequence: 3,
  },
  {
    name: "on the main connection when the worker exits during rollback",
    reader: realWorker({
      dbPath: "unused.sqlite",
      workerScriptOverride: `
        const { parentPort } = require("node:worker_threads");
        parentPort.on("message", ({ id, sql }) => {
          if (sql === "ROLLBACK") process.exit(1);
          const result = sql === "BEGIN"
            ? { ok: true, rows: [] }
            : { ok: false, stage: "execute", error: { message: "read failed" } };
          parentPort.postMessage({ type: "result", id, inTransaction: true, ...result });
        });
        parentPort.postMessage({ type: "ready" });
      `,
    }),
    from: "main",
    sequence: 3,
  },
  {
    name: "on the main connection where the install has no worker",
    reader: Layer.empty,
    from: "main",
    sequence: 3,
  },
];

/** Whether the storage layer's read worker is opened on this host's SQLite. */
const hostHasReadWorker = supportsSafeConcurrentWalCheckpoint(process.versions.sqlite ?? "");

describe("off-thread chat reads", () => {
  it.effect.each(eitherConnection)("reads a reactor's recent history $name", (route) =>
    Effect.gen(function* () {
      const query = yield* ProjectionSnapshotQuery;
      yield* seedChat(yield* SqlClient.SqlClient, "main", 3);

      const chat = yield* query.getThreadDetailById(THREAD, {
        offThread: true,
        messages: "recent",
      });

      assert.equal(Option.getOrThrow(chat).messages[0]?.text, route.from);
    }).pipe(Effect.provide(queries(SqlitePersistenceMemory, route.reader))),
  );

  it.effect.each([
    { scope: "recent", options: { messages: "recent" as const }, count: MAX_THREAD_MESSAGES },
    { scope: "complete", options: {}, count: MAX_THREAD_MESSAGES + 1 },
  ])("keeps the $scope window when reading on the worker", ({ options, count }) =>
    Effect.gen(function* () {
      const query = yield* ProjectionSnapshotQuery;
      yield* seedChat(yield* SqlClient.SqlClient, "main", 3);

      const chat = yield* query.getThreadDetailById(THREAD, { offThread: true, ...options });

      const messages = Option.getOrThrow(chat).messages;
      assert.equal(messages.length, count);
      assert.equal(messages[0]?.text, "worker");
    }).pipe(Effect.provide(queries(SqlitePersistenceMemory, readerOn(longChat, true)))),
  );

  it.effect.each(routes)("reads a chat's history and its sequence $name", (route) =>
    Effect.gen(function* () {
      const query = yield* ProjectionSnapshotQuery;
      yield* seedChat(yield* SqlClient.SqlClient, "main", 3);

      const snapshot = yield* readThreadDetailSnapshot(query, THREAD);

      const { snapshotSequence, thread } = Option.getOrThrow(snapshot);
      assert.deepEqual(
        { snapshotSequence, message: thread.messages[0]?.text, title: thread.title },
        { snapshotSequence: route.sequence, message: route.from, title: route.from },
      );
    }).pipe(Effect.provide(queries(SqlitePersistenceMemory, route.reader))),
  );

  it.effect("finds no chat when the main connection no longer has the one the worker read", () =>
    Effect.gen(function* () {
      const query = yield* ProjectionSnapshotQuery;

      const snapshot = yield* readThreadDetailSnapshot(query, THREAD);

      assert.isTrue(Option.isNone(snapshot));
    }).pipe(Effect.provide(queries(SqlitePersistenceMemory, readerOn(workerDatabase, true)))),
  );

  it.effect.each(eitherConnection)(
    "reads a turn's steps, asked for off the thread, $name",
    (route) =>
      Effect.gen(function* () {
        const query = yield* ProjectionSnapshotQuery;
        yield* seedChat(yield* SqlClient.SqlClient, "main", 3);

        const steps = yield* query.getTurnActivities(
          { threadId: THREAD, turnId: TURN },
          { offThread: true },
        );

        assert.deepEqual(
          steps.map((step) => step.summary),
          [route.from],
        );
      }).pipe(Effect.provide(queries(SqlitePersistenceMemory, route.reader))),
  );

  it.effect("reads a turn's steps on the main connection when not asked to leave it", () =>
    Effect.gen(function* () {
      const query = yield* ProjectionSnapshotQuery;
      yield* seedChat(yield* SqlClient.SqlClient, "main", 3);

      const steps = yield* query.getTurnActivities({ threadId: THREAD, turnId: TURN });

      assert.deepEqual(
        steps.map((step) => step.summary),
        ["main"],
      );
    }).pipe(Effect.provide(queries(SqlitePersistenceMemory, readerOn(workerDatabase, true)))),
  );

  it.live(
    "keeps the first snapshot and cursor for a subscriber buffering reply text and steps",
    () =>
      Effect.gen(function* () {
        const { query, duringStream } = yield* streamingChat;

        const snapshot = yield* readThreadDetailSnapshot(query, THREAD).pipe(duringStream);

        const { snapshotSequence, thread } = Option.getOrThrow(snapshot);
        assert.deepEqual(
          [snapshotSequence, thread.messages[0]?.text, thread.activities[0]?.summary],
          [1, "before", "before"],
        );
      }),
  );

  it.live("gives a reactor without a subscription the latest reply text and steps", () =>
    Effect.gen(function* () {
      const { query, duringStream, workerAttempts } = yield* streamingChat;

      const result = yield* query
        .getThreadDetailById(THREAD, { offThread: true })
        .pipe(duringStream);

      const thread = Option.getOrThrow(result);
      assert.equal(workerAttempts(), 1);
      assert.deepEqual(
        [thread.messages[0]?.text, thread.activities[0]?.summary],
        ["before more", "done"],
      );
    }),
  );

  it.live(
    "advances history, title and replay cursor together for a rename between streamed messages",
    () =>
      Effect.gen(function* () {
        const { dbPath, persistence } = yield* fileDatabase;
        yield* Effect.gen(function* () {
          const query = yield* ProjectionSnapshotQuery;
          const main = yield* SqlClient.SqlClient;
          yield* seedChat(main, "before", 1);
          // Checking only the first or last new event would miss the rename.
          const commitNextEvent = main.withTransaction(
            Effect.all([
              main`UPDATE projection_state SET last_applied_sequence = 4`,
              main`UPDATE projection_threads SET title = 'after' WHERE thread_id = ${THREAD}`,
              main`UPDATE projection_thread_messages SET text = 'after' WHERE thread_id = ${THREAD}`,
              main`
                INSERT INTO orchestration_events (
                  sequence, event_id, aggregate_kind, stream_id, stream_version, event_type,
                  occurred_at, actor_kind, payload_json, metadata_json
                ) VALUES
                  (2, 'first', 'thread', ${THREAD}, 2, 'thread.message-sent', ${AT}, 'provider', '{}', '{}'),
                  (3, 'rename', 'thread', ${THREAD}, 3, 'thread.meta-updated', ${AT}, 'user', '{}', '{}'),
                  (4, 'last', 'thread', ${THREAD}, 4, 'thread.message-sent', ${AT}, 'provider', '{}', '{}')
              `,
            ]),
          );

          const snapshot = yield* readThreadDetailSnapshot(query, THREAD).pipe(
            beforeSecondStatement(commitNextEvent),
          );

          const { snapshotSequence, thread } = Option.getOrThrow(snapshot);
          assert.deepEqual(
            { snapshotSequence, message: thread.messages[0]?.text, title: thread.title },
            { snapshotSequence: 4, message: "after", title: "after" },
          );
        }).pipe(Effect.provide(queries(persistence, realWorker({ dbPath }))));
      }),
  );

  it.effect("uses one current main snapshot after two stale worker snapshots for this chat", () => {
    // Keep the worker at sequence 7 for both attempts. Only the main database has event 8.
    let attempts = 0;
    const behind = Layer.effect(
      SqliteReadWorker,
      Effect.map(Effect.orDie(workerDatabase), (sql) => ({
        sql,
        isUsable: Effect.sync(() => ++attempts <= 2),
      })),
    );
    return Effect.gen(function* () {
      const query = yield* ProjectionSnapshotQuery;
      const main = yield* SqlClient.SqlClient;
      yield* seedChat(main, "latest", 8);
      yield* main`
        INSERT INTO orchestration_events (
          sequence, event_id, aggregate_kind, stream_id, stream_version, event_type,
          occurred_at, actor_kind, payload_json, metadata_json
        ) VALUES (8, 'event-8', 'thread', ${THREAD}, 8, 'thread.meta-updated',
          ${AT}, 'user', '{}', '{}')
      `;

      const { snapshotSequence, thread } = Option.getOrThrow(
        yield* readThreadDetailSnapshot(query, THREAD),
      );

      assert.deepEqual(
        [attempts, snapshotSequence, thread.title, thread.messages[0]?.text],
        [2, 8, "latest", "latest"],
      );
    }).pipe(Effect.provide(queries(SqlitePersistenceMemory, behind)));
  });

  it.live("keeps one read transaction when another chat advances the cursor", () =>
    Effect.gen(function* () {
      const { dbPath, persistence } = yield* fileDatabase;
      yield* Effect.gen(function* () {
        const query = yield* ProjectionSnapshotQuery;
        const main = yield* SqlClient.SqlClient;
        yield* seedChat(main, "before", 1);
        // A sentinel outside the event stream exposes a split transaction or a needless reread.
        const change = main.withTransaction(
          Effect.all([
            main`UPDATE projection_state SET last_applied_sequence = 2`,
            main`UPDATE projection_thread_messages SET text = 'later' WHERE thread_id = ${THREAD}`,
            main`
              INSERT INTO orchestration_events (
                sequence, event_id, aggregate_kind, stream_id, stream_version, event_type,
                occurred_at, actor_kind, payload_json, metadata_json
              ) VALUES (2, 'other', 'thread', 'another-thread', 1, 'thread.meta-updated',
                ${AT}, 'user', '{}', '{}')
            `,
          ]),
        );

        const snapshot = yield* readThreadDetailSnapshot(query, THREAD).pipe(
          beforeSecondStatement(change),
        );

        const { snapshotSequence, thread } = Option.getOrThrow(snapshot);
        assert.deepEqual([snapshotSequence, thread.messages[0]?.text], [1, "before"]);
      }).pipe(Effect.provide(queries(persistence, realWorker({ dbPath }))));
    }),
  );

  it.live.runIf(hostHasReadWorker)(
    "reads through the storage layer's own worker, which sees committed rows only",
    () =>
      Effect.gen(function* () {
        const { persistence } = yield* fileDatabase;
        yield* Effect.gen(function* () {
          const query = yield* ProjectionSnapshotQuery;
          const main = yield* SqlClient.SqlClient;
          yield* seedChat(main, "committed", 1);

          const snapshot = yield* main.withTransaction(
            Effect.gen(function* () {
              yield* main`
                UPDATE projection_thread_messages SET text = 'uncommitted'
                WHERE thread_id = ${THREAD}
              `;
              return yield* readThreadDetailSnapshot(query, THREAD);
            }),
          );

          assert.equal(Option.getOrThrow(snapshot).thread.messages[0]?.text, "committed");
        }).pipe(Effect.provide(queries(persistence, Layer.empty)));
      }),
  );
});
