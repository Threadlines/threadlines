/** SQLite compatibility and recovery for usage-limit continuations. */
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ProviderInstanceId, ThreadId } from "@threadlines/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";
import * as NodeSqliteClient from "../NodeSqliteClient.ts";
import {
  type ProjectionThreadSession,
  ProjectionThreadSessionRepository,
} from "../Services/ProjectionThreadSessions.ts";
import { ProjectionThreadSessionRepositoryLive } from "./ProjectionThreadSessions.ts";
import { makeSqlitePersistenceLive, SqlitePersistenceMemory } from "./Sqlite.ts";

const threadId = ThreadId.make("switch");
const providerInstanceId = ProviderInstanceId.make("claudeAgent");
const lastErrorAt = "2026-12-01T12:00:00.000Z";
const resetsAt = "2026-12-02T12:00:00.000Z";
const usageLimit = { window: "weekly", resetsAt } as const;
const resetWait = { resetsAt, at: "2026-12-02T12:01:00.000Z" };
const session = {
  threadId,
  providerInstanceId,
  status: "error",
  providerName: "claudeAgent",
  providerSessionId: null,
  providerThreadId: null,
  runtimeMode: "full-access",
  checkoutCwd: null,
  activeTurnId: null,
  pendingBackgroundTaskCount: 0,
  awaitedBackgroundTaskCount: 0,
  awaitedBackgroundTasks: [],
  leftRunningTasks: [],
  otherAgentsLeftRunningTasks: [],
  lastError: "Weekly limit reached",
  lastErrorAt,
  lastErrorUsageLimit: usageLimit,
  updatedAt: lastErrorAt,
} satisfies ProjectionThreadSession;

it.layer(NodeServices.layer)("ProjectionThreadSessionRepository on disk", (it) => {
  it.effect("recovers switches on restart without arming a reset on older servers", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "threadlines-switch-" });
      const filename = path.join(directory, "state.sqlite");
      const legacyId = ThreadId.make("legacy");
      const damagedWaitId = ThreadId.make("damaged-wait");
      const pending = { ...usageLimit, pendingSwitch: "only" } as const;

      // Damaged usage data must not hide a valid reset, even on the same row.
      yield* Effect.gen(function* () {
        yield* runMigrations({ toMigrationInclusive: 135 });
        const sql = yield* SqlClient.SqlClient;
        yield* sql`
          INSERT INTO projection_thread_sessions
            (thread_id, status, last_error_at, continue_at_reset, last_error_usage_limit, updated_at)
          VALUES
            (${legacyId}, 'error', ${lastErrorAt}, ${JSON.stringify(resetWait)}, NULL, ${lastErrorAt}),
            (${damagedWaitId}, 'error', ${lastErrorAt}, ${JSON.stringify(resetWait)}, '{', ${lastErrorAt}),
            ('inactive', 'error', ${lastErrorAt}, NULL, ${JSON.stringify(usageLimit)}, ${lastErrorAt}),
            ('damaged', 'error', ${lastErrorAt}, NULL, '{', ${lastErrorAt})
        `;
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename })));

      const database = ProjectionThreadSessionRepositoryLive.pipe(
        Layer.provideMerge(makeSqlitePersistenceLive(filename)),
      );
      yield* Effect.gen(function* () {
        const repository = yield* ProjectionThreadSessionRepository;
        yield* repository.upsert({ ...session, lastErrorUsageLimit: pending });
        const sql = yield* SqlClient.SqlClient;
        // Older servers sweep every non-null continue_at_reset with a failure time.
        const legacyWaits = yield* sql`
          SELECT thread_id FROM projection_thread_sessions
          WHERE continue_at_reset IS NOT NULL AND last_error_at IS NOT NULL
          ORDER BY thread_id
        `;
        assert.deepEqual(legacyWaits, [{ thread_id: damagedWaitId }, { thread_id: legacyId }]);
        // ANALYZE records the number of rows in this partial index as the first statistic.
        yield* sql`ANALYZE idx_projection_thread_sessions_usage_limit`;
        const [index] = yield* sql<{ readonly entries: number }>`
          SELECT CAST(stat AS INTEGER) AS entries FROM sqlite_stat1
          WHERE idx = 'idx_projection_thread_sessions_usage_limit'
        `;
        assert.equal(index?.entries, 1);
        const plan = yield* sql<{ readonly detail: string }>`
          EXPLAIN QUERY PLAN
          SELECT thread_id FROM projection_thread_sessions
          WHERE last_error_at IS NOT NULL
            AND continue_at_reset IS NULL
            AND last_error_usage_limit IS NOT NULL
            AND CASE WHEN json_valid(last_error_usage_limit)
              THEN json_type(last_error_usage_limit, '$.pendingSwitch')
            END = 'text'
        `;
        assert.isTrue(
          plan.some((step) => step.detail.includes("idx_projection_thread_sessions_usage_limit")),
        );
      }).pipe(Effect.provide(database));

      yield* Effect.gen(function* () {
        const repository = yield* ProjectionThreadSessionRepository;
        const row = Option.getOrThrow(yield* repository.getByThreadId({ threadId }));
        assert.isNull(row.continueAtReset);
        assert.deepEqual(row.lastErrorUsageLimit, pending);
        const waiting = yield* repository.listContinueAtReset();
        assert.lengthOf(waiting, 3);
        for (const id of [legacyId, damagedWaitId]) {
          assert.deepEqual(
            waiting.find((entry) => entry.threadId === id),
            {
              threadId: id,
              providerInstanceId: null,
              lastErrorAt,
              continueAtReset: resetWait,
            },
          );
        }
        assert.deepEqual(
          waiting.find((entry) => entry.threadId === threadId),
          {
            threadId,
            providerInstanceId,
            lastErrorAt,
            continueAtReset: { at: lastErrorAt, resetsAt, accountSwitch: "only" },
          },
        );
      }).pipe(Effect.provide(database));
    }),
  );
});

