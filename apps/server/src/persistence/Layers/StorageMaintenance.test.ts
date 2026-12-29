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
import * as Statement from "effect/sql/Statement";

import { StorageMaintenance } from "../Services/StorageMaintenance.ts";
import { SqliteWalCheckpointer } from "../walCheckpointer.ts";
import {
  COMPACT_ACTIVITY_PAYLOAD_MIN_BYTES,
  COMPACT_PAYLOAD_BATCH_MAX_BYTES,
  DELETE_BATCH_SIZE,
  isSupersededToolUpdatePayload,
  partitionPayloadCompactionBatches,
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

  it.effect(
    "prunes all per-thread projection tables and FTS5 rows for deleted threads while keeping remote-child delivery receipts and skipping write transactions on repeat runs",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const storageMaintenance = yield* StorageMaintenance;

        yield* sql`
          INSERT INTO projection_threads (
            thread_id, project_id, title, created_at, updated_at, deleted_at, model_selection_json
          )
          VALUES
            ('thread-del-full', 'proj-del', 'Deleted Full', ${NOW_ISO}, ${NOW_ISO}, ${NOW_ISO}, '{}'),
            ('thread-keep-full', 'proj-del', 'Alive Full', ${NOW_ISO}, ${NOW_ISO}, NULL, '{}')
        `;
        yield* insertEvent(sql, {
          sequence: 95_001,
          streamId: "thread-del-full",
          eventType: "thread.created",
        });
        yield* insertEvent(sql, {
          sequence: 95_002,
          streamId: "thread-del-full",
          eventType: "thread.deleted",
        });

        // Seed all 10 per-thread projection tables for both the deleted thread and the live thread.
        yield* sql`
          INSERT INTO projection_thread_messages (
            message_id, thread_id, turn_id, role, text, is_streaming, created_at, updated_at
          )
          VALUES
            ('msg-del-user', 'thread-del-full', 'turn-1', 'user', 'unique_deleted_fts_token', 0, ${NOW_ISO}, ${NOW_ISO}),
            ('child-report:req-remote-1', 'thread-del-full', 'turn-1', 'assistant', 'remote answer body', 0, ${NOW_ISO}, ${NOW_ISO}),
            ('msg-keep-user', 'thread-keep-full', 'turn-1', 'user', 'unique_alive_fts_token', 0, ${NOW_ISO}, ${NOW_ISO})
        `;
        yield* sql`
          INSERT INTO projection_thread_proposed_plans (
            plan_id, thread_id, turn_id, plan_markdown, created_at, updated_at
          )
          VALUES
            ('plan-del', 'thread-del-full', 'turn-1', '# Plan', ${NOW_ISO}, ${NOW_ISO}),
            ('plan-keep', 'thread-keep-full', 'turn-1', '# Keep', ${NOW_ISO}, ${NOW_ISO})
        `;
        // Migration 155's triggers number each new message and plan for agents' searches.
        const changeCount = sql<{ readonly count: number }>`
          SELECT COUNT(*) AS "count" FROM chat_message_changes
          WHERE item_id IN (
            'msg-del-user', 'child-report:req-remote-1', 'plan:plan-del',
            'msg-keep-user', 'plan:plan-keep'
          )
        `;
        assert.equal((yield* changeCount)[0]?.count, 5);
        yield* sql`
          INSERT INTO projection_turns (
            thread_id, turn_id, state, requested_at, checkpoint_files_json
          )
          VALUES
            ('thread-del-full', 'turn-del', 'completed', ${NOW_ISO}, '[]'),
            ('thread-keep-full', 'turn-keep', 'completed', ${NOW_ISO}, '[]')
        `;
        yield* sql`
          INSERT INTO projection_thread_sessions (
            thread_id, status, updated_at
          )
          VALUES
            ('thread-del-full', 'idle', ${NOW_ISO}),
            ('thread-keep-full', 'idle', ${NOW_ISO})
        `;
        yield* sql`
          INSERT INTO projection_pending_approvals (
            request_id, thread_id, turn_id, status, created_at
          )
          VALUES
            ('appr-del', 'thread-del-full', 'turn-1', 'resolved', ${NOW_ISO}),
            ('appr-keep', 'thread-keep-full', 'turn-1', 'resolved', ${NOW_ISO})
        `;
        yield* sql`
          INSERT INTO projection_thread_pages (
            thread_id, page_id, turn_id, version_id, version, title, kind, height, created_at, updated_at
          )
          VALUES
            ('thread-del-full', 'p1', 'turn-1', 'v1', 1, 'Page', 'html', 200, ${NOW_ISO}, ${NOW_ISO}),
            ('thread-keep-full', 'p1', 'turn-1', 'v1', 1, 'Page', 'html', 200, ${NOW_ISO}, ${NOW_ISO})
        `;
        yield* sql`
          INSERT INTO projection_thread_command_requests (thread_id, request_id, request_json)
          VALUES
            ('thread-del-full', 'cr1', '{}'),
            ('thread-keep-full', 'cr1', '{}')
        `;
        yield* sql`
          INSERT INTO projection_thread_command_runs (thread_id, run_id, run_json, output)
          VALUES
            ('thread-del-full', 'run1', '{}', 'out'),
            ('thread-keep-full', 'run1', '{}', 'out')
        `;
        yield* sql`
          INSERT INTO projection_thread_subagents (
            thread_id, subagent_id, status, created_at, updated_at
          )
          VALUES
            ('thread-del-full', 'sub1', 'completed', ${NOW_ISO}, ${NOW_ISO}),
            ('thread-keep-full', 'sub1', 'completed', ${NOW_ISO}, ${NOW_ISO})
        `;
        yield* sql`
          INSERT INTO projection_thread_workflow_runs (
            thread_id, task_id, status, started_at, run_json, updated_at
          )
          VALUES
            ('thread-del-full', 'wf1', 'completed', ${NOW_ISO}, '{}', ${NOW_ISO}),
            ('thread-keep-full', 'wf1', 'completed', ${NOW_ISO}, '{}', ${NOW_ISO})
        `;
        yield* setProjectorCheckpoint(sql, 95_010);

        const report1 = yield* storageMaintenance.runOnce;
        assert.equal(report1.deletedProjectedMessages, 2);
        assert.equal(report1.deletedProjectedThreadRows, 9);

        // Deleted thread header and tombstone stay intact.
        const headerRows = yield* sql<{ readonly count: number }>`
          SELECT COUNT(*) AS "count" FROM projection_threads WHERE thread_id = 'thread-del-full'
        `;
        assert.equal(headerRows[0]?.count, 1);

        // FTS5 index no longer matches deleted message text, while live thread stays searchable.
        const deletedFts = yield* sql<{ readonly count: number }>`
          SELECT COUNT(*) AS "count" FROM projection_thread_messages_fts
          WHERE projection_thread_messages_fts MATCH 'unique_deleted_fts_token'
        `;
        const aliveFts = yield* sql<{ readonly count: number }>`
          SELECT COUNT(*) AS "count" FROM projection_thread_messages_fts
          WHERE projection_thread_messages_fts MATCH 'unique_alive_fts_token'
        `;
        assert.equal(deletedFts[0]?.count, 0);
        assert.equal(aliveFts[0]?.count, 1);

        // Remote-child delivery receipt survived message pruning; normal message did not.
        const receipts = yield* sql<{ readonly messageId: string }>`
          SELECT message_id AS "messageId" FROM deleted_child_report_receipts
        `;
        assert.deepEqual(
          receipts.map((row) => row.messageId),
          ["child-report:req-remote-1"],
        );

        // Every per-thread projection table is empty for thread-del-full and intact for thread-keep-full.
        for (const table of [
          "projection_thread_messages",
          "projection_thread_proposed_plans",
          "projection_turns",
          "projection_thread_sessions",
          "projection_pending_approvals",
          "projection_thread_pages",
          "projection_thread_command_requests",
          "projection_thread_command_runs",
          "projection_thread_subagents",
          "projection_thread_workflow_runs",
        ]) {
          const [delCount] = yield* sql.unsafe<{ readonly count: number }>(
            `SELECT COUNT(*) AS "count" FROM ${table} WHERE thread_id = ?`,
            ["thread-del-full"],
          );
          const [keepCount] = yield* sql.unsafe<{ readonly count: number }>(
            `SELECT COUNT(*) AS "count" FROM ${table} WHERE thread_id = ?`,
            ["thread-keep-full"],
          );
          assert.equal(delCount?.count, 0, `${table} should be empty for deleted thread`);
          assert.equal(keepCount?.count, 1, `${table} should remain intact for live thread`);
        }

        assert.equal((yield* changeCount)[0]?.count, 2);

        // Second pass must execute zero DELETE statements against already-cleaned deleted threads.
        const executedDeletes: string[] = [];
        const report2 = yield* storageMaintenance.runOnce.pipe(
          Effect.provideService(Statement.CurrentTransformer, (statement) => {
            const [compiled] = statement.compile();
            if (
              /^\s*DELETE\b/i.test(compiled) &&
              !compiled.includes("orchestration_command_receipts")
            ) {
              executedDeletes.push(compiled);
            }
            return Effect.succeed(statement);
          }),
        );
        assert.equal(report2.deletedProjectedMessages, 0);
        assert.equal(report2.deletedProjectedThreadRows, 0);
        assert.deepEqual(executedDeletes, []);

        // Verify the 15-table EXISTS probe uses an index on every table (no full table SCAN).
        const probePlan = yield* sql<{ readonly detail: string }>`
          EXPLAIN QUERY PLAN
          SELECT
            EXISTS(SELECT 1 FROM orchestration_events WHERE aggregate_kind = 'thread' AND stream_id = 'thread-del-full' AND sequence < 95002 LIMIT 1),
            EXISTS(SELECT 1 FROM checkpoint_diff_blobs WHERE thread_id = 'thread-del-full' LIMIT 1),
            EXISTS(SELECT 1 FROM projection_thread_media WHERE thread_id = 'thread-del-full' LIMIT 1),
            EXISTS(SELECT 1 FROM projection_thread_activities WHERE thread_id = 'thread-del-full' LIMIT 1),
            EXISTS(SELECT 1 FROM projection_thread_messages WHERE thread_id = 'thread-del-full' LIMIT 1),
            EXISTS(SELECT 1 FROM projection_thread_proposed_plans WHERE thread_id = 'thread-del-full' LIMIT 1),
            EXISTS(SELECT 1 FROM projection_turns WHERE thread_id = 'thread-del-full' LIMIT 1),
            EXISTS(SELECT 1 FROM projection_thread_sessions WHERE thread_id = 'thread-del-full' LIMIT 1),
            EXISTS(SELECT 1 FROM projection_pending_approvals WHERE thread_id = 'thread-del-full' LIMIT 1),
            EXISTS(SELECT 1 FROM projection_thread_pages WHERE thread_id = 'thread-del-full' LIMIT 1),
            EXISTS(SELECT 1 FROM projection_thread_command_requests WHERE thread_id = 'thread-del-full' LIMIT 1),
            EXISTS(SELECT 1 FROM projection_thread_command_runs WHERE thread_id = 'thread-del-full' LIMIT 1),
            EXISTS(SELECT 1 FROM projection_thread_subagents WHERE thread_id = 'thread-del-full' LIMIT 1),
            EXISTS(SELECT 1 FROM projection_thread_workflow_runs WHERE thread_id = 'thread-del-full' LIMIT 1),
            EXISTS(SELECT 1 FROM storage_maintenance_thread_cursors WHERE thread_id = 'thread-del-full' LIMIT 1)
        `;
        const fullScans = probePlan
          .map((row) => row.detail)
          .filter((detail) => /\bSCAN\b(?!\s+CONSTANT ROW\b)/i.test(detail));
        assert.deepEqual(fullScans, []);
      }),
  );

  it.effect(
    "compacts oversized historical tool.* payloads in byte-bounded batches without disturbing checkpoint lists, images, or historical cursor timestamps",
    () =>
      Effect.gen(function* () {
        // Pure batching guard: 2 MiB screenshots are processed 1 row per batch.
        const batches = partitionPayloadCompactionBatches([
          { id: "a", payloadBytes: 2 * 1024 * 1024 },
          { id: "b", payloadBytes: 2 * 1024 * 1024 },
          { id: "c", payloadBytes: 100 * 1024 },
          { id: "d", payloadBytes: 100 * 1024 },
        ]);
        assert.deepEqual(
          batches.map((b) => b.map((entry) => entry.id)),
          [["a"], ["b"], ["c", "d"]],
        );

        const sql = yield* SqlClient.SqlClient;
        const storageMaintenance = yield* StorageMaintenance;
        const recentIso = new Date((yield* Clock.currentTimeMillis) - 2 * 86_400_000).toISOString();

        yield* sql`
          INSERT INTO projection_threads (
            thread_id, project_id, title, created_at, updated_at, model_selection_json
          )
          VALUES ('thread-compact-acts', 'proj-cmp', 'Compact Acts', ${recentIso}, ${recentIso}, '{}')
        `;
        yield* sql`
          INSERT INTO projection_turns (
            thread_id, turn_id, state, requested_at, completed_at, checkpoint_files_json
          )
          VALUES ('thread-compact-acts', 'turn-cmp-1', 'completed', ${recentIso}, ${recentIso}, '[]')
        `;

        const bigStdout = Array.from({ length: 400 }, (_, i) => `output line ${i}`).join("\n");
        assert.isAbove(bigStdout.length, COMPACT_ACTIVITY_PAYLOAD_MIN_BYTES);
        // 1,500-char ASCII old_string sits between 1,200 and 2,048 bytes and must still be compacted.
        const mediumOldString = "a".repeat(1_500);
        const hundredFiles = Array.from({ length: 100 }, (_, i) => ({
          path: `src/f-${i}.ts`,
          additions: 1,
          deletions: 0,
        }));
        const imageData = `iVBORw0KGgo${"A".repeat(4_500)}`;

        yield* sql`
          INSERT INTO projection_thread_activities (
            activity_id, thread_id, turn_id, tone, kind, summary, payload_json, sequence, created_at, event_sequence
          )
          VALUES
            (
              'act-big-stdout',
              'thread-compact-acts',
              'turn-cmp-1',
              'tool',
              'tool.completed',
              'Ran command',
              ${JSON.stringify({ itemType: "command_execution", data: { item: { stdout: bigStdout } } })},
              1,
              ${recentIso},
              101001
            ),
            (
              'act-big-edit',
              'thread-compact-acts',
              'turn-cmp-1',
              'tool',
              'tool.started',
              'Edit',
              ${JSON.stringify({ itemType: "file_change", data: { input: { old_string: mediumOldString } } })},
              2,
              ${recentIso},
              101002
            ),
            (
              'checkpoint-files:thread-compact-acts:turn-cmp-1:1',
              'thread-compact-acts',
              'turn-cmp-1',
              'tool',
              'tool.completed',
              'Changed files',
              ${JSON.stringify({ itemType: "file_change", data: { files: hundredFiles } })},
              3,
              ${recentIso},
              101003
            ),
            (
              'act-screenshot',
              'thread-compact-acts',
              'turn-cmp-1',
              'tool',
              'tool.completed',
              'Screenshot',
              ${JSON.stringify({
                itemType: "mcp_tool_call",
                data: {
                  result: {
                    content: [
                      {
                        type: "image",
                        source: { type: "base64", media_type: "image/png", data: imageData },
                      },
                    ],
                  },
                },
              })},
              4,
              ${recentIso},
              101004
            )
        `;
        yield* setProjectorCheckpoint(sql, 101_010);

        const pass1 = yield* storageMaintenance.runOnce;
        assert.equal(pass1.compactedProjectedActivities, 2);
        assert.isAbove(pass1.compactedActivityBytes, 4_000);

        const rows = yield* sql<{ readonly id: string; readonly payloadJson: string }>`
          SELECT activity_id AS "id", payload_json AS "payloadJson"
          FROM projection_thread_activities
          WHERE thread_id = 'thread-compact-acts'
        `;
        const byId = new Map(rows.map((r) => [r.id, JSON.parse(r.payloadJson) as any] as const));
        assert.isAtMost(byId.get("act-big-stdout").data.item.stdout.length, 1_200);
        assert.isAtMost(byId.get("act-big-edit").data.input.old_string.length, 1_200);
        assert.equal(
          byId.get("checkpoint-files:thread-compact-acts:turn-cmp-1:1").data.files.length,
          100,
        );
        assert.equal(byId.get("act-screenshot").data.result.content[0].source.data, imageData);

        // Second pass skips the already-compacted thread.
        const pass2 = yield* storageMaintenance.runOnce;
        assert.equal(pass2.compactedProjectedActivities, 0);
        assert.equal(pass2.compactedActivityBytes, 0);

        // Compaction updates only compacted_through_event_sequence, leaving
        // pruning cursor fields (updated_at / pruned_through_event_sequence) intact.
        const agedCursorIso = new Date(
          (yield* Clock.currentTimeMillis) - 20 * 86_400_000,
        ).toISOString();
        yield* sql`
          UPDATE storage_maintenance_thread_cursors
          SET updated_at = ${agedCursorIso}
          WHERE thread_id = 'thread-compact-acts'
        `;
        yield* sql`
          INSERT INTO projection_thread_activities (
            activity_id, thread_id, turn_id, tone, kind, summary, payload_json, sequence, created_at, event_sequence
          )
          VALUES (
            'act-big-stdout-2',
            'thread-compact-acts',
            'turn-cmp-1',
            'tool',
            'tool.completed',
            'Ran command 2',
            ${JSON.stringify({ itemType: "command_execution", data: { item: { stdout: bigStdout } } })},
            5,
            ${recentIso},
            101015
          )
        `;
        yield* setProjectorCheckpoint(sql, 101_020);
        yield* sql`
          UPDATE storage_maintenance_thread_cursors
          SET pruned_through_event_sequence = 101020
          WHERE thread_id = 'thread-compact-acts'
        `;
        const pass3 = yield* storageMaintenance.runOnce;
        assert.equal(pass3.compactedProjectedActivities, 1);
        const [cursorAfterCompact] = yield* sql<{
          readonly updatedAt: string;
          readonly compactedThrough: number | null;
        }>`
          SELECT
            updated_at AS "updatedAt",
            compacted_through_event_sequence AS "compactedThrough"
          FROM storage_maintenance_thread_cursors
          WHERE thread_id = 'thread-compact-acts'
        `;
        assert.equal(cursorAfterCompact?.updatedAt, agedCursorIso);
        assert.equal(cursorAfterCompact?.compactedThrough, 101_015);
      }),
  );

  it.effect("compacts nothing over a step that changed after it was read", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const storageMaintenance = yield* StorageMaintenance;
      const recentIso = new Date(yield* Clock.currentTimeMillis).toISOString();
      const payload = JSON.stringify({
        itemType: "command_execution",
        data: { item: { stdout: "x".repeat(COMPACT_ACTIVITY_PAYLOAD_MIN_BYTES * 2) } },
      });
      yield* sql`
        INSERT INTO projection_threads (
          thread_id, project_id, title, created_at, updated_at, model_selection_json
        )
        VALUES ('thread-race', 'proj-1', 'Race', ${recentIso}, ${recentIso}, '{}')
      `;
      yield* sql`
        INSERT INTO projection_turns (
          thread_id, turn_id, state, requested_at, checkpoint_files_json
        )
        VALUES ('thread-race', 'turn-race', 'completed', ${recentIso}, '[]')
      `;
      yield* sql`
        INSERT INTO projection_thread_activities (
          activity_id, thread_id, turn_id, tone, kind, summary, payload_json, sequence,
          created_at, event_sequence
        )
        VALUES
          ('race-1', 'thread-race', 'turn-race', 'tool', 'tool.completed', 'a', ${payload}, 1, ${recentIso}, 101101),
          ('race-2', 'thread-race', 'turn-race', 'tool', 'tool.completed', 'b', ${payload}, 2, ${recentIso}, 101102)
      `;
      // Stands in for the move of old pictures: it changes the second step
      // after both were read.
      yield* sql`
        CREATE TRIGGER race AFTER UPDATE OF payload_json ON projection_thread_activities
        WHEN NEW.activity_id = 'race-1'
        BEGIN
          UPDATE projection_thread_activities SET payload_json = '{"moved":true}'
          WHERE activity_id = 'race-2';
        END
      `;
      yield* setProjectorCheckpoint(sql, 101_110);
      yield* storageMaintenance.runOnce.pipe(Effect.ensuring(Effect.orDie(sql`DROP TRIGGER race`)));

      const rows = yield* sql<{ readonly payloadJson: string }>`
        SELECT payload_json AS "payloadJson" FROM projection_thread_activities
        WHERE thread_id = 'thread-race' ORDER BY activity_id
      `;
      assert.isBelow(rows[0]!.payloadJson.length, payload.length);
      assert.equal(rows[1]!.payloadJson, '{"moved":true}');
    }),
  );

  it.effect(
    "supports unbounded offline run() caps while preserving the 25-thread background cap and not inserting cursors for un-pruned threads",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const storageMaintenance = yield* StorageMaintenance;
        const staleIso = new Date((yield* Clock.currentTimeMillis) - 20 * 86_400_000).toISOString();
        const threadCount = DELETE_BATCH_SIZE + 5;
        const bigOutput = "z".repeat(4_000);

        for (let i = 0; i < threadCount; i += 1) {
          const threadId = `thread-bulk-${i}`;
          yield* sql`
            INSERT INTO projection_threads (
              thread_id, project_id, title, created_at, updated_at, model_selection_json
            )
            VALUES (${threadId}, 'proj-bulk', 'Bulk', ${staleIso}, ${staleIso}, '{}')
          `;
          yield* sql`
            INSERT INTO projection_thread_activities (
              activity_id, thread_id, turn_id, tone, kind, summary, payload_json, sequence, created_at, event_sequence
            )
            VALUES (
              ${`act-bulk-${i}`},
              ${threadId},
              'turn-1',
              'tool',
              'tool.completed',
              'Run',
              ${JSON.stringify({ itemType: "command_execution", data: { item: { stdout: bigOutput } } })},
              1,
              ${staleIso},
              ${200_000 + i}
            )
          `;
        }
        yield* setProjectorCheckpoint(sql, 200_500);

        // Background runOnce honors the 25-thread historical cap and compaction must NOT
        // create cursor rows for the remaining 5 threads (which would skip their historical pass).
        const backgroundReport = yield* storageMaintenance.runOnce;
        assert.equal(backgroundReport.historicalThreadsChecked, DELETE_BATCH_SIZE);
        assert.equal(backgroundReport.compactedProjectedActivities, DELETE_BATCH_SIZE);
        const [cursorCountAfterBg] = yield* sql<{ readonly count: number }>`
          SELECT COUNT(*) AS "count"
          FROM storage_maintenance_thread_cursors
          WHERE thread_id LIKE 'thread-bulk-%'
        `;
        assert.equal(cursorCountAfterBg?.count, DELETE_BATCH_SIZE);

        // Offline unbounded run() finishes the remaining 5 threads without incremental_vacuum.
        const offlineReport = yield* storageMaintenance.run({
          historicalThreadLimit: Number.POSITIVE_INFINITY,
          compactionThreadLimit: Number.POSITIVE_INFINITY,
          skipIncrementalVacuum: true,
          maxDurationMillis: Number.POSITIVE_INFINITY,
        });
        assert.equal(offlineReport.historicalThreadsChecked, 5);
        assert.equal(offlineReport.compactedProjectedActivities, 5);
        assert.equal(offlineReport.reclaimedPages, 0);
        assert.equal(offlineReport.budgetExhausted, false);
      }),
  );

  it.effect(
    "resumes intra-thread payload compaction safely when slice budget expires mid-thread",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const storageMaintenance = yield* StorageMaintenance;
        const baseClock = yield* Clock.Clock;
        const nowIso = DateTime.formatIso(DateTime.makeUnsafe(yield* Clock.currentTimeMillis));

        const threadId = "thread-intra-compact";
        yield* sql`
          INSERT INTO projection_threads (thread_id, project_id, title, created_at, updated_at, model_selection_json)
          VALUES (${threadId}, 'proj-compact', 'Large compaction thread', ${nowIso}, ${nowIso}, '{}')
        `;
        yield* sql`
          INSERT INTO storage_maintenance_thread_cursors (thread_id, pruned_through_event_sequence, updated_at)
          VALUES (${threadId}, 400040, ${nowIso})
        `;

        // Four oversized payloads, each larger than half COMPACT_PAYLOAD_BATCH_MAX_BYTES so
        // partitionPayloadCompactionBatches splits them into separate batches.
        const hugeOutput = "z".repeat(Math.floor(COMPACT_PAYLOAD_BATCH_MAX_BYTES * 0.65));
        const sequences = [400_010, 400_020, 400_030, 400_040] as const;
        for (let i = 0; i < sequences.length; i += 1) {
          yield* sql`
            INSERT INTO projection_thread_activities (
              activity_id, thread_id, turn_id, tone, kind, summary, payload_json, sequence, created_at, event_sequence
            )
            VALUES (
              ${`act-intra-compact-${i}`},
              ${threadId},
              'turn-1',
              'tool',
              'tool.completed',
              'Run',
              ${JSON.stringify({ itemType: "command_execution", data: { item: { stdout: hugeOutput } } })},
              ${i + 1},
              ${nowIso},
              ${sequences[i]}
            )
          `;
        }
        yield* setProjectorCheckpoint(sql, 400_050);

        let virtualNowMs = 1_000_000;
        let compactionUpdatesSeen = 0;
        const steppingClock: Clock.Clock = {
          ...baseClock,
          currentTimeMillis: Effect.sync(() => virtualNowMs),
          currentTimeMillisUnsafe: () => virtualNowMs,
        };
        const advanceOnFirstCompactionUpdate: Statement.Transformer = (statement) => {
          const [query] = statement.compile();
          if (query.includes("UPDATE projection_thread_activities")) {
            compactionUpdatesSeen += 1;
            if (compactionUpdatesSeen === 1) {
              virtualNowMs += 500;
            }
          }
          return Effect.succeed(statement);
        };

        const pass1 = yield* storageMaintenance
          .run({ maxDurationMillis: 600 })
          .pipe(
            Effect.provideService(Clock.Clock, steppingClock),
            Effect.provideService(Statement.CurrentTransformer, advanceOnFirstCompactionUpdate),
          );

        assert.equal(pass1.budgetExhausted, true);
        assert.equal(pass1.madeProgress, true);
        assert.equal(pass1.compactedProjectedActivities, 1);
        assert.equal(pass1.compactedCursorThreadsAdvanced, 1);
        assert.isAtLeast(pass1.stageDurationMillis.payloadCompaction, 500);

        const [cursorAfterPass1] = yield* sql<{ readonly compacted: number | null }>`
          SELECT compacted_through_event_sequence AS "compacted"
          FROM storage_maintenance_thread_cursors
          WHERE thread_id = ${threadId}
        `;
        // Cursor must advance strictly before the second (unfinished) batch at seq 400_020.
        assert.equal(cursorAfterPass1?.compacted, 400_019);

        // Pass 2 resumes from the durable cursor and finishes the remaining 3 payloads.
        const pass2 = yield* storageMaintenance.run({ maxDurationMillis: 60_000 });
        assert.equal(pass2.budgetExhausted, false);
        assert.equal(pass2.compactedProjectedActivities, 3);
        const [cursorAfterPass2] = yield* sql<{ readonly compacted: number | null }>`
          SELECT compacted_through_event_sequence AS "compacted"
          FROM storage_maintenance_thread_cursors
          WHERE thread_id = ${threadId}
        `;
        assert.equal(cursorAfterPass2?.compacted, 400_040);
      }),
  );

  it.effect(
    "resumes intra-thread superseded-activity pruning safely between turns without skipping unfinished turns",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const storageMaintenance = yield* StorageMaintenance;
        const baseClock = yield* Clock.Clock;
        const nowIso = DateTime.formatIso(DateTime.makeUnsafe(yield* Clock.currentTimeMillis));

        const threadId = "thread-intra-prune";
        yield* sql`
          INSERT INTO projection_threads (thread_id, project_id, title, created_at, updated_at, model_selection_json)
          VALUES (${threadId}, 'proj-prune', 'Multi-turn thread', ${nowIso}, ${nowIso}, '{}')
        `;

        const payload = JSON.stringify({
          itemType: "file_read",
          toolCallId: "tc-1",
          data: { path: "README.md" },
        });
        // Three settled turns, each with tool.started + superseded tool.updated + tool.completed.
        const turns = [
          { turnId: "t1", baseSeq: 500_010 },
          { turnId: "t2", baseSeq: 500_020 },
          { turnId: "t3", baseSeq: 500_030 },
        ] as const;
        for (const t of turns) {
          for (const [offset, kind] of [
            [0, "tool.started"],
            [1, "tool.updated"],
            [2, "tool.completed"],
          ] as const) {
            yield* sql`
              INSERT INTO projection_thread_activities (
                activity_id, thread_id, turn_id, tone, kind, summary, payload_json, sequence, created_at, event_sequence
              )
              VALUES (
                ${`act-${t.turnId}-${kind}`},
                ${threadId},
                ${t.turnId},
                'tool',
                ${kind},
                'Read',
                ${payload},
                ${offset + 1},
                ${nowIso},
                ${t.baseSeq + offset}
              )
            `;
          }
        }
        yield* setProjectorCheckpoint(sql, 500_050);

        let virtualNowMs = 2_000_000;
        let activityDeletesSeen = 0;
        const steppingClock: Clock.Clock = {
          ...baseClock,
          currentTimeMillis: Effect.sync(() => virtualNowMs),
          currentTimeMillisUnsafe: () => virtualNowMs,
        };
        const advanceAfterFirstTurnDelete: Statement.Transformer = (statement) => {
          const [query] = statement.compile();
          if (query.includes("DELETE FROM projection_thread_activities")) {
            activityDeletesSeen += 1;
            if (activityDeletesSeen === 1) {
              virtualNowMs += 500;
            }
          }
          return Effect.succeed(statement);
        };

        const pass1 = yield* storageMaintenance
          .run({ maxDurationMillis: 600 })
          .pipe(
            Effect.provideService(Clock.Clock, steppingClock),
            Effect.provideService(Statement.CurrentTransformer, advanceAfterFirstTurnDelete),
          );

        assert.equal(pass1.budgetExhausted, true);
        assert.equal(pass1.madeProgress, true);
        assert.equal(pass1.deletedProjectedActivities, 1);
        assert.equal(pass1.prunedCursorThreadsAdvanced, 1);

        // Cursor must advance strictly before turn 2's first candidate sequence (500_021).
        const [cursorAfterPass1] = yield* sql<{ readonly seq: number | null }>`
          SELECT pruned_through_event_sequence AS "seq"
          FROM storage_maintenance_thread_cursors
          WHERE thread_id = ${threadId}
        `;
        assert.equal(cursorAfterPass1?.seq, 500_020);

        // Pass 2 resumes and deletes the superseded updates from turns 2 and 3.
        const pass2 = yield* storageMaintenance.run({ maxDurationMillis: 60_000 });
        assert.equal(pass2.budgetExhausted, false);
        assert.equal(pass2.deletedProjectedActivities, 2);
        const [cursorAfterPass2] = yield* sql<{ readonly seq: number | null }>`
          SELECT pruned_through_event_sequence AS "seq"
          FROM storage_maintenance_thread_cursors
          WHERE thread_id = ${threadId}
        `;
        assert.equal(cursorAfterPass2?.seq, 500_032);
      }),
  );

  it.effect(
    "rotates deleted-thread resume cursor past already-cleaned tombstones and rotates stages to prevent starvation",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const storageMaintenance = yield* StorageMaintenance;
        const baseClock = yield* Clock.Clock;
        const nowMillis = yield* Clock.currentTimeMillis;
        const oldReceiptIso = DateTime.formatIso(DateTime.makeUnsafe(nowMillis - 14 * 86_400_000));

        // Insert > 25 expired receipts so Stage 1 runs multiple batches.
        for (let i = 0; i < DELETE_BATCH_SIZE + 5; i += 1) {
          yield* insertReceipt(sql, {
            commandId: `cmd-starve-${i}`,
            acceptedAt: oldReceiptIso,
          });
        }
        // Insert two already-clean deleted tombstones plus a third deleted thread with events.
        yield* insertEvent(sql, {
          sequence: 600_010,
          streamId: "deleted-clean-1",
          eventType: "thread.deleted",
        });
        yield* insertEvent(sql, {
          sequence: 600_020,
          streamId: "deleted-clean-2",
          eventType: "thread.deleted",
        });
        yield* insertEvent(sql, {
          sequence: 600_025,
          streamId: "deleted-dirty-3",
          eventType: "thread.created",
        });
        yield* insertEvent(sql, {
          sequence: 600_030,
          streamId: "deleted-dirty-3",
          eventType: "thread.deleted",
        });
        yield* setProjectorCheckpoint(sql, 600_050);

        // Pass 1: Stage 1 (expiredReceipts) overshoots the entire 600 ms budget on its first batch,
        // so Stage 2 (deletedThreads) is skipped on Pass 1.
        let virtualNowMs = 3_000_000;
        let receiptDeletesSeen = 0;
        const steppingClock: Clock.Clock = {
          ...baseClock,
          currentTimeMillis: Effect.sync(() => virtualNowMs),
          currentTimeMillisUnsafe: () => virtualNowMs,
        };
        const overshootStage1: Statement.Transformer = (statement) => {
          const [query] = statement.compile();
          if (query.includes("DELETE FROM orchestration_command_receipts")) {
            receiptDeletesSeen += 1;
            if (receiptDeletesSeen === 1) {
              virtualNowMs += 700;
            }
          }
          return Effect.succeed(statement);
        };

        const pass1 = yield* storageMaintenance
          .run({ maxDurationMillis: 600 })
          .pipe(
            Effect.provideService(Clock.Clock, steppingClock),
            Effect.provideService(Statement.CurrentTransformer, overshootStage1),
          );
        assert.equal(pass1.budgetExhausted, true);
        assert.equal(pass1.deletedReceipts, DELETE_BATCH_SIZE);
        assert.equal(pass1.deletedThreadEvents, 0);

        // Pass 2: Stage rotation starts at Stage 2 (deletedThreads). Even if probing the first
        // tombstone exhausts deletedThreads' budget, Pass 2 records the resume cursor and madeProgress.
        let tombstoneProbesSeen = 0;
        const slowFirstTombstoneProbe: Statement.Transformer = (statement) => {
          const [query] = statement.compile();
          if (query.includes('AS "hasEvents"')) {
            tombstoneProbesSeen += 1;
            if (tombstoneProbesSeen === 1) {
              virtualNowMs += 500;
            }
          }
          return Effect.succeed(statement);
        };
        const pass2 = yield* storageMaintenance
          .run({ maxDurationMillis: 600 })
          .pipe(
            Effect.provideService(Clock.Clock, steppingClock),
            Effect.provideService(Statement.CurrentTransformer, slowFirstTombstoneProbe),
          );
        assert.equal(pass2.budgetExhausted, true);
        assert.equal(pass2.madeProgress, true);
        assert.equal(tombstoneProbesSeen, 1);
        // Equal-share budgeting still left time for Stage 1 to finish the remaining 5 receipts.
        assert.equal(pass2.deletedReceipts, 5);

        // Pass 3 resumes past deleted-clean-1 and cleans deleted-dirty-3.
        const pass3 = yield* storageMaintenance.run({ maxDurationMillis: 60_000 });
        assert.equal(pass3.budgetExhausted, false);
        assert.equal(pass3.deletedThreadEvents, 1);
        assert.equal(pass3.deletedReceipts, 0);
        assert.equal(yield* countEvents(sql, "deleted-dirty-3"), 1);
      }),
  );

  it.effect(
    "completes clean tombstone sweeps under repeated fixed budgets without looping on the 5-minute schedule",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const storageMaintenance = yield* StorageMaintenance;
        const baseClock = yield* Clock.Clock;

        for (let i = 0; i < 4; i += 1) {
          yield* insertEvent(sql, {
            sequence: 700_010 + i * 10,
            streamId: `clean-tombstone-${i}`,
            eventType: "thread.deleted",
          });
        }
        yield* setProjectorCheckpoint(sql, 700_100);

        let virtualNowMs = Date.UTC(2026, 6, 3, 12, 0, 0);
        let probesInPass = 0;
        const steppingClock: Clock.Clock = {
          ...baseClock,
          currentTimeMillis: Effect.sync(() => virtualNowMs),
          currentTimeMillisUnsafe: () => virtualNowMs,
        };
        const slowEveryTwoProbes: Statement.Transformer = (statement) => {
          const [query] = statement.compile();
          if (query.includes('AS "hasEvents"')) {
            probesInPass += 1;
            if (probesInPass === 2) {
              virtualNowMs += 500;
            }
          }
          return Effect.succeed(statement);
        };

        let exhaustedPasses = 0;
        let finished = false;
        for (let pass = 0; pass < 6; pass += 1) {
          probesInPass = 0;
          const report = yield* storageMaintenance
            .run({ maxDurationMillis: 600 })
            .pipe(
              Effect.provideService(Clock.Clock, steppingClock),
              Effect.provideService(Statement.CurrentTransformer, slowEveryTwoProbes),
            );
          if (report.budgetExhausted) {
            exhaustedPasses += 1;
          } else {
            finished = true;
            break;
          }
        }
        assert.isAtLeast(exhaustedPasses, 1);
        assert.isTrue(finished);
      }),
  );

  it.effect(
    "completes historical revisits past 500 rows and reaches later threads under repeated fixed budgets without premature completion timestamps",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const storageMaintenance = yield* StorageMaintenance;
        const baseClock = yield* Clock.Clock;
        const nowMillis = Date.UTC(2026, 6, 25, 12, 0, 0);
        const staleIso = DateTime.formatIso(
          DateTime.makeUnsafe(nowMillis - 20 * 24 * 60 * 60 * 1_000),
        );

        yield* sql`
          INSERT INTO projection_threads (thread_id, project_id, title, created_at, updated_at, model_selection_json)
          VALUES
            ('hist-fixed-a', 'proj-hist', 'Historical A', ${staleIso}, ${staleIso}, '{}'),
            ('hist-fixed-b', 'proj-hist', 'Historical B', ${staleIso}, ${staleIso}, '{}')
        `;
        // Mark hist-fixed-a already visited before the 14-day idle window so it triggers a historical revisit.
        yield* sql`
          INSERT INTO storage_maintenance_thread_cursors (thread_id, pruned_through_event_sequence, updated_at)
          VALUES ('hist-fixed-a', 710600, ${staleIso})
        `;

        // 503 clean rows plus a historical-only superseded pair at 710_504 / 710_505.
        for (let i = 1; i <= 503; i += 1) {
          yield* sql`
            INSERT INTO projection_thread_activities (
              activity_id, thread_id, turn_id, tone, kind, summary, payload_json, sequence, created_at, event_sequence
            )
            VALUES (
              ${`act-hist-a-${i}`}, 'hist-fixed-a', 'turn-clean', 'info', 'task.progress',
              'Step', '{}', ${i}, ${staleIso}, ${710_000 + i}
            )
          `;
        }
        const updPayload = JSON.stringify({
          itemType: "file_read",
          toolCallId: "tc-hist",
          data: { path: "a.ts" },
        });
        const donePayload = JSON.stringify({
          itemType: "file_read",
          toolCallId: "tc-hist",
          data: { path: "a.ts", lines: 12 },
        });
        yield* sql`
          INSERT INTO projection_thread_activities (
            activity_id, thread_id, turn_id, tone, kind, summary, payload_json, sequence, created_at, event_sequence
          )
          VALUES
            ('act-hist-a-s', 'hist-fixed-a', 'turn-end', 'tool', 'tool.started', 'Read', ${updPayload}, 504, ${staleIso}, 710504),
            ('act-hist-a-u', 'hist-fixed-a', 'turn-end', 'tool', 'tool.updated', 'Read', ${updPayload}, 505, ${staleIso}, 710505),
            ('act-hist-a-c', 'hist-fixed-a', 'turn-end', 'tool', 'tool.completed', 'Read', ${donePayload}, 506, ${staleIso}, 710506),
            ('act-hist-b-s', 'hist-fixed-b', 'turn-b', 'tool', 'tool.started', 'Read', ${updPayload}, 1, ${staleIso}, 710601),
            ('act-hist-b-u', 'hist-fixed-b', 'turn-b', 'tool', 'tool.updated', 'Read', ${updPayload}, 2, ${staleIso}, 710602),
            ('act-hist-b-c', 'hist-fixed-b', 'turn-b', 'tool', 'tool.completed', 'Read', ${donePayload}, 3, ${staleIso}, 710603)
        `;
        yield* setProjectorCheckpoint(sql, 710_700);

        let virtualNowMs = nowMillis;
        const steppingClock: Clock.Clock = {
          ...baseClock,
          currentTimeMillis: Effect.sync(() => virtualNowMs),
          currentTimeMillisUnsafe: () => virtualNowMs,
        };
        // Every 500-row sequenced page scan consumes the stage slice.
        const slowPerSequencedPage: Statement.Transformer = (statement) => {
          const [query] = statement.compile();
          if (
            query.includes("FROM projection_thread_activities") &&
            query.includes("AND event_sequence >") &&
            query.includes("LIMIT")
          ) {
            virtualNowMs += 500;
          }
          return Effect.succeed(statement);
        };

        const pass1 = yield* storageMaintenance
          .run({ maxDurationMillis: 600 })
          .pipe(
            Effect.provideService(Clock.Clock, steppingClock),
            Effect.provideService(Statement.CurrentTransformer, slowPerSequencedPage),
          );
        assert.equal(pass1.budgetExhausted, true);
        // Pass 1 stopped after page 1 of hist-fixed-a: must NOT mark historical revisit complete yet.
        const [cursorAfterPass1] = yield* sql<{ readonly updatedAt: string }>`
          SELECT updated_at AS "updatedAt"
          FROM storage_maintenance_thread_cursors
          WHERE thread_id = 'hist-fixed-a'
        `;
        assert.equal(cursorAfterPass1?.updatedAt, staleIso);

        let totalDeleted = pass1.deletedProjectedActivities;
        let finished = false;
        for (let pass = 0; pass < 8; pass += 1) {
          const report = yield* storageMaintenance
            .run({ maxDurationMillis: 600 })
            .pipe(
              Effect.provideService(Clock.Clock, steppingClock),
              Effect.provideService(Statement.CurrentTransformer, slowPerSequencedPage),
            );
          totalDeleted += report.deletedProjectedActivities;
          if (!report.budgetExhausted) {
            finished = true;
            break;
          }
        }
        assert.isTrue(finished);
        assert.equal(totalDeleted, 2);
        const [cursorFinalA] = yield* sql<{ readonly updatedAt: string }>`
          SELECT updated_at AS "updatedAt"
          FROM storage_maintenance_thread_cursors
          WHERE thread_id = 'hist-fixed-a'
        `;
        assert.notEqual(cursorFinalA?.updatedAt, staleIso);
      }),
  );

  it.effect(
    "completes 501 legacy NULL-sequenced rows across pruning and compaction (including unshrinkable batches) under repeated fixed budgets",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const storageMaintenance = yield* StorageMaintenance;
        const baseClock = yield* Clock.Clock;
        const nowMillis = Date.UTC(2026, 6, 3, 12, 0, 0);
        const nowIso = DateTime.formatIso(DateTime.makeUnsafe(nowMillis));

        const threadId = "thread-legacy-null-fixed";
        yield* sql`
          INSERT INTO projection_threads (thread_id, project_id, title, created_at, updated_at, model_selection_json)
          VALUES (${threadId}, 'proj-null', 'Legacy NULL thread', ${nowIso}, ${nowIso}, '{}')
        `;

        // Batch 1 (seq 1): genuinely unshrinkable inline image payload; rows 2..500: plain legacy rows;
        // rows 501..504: superseded tool pair + shrinkable oversized payload past page 1.
        const unshrinkablePayload = JSON.stringify({
          itemType: "custom_tool",
          data: {
            imageUrl: `data:image/png;base64,${"A".repeat(Math.floor(COMPACT_PAYLOAD_BATCH_MAX_BYTES * 0.65))}`,
          },
        });
        const shrinkablePayload = JSON.stringify({
          itemType: "command_execution",
          toolCallId: "tc-null",
          data: {
            item: {
              stdout: "y".repeat(Math.floor(COMPACT_PAYLOAD_BATCH_MAX_BYTES * 0.65)),
            },
          },
        });
        const smallToolPayload = JSON.stringify({
          itemType: "file_read",
          toolCallId: "tc-null-prune",
          data: { path: "foo.ts" },
        });

        yield* sql`
          INSERT INTO projection_thread_activities (
            activity_id, thread_id, turn_id, tone, kind, summary, payload_json, sequence, created_at, event_sequence
          )
          VALUES (
            'act-null-0001', ${threadId}, 'turn-legacy', 'tool', 'tool.completed', 'Custom',
            ${unshrinkablePayload}, 1, ${nowIso}, NULL
          )
        `;
        for (let i = 2; i <= 500; i += 1) {
          yield* sql`
            INSERT INTO projection_thread_activities (
              activity_id, thread_id, turn_id, tone, kind, summary, payload_json, sequence, created_at, event_sequence
            )
            VALUES (
              ${`act-null-${String(i).padStart(4, "0")}`}, ${threadId}, 'turn-legacy', 'info', 'task.progress',
              'Step', '{}', ${i}, ${nowIso}, NULL
            )
          `;
        }
        yield* sql`
          INSERT INTO projection_thread_activities (
            activity_id, thread_id, turn_id, tone, kind, summary, payload_json, sequence, created_at, event_sequence
          )
          VALUES
            ('act-null-0501', ${threadId}, 'turn-legacy-end', 'tool', 'tool.started', 'Read', ${smallToolPayload}, 501, ${nowIso}, NULL),
            ('act-null-0502', ${threadId}, 'turn-legacy-end', 'tool', 'tool.updated', 'Read', ${smallToolPayload}, 502, ${nowIso}, NULL),
            ('act-null-0503', ${threadId}, 'turn-legacy-end', 'tool', 'tool.completed', 'Read', ${smallToolPayload}, 503, ${nowIso}, NULL),
            ('act-null-0504', ${threadId}, 'turn-legacy-end', 'tool', 'tool.completed', 'Run', ${shrinkablePayload}, 504, ${nowIso}, NULL)
        `;
        yield* setProjectorCheckpoint(sql, 720_000);

        let virtualNowMs = nowMillis;
        const steppingClock: Clock.Clock = {
          ...baseClock,
          currentTimeMillis: Effect.sync(() => virtualNowMs),
          currentTimeMillisUnsafe: () => virtualNowMs,
        };
        const slowPerNullPageOrBatch: Statement.Transformer = (statement) => {
          const [query] = statement.compile();
          if (
            query.includes("AND event_sequence IS NULL") ||
            query.includes('payload_json AS "payloadJson"')
          ) {
            virtualNowMs += 500;
          }
          return Effect.succeed(statement);
        };

        let totalDeleted = 0;
        let totalCompacted = 0;
        let finished = false;
        for (let pass = 0; pass < 12; pass += 1) {
          const report = yield* storageMaintenance
            .run({ maxDurationMillis: 600 })
            .pipe(
              Effect.provideService(Clock.Clock, steppingClock),
              Effect.provideService(Statement.CurrentTransformer, slowPerNullPageOrBatch),
            );
          totalDeleted += report.deletedProjectedActivities;
          totalCompacted += report.compactedProjectedActivities;
          if (!report.budgetExhausted) {
            finished = true;
            break;
          }
        }
        assert.isTrue(finished);
        assert.equal(totalDeleted, 1);
        assert.equal(totalCompacted, 1);
        const [cursorRow] = yield* sql<{ readonly compacted: number | null }>`
          SELECT compacted_through_event_sequence AS "compacted"
          FROM storage_maintenance_thread_cursors
          WHERE thread_id = ${threadId}
        `;
        assert.equal(cursorRow?.compacted, 0);
      }),
  );

  it.effect(
    "pauses and resumes a single large settled turn cleanly across repeated fixed budgets",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const storageMaintenance = yield* StorageMaintenance;
        const baseClock = yield* Clock.Clock;
        const nowMillis = Date.UTC(2026, 6, 3, 12, 0, 0);
        const nowIso = DateTime.formatIso(DateTime.makeUnsafe(nowMillis));

        const threadId = "thread-large-single-turn";
        yield* sql`
          INSERT INTO projection_threads (thread_id, project_id, title, created_at, updated_at, model_selection_json)
          VALUES (${threadId}, 'proj-turn', 'Huge single turn', ${nowIso}, ${nowIso}, '{}')
        `;

        // 30 tool calls (90 rows) in a single turn so inner toolCallId, payload, and delete
        // loops each span multiple DELETE_BATCH_SIZE (25) chunks.
        let seq = 730_000;
        for (let i = 0; i < 30; i += 1) {
          const payload = JSON.stringify({
            itemType: "file_read",
            toolCallId: `tc-big-${i}`,
            data: { path: `src/file-${i}.ts` },
          });
          for (const kind of ["tool.started", "tool.updated", "tool.completed"] as const) {
            seq += 1;
            yield* sql`
              INSERT INTO projection_thread_activities (
                activity_id, thread_id, turn_id, tone, kind, summary, payload_json, sequence, created_at, event_sequence
              )
              VALUES (
                ${`act-big-${i}-${kind}`}, ${threadId}, 'turn-huge', 'tool', ${kind},
                'Read', ${payload}, ${seq - 730_000}, ${nowIso}, ${seq}
              )
            `;
          }
        }
        yield* setProjectorCheckpoint(sql, 731_000);

        let virtualNowMs = nowMillis;
        const steppingClock: Clock.Clock = {
          ...baseClock,
          currentTimeMillis: Effect.sync(() => virtualNowMs),
          currentTimeMillisUnsafe: () => virtualNowMs,
        };
        // Every inner chunk query inside the turn exhausts the stage slice.
        const slowPerInnerChunk: Statement.Transformer = (statement) => {
          const [query] = statement.compile();
          if (
            query.includes("json_extract(payload_json") ||
            query.includes('tone, summary, payload_json AS "payloadJson"')
          ) {
            virtualNowMs += 500;
          }
          return Effect.succeed(statement);
        };

        let exhaustedPasses = 0;
        let totalDeleted = 0;
        let finished = false;
        for (let pass = 0; pass < 20; pass += 1) {
          const report = yield* storageMaintenance
            .run({ maxDurationMillis: 600 })
            .pipe(
              Effect.provideService(Clock.Clock, steppingClock),
              Effect.provideService(Statement.CurrentTransformer, slowPerInnerChunk),
            );
          totalDeleted += report.deletedProjectedActivities;
          if (report.budgetExhausted) {
            exhaustedPasses += 1;
          } else {
            finished = true;
            break;
          }
        }
        assert.isAtLeast(exhaustedPasses, 2);
        assert.isTrue(finished);
        assert.equal(totalDeleted, 30);
        const [cursorRow] = yield* sql<{ readonly seq: number | null }>`
          SELECT pruned_through_event_sequence AS "seq"
          FROM storage_maintenance_thread_cursors
          WHERE thread_id = ${threadId}
        `;
        assert.equal(cursorRow?.seq, seq);
      }),
  );
});

