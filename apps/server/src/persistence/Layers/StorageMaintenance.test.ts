// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFs from "node:fs/promises";
import * as NodeOs from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { MAX_THREAD_ACTIVITIES } from "@threadlines/shared/threadLimits";
import { assert, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import { StorageMaintenance } from "../Services/StorageMaintenance.ts";
import {
  DELETE_BATCH_SIZE,
  isSupersededToolUpdatePayload,
  StorageMaintenanceLive,
} from "./StorageMaintenance.ts";
import {
  DEFAULT_SQLITE_ANALYSIS_LIMIT,
  makeSqlitePersistenceLive,
  SqlitePersistenceMemory,
} from "./Sqlite.ts";

const layer = it.layer(StorageMaintenanceLive.pipe(Layer.provideMerge(SqlitePersistenceMemory)));

const NOW_ISO = "2026-07-03T00:00:00.000Z";

function insertEvent(
  sql: SqlClient.SqlClient,
  input: {
    readonly sequence: number;
    readonly streamId: string;
    readonly eventType: string;
  },
) {
  return sql`
    INSERT INTO orchestration_events (
      sequence, event_id, aggregate_kind, stream_id, stream_version,
      event_type, occurred_at, command_id, causation_event_id,
      correlation_id, actor_kind, payload_json, metadata_json
    )
    VALUES (
      ${input.sequence}, ${`evt-${input.sequence}`}, 'thread', ${input.streamId},
      ${input.sequence}, ${input.eventType}, ${NOW_ISO}, NULL, NULL, NULL,
      'provider', '{}', '{}'
    )
  `;
}

function insertReceipt(
  sql: SqlClient.SqlClient,
  input: { readonly commandId: string; readonly acceptedAt: string },
) {
  return sql`
    INSERT INTO orchestration_command_receipts (
      command_id, aggregate_kind, aggregate_id, accepted_at,
      result_sequence, status, error
    )
    VALUES (${input.commandId}, 'thread', 'thread-x', ${input.acceptedAt}, 1, 'accepted', NULL)
  `;
}

function setProjectorCheckpoint(sql: SqlClient.SqlClient, lastAppliedSequence: number) {
  return sql`
    INSERT INTO projection_state (projector, last_applied_sequence, updated_at)
    VALUES ('test-projector', ${lastAppliedSequence}, ${NOW_ISO})
    ON CONFLICT (projector)
    DO UPDATE SET last_applied_sequence = excluded.last_applied_sequence
  `;
}

const countEvents = (sql: SqlClient.SqlClient, streamId: string) =>
  sql<{ readonly count: number }>`
    SELECT COUNT(*) AS "count" FROM orchestration_events WHERE stream_id = ${streamId}
  `.pipe(Effect.map((rows) => rows[0]?.count ?? -1));

layer("StorageMaintenance", (it) => {
  it.effect("keeps command previews that the timeline reads only from updates", () =>
    Effect.sync(() => {
      const item = { command: "ls", aggregatedOutput: "README.md" };
      const update = { itemType: "command_execution", toolCallId: "cmd", data: { item } };
      const completed = { ...update, data: { item: { ...item, exitCode: 0 } } };
      assert.isFalse(isSupersededToolUpdatePayload(JSON.stringify(update), JSON.stringify(update)));
      assert.isFalse(
        isSupersededToolUpdatePayload(JSON.stringify(update), JSON.stringify(completed), true),
      );
    }),
  );

  it.effect(
    "an idle thread with a running turn neither consumes a slot nor finishes its historical pass",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const maintenance = yield* StorageMaintenance;
        const stale = new Date((yield* Clock.currentTimeMillis) - 20 * 86400000).toISOString();
        // No session reports an active turn. One batch of legacy turns still
        // has unsequenced activity, and one more turn has sequenced activity.
        yield* sql`
        WITH RECURSIVE n(i) AS (
          SELECT 0 UNION ALL SELECT i+1 FROM n WHERE i < ${DELETE_BATCH_SIZE}
        )
        INSERT INTO projection_threads (thread_id, project_id, title, created_at, updated_at, model_selection_json)
        SELECT 'stale-' || i, 'proj-stale', 'Stale', ${stale}, ${stale}, '{}' FROM n
      `;
        yield* sql`
        INSERT INTO projection_turns (thread_id, turn_id, state, requested_at, checkpoint_files_json)
        SELECT thread_id, 'running-' || thread_id, 'running', ${stale}, '[]'
        FROM projection_threads WHERE project_id = 'proj-stale'
      `;
        yield* sql`
        INSERT INTO projection_thread_activities (
          activity_id, thread_id, turn_id, tone, kind, summary, payload_json, created_at, sequence, event_sequence
        )
        SELECT 'activity-' || thread_id, thread_id, turn_id, 'tool', 'tool.started', 'Run', '{}',
          ${stale}, 1, CASE WHEN thread_id = 'stale-0' THEN 100 ELSE NULL END
        FROM projection_turns WHERE thread_id LIKE 'stale-%'
      `;
        yield* sql`
        INSERT INTO projection_threads (thread_id, project_id, title, created_at, updated_at, model_selection_json)
        VALUES ('settled-history', 'proj-stale', 'Settled', ${stale}, ${stale}, '{}')
      `;
        yield* setProjectorCheckpoint(sql, 100);
        assert.equal((yield* maintenance.runOnce).historicalThreadsChecked, 1);
        assert.deepEqual(
          yield* sql`SELECT thread_id FROM storage_maintenance_thread_cursors
          WHERE thread_id LIKE 'stale-%' OR thread_id = 'settled-history'`,
          [{ thread_id: "settled-history" }],
        );
        assert.equal((yield* maintenance.runOnce).historicalThreadsChecked, 0);

        yield* sql`UPDATE projection_turns SET state = 'completed' WHERE thread_id LIKE 'stale-%'`;
        assert.equal((yield* maintenance.runOnce).historicalThreadsChecked, DELETE_BATCH_SIZE);
        assert.equal((yield* maintenance.runOnce).historicalThreadsChecked, 1);
        assert.equal((yield* maintenance.runOnce).historicalThreadsChecked, 0);
      }),
  );

  it.effect("preserves intermediate values and arrays missing from the final result", () =>
    Effect.sync(() => {
      const update = JSON.stringify({ itemType: "command", data: { stdout: ["partial"] } });
      for (const data of [
        { stdout: ["other"] },
        { stdout: ["partial", "more"] },
        { exitCode: 0 },
      ]) {
        assert.isFalse(
          isSupersededToolUpdatePayload(
            update,
            JSON.stringify({ itemType: "command", data }),
            true,
          ),
        );
      }
      assert.isTrue(
        isSupersededToolUpdatePayload(
          update,
          JSON.stringify({ itemType: "command", data: { stdout: ["partial"], exitCode: 0 } }),
          true,
        ),
      );
    }),
  );

  it.effect("prunes command receipts past the TTL and keeps fresh ones", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const storageMaintenance = yield* StorageMaintenance;

      // Offsets are computed from the same clock the implementation reads,
      // so the test holds under both the test clock and the wall clock.
      const nowMillis = yield* Clock.currentTimeMillis;
      const isoAt = (offsetMillis: number) =>
        DateTime.formatIso(DateTime.makeUnsafe(nowMillis + offsetMillis));
      const thirtyDaysAgoIso = isoAt(-30 * 24 * 60 * 60 * 1000);
      const oneMinuteAgoIso = isoAt(-60_000);

      yield* insertReceipt(sql, { commandId: "cmd-old-1", acceptedAt: thirtyDaysAgoIso });
      yield* insertReceipt(sql, { commandId: "cmd-old-2", acceptedAt: thirtyDaysAgoIso });
      yield* insertReceipt(sql, { commandId: "cmd-fresh", acceptedAt: oneMinuteAgoIso });

      const report = yield* storageMaintenance.runOnce;

      assert.equal(report.deletedReceipts, 2);
      const remaining = yield* sql<{ readonly commandId: string }>`
        SELECT command_id AS "commandId" FROM orchestration_command_receipts
      `;
      assert.deepStrictEqual(
        remaining.map((row) => row.commandId),
        ["cmd-fresh"],
      );
    }),
  );

  it.effect("prunes fully projected events of deleted threads but keeps the tombstone", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const storageMaintenance = yield* StorageMaintenance;

      // thread-gone: created + activities + deleted, all below the checkpoint.
      yield* insertEvent(sql, {
        sequence: 100,
        streamId: "thread-gone",
        eventType: "thread.created",
      });
      yield* insertEvent(sql, {
        sequence: 101,
        streamId: "thread-gone",
        eventType: "thread.activity-appended",
      });
      yield* insertEvent(sql, {
        sequence: 102,
        streamId: "thread-gone",
        eventType: "thread.message-sent",
      });
      yield* insertEvent(sql, {
        sequence: 103,
        streamId: "thread-gone",
        eventType: "thread.deleted",
      });
      // thread-alive: must stay untouched.
      yield* insertEvent(sql, {
        sequence: 110,
        streamId: "thread-alive",
        eventType: "thread.created",
      });
      yield* sql`
        INSERT INTO checkpoint_diff_blobs (thread_id, from_turn_count, to_turn_count, diff, created_at)
        VALUES ('thread-gone', 0, 1, 'diff', ${NOW_ISO})
      `;
      yield* setProjectorCheckpoint(sql, 200);

      const report = yield* storageMaintenance.runOnce;

      assert.equal(report.deletedThreadEvents, 3);
      assert.equal(report.deletedDiffBlobs, 1);
      assert.equal(yield* countEvents(sql, "thread-gone"), 1);
      const tombstone = yield* sql<{ readonly eventType: string }>`
        SELECT event_type AS "eventType" FROM orchestration_events WHERE stream_id = 'thread-gone'
      `;
      assert.equal(tombstone[0]?.eventType, "thread.deleted");
      assert.equal(yield* countEvents(sql, "thread-alive"), 1);
    }),
  );

  it.effect("does not prune a deleted thread whose deletion is not fully projected", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const storageMaintenance = yield* StorageMaintenance;

      yield* insertEvent(sql, {
        sequence: 300,
        streamId: "thread-lagging",
        eventType: "thread.created",
      });
      yield* insertEvent(sql, {
        sequence: 301,
        streamId: "thread-lagging",
        eventType: "thread.deleted",
      });
      // Checkpoint sits before the deletion event: a projector has not
      // applied it yet, so nothing may be pruned.
      yield* setProjectorCheckpoint(sql, 300);

      const report = yield* storageMaintenance.runOnce;

      assert.equal(report.deletedThreadEvents, 0);
      assert.equal(yield* countEvents(sql, "thread-lagging"), 2);
    }),
  );

  it.effect("trims activity events beyond the per-thread projection cap", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const storageMaintenance = yield* StorageMaintenance;

      const base = 10_000;
      const excess = 25;
      const total = MAX_THREAD_ACTIVITIES + excess;
      yield* insertEvent(sql, {
        sequence: base - 1,
        streamId: "thread-busy",
        eventType: "thread.created",
      });
      for (let index = 0; index < total; index += 1) {
        yield* insertEvent(sql, {
          sequence: base + index,
          streamId: "thread-busy",
          eventType: "thread.activity-appended",
        });
      }
      yield* setProjectorCheckpoint(sql, base + total + 10);

      const report = yield* storageMaintenance.runOnce;

      assert.equal(report.deletedActivityEvents, excess);
      const remainingActivities = yield* sql<{ readonly count: number; readonly oldest: number }>`
        SELECT COUNT(*) AS "count", MIN(sequence) AS "oldest"
        FROM orchestration_events
        WHERE stream_id = 'thread-busy' AND event_type = 'thread.activity-appended'
      `;
      assert.equal(remainingActivities[0]?.count, MAX_THREAD_ACTIVITIES);
      // The oldest surviving activity is exactly the cap-th newest.
      assert.equal(remainingActivities[0]?.oldest, base + excess);
      // Non-activity events for the thread are untouched.
      assert.equal(yield* countEvents(sql, "thread-busy"), MAX_THREAD_ACTIVITIES + 1);
    }),
  );

  it.effect("lets the event loop turn between delete batches", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const storageMaintenance = yield* StorageMaintenance;

      // Several full batches and a last partial one.
      const base = 80_000;
      const excess = DELETE_BATCH_SIZE * 8 + 1;
      for (let index = 0; index < MAX_THREAD_ACTIVITIES + excess; index += 1) {
        yield* insertEvent(sql, {
          sequence: base + index,
          streamId: "thread-long",
          eventType: "thread.activity-appended",
        });
      }
      yield* setProjectorCheckpoint(sql, base + MAX_THREAD_ACTIVITIES + excess);

      // Counts turns of the event loop while the prune runs: a callback that
      // queues itself again runs once per turn, and only when nothing holds
      // the loop.
      let running = true;
      let turns = 0;
      const countTurn = () => {
        if (!running) return;
        turns += 1;
        setImmediate(countTurn);
      };
      setImmediate(countTurn);

      const report = yield* storageMaintenance.runOnce.pipe(
        Effect.ensuring(
          Effect.sync(() => {
            running = false;
          }),
        ),
      );

      assert.equal(report.deletedActivityEvents, excess);
      // One turn after every delete transaction, the partial last one too.
      // All in one hold, the loop would not turn at all.
      assert.isAtLeast(turns, Math.ceil(excess / DELETE_BATCH_SIZE));
    }),
  );

  it.effect("caps activity pruning at the projector checkpoint", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const storageMaintenance = yield* StorageMaintenance;

      const base = 50_000;
      const excess = 30;
      const total = MAX_THREAD_ACTIVITIES + excess;
      for (let index = 0; index < total; index += 1) {
        yield* insertEvent(sql, {
          sequence: base + index,
          streamId: "thread-partial",
          eventType: "thread.activity-appended",
        });
      }
      // Checkpoint splits the prunable range: only the first 10 excess
      // events are fully projected.
      yield* setProjectorCheckpoint(sql, base + 9);

      const report = yield* storageMaintenance.runOnce;

      assert.equal(report.deletedActivityEvents, 10);
    }),
  );

  it.effect("enables incremental auto-vacuum on fresh databases and reclaims freed pages", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const storageMaintenance = yield* StorageMaintenance;

      const modeRows = yield* sql<{ readonly mode: number }>`
        SELECT auto_vacuum AS "mode" FROM pragma_auto_vacuum
      `;
      assert.equal(modeRows[0]?.mode, 2);

      // Insert a large expired receipt blob so deleting it produces freelist pages.
      const nowMillis = yield* Clock.currentTimeMillis;
      const oldIso = DateTime.formatIso(DateTime.makeUnsafe(nowMillis - 30 * 24 * 60 * 60 * 1_000));
      const bigError = "x".repeat(64 * 1024);
      for (let i = 0; i < 6; i += 1) {
        yield* sql`
          INSERT INTO orchestration_command_receipts (
            command_id, aggregate_kind, aggregate_id, accepted_at,
            result_sequence, status, error
          )
          VALUES (${`cmd-big-${i}`}, 'thread', 'thread-vac', ${oldIso}, 1, 'rejected', ${bigError})
        `;
      }

      const report = yield* storageMaintenance.runOnce;
      assert.equal(report.deletedReceipts, 6);
      assert.isAtLeast(report.reclaimedPages, 1);
    }),
  );

  it.effect("batch-deletes projected activities and media for deleted threads", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const storageMaintenance = yield* StorageMaintenance;

      yield* sql`
        INSERT INTO projection_threads (
          thread_id, project_id, title, created_at, updated_at, deleted_at, model_selection_json
        )
        VALUES ('thread-del-proj', 'proj-1', 'Deleted', ${NOW_ISO}, ${NOW_ISO}, ${NOW_ISO}, '{}')
      `;
      yield* insertEvent(sql, {
        sequence: 90_001,
        streamId: "thread-del-proj",
        eventType: "thread.deleted",
      });
      yield* sql`
        INSERT INTO projection_thread_activities (
          activity_id, thread_id, turn_id, tone, kind, summary, payload_json, created_at, sequence, event_sequence
        )
        VALUES
          ('act-del-1', 'thread-del-proj', 'turn-1', 'tool', 'tool.completed', 'Run', '{}', ${NOW_ISO}, 1, 90000),
          ('act-del-2', 'thread-del-proj', 'turn-1', 'tool', 'tool.updated', 'Run', '{}', ${NOW_ISO}, 2, 90000)
      `;
      yield* sql`
        INSERT INTO projection_thread_media (
          media_id, thread_id, source_kind, source_id, origin, media_kind, name, ref_json, turn_id, message_id, shared_at, version
        )
        VALUES
          ('media-del-1', 'thread-del-proj', 'activity', 'act-del-1', 'tool', 'picture', 'shot.png', '{"kind":"inline"}', 'turn-1', NULL, ${NOW_ISO}, '1')
      `;
      yield* setProjectorCheckpoint(sql, 90_010);

      const report = yield* storageMaintenance.runOnce;
      assert.equal(report.deletedProjectedActivities, 2);
      assert.equal(report.deletedProjectedMedia, 1);

      const remainingActs = yield* sql<{ readonly count: number }>`
        SELECT COUNT(*) AS "count" FROM projection_thread_activities WHERE thread_id = 'thread-del-proj'
      `;
      const remainingMedia = yield* sql<{ readonly count: number }>`
        SELECT COUNT(*) AS "count" FROM projection_thread_media WHERE thread_id = 'thread-del-proj'
      `;
      assert.equal(remainingActs[0]?.count, 0);
      assert.equal(remainingMedia[0]?.count, 0);
    }),
  );

  it.effect(
    "prunes superseded tool.updated, context-window, and rate-limit rows across foreground and side turns while preserving timing, unique data, and uncovered media",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const storageMaintenance = yield* StorageMaintenance;

        yield* sql`
          INSERT INTO projection_threads (
            thread_id, project_id, title, created_at, updated_at, side_turn, model_selection_json
          )
          VALUES (
            'thread-prune-acts',
            'proj-1',
            'Prune activities',
            ${NOW_ISO},
            ${NOW_ISO},
            ${JSON.stringify([{ sideTurnId: "side-live" }])},
            '{}'
          )
        `;
        yield* sql`
          INSERT INTO projection_turns (
            thread_id, turn_id, state, requested_at, checkpoint_files_json
          )
          VALUES
            ('thread-prune-acts', 'turn-done', 'completed', ${NOW_ISO}, '[]'),
            ('thread-prune-acts', 'turn-live', 'running', ${NOW_ISO}, '[]')
        `;

        const insertAct = (input: {
          readonly id: string;
          readonly turnId: string | null;
          readonly sideTurnId?: string | null;
          readonly participantId?: string | null;
          readonly kind: string;
          readonly payload: unknown;
          readonly eventSeq: number;
        }) => sql`
          INSERT INTO projection_thread_activities (
            activity_id, thread_id, turn_id, side_turn_id, participant_id,
            tone, kind, summary, payload_json, created_at, sequence, event_sequence
          )
          VALUES (
            ${input.id}, 'thread-prune-acts', ${input.turnId}, ${input.sideTurnId ?? null},
            ${input.participantId ?? null}, 'tool', ${input.kind}, ${input.kind},
            ${JSON.stringify(input.payload)}, ${NOW_ISO}, ${input.eventSeq}, ${input.eventSeq}
          )
        `;

        const dupPayload = {
          itemType: "mcp_tool_call",
          toolCallId: "call-dup",
          title: "Screenshot",
          data: { toolName: "shot", result: { content: "base64-blob" } },
        };
        // 1. Settled foreground turn: duplicate update covered by completed + covered media -> pruned.
        yield* insertAct({
          id: "act-dup-start",
          turnId: "turn-done",
          kind: "tool.started",
          payload: { itemType: "mcp_tool_call", toolCallId: "call-dup", title: "Screenshot" },
          eventSeq: 100_001,
        });
        yield* insertAct({
          id: "act-dup-upd",
          turnId: "turn-done",
          kind: "tool.updated",
          payload: { ...dupPayload, status: "inProgress" },
          eventSeq: 100_002,
        });
        yield* insertAct({
          id: "act-dup-out",
          turnId: "turn-done",
          kind: "tool.output.updated",
          payload: { itemType: "command_execution", toolCallId: "call-dup", detail: "TypeError" },
          eventSeq: 100_003,
        });
        yield* insertAct({
          id: "act-dup-done",
          turnId: "turn-done",
          kind: "tool.completed",
          payload: { ...dupPayload, status: "completed" },
          eventSeq: 100_004,
        });
        const inlineRef = JSON.stringify({
          kind: "inline",
          mimeType: "image/png",
          size: 100,
          index: 0,
          call: "call-dup",
        });
        yield* sql`
          INSERT INTO projection_thread_media (
            media_id, thread_id, source_kind, source_id, origin, media_kind, name, ref_json, turn_id, message_id, shared_at, version
          )
          VALUES
            ('m-upd', 'thread-prune-acts', 'activity', 'act-dup-upd', 'tool', 'picture', 'a.png', ${inlineRef}, 'turn-done', NULL, ${NOW_ISO}, '1'),
            ('m-done', 'thread-prune-acts', 'activity', 'act-dup-done', 'tool', 'picture', 'a.png', ${inlineRef}, 'turn-done', NULL, ${NOW_ISO}, '1')
        `;

        // 2. ACP call with no tool.started: earliest tool.updated stays for timing, second dup pruned.
        const acpPayload = {
          itemType: "command_execution",
          toolCallId: "call-acp",
          title: "Run",
          data: { command: "ls" },
        };
        yield* insertAct({
          id: "act-acp-upd-1",
          turnId: "turn-done",
          kind: "tool.updated",
          payload: { ...acpPayload, status: "inProgress" },
          eventSeq: 100_005,
        });
        yield* insertAct({
          id: "act-acp-upd-2",
          turnId: "turn-done",
          kind: "tool.updated",
          payload: { ...acpPayload, status: "inProgress" },
          eventSeq: 100_006,
        });
        yield* insertAct({
          id: "act-acp-done",
          turnId: "turn-done",
          kind: "tool.completed",
          payload: { ...acpPayload, status: "completed" },
          eventSeq: 100_007,
        });

        // 3. tool.updated carrying data NOT in tool.completed -> MUST stay.
        yield* insertAct({
          id: "act-unique-start",
          turnId: "turn-done",
          kind: "tool.started",
          payload: { itemType: "command_execution", toolCallId: "call-unique" },
          eventSeq: 100_008,
        });
        yield* insertAct({
          id: "act-unique-upd",
          turnId: "turn-done",
          kind: "tool.updated",
          payload: {
            itemType: "command_execution",
            toolCallId: "call-unique",
            data: { extraError: "TypeError: boom" },
          },
          eventSeq: 100_009,
        });
        yield* insertAct({
          id: "act-unique-done",
          turnId: "turn-done",
          kind: "tool.completed",
          payload: { itemType: "command_execution", toolCallId: "call-unique", data: {} },
          eventSeq: 100_010,
        });

        // 4. tool.updated with media row NOT covered by tool.completed -> MUST stay.
        yield* insertAct({
          id: "act-uncov-start",
          turnId: "turn-done",
          kind: "tool.started",
          payload: { itemType: "mcp_tool_call", toolCallId: "call-uncov" },
          eventSeq: 100_011,
        });
        yield* insertAct({
          id: "act-uncov-upd",
          turnId: "turn-done",
          kind: "tool.updated",
          payload: { itemType: "mcp_tool_call", toolCallId: "call-uncov", data: { a: 1 } },
          eventSeq: 100_012,
        });
        yield* insertAct({
          id: "act-uncov-done",
          turnId: "turn-done",
          kind: "tool.completed",
          payload: { itemType: "mcp_tool_call", toolCallId: "call-uncov", data: { a: 1 } },
          eventSeq: 100_013,
        });
        yield* sql`
          INSERT INTO projection_thread_media (
            media_id, thread_id, source_kind, source_id, origin, media_kind, name, ref_json, turn_id, message_id, shared_at, version
          )
          VALUES
            ('m-uncov', 'thread-prune-acts', 'activity', 'act-uncov-upd', 'tool', 'picture', 'u.png', '{"kind":"inline","call":"call-uncov","index":0}', 'turn-done', NULL, ${NOW_ISO}, '1')
        `;

        // 5. Settled side turn (turn_id IS NULL, side_turn_id = 'side-done'): duplicate pruned.
        yield* insertAct({
          id: "act-side-start",
          turnId: null,
          sideTurnId: "side-done",
          kind: "tool.started",
          payload: { itemType: "mcp_tool_call", toolCallId: "call-side" },
          eventSeq: 100_014,
        });
        yield* insertAct({
          id: "act-side-upd",
          turnId: null,
          sideTurnId: "side-done",
          kind: "tool.updated",
          payload: { itemType: "mcp_tool_call", toolCallId: "call-side", data: { ok: true } },
          eventSeq: 100_015,
        });
        yield* insertAct({
          id: "act-side-done",
          turnId: null,
          sideTurnId: "side-done",
          kind: "tool.completed",
          payload: { itemType: "mcp_tool_call", toolCallId: "call-side", data: { ok: true } },
          eventSeq: 100_016,
        });

        // 6. Context-window updates: keep newest resolvable + malformed, drop older resolvable.
        yield* insertAct({
          id: "act-cw-1",
          turnId: "turn-done",
          kind: "context-window.updated",
          payload: { usedTokens: 1000, maxTokens: 100000 },
          eventSeq: 100_017,
        });
        yield* insertAct({
          id: "act-cw-bad",
          turnId: "turn-done",
          kind: "context-window.updated",
          payload: { usedTokens: 0 },
          eventSeq: 100_018,
        });
        yield* insertAct({
          id: "act-cw-2",
          turnId: "turn-done",
          kind: "context-window.updated",
          payload: { usedTokens: 2500, maxTokens: 100000 },
          eventSeq: 100_019,
        });

        // 7. Rate-limit updates: keep only newest 1.
        yield* insertAct({
          id: "act-rl-1",
          turnId: null,
          kind: "account.rate-limits.updated",
          payload: { rateLimits: { pct: 10 } },
          eventSeq: 100_020,
        });
        yield* insertAct({
          id: "act-rl-2",
          turnId: null,
          kind: "account.rate-limits.updated",
          payload: { rateLimits: { pct: 20 } },
          eventSeq: 100_021,
        });

        // 8. Running foreground turn + running side turn -> skipped until settled.
        yield* insertAct({
          id: "act-live-start",
          turnId: "turn-live",
          kind: "tool.started",
          payload: { itemType: "mcp_tool_call", toolCallId: "call-live" },
          eventSeq: 100_022,
        });
        yield* insertAct({
          id: "act-live-upd",
          turnId: "turn-live",
          kind: "tool.updated",
          payload: { itemType: "mcp_tool_call", toolCallId: "call-live", data: { v: 1 } },
          eventSeq: 100_023,
        });
        yield* insertAct({
          id: "act-live-done",
          turnId: "turn-live",
          kind: "tool.completed",
          payload: { itemType: "mcp_tool_call", toolCallId: "call-live", data: { v: 1 } },
          eventSeq: 100_024,
        });
        yield* insertAct({
          id: "act-sidelive-start",
          turnId: null,
          sideTurnId: "side-live",
          kind: "tool.started",
          payload: { itemType: "mcp_tool_call", toolCallId: "call-sidelive" },
          eventSeq: 100_025,
        });
        yield* insertAct({
          id: "act-sidelive-upd",
          turnId: null,
          sideTurnId: "side-live",
          kind: "tool.updated",
          payload: { itemType: "mcp_tool_call", toolCallId: "call-sidelive", data: { v: 2 } },
          eventSeq: 100_026,
        });
        yield* insertAct({
          id: "act-sidelive-done",
          turnId: null,
          sideTurnId: "side-live",
          kind: "tool.completed",
          payload: { itemType: "mcp_tool_call", toolCallId: "call-sidelive", data: { v: 2 } },
          eventSeq: 100_027,
        });

        yield* setProjectorCheckpoint(sql, 100_100);

        const first = yield* storageMaintenance.runOnce;
        // Pruned: act-dup-upd, act-acp-upd-2, act-side-upd, act-cw-1, act-rl-1 (5 rows) + m-upd (1 media)
        assert.equal(first.deletedProjectedActivities, 5);
        assert.equal(first.deletedProjectedMedia, 1);

        const remainingAfterFirst = yield* sql<{ readonly id: string }>`
          SELECT activity_id AS "id"
          FROM projection_thread_activities
          WHERE thread_id = 'thread-prune-acts'
        `;
        const ids1 = new Set(remainingAfterFirst.map((r) => r.id));
        assert.isFalse(ids1.has("act-dup-upd"));
        assert.isFalse(ids1.has("act-acp-upd-2"));
        assert.isFalse(ids1.has("act-side-upd"));
        assert.isFalse(ids1.has("act-cw-1"));
        assert.isFalse(ids1.has("act-rl-1"));
        // Preserved rows:
        assert.isTrue(ids1.has("act-dup-start"));
        assert.isTrue(ids1.has("act-dup-out"));
        assert.isTrue(ids1.has("act-dup-done"));
        assert.isTrue(ids1.has("act-acp-upd-1"));
        assert.isTrue(ids1.has("act-unique-upd"));
        assert.isTrue(ids1.has("act-uncov-upd"));
        assert.isTrue(ids1.has("act-cw-bad"));
        assert.isTrue(ids1.has("act-cw-2"));
        assert.isTrue(ids1.has("act-rl-2"));
        // Still-live turns untouched:
        assert.isTrue(ids1.has("act-live-upd"));
        assert.isTrue(ids1.has("act-sidelive-upd"));

        // Now settle both live turns and verify watermark did NOT skip them.
        yield* sql`
          UPDATE projection_turns SET state = 'completed'
          WHERE thread_id = 'thread-prune-acts' AND turn_id = 'turn-live'
        `;
        yield* sql`
          UPDATE projection_threads SET side_turn = NULL
          WHERE thread_id = 'thread-prune-acts'
        `;

        const second = yield* storageMaintenance.runOnce;
        assert.equal(second.deletedProjectedActivities, 2);
        const remainingAfterSecond = yield* sql<{ readonly id: string }>`
          SELECT activity_id AS "id"
          FROM projection_thread_activities
          WHERE thread_id = 'thread-prune-acts'
        `;
        const ids2 = new Set(remainingAfterSecond.map((r) => r.id));
        assert.isFalse(ids2.has("act-live-upd"));
        assert.isFalse(ids2.has("act-sidelive-upd"));

        // Third run is a no-op because watermark reached the end.
        const third = yield* storageMaintenance.runOnce;
        assert.equal(third.deletedProjectedActivities, 0);
      }),
  );

  it.effect(
    "preserves intermediate tool.updated rows with fewer keys than tool.completed, keeps live-turn rate-limit rows, and revisits legacy NULL-sequence rows after settlement",
    () =>
      Effect.gen(function* () {
        // Symmetric payload comparison: fewer keys on update must NOT match completion.
        assert.isFalse(
          isSupersededToolUpdatePayload(
            JSON.stringify({
              itemType: "command_execution",
              toolCallId: "call-1",
              status: "inProgress",
              data: { command: "ls" },
            }),
            JSON.stringify({
              itemType: "command_execution",
              toolCallId: "call-1",
              status: "completed",
              data: { command: "ls", exitCode: 0 },
            }),
          ),
        );
        assert.isTrue(
          isSupersededToolUpdatePayload(
            JSON.stringify({
              itemType: "command_execution",
              toolCallId: "call-1",
              status: "inProgress",
              data: { command: "ls", exitCode: 0 },
            }),
            JSON.stringify({
              itemType: "command_execution",
              toolCallId: "call-1",
              status: "completed",
              data: { command: "ls", exitCode: 0 },
            }),
          ),
        );

        const sql = yield* SqlClient.SqlClient;
        const storageMaintenance = yield* StorageMaintenance;

        yield* sql`
          INSERT INTO projection_projects (
            project_id, title, workspace_root, scripts_json, created_at, updated_at, deleted_at
          )
          VALUES ('proj-edge', 'P', '/tmp/p-edge', '[]', ${NOW_ISO}, ${NOW_ISO}, NULL)
        `;
        yield* sql`
          INSERT INTO projection_threads (
            thread_id, project_id, title, model_selection_json, runtime_mode, interaction_mode,
            branch, worktree_path, latest_turn_id, created_at, updated_at, deleted_at
          )
          VALUES
            ('thread-rl-live', 'proj-edge', 'RL', '{}', 'full-access', 'default', NULL, NULL, 'turn-rl-live', ${NOW_ISO}, ${NOW_ISO}, NULL),
            ('thread-legacy-live', 'proj-edge', 'Legacy', '{}', 'full-access', 'default', NULL, NULL, 'turn-legacy-live', ${NOW_ISO}, ${NOW_ISO}, NULL)
        `;
        yield* sql`
          INSERT INTO projection_turns (
            thread_id, turn_id, pending_message_id, assistant_message_id, state,
            requested_at, started_at, completed_at, checkpoint_files_json
          )
          VALUES
            ('thread-rl-live', 'turn-rl-done', NULL, NULL, 'completed', ${NOW_ISO}, ${NOW_ISO}, ${NOW_ISO}, '[]'),
            ('thread-rl-live', 'turn-rl-live', NULL, NULL, 'running', ${NOW_ISO}, ${NOW_ISO}, NULL, '[]'),
            ('thread-legacy-live', 'turn-legacy-live', NULL, NULL, 'running', ${NOW_ISO}, ${NOW_ISO}, NULL, '[]')
        `;

        // Rate-limit edge case: 1 settled reading + 2 live readings in running turn.
        // Both live readings must survive pass 1 until turn-rl-live settles.
        yield* sql`
          INSERT INTO projection_thread_activities (
            activity_id, thread_id, turn_id, tone, kind, summary, payload_json, sequence, created_at, event_sequence
          )
          VALUES
            ('rl-settled', 'thread-rl-live', 'turn-rl-done', 'info', 'account.rate-limits.updated', 'rl', '{"pct":10}', 1, ${NOW_ISO}, 10),
            ('rl-live-1', 'thread-rl-live', 'turn-rl-live', 'info', 'account.rate-limits.updated', 'rl', '{"pct":20}', 2, ${NOW_ISO}, 11),
            ('rl-live-2', 'thread-rl-live', 'turn-rl-live', 'info', 'account.rate-limits.updated', 'rl', '{"pct":30}', 3, ${NOW_ISO}, 12),
            -- Intermediate update with fewer keys than completion in settled turn -> preserved.
            ('cmd-start', 'thread-rl-live', 'turn-rl-done', 'tool', 'tool.started', 'cmd', '{"itemType":"command_execution","toolCallId":"cmd-1"}', 4, ${NOW_ISO}, 13),
            ('cmd-upd', 'thread-rl-live', 'turn-rl-done', 'tool', 'tool.updated', 'cmd', '{"itemType":"command_execution","toolCallId":"cmd-1","data":{"command":"ls"}}', 5, ${NOW_ISO}, 14),
            ('cmd-done', 'thread-rl-live', 'turn-rl-done', 'tool', 'tool.completed', 'cmd', '{"itemType":"command_execution","toolCallId":"cmd-1","data":{"command":"ls","exitCode":0}}', 6, ${NOW_ISO}, 15),
            -- Legacy event_sequence IS NULL rows in a running turn -> must NOT persist cursor until settled.
            ('leg-start', 'thread-legacy-live', 'turn-legacy-live', 'tool', 'tool.started', 'leg', '{"itemType":"mcp_tool_call","toolCallId":"leg-1"}', 1, ${NOW_ISO}, NULL),
            ('leg-upd', 'thread-legacy-live', 'turn-legacy-live', 'tool', 'tool.updated', 'leg', '{"itemType":"mcp_tool_call","toolCallId":"leg-1","data":{"v":1}}', 2, ${NOW_ISO}, NULL),
            ('leg-done', 'thread-legacy-live', 'turn-legacy-live', 'tool', 'tool.completed', 'leg', '{"itemType":"mcp_tool_call","toolCallId":"leg-1","data":{"v":1}}', 3, ${NOW_ISO}, NULL)
        `;
        yield* setProjectorCheckpoint(sql, 100);

        const pass1 = yield* storageMaintenance.runOnce;
        // Only rl-settled is pruned in pass 1; both live rl rows, cmd-upd, and all legacy live rows stay.
        assert.equal(pass1.deletedProjectedActivities, 1);

        const rlAfterPass1 = yield* sql<{ readonly id: string }>`
          SELECT activity_id AS "id" FROM projection_thread_activities WHERE thread_id = 'thread-rl-live'
        `;
        const rlIds1 = new Set(rlAfterPass1.map((row) => row.id));
        assert.isFalse(rlIds1.has("rl-settled"));
        assert.isTrue(rlIds1.has("rl-live-1"));
        assert.isTrue(rlIds1.has("rl-live-2"));
        assert.isTrue(rlIds1.has("cmd-upd"));

        const legacyAfterPass1 = yield* sql<{ readonly id: string }>`
          SELECT activity_id AS "id" FROM projection_thread_activities WHERE thread_id = 'thread-legacy-live'
        `;
        assert.isTrue(legacyAfterPass1.some((row) => row.id === "leg-upd"));

        const legacyCursorAfterPass1 = yield* sql<{ readonly count: number }>`
          SELECT COUNT(*) AS "count"
          FROM storage_maintenance_thread_cursors
          WHERE thread_id = 'thread-legacy-live'
        `;
        assert.equal(legacyCursorAfterPass1[0]?.count, 0);

        // Settle both live turns and run pass 2.
        yield* sql`
          UPDATE projection_turns SET state = 'completed'
          WHERE turn_id IN ('turn-rl-live', 'turn-legacy-live')
        `;

        const pass2 = yield* storageMaintenance.runOnce;
        // Now rl-live-1 and leg-upd are pruned.
        assert.equal(pass2.deletedProjectedActivities, 2);

        const rlAfterPass2 = yield* sql<{ readonly id: string }>`
          SELECT activity_id AS "id" FROM projection_thread_activities WHERE thread_id = 'thread-rl-live'
        `;
        const rlIds2 = new Set(rlAfterPass2.map((row) => row.id));
        assert.isFalse(rlIds2.has("rl-live-1"));
        assert.isTrue(rlIds2.has("rl-live-2"));
        assert.isTrue(rlIds2.has("cmd-upd"));

        const legacyAfterPass2 = yield* sql<{ readonly id: string }>`
          SELECT activity_id AS "id" FROM projection_thread_activities WHERE thread_id = 'thread-legacy-live'
        `;
        assert.isFalse(legacyAfterPass2.some((row) => row.id === "leg-upd"));

        const legacyCursorAfterPass2 = yield* sql<{ readonly count: number }>`
          SELECT COUNT(*) AS "count"
          FROM storage_maintenance_thread_cursors
          WHERE thread_id = 'thread-legacy-live'
        `;
        assert.equal(legacyCursorAfterPass2[0]?.count, 1);

        // The normal pass already covered these events while the thread was
        // recent. Once it ages out, revisit it exactly once, even after restart.
        const stale = new Date((yield* Clock.currentTimeMillis) - 20 * 86400000).toISOString();
        yield* sql`UPDATE projection_threads SET updated_at = ${stale} WHERE thread_id = 'thread-rl-live'`;
        yield* sql`UPDATE storage_maintenance_thread_cursors SET updated_at = ${stale} WHERE thread_id = 'thread-rl-live'`;
        const pass3 = yield* storageMaintenance.runOnce;
        assert.equal(pass3.historicalThreadsChecked, 1);
        assert.equal(pass3.deletedProjectedActivities, 1);
        assert.isAbove(pass3.databaseBytes, 0);
        assert.isAtMost(pass3.reusableBytes, pass3.databaseBytes);
        const survivors = yield* sql<{
          id: string;
        }>`SELECT activity_id AS id FROM projection_thread_activities
          WHERE thread_id = 'thread-rl-live' AND kind LIKE 'tool.%' ORDER BY sequence`;
        assert.deepEqual(
          survivors.map((entry) => entry.id),
          ["cmd-start", "cmd-done"],
        );
        assert.equal((yield* storageMaintenance.runOnce).historicalThreadsChecked, 0);
      }),
  );
});