it.layer(ProjectionThreadSessionRepositoryLive.pipe(Layer.provideMerge(SqlitePersistenceMemory)))(
  "ProjectionThreadSessionRepository",
  (it) => {
    it.effect("keeps a restored reset on its original account across postponements", () =>
      Effect.gen(function* () {
        const repository = yield* ProjectionThreadSessionRepository;
        const retryInstanceId = ProviderInstanceId.make("original");
        yield* repository.upsert({
          ...session,
          lastErrorUsageLimit: { ...usageLimit, retryInstanceId },
          continueAtReset: resetWait,
        });
        const postponed = { ...resetWait, at: "2026-12-02T12:06:00.000Z" };
        yield* repository.setContinueAtReset({ threadId, lastErrorAt, continueAtReset: postponed });
        assert.deepEqual(yield* repository.listContinueAtReset(), [
          {
            threadId,
            lastErrorAt,
            providerInstanceId: retryInstanceId,
            continueAtReset: postponed,
          },
        ]);
        const stored = Option.getOrThrow(yield* repository.getByThreadId({ threadId }));
        assert.equal(stored.providerInstanceId, providerInstanceId);
      }),
    );

    it.effect("requires both the failure time and a known reset before switching", () =>
      Effect.gen(function* () {
        const repository = yield* ProjectionThreadSessionRepository;
        const pending = { ...usageLimit, pendingSwitch: "only" } as const;
        yield* repository.upsert({ ...session, lastErrorAt: null, lastErrorUsageLimit: pending });
        assert.deepEqual(yield* repository.listContinueAtReset(), []);
        yield* repository.upsert({
          ...session,
          lastErrorUsageLimit: { ...pending, resetsAt: null },
        });
        assert.deepEqual(yield* repository.listContinueAtReset(), []);
      }),
    );

    it.effect("drops a switch still held back by background work with the user's choice", () =>
      Effect.gen(function* () {
        const repository = yield* ProjectionThreadSessionRepository;
        const held = { ...usageLimit, switchAfterWork: true } as const;
        yield* repository.upsert({ ...session, lastErrorUsageLimit: held });
        const stored = Option.getOrThrow(yield* repository.getByThreadId({ threadId }));
        assert.deepEqual(stored.lastErrorUsageLimit, held);
        // Nothing is due while the work runs.
        assert.deepEqual(yield* repository.listContinueAtReset(), []);
        yield* repository.setContinueAtReset({ threadId, lastErrorAt, continueAtReset: null });
        const row = Option.getOrThrow(yield* repository.getByThreadId({ threadId }));
        assert.deepEqual(row.lastErrorUsageLimit, usageLimit);
      }),
    );

    it.effect("cancels only the named failure and preserves its usage limit", () =>
      Effect.gen(function* () {
        const repository = yield* ProjectionThreadSessionRepository;
        yield* repository.upsert({
          ...session,
          lastErrorUsageLimit: { ...usageLimit, pendingSwitch: "only" },
        });
        yield* repository.setContinueAtReset({
          threadId,
          lastErrorAt: "2026-12-01T11:59:00.000Z",
          continueAtReset: null,
        });
        assert.lengthOf(yield* repository.listContinueAtReset(), 1);
        yield* repository.setContinueAtReset({ threadId, lastErrorAt, continueAtReset: null });
        const row = Option.getOrThrow(yield* repository.getByThreadId({ threadId }));
        assert.deepEqual(row.lastErrorUsageLimit, usageLimit);
        assert.isNull(row.continueAtReset);
        assert.deepEqual(yield* repository.listContinueAtReset(), []);
      }),
    );

    it.effect("replaces a pending switch with one ordinary reset wait", () =>
      Effect.gen(function* () {
        const repository = yield* ProjectionThreadSessionRepository;
        yield* repository.upsert({
          ...session,
          lastErrorUsageLimit: { ...usageLimit, pendingSwitch: "orReset" },
        });
        const [pending] = yield* repository.listContinueAtReset();
        assert.equal(pending?.continueAtReset.accountSwitch, "orReset");
        yield* repository.setContinueAtReset({ threadId, lastErrorAt, continueAtReset: resetWait });
        const row = Option.getOrThrow(yield* repository.getByThreadId({ threadId }));
        assert.deepEqual(row.lastErrorUsageLimit, usageLimit);
        assert.deepEqual(yield* repository.listContinueAtReset(), [
          { threadId, providerInstanceId, lastErrorAt, continueAtReset: resetWait },
        ]);
      }),
    );
  },
);