layer("Payload compaction pagination", (it) => {
  it.effect("compacts tied events across pages with both null and numeric sequences", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const maintenance = yield* StorageMaintenance;
      const payload = JSON.stringify({
        itemType: "command_execution",
        data: { item: { stdout: "x".repeat(4000) } },
      });
      yield* sql`
        INSERT INTO projection_threads (thread_id, project_id, title, created_at, updated_at, model_selection_json)
        VALUES ('payload-pages', 'proj', 'Pages', ${NOW_ISO}, ${NOW_ISO}, '{}')
      `;
      yield* sql`
        INSERT INTO storage_maintenance_thread_cursors (thread_id, pruned_through_event_sequence, updated_at)
        VALUES ('payload-pages', 410003, ${NOW_ISO})
      `;
      // Rows 501 and 1001 share an event with the last row of the previous page.
      yield* sql`
        WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 1002)
        INSERT INTO projection_thread_activities (
          activity_id, thread_id, tone, kind, summary, payload_json, sequence, created_at, event_sequence
        )
        SELECT printf('payload-%04d', i), 'payload-pages', 'tool', 'tool.completed', 'Run',
          CASE WHEN i IN (501, 1001, 1002) THEN ${payload} ELSE '{}' END,
          CASE WHEN i > 501 THEN i END, ${NOW_ISO},
          CASE WHEN i <= 501 THEN 410001 WHEN i <= 1001 THEN 410002 ELSE 410003 END
        FROM n
      `;
      yield* setProjectorCheckpoint(sql, 410002);
      yield* maintenance.run({ maxDurationMillis: Number.POSITIVE_INFINITY });
      const rows = yield* sql<{ readonly activityId: string }>`
        SELECT activity_id AS "activityId" FROM projection_thread_activities
        WHERE thread_id = 'payload-pages' AND payload_json = ${payload}
      `;
      assert.deepEqual(
        rows.map((row) => row.activityId),
        ["payload-1002"],
      );
    }),
  );
});

