/** Deletion reviews and rollback against the migrated SQLite tables. */
import { assert, it } from "@effect/vitest";
import { ScheduledTaskId, ThreadId, TurnId } from "@threadlines/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as SqlClient from "effect/sql/SqlClient";

import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import { ScheduledTaskRepository, ScheduledTaskRepositoryLive } from "./ScheduledTaskRepository.ts";
import { AT, draft, PROJECT } from "./scheduledTestComputer.ts";

const database = ScheduledTaskRepositoryLive.pipe(Layer.provideMerge(SqlitePersistenceMemory));
const id = ScheduledTaskId.make("review");
const run = {
  task_id: id,
  slot_utc: AT,
  run_trigger: "manual",
  status: "finished",
  created_at: AT,
  updated_at: AT,
};

it.layer(database, { buildPerTest: true })("ScheduledTaskRepository", (it) => {
  it.effect("stores the deletion review and requesting turn without the live prompt", () =>
    Effect.gen(function* () {
      const repo = yield* ScheduledTaskRepository;
      const sql = yield* SqlClient.SqlClient;
      const review = {
        id,
        projectId: PROJECT,
        revision: 2,
        projectName: "Example",
        computerName: "Laptop",
        schedule: "Every day at 9",
        lastRunAt: AT,
        runCount: 1,
        expiresAt: "2026-10-21T10:00:00.000Z",
      };
      const change = {
        kind: "delete",
        historyKey: "history",
        turnId: TurnId.make("turn"),
        mode: "ask",
      } as const;
      const liveReview = { ...review, prompt: draft().prompt };

      const stored = yield* repo.insertRequest({
        requestId: "request",
        threadId: ThreadId.make("thread"),
        participantId: null,
        action: "delete",
        taskId: id,
        payload: { change: { ...change, review: liveReview }, name: "Review", details: [] },
        createdAt: AT,
      });

      assert.deepEqual(stored.payload.change, { ...change, review });
      const [row] = yield* sql<{ readonly payload: string }>`
        SELECT payload_json AS payload FROM scheduled_task_requests WHERE request_id = 'request'
      `;
      assert.notInclude(row!.payload, liveReview.prompt);
    }),
  );

  it.effect("counts all slots and detects work before the latest page", () =>
    Effect.gen(function* () {
      const repo = yield* ScheduledTaskRepository;
      const sql = yield* SqlClient.SqlClient;
      const later = Array.from({ length: 64 }, (_, i) => ({
        ...run,
        slot_utc: new Date(Date.parse(AT) + i + 1).toISOString(),
      }));
      const queued = { ...run, status: "queued" };
      yield* sql`INSERT INTO scheduled_runs ${sql.insert([queued, ...later])}`;
      const unrelated = { ...run, task_id: "other", run_trigger: "webhook" };
      yield* sql`INSERT INTO scheduled_runs ${sql.insert(unrelated)}`;

      const history = yield* repo.deletionHistory(id);

      assert.equal(history.runCount, 65);
      assert.equal(history.lastRunAt, "2026-10-20T10:00:00.064Z");
      assert.isTrue(history.busy);
      assert.isFalse(history.hasEvents);
    }),
  );

  it.effect("changes the review key when an older result changes at the same timestamp", () =>
    Effect.gen(function* () {
      const repo = yield* ScheduledTaskRepository;
      const sql = yield* SqlClient.SqlClient;
      const latest = { ...run, slot_utc: "2026-10-20T11:00:00.000Z" };
      yield* sql`INSERT INTO scheduled_runs ${sql.insert([run, latest])}`;
      const before = yield* repo.deletionHistory(id);
      yield* sql`UPDATE scheduled_runs SET summary = 'Revised' WHERE slot_utc = ${AT}`;

      const after = yield* repo.deletionHistory(id);

      assert.notEqual(after.historyKey, before.historyKey);
      assert.deepEqual(after, { ...before, historyKey: after.historyKey });
    }),
  );

  // Each record can survive independently after an event task becomes a timed task.
  it.effect.each([
    {
      table: "scheduled_task_webhooks",
      row: { local_token: "example", kept_headers_json: "[]", created_at: AT, updated_at: AT },
    },
    {
      table: "webhook_hooks",
      row: { hook_id: "old", active: 0, created_at: AT, retired_at: AT },
    },
    { table: "webhook_secrets", row: { generation: 1, created_at: AT, retired_at: AT } },
    {
      table: "webhook_events",
      row: {
        event_id: "delivery",
        received_at: AT,
        source: "local",
        method: "POST",
        query: "",
        headers_json: "{}",
        body: new Uint8Array([123, 125]),
        status: "skipped",
        created_at: AT,
        updated_at: AT,
      },
    },
    { table: "webhook_seen", row: { key_hash: "seen", seen_at: AT } },
    {
      table: "scheduled_webhook_subjects",
      row: { subject: "topic", project_id: "project", updated_at: AT },
    },
    {
      table: "webhook_github_removals",
      row: { repository: "a/b", hook_id: "1", reason: "offline", created_at: AT, updated_at: AT },
    },
    { table: "scheduled_runs", row: { ...run, run_trigger: "webhook" } },
  ])("detects retained event data in $table without a current webhook cadence", ({ table, row }) =>
    Effect.gen(function* () {
      const repo = yield* ScheduledTaskRepository;
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO ${sql(table)} ${sql.insert({ ...row, task_id: id })}`;

      const history = yield* repo.deletionHistory(id);

      assert.isTrue(history.hasEvents);
    }),
  );

  it.effect("keeps run history if deleting the task fails", () =>
    Effect.gen(function* () {
      const repo = yield* ScheduledTaskRepository;
      const sql = yield* SqlClient.SqlClient;
      yield* repo.insertTask({
        ...draft(),
        id,
        status: "paused",
        error: null,
        nextSlotUtc: null,
        originThreadId: null,
        revision: 0,
        createdAt: AT,
        updatedAt: AT,
      });
      yield* sql`INSERT INTO scheduled_runs ${sql.insert(run)}`;
      yield* sql`
        CREATE TRIGGER refuse_delete BEFORE DELETE ON scheduled_tasks
        BEGIN SELECT RAISE(ABORT, 'delete refused'); END
      `;

      const result = yield* repo.deleteTaskAndHistory(id).pipe(Effect.result);

      assert.isTrue(Result.isFailure(result));
      assert.isTrue(Option.isSome(yield* repo.getTask(id)));
      assert.isTrue(Option.isSome(yield* repo.getRun({ taskId: id, slotUtc: AT })));
    }),
  );
});