it.layer(NodeServices.layer)("Sqlite incremental auto_vacuum on disk", (it) => {
  it.effect("enables incremental auto_vacuum and WAL on fresh file-backed databases", () =>
    Effect.gen(function* () {
      const tmpDir = yield* Effect.promise(() =>
        NodeFs.mkdtemp(NodePath.join(NodeOs.tmpdir(), "threadlines-sqlite-fresh-")),
      );
      try {
        const dbPath = NodePath.join(tmpDir, "state.sqlite");
        const modes = yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const autoVacuum = yield* sql<{ readonly mode: number }>`
            SELECT auto_vacuum AS "mode" FROM pragma_auto_vacuum
          `;
          const journalMode = yield* sql<{ readonly mode: string }>`
            SELECT journal_mode AS "mode" FROM pragma_journal_mode
          `;
          return {
            autoVacuum: autoVacuum[0]?.mode ?? -1,
            journalMode: (journalMode[0]?.mode ?? "").toLowerCase(),
          };
        }).pipe(Effect.provide(makeSqlitePersistenceLive(dbPath)));

        assert.equal(modes.autoVacuum, 2);
        assert.equal(modes.journalMode, "wal");
      } finally {
        yield* Effect.promise(() => NodeFs.rm(tmpDir, { recursive: true, force: true }));
      }
    }),
  );

  it.effect(
    "sets analysis_limit and steady-state mmap_size on disk and releases file locks cleanly on close",
    () =>
      Effect.gen(function* () {
        const tmpDir = yield* Effect.promise(() =>
          NodeFs.mkdtemp(NodePath.join(NodeOs.tmpdir(), "threadlines-sqlite-pragmas-")),
        );
        try {
          const dbPath = NodePath.join(tmpDir, "state.sqlite");
          const pragmas = yield* Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            const [analysisRow] = yield* sql<{ readonly analysis_limit: number }>`
              PRAGMA analysis_limit
            `;
            const [mmapRow] = yield* sql<{ readonly mmap_size: number }>`PRAGMA mmap_size`;
            return {
              analysisLimit: analysisRow?.analysis_limit ?? 0,
              mmapSize: mmapRow?.mmap_size ?? 0,
            };
          }).pipe(Effect.provide(makeSqlitePersistenceLive(dbPath)));

          assert.equal(pragmas.analysisLimit, DEFAULT_SQLITE_ANALYSIS_LIMIT);
          if (process.arch === "x64" || process.arch === "arm64") {
            assert.isAbove(pragmas.mmapSize, 0);
          }
          // Immediate unlink verifies mmap views and handles were released cleanly on scope close.
          yield* Effect.promise(() => NodeFs.unlink(dbPath));
        } finally {
          yield* Effect.promise(() => NodeFs.rm(tmpDir, { recursive: true, force: true }));
        }
      }),
  );
});