it.layer(NodeServices.layer)("Sqlite incremental auto_vacuum on disk", (it) => {
  it.effect(
    "separates embedded post-vacuum WAL checkpoint timing from incrementalVacuum duration",
    () =>
      Effect.gen(function* () {
        const tmpDir = yield* Effect.promise(() =>
          NodeFs.mkdtemp(NodePath.join(NodeOs.tmpdir(), "threadlines-maint-timing-")),
        );
        try {
          const dbPath = NodePath.join(tmpDir, "state.sqlite");
          const baseClock = yield* Clock.Clock;
          let virtualNowMs = Date.UTC(2026, 6, 3, 12, 0, 0);
          const steppingClock: Clock.Clock = {
            ...baseClock,
            currentTimeMillis: Effect.sync(() => virtualNowMs),
            currentTimeMillisUnsafe: () => virtualNowMs,
          };

          const stubWalCheckpointer = Layer.succeed(SqliteWalCheckpointer, {
            checkpointNow: Effect.sync(() => {
              virtualNowMs += 10;
              return { busy: 0, log: 0, checkpointed: 0 };
            }),
            withMmapSuspended: (body, options) =>
              Effect.gen(function* () {
                virtualNowMs += 15;
                const value = yield* body;
                virtualNowMs += 25;
                options?.onCheckpoint?.({ busy: 0, log: 4, checkpointed: 4 }, 25);
                return value;
              }),
            isWorkerActive: Effect.succeed(true),
          });

          const fileLayer = StorageMaintenanceLive.pipe(
            Layer.provideMerge(stubWalCheckpointer),
            Layer.provideMerge(
              makeSqlitePersistenceLive(dbPath, { backgroundWalCheckpoint: false }),
            ),
          );

          const report = yield* Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            const storageMaintenance = yield* StorageMaintenance;
            const oldIso = DateTime.formatIso(
              DateTime.makeUnsafe(virtualNowMs - 30 * 24 * 60 * 60 * 1_000),
            );
            const bigError = "e".repeat(64 * 1024);
            for (let i = 0; i < 6; i += 1) {
              yield* sql`
                INSERT INTO orchestration_command_receipts (
                  command_id, aggregate_kind, aggregate_id, accepted_at, result_sequence, status, error
                )
                VALUES (${`cmd-vac-${i}`}, 'thread', 'thread-vac', ${oldIso}, 1, 'rejected', ${bigError})
              `;
            }
            return yield* storageMaintenance
              .run({ maxDurationMillis: 60_000 })
              .pipe(Effect.provideService(Clock.Clock, steppingClock));
          }).pipe(Effect.provide(fileLayer));

          assert.equal(report.deletedReceipts, 6);
          assert.isAbove(report.reclaimedPages, 0);
          assert.equal(report.stageDurationMillis.incrementalVacuum, 15);
          assert.equal(report.stageDurationMillis.walCheckpoint, 25);
        } finally {
          yield* Effect.promise(() => NodeFs.rm(tmpDir, { recursive: true, force: true }));
        }
      }),
  );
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

