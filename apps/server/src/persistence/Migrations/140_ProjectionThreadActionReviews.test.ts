import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";
import * as NodeSqliteClient from "../NodeSqliteClient.ts";

it.layer(NodeSqliteClient.layerMemory())("140_ProjectionThreadActionReviews", (it) => {
  it.effect("lists the latest turn's proposals from before it, and every one after", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 139 });

      const thread = (id: string, state: { archived?: string; deleted?: string } = {}) => sql`
        INSERT INTO projection_threads (
          thread_id, project_id, title, model_selection_json, runtime_mode, interaction_mode,
          latest_turn_id, created_at, updated_at, archived_at, deleted_at
        ) VALUES (
          ${id}, 'project', ${id}, '{}', 'full-access', 'default', 'latest',
          '2026-12-01', '2026-12-20', ${state.archived ?? null}, ${state.deleted ?? null}
        )
      `;
      const activity = (threadId: string, turnId: string | null, id: string, kind: string) => sql`
        INSERT INTO projection_thread_activities (
          activity_id, thread_id, turn_id, tone, kind, summary, payload_json, created_at
        ) VALUES (
          ${id}, ${threadId}, ${turnId}, 'info', ${kind}, '', '{}', '2026-12-20T10:00:00.000Z'
        )
      `;
      const listed = sql<{ readonly activityId: string }>`
        SELECT activity_id AS "activityId" FROM projection_thread_action_reviews ORDER BY activity_id
      `.pipe(Effect.map((rows) => rows.map((row) => row.activityId)));

      yield* thread("active");
      yield* thread("archived", { archived: "2026-12-20" });
      yield* thread("deleted", { deleted: "2026-12-20" });
      yield* activity("active", "latest", "request", "thread.action-requested");
      yield* activity("active", "latest", "answer", "thread.action-answered");
      yield* activity("active", "latest", "step", "tool.completed");
      yield* activity("active", "older", "older-request", "thread.action-requested");
      yield* activity("archived", "latest", "archived-request", "thread.action-requested");
      yield* activity("deleted", "latest", "deleted-request", "thread.action-requested");

      yield* runMigrations({ toMigrationInclusive: 140 });
      assert.deepEqual(yield* listed, ["answer", "archived-request", "request"]);

      yield* activity("active", "next", "next-request", "thread.action-requested");
      yield* activity("active", "next", "next-step", "tool.completed");
      yield* activity("active", null, "no-turn", "thread.action-requested");
      assert.deepEqual(yield* listed, ["answer", "archived-request", "next-request", "request"]);
    }),
  );
});
