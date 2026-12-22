// @effect-diagnostics nodeBuiltinImport:off
/**
 * The window waits for the server to read its projects and chats, so that read
 * must not touch chat history. A query that does looks fine on a warm machine
 * (60 ms) and takes seconds on the first launch after a reboot, when every page
 * comes from disk.
 *
 * Timing cannot catch that in CI, so this wipes the pages that hold old
 * history and then starts up. A query that reads one fails with "database disk
 * image is malformed". If you land here with a new startup query, find its rows
 * without reading the history tables, as migration 140 does.
 */
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { DatabaseSync } from "node:sqlite";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import { ServerConfig } from "../config.ts";
import { makeSqlitePersistenceLive } from "../persistence/Layers/Sqlite.ts";
import { RepositoryIdentityResolverLive } from "../project/Layers/RepositoryIdentityResolver.ts";
import { ORCHESTRATION_PROJECTOR_NAMES } from "./Layers/ProjectionPipeline.ts";
import { OrchestrationLayerLive } from "./runtimeLayer.ts";
import { OrchestrationEngineService } from "./Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "./Services/ProjectionSnapshotQuery.ts";

const THREADS = 8;
const STEPS_PER_TURN = 40;
const HISTORY_TABLES = [
  "projection_thread_activities",
  "projection_thread_messages",
  "orchestration_events",
] as const;

const at = (minute: number) => new Date(Date.UTC(2026, 11, 20, 10, minute)).toISOString();
/** Big enough that a page holds only a couple of rows. */
const text = (label: string) => JSON.stringify({ detail: `${label} ${"x".repeat(1_500)}` });

const seed = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    INSERT INTO projection_projects (
      project_id, title, workspace_root, scripts_json, created_at, updated_at
    ) VALUES ('project', 'Project', '/tmp/project', '[]', ${at(0)}, ${at(0)})
  `;
  for (let thread = 0; thread < THREADS; thread += 1) {
    const threadId = `thread-${thread}`;
    yield* sql`
      INSERT INTO projection_threads (
        thread_id, project_id, title, model_selection_json, runtime_mode, interaction_mode,
        latest_turn_id, created_at, updated_at
      ) VALUES (
        ${threadId}, 'project', ${threadId}, '{"instanceId":"codex","model":"gpt-5"}',
        'full-access', 'default', ${`turn-${thread}`}, ${at(0)}, ${at(thread)}
      )
    `;
    yield* sql`
      INSERT INTO projection_turns (
        thread_id, turn_id, state, requested_at, started_at, completed_at, checkpoint_files_json
      ) VALUES (
        ${threadId}, ${`turn-${thread}`}, 'completed', ${at(0)}, ${at(0)}, ${at(1)}, '[]'
      )
    `;
    // An older turn's proposal is history too, though the list names it.
    yield* sql`
      INSERT INTO projection_thread_activities (
        activity_id, thread_id, turn_id, tone, kind, summary, payload_json, sequence, created_at
      ) VALUES
        (${`older-proposal-${thread}`}, ${threadId}, 'turn-older', 'info',
         'thread.action-requested', 'Requested archive', ${text("older")}, 0, ${at(0)}),
        (${`older-answer-${thread}`}, ${threadId}, 'turn-older', 'info',
         'thread.action-answered', 'Declined request', ${text("older")}, 1, ${at(0)})
    `;
    for (let step = 0; step < STEPS_PER_TURN; step += 1) {
      const id = `${thread}-${step}`;
      yield* sql`
        INSERT INTO projection_thread_activities (
          activity_id, thread_id, turn_id, tone, kind, summary, payload_json, sequence, created_at
        ) VALUES (
          ${`step-${id}`}, ${threadId}, ${`turn-${thread}`}, 'tool', 'tool.completed', 'Ran',
          ${text(id)}, ${step}, ${at(1)}
        )
      `;
      yield* sql`
        INSERT INTO projection_thread_messages (
          message_id, thread_id, turn_id, role, text, is_streaming, created_at, updated_at
        ) VALUES (
          ${`message-${id}`}, ${threadId}, ${`turn-${thread}`}, 'assistant', ${text(id)}, 0,
          ${at(1)}, ${at(1)}
        )
      `;
      yield* sql`
        INSERT INTO orchestration_events (
          event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at,
          actor_kind, payload_json, metadata_json
        ) VALUES (
          ${`event-${id}`}, 'thread', ${threadId}, ${step}, 'thread.activity-appended', ${at(1)},
          'server', ${text(id)}, '{}'
        )
      `;
    }
  }
  // The newest step, on the page that stays: a proposal still waiting.
  yield* sql`
    INSERT INTO projection_thread_activities (
      activity_id, thread_id, turn_id, tone, kind, summary, payload_json, sequence, created_at
    ) VALUES (
      'proposal', 'thread-3', 'turn-3', 'info', 'thread.action-requested', 'Requested archive',
      '{}', ${STEPS_PER_TURN}, ${at(2)}
    )
  `;
  for (const projector of Object.values(ORCHESTRATION_PROJECTOR_NAMES)) {
    yield* sql`
      INSERT INTO projection_state (projector, last_applied_sequence, updated_at)
      SELECT ${projector}, MAX(sequence), ${at(2)} FROM orchestration_events
    `;
  }
});

/** Zeroes every page of these tables' rows except each table's newest. Indexes stay. */
function wipeOldHistory(dbPath: string): number {
  const db = new DatabaseSync(dbPath);
  const pageSize = Number(db.prepare("PRAGMA page_size").get()?.page_size);
  const oldPages = HISTORY_TABLES.flatMap((table) =>
    db
      .prepare("SELECT pageno FROM dbstat WHERE name = ? AND pagetype = 'leaf' ORDER BY path")
      .all(table)
      .slice(0, -1)
      .map((row) => Number(row.pageno)),
  );
  db.close();
  const file = NodeFS.openSync(dbPath, "r+");
  try {
    for (const page of oldPages) {
      NodeFS.writeSync(file, Buffer.alloc(pageSize), 0, pageSize, (page - 1) * pageSize);
    }
  } finally {
    NodeFS.closeSync(file);
  }
  return oldPages.length;
}

it.live("starts up without reading chat history", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "threadlines-startup-reads-" });
    const dbPath = NodePath.join(directory, "state.sqlite");
    const persistence = makeSqlitePersistenceLive(dbPath, { backgroundWalCheckpoint: false });

    yield* seed.pipe(Effect.provide(persistence));
    assert.isAbove(wipeOldHistory(dbPath), 300);

    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      for (const table of HISTORY_TABLES) {
        // The wipe works: reading the old rows fails.
        const read = yield* Effect.exit(sql.unsafe(`SELECT * FROM ${table}`));
        assert.isTrue(Exit.isFailure(read), table);
      }

      // Building the engine is the part the window waits for.
      yield* OrchestrationEngineService;
      const query = yield* ProjectionSnapshotQuery;
      const model = yield* query.getCommandReadModelShell!();
      assert.equal(model.threads.length, THREADS);
      assert.deepEqual(
        model.threads.flatMap((thread) => thread.activities.map((item) => item.id as string)),
        ["proposal"],
      );
      // The window's first question: the sidebar.
      const shell = yield* query.getShellSnapshot({ includeRepositoryIdentities: false });
      assert.equal(shell.threads.length, THREADS);
    }).pipe(
      Effect.provide(
        OrchestrationLayerLive.pipe(
          Layer.provide(RepositoryIdentityResolverLive),
          Layer.provideMerge(persistence),
          Layer.provideMerge(ServerConfig.layerTest(process.cwd(), directory)),
        ),
      ),
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