layer("Long chats", (it) => {
  /** Adds steps `first` to `last` to a thread, where `eventSequence` is SQL over the step number `i`. */
  const insertSteps = (
    sql: SqlClient.SqlClient,
    steps: {
      readonly threadId: string;
      readonly first: number;
      readonly last: number;
      readonly eventSequence: Statement.Fragment;
      /** What the other steps are. */
      readonly kind?: "tool.completed" | "context-window.updated";
      /** Steps that hold a rate-limit reading. */
      readonly readings: ReadonlyArray<number>;
      /** The one step that belongs to the turn `live`. */
      readonly liveStep?: number;
    },
  ) => sql`
    WITH RECURSIVE n(i) AS (SELECT ${steps.first} UNION ALL SELECT i + 1 FROM n WHERE i < ${steps.last})
    INSERT INTO projection_thread_activities (
      activity_id, thread_id, turn_id, tone, kind, summary, payload_json, sequence, created_at, event_sequence
    )
    SELECT printf('step-%04d', i) || '@' || ${steps.threadId}, ${steps.threadId},
      CASE WHEN i = ${steps.liveStep ?? 0} THEN 'live' ELSE 'done' END, 'info',
      CASE WHEN ${sql.in("i", steps.readings)} THEN 'account.rate-limits.updated' ELSE ${steps.kind ?? "tool.completed"} END,
      'Step', json_object('usedTokens', i), i, ${NOW_ISO}, ${steps.eventSequence}
    FROM n
  `;

  const insertThread = (
    sql: SqlClient.SqlClient,
    thread: { readonly threadId: string; readonly updatedAt: string },
  ) => sql`
    INSERT INTO projection_threads (thread_id, project_id, title, created_at, updated_at, model_selection_json)
    VALUES (${thread.threadId}, 'proj', 'Long', ${thread.updatedAt}, ${thread.updatedAt}, '{}')
  `;

  const startLiveTurn = (sql: SqlClient.SqlClient, threadId: string) => sql`
    INSERT INTO projection_turns (thread_id, turn_id, state, requested_at, checkpoint_files_json)
    VALUES (${threadId}, 'live', 'running', ${NOW_ISO}, '[]')
  `;

  /** The numbers of the steps whose rate-limit reading is still stored, oldest first. */
  const storedReadings = (sql: SqlClient.SqlClient, threadId: string) =>
    sql<{ readonly activityId: string }>`
      SELECT activity_id AS "activityId" FROM projection_thread_activities
      WHERE thread_id = ${threadId} AND kind = 'account.rate-limits.updated'
      ORDER BY activity_id
    `.pipe(Effect.map((rows) => rows.map((row) => Number(row.activityId.slice(5, 9)))));

  /** A pass of five seconds on a clock that only moves by what `costMs` gives for each statement. */
  const makeSlowMaintenance = (costMs: (query: string, params: ReadonlyArray<unknown>) => number) =>
    Effect.gen(function* () {
      const maintenance = yield* StorageMaintenance;
      const baseClock = yield* Clock.Clock;
      let virtualNowMs = Date.UTC(2026, 6, 3, 12, 0, 0);
      const steppingClock: Clock.Clock = {
        ...baseClock,
        currentTimeMillis: Effect.sync(() => virtualNowMs),
        currentTimeMillisUnsafe: () => virtualNowMs,
      };
      const slowStatements: Statement.Transformer = (statement) => {
        const [query, params] = statement.compile();
        virtualNowMs += costMs(query, params);
        return Effect.succeed(statement);
      };
      return maintenance
        .run({ maxDurationMillis: 5_000 })
        .pipe(
          Effect.provideService(Clock.Clock, steppingClock),
          Effect.provideService(Statement.CurrentTransformer, slowStatements),
        );
    });

  const isPageOfSteps = (query: string, params: ReadonlyArray<unknown>) =>
    query.includes("FROM projection_thread_activities") && params.includes(500);

  it.effect("prunes a long chat's rate-limit readings without paging through its older steps", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const maintenance = yield* StorageMaintenance;
      const steps = { threadId: "long-chat", eventSequence: sql`900000 + i` };
      yield* insertThread(sql, { threadId: "long-chat", updatedAt: NOW_ISO });
      yield* startLiveTurn(sql, "long-chat");
      yield* insertSteps(sql, { ...steps, first: 1, last: 3_000, readings: [1_000, 2_000] });
      yield* setProjectorCheckpoint(sql, 903_000);
      yield* maintenance.run({ maxDurationMillis: Number.POSITIVE_INFINITY });
      assert.deepEqual(yield* storedReadings(sql, "long-chat"), [2_000]);

      const newReadings = [3_001, 3_002, 3_003, 3_004, 3_005, 3_006];
      yield* insertSteps(sql, {
        ...steps,
        first: 3_001,
        last: 3_006,
        readings: newReadings,
        liveStep: 3_005,
      });
      yield* setProjectorCheckpoint(sql, 903_006);
      const runSlowly = yield* makeSlowMaintenance((...statement) =>
        isPageOfSteps(...statement) ? 5_000 : 0,
      );
      yield* runSlowly;
      assert.deepEqual(yield* storedReadings(sql, "long-chat"), [3_005, 3_006]);

      yield* sql`UPDATE projection_turns SET state = 'completed' WHERE turn_id = 'live'`;
      yield* maintenance.run({ maxDurationMillis: Number.POSITIVE_INFINITY });
      assert.deepEqual(yield* storedReadings(sql, "long-chat"), [3_006]);

      // A pass that finds no reading keeps the last one, and the next reading
      // replaces it.
      yield* insertSteps(sql, { ...steps, first: 3_007, last: 3_007, readings: [] });
      yield* setProjectorCheckpoint(sql, 903_007);
      yield* maintenance.run({ maxDurationMillis: Number.POSITIVE_INFINITY });
      assert.deepEqual(yield* storedReadings(sql, "long-chat"), [3_006]);
      yield* insertSteps(sql, { ...steps, first: 3_008, last: 3_008, readings: [3_008] });
      yield* setProjectorCheckpoint(sql, 903_008);
      yield* maintenance.run({ maxDurationMillis: Number.POSITIVE_INFINITY });
      assert.deepEqual(yield* storedReadings(sql, "long-chat"), [3_008]);
    }),
  );

  it.effect("keeps the right rate-limit readings when a scan takes several slices", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      // Reading 1,200 steps takes three pages. A thread idle since May gets the
      // idle revisit; legacy rows are older than the `event_sequence` column.
      const idleSince = "2026-05-01T00:00:00.000Z";
      const legacy = sql`NULL`;
      const sharedAtPageEnd = sql`CASE WHEN i BETWEEN 499 AND 502 THEN 920499 ELSE 920000 + i END`;
      const threads = [
        {
          threadId: "idle-legacy-first-page",
          updatedAt: idleSince,
          eventSequence: legacy,
          readings: [100, 400],
          kept: [400],
        },
        {
          threadId: "idle-legacy-last-page",
          updatedAt: idleSince,
          eventSequence: legacy,
          readings: [100, 1_100],
          kept: [1_100],
        },
        {
          threadId: "idle-shared-event",
          updatedAt: idleSince,
          eventSequence: sharedAtPageEnd,
          readings: [100, 400, 501, 1_100],
          kept: [1_100],
        },
        {
          threadId: "idle-many-readings",
          updatedAt: idleSince,
          eventSequence: sql`920000 + i`,
          readings: Array.from({ length: 80 }, (_, index) => index + 1),
          kept: [80],
        },
        {
          threadId: "legacy-live-turn",
          updatedAt: NOW_ISO,
          eventSequence: legacy,
          readings: [100, 400, 600],
          liveStep: 400,
          kept: [400, 600],
        },
      ];
      yield* startLiveTurn(sql, "legacy-live-turn");
      for (const thread of threads) {
        yield* insertThread(sql, thread);
        yield* insertSteps(sql, { ...thread, first: 1, last: 1_200 });
      }
      yield* setProjectorCheckpoint(sql, 921_200);

      const runSlowly = yield* makeSlowMaintenance((query, params) =>
        isPageOfSteps(query, params) || query.includes("DELETE FROM projection_thread_activities")
          ? 5_000
          : 0,
      );
      let passes = 0;
      let budgetExhausted = true;
      while (budgetExhausted && passes < 200) {
        budgetExhausted = (yield* runSlowly).budgetExhausted;
        passes += 1;
      }

      assert.isFalse(budgetExhausted);
      for (const { threadId, kept } of threads) {
        assert.deepEqual(yield* storedReadings(sql, threadId), kept, threadId);
      }
    }),
  );

  it.effect("reaches later chats while a long turn is still running", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* insertThread(sql, { threadId: "waits-1", updatedAt: NOW_ISO });
      yield* insertThread(sql, { threadId: "waits-2", updatedAt: NOW_ISO });
      yield* startLiveTurn(sql, "waits-1");
      yield* insertSteps(sql, {
        threadId: "waits-1",
        first: 1,
        last: 1_200,
        eventSequence: sql`922000 + i`,
        readings: [],
      });
      yield* sql`UPDATE projection_thread_activities SET turn_id = 'live' WHERE thread_id = 'waits-1'`;
      yield* insertSteps(sql, {
        threadId: "waits-2",
        first: 1,
        last: 5,
        eventSequence: sql`924000 + i`,
        readings: [1, 2, 3],
      });
      yield* setProjectorCheckpoint(sql, 925_000);

      const runSlowly = yield* makeSlowMaintenance((...statement) =>
        isPageOfSteps(...statement) ? 5_000 : 0,
      );
      let passes = 0;
      while ((yield* storedReadings(sql, "waits-2")).length > 1 && passes < 40) {
        yield* runSlowly;
        passes += 1;
      }

      assert.deepEqual(yield* storedReadings(sql, "waits-2"), [3]);
      // Later tests share this database and expect no running turn.
      yield* sql`UPDATE projection_turns SET state = 'completed' WHERE thread_id = 'waits-1'`;
    }),
  );

  it.effect("finishes a long settled turn while the turn after it is still running", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      for (const [threadId, start] of [
        ["settled-1", 930_000],
        ["settled-2", 940_000],
      ] as const) {
        yield* insertThread(sql, { threadId, updatedAt: NOW_ISO });
        yield* startLiveTurn(sql, threadId);
        yield* insertSteps(sql, {
          threadId,
          first: 1,
          last: 2_400,
          eventSequence: sql`${start} + i`,
          kind: "context-window.updated",
          readings: [],
          liveStep: 2_400,
        });
      }
      yield* setProjectorCheckpoint(sql, 950_000);

      const runSlowly = yield* makeSlowMaintenance((query, params) =>
        isPageOfSteps(query, params) || query.includes("DELETE FROM projection_thread_activities")
          ? 300
          : 0,
      );
      let passes = 0;
      let budgetExhausted = true;
      while (budgetExhausted && passes < 40) {
        budgetExhausted = (yield* runSlowly).budgetExhausted;
        passes += 1;
      }

      // Each chat keeps its newest reading and the running turn's step.
      const stored = yield* sql<{ readonly steps: number }>`
        SELECT COUNT(*) AS steps FROM projection_thread_activities
        WHERE thread_id LIKE 'settled-%' GROUP BY thread_id
      `;
      assert.deepEqual(
        stored.map((chat) => chat.steps),
        [2, 2],
      );
      // Later tests share this database and expect no running turn.
      yield* sql`UPDATE projection_turns SET state = 'completed' WHERE thread_id LIKE 'settled-%'`;
    }),
  );

  it.effect("prunes the steps that a turn gained while its pruning was paused", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const steps = {
        threadId: "gains-steps",
        eventSequence: sql`970000 + i`,
        kind: "context-window.updated",
        readings: [],
      } as const;
      yield* insertThread(sql, { threadId: "gains-steps", updatedAt: NOW_ISO });
      yield* insertSteps(sql, { ...steps, first: 1, last: 1_200 });
      yield* setProjectorCheckpoint(sql, 971_200);
      const runSlowly = yield* makeSlowMaintenance((...statement) =>
        isPageOfSteps(...statement) ? 900 : 0,
      );
      // This pass runs out of time before it has read the whole turn.
      yield* runSlowly;
      yield* insertSteps(sql, { ...steps, first: 1_201, last: 1_210 });
      yield* setProjectorCheckpoint(sql, 971_210);

      for (let pass = 0; pass < 10; pass += 1) {
        yield* runSlowly;
      }

      const stored = yield* sql<{ readonly step: number }>`
        SELECT sequence AS step FROM projection_thread_activities WHERE thread_id = 'gains-steps'
      `;
      assert.deepEqual(
        stored.map((row) => row.step),
        [1_210],
      );
    }),
  );

  it.effect("reaches later chats while a long turn keeps gaining steps", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const steps = {
        threadId: "grows-1",
        eventSequence: sql`972000 + i`,
        readings: [],
      } as const;
      yield* insertThread(sql, { threadId: "grows-1", updatedAt: NOW_ISO });
      yield* insertThread(sql, { threadId: "grows-2", updatedAt: NOW_ISO });
      yield* insertSteps(sql, { ...steps, first: 1, last: 3_000 });
      yield* insertSteps(sql, {
        threadId: "grows-2",
        first: 1,
        last: 5,
        eventSequence: sql`971900 + i`,
        readings: [1, 2, 3],
      });

      const runSlowly = yield* makeSlowMaintenance((...statement) =>
        isPageOfSteps(...statement) ? 1_000 : 0,
      );
      let step = 3_000;
      while ((yield* storedReadings(sql, "grows-2")).length > 1 && step < 3_040) {
        step += 1;
        yield* insertSteps(sql, { ...steps, first: step, last: step });
        yield* setProjectorCheckpoint(sql, 972_000 + step);
        yield* runSlowly;
      }

      assert.deepEqual(yield* storedReadings(sql, "grows-2"), [3]);
    }),
  );

  it.effect("prunes what it found when a chat takes longer to read than one slice", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* insertThread(sql, { threadId: "slow-chat", updatedAt: NOW_ISO });
      yield* insertSteps(sql, {
        threadId: "slow-chat",
        first: 1,
        last: 5_000,
        eventSequence: sql`980000 + i`,
        readings: Array.from({ length: 100 }, (_, index) => (index + 1) * 50),
      });
      yield* sql`
        UPDATE projection_thread_activities SET turn_id = 'turn-' || ((event_sequence - 980001) / 200),
          kind = CASE WHEN kind = 'tool.completed' AND event_sequence % 2 = 0 THEN 'tool.updated' ELSE kind END
        WHERE thread_id = 'slow-chat'
      `;
      yield* setProjectorCheckpoint(sql, 990_000);

      const runSlowly = yield* makeSlowMaintenance((query, params) =>
        isPageOfSteps(query, params) ? 1_000 : 0,
      );
      let passes = 0;
      let budgetExhausted = true;
      while (budgetExhausted && passes < 60) {
        budgetExhausted = (yield* runSlowly).budgetExhausted;
        passes += 1;
      }

      // Takes 30 passes, and over 100 when the scan can use the whole slice.
      assert.isFalse(budgetExhausted);
      assert.deepEqual(yield* storedReadings(sql, "slow-chat"), [5_000]);
    }),
  );

  it.effect("reads a long turn in bounded pages even when few of its steps can be pruned", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* insertThread(sql, { threadId: "sparse-turn", updatedAt: NOW_ISO });
      yield* insertSteps(sql, {
        threadId: "sparse-turn",
        first: 1,
        last: 1_700,
        eventSequence: sql`991000 + i`,
        readings: [],
      });
      yield* sql`
        UPDATE projection_thread_activities SET kind = 'hook.progress'
        WHERE thread_id = 'sparse-turn' AND event_sequence < 992700
      `;
      yield* setProjectorCheckpoint(sql, 993_000);

      let turnPages = 0;
      const runCounted = yield* makeSlowMaintenance((query, params) => {
        if (
          isPageOfSteps(query, params) &&
          query.includes("turn_id = ") &&
          params.includes("sparse-turn")
        ) {
          turnPages += 1;
        }
        return 0;
      });
      yield* runCounted;

      assert.equal(turnPages, 4);
    }),
  );

  it.effect(
    "replaces the kept reading after an idle revisit that ran while a projector lagged",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const runPass = yield* makeSlowMaintenance(() => 0);
        const steps = { threadId: "lagging", eventSequence: sql`995000 + i` };
        yield* insertThread(sql, { threadId: "lagging", updatedAt: NOW_ISO });
        yield* insertSteps(sql, { ...steps, first: 1, last: 30, readings: [30] });
        yield* setProjectorCheckpoint(sql, 995_030);
        yield* runPass;

        yield* sql`UPDATE projection_threads SET updated_at = '2026-05-01T00:00:00.000Z' WHERE thread_id = 'lagging'`;
        yield* sql`
        UPDATE storage_maintenance_thread_cursors SET updated_at = '2026-05-02T00:00:00.000Z'
        WHERE thread_id = 'lagging'
      `;
        yield* setProjectorCheckpoint(sql, 995_027);
        yield* runPass;

        yield* insertSteps(sql, { ...steps, first: 31, last: 31, readings: [31] });
        yield* setProjectorCheckpoint(sql, 995_031);
        yield* runPass;

        assert.deepEqual(yield* storedReadings(sql, "lagging"), [31]);
      }),
  );

  it.effect("prunes a rate-limit reading that shares its event with the end of a page", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const maintenance = yield* StorageMaintenance;
      yield* insertThread(sql, { threadId: "shared-event", updatedAt: NOW_ISO });
      yield* insertSteps(sql, {
        threadId: "shared-event",
        first: 1,
        last: 700,
        eventSequence: sql`CASE WHEN i BETWEEN 499 AND 502 THEN 930499 ELSE 930000 + i END`,
        readings: [501, 600],
      });
      yield* setProjectorCheckpoint(sql, 930_700);

      yield* maintenance.run({ maxDurationMillis: Number.POSITIVE_INFINITY });

      assert.deepEqual(yield* storedReadings(sql, "shared-event"), [600]);
    }),
  );

  it.effect("reads every step of a long turn across pages with tied and missing sequences", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const maintenance = yield* StorageMaintenance;
      yield* insertThread(sql, { threadId: "long-turn", updatedAt: NOW_ISO });
      // Each kind of tie spans the end of one 500-row page: no event sequence
      // with no, equal and distinct sequences, then one event with no and with
      // equal sequences, then distinct events. The rows are stored last step
      // first, so only the ORDER BY puts tied rows in order.
      yield* sql`
        WITH RECURSIVE n(i) AS (SELECT 3600 UNION ALL SELECT i - 1 FROM n WHERE i > 1)
        INSERT INTO projection_thread_activities (
          activity_id, thread_id, turn_id, tone, kind, summary, payload_json, sequence, created_at, event_sequence
        )
        SELECT printf('turn-%04d', i), 'long-turn', 'done', 'tool',
          CASE i % 3 WHEN 1 THEN 'tool.started' WHEN 2 THEN 'tool.updated' ELSE 'tool.completed' END, 'Read',
          json_object('itemType', 'file_read', 'toolCallId', 'call-' || ((i + 2) / 3)),
          CASE WHEN i <= 750 THEN NULL WHEN i <= 1250 THEN 7 WHEN i <= 1750 THEN i WHEN i <= 2250 THEN NULL WHEN i <= 2750 THEN 7 ELSE i END,
          ${NOW_ISO},
          CASE WHEN i <= 1750 THEN NULL WHEN i <= 2750 THEN 940001 ELSE 940000 + i END
        FROM n
      `;
      yield* setProjectorCheckpoint(sql, 950_000);

      yield* maintenance.run({ maxDurationMillis: Number.POSITIVE_INFINITY });

      const left = yield* sql<{ readonly kind: string; readonly count: number }>`
        SELECT kind, COUNT(*) AS "count" FROM projection_thread_activities
        WHERE thread_id = 'long-turn' GROUP BY kind ORDER BY kind
      `;
      assert.deepEqual(left, [
        { kind: "tool.completed", count: 1_200 },
        { kind: "tool.started", count: 1_200 },
      ]);
    }),
  );

  it.effect("reaches a chat past the activity cap even when earlier chats use up each slice", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const eventCounts = [1, MAX_THREAD_ACTIVITIES, MAX_THREAD_ACTIVITIES + DELETE_BATCH_SIZE + 5];
      for (const [index, count] of eventCounts.entries()) {
        yield* sql`
          WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${count})
          INSERT INTO orchestration_events (
            sequence, event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at,
            command_id, causation_event_id, correlation_id, actor_kind, payload_json, metadata_json
          )
          SELECT ${960_000 + index * 1_000} + i, printf('cap-%d-%d', ${index}, i), 'thread', ${`cap-${index}`}, i,
            'thread.activity-appended', ${NOW_ISO}, NULL, NULL, NULL, 'provider', '{}', '{}'
          FROM n
        `;
      }
      yield* setProjectorCheckpoint(sql, 970_000);

      const runSlowly = yield* makeSlowMaintenance((query) =>
        query.includes("FROM orchestration_events") && query.includes("OFFSET") ? 5_000 : 0,
      );
      const trimmed: Array<number> = [];
      for (let pass = 0; pass < 4; pass += 1) {
        const report = yield* runSlowly;
        assert.isTrue(report.madeProgress);
        trimmed.push(report.deletedActivityEvents);
      }

      assert.deepEqual(trimmed, [0, 0, DELETE_BATCH_SIZE, 5]);
      assert.equal(yield* countEvents(sql, "cap-1"), MAX_THREAD_ACTIVITIES);
      assert.equal(yield* countEvents(sql, "cap-2"), MAX_THREAD_ACTIVITIES);

      // The next sweep starts from the first chat again.
      yield* insertEvent(sql, {
        sequence: 969_000,
        streamId: "cap-1",
        eventType: "thread.activity-appended",
      });
      const runPass = yield* makeSlowMaintenance(() => 0);
      yield* runPass;
      assert.equal(yield* countEvents(sql, "cap-1"), MAX_THREAD_ACTIVITIES);
    }),
  );
});
