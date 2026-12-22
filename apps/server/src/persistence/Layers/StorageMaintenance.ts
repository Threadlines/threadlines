import { CHECKPOINT_FILES_ACTIVITY_ID_PREFIX } from "@threadlines/contracts";
import { MAX_THREAD_ACTIVITIES } from "@threadlines/shared/threadLimits";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";

import {
  CHILD_REPORT_MESSAGE_ID_PREFIX,
  compactStoredToolActivityPayload,
} from "../activityPayloadCompaction.ts";
import { toPersistenceSqlError, type PersistenceSqlError } from "../Errors.ts";
import { isIncompleteWalCheckpoint, SqliteWalCheckpointer } from "../walCheckpointer.ts";
import { ProjectionStateRepository } from "../Services/ProjectionState.ts";
import { ProjectionStateRepositoryLive } from "./ProjectionState.ts";
import {
  StorageMaintenance,
  type StorageMaintenanceReport,
  type StorageMaintenanceRunOptions,
  type StorageMaintenanceShape,
  type StorageMaintenanceStageDurations,
} from "../Services/StorageMaintenance.ts";

/**
 * Receipts only guard command idempotency (client retries after reconnects,
 * provider redeliveries within a turn). Nothing legitimately re-dispatches a
 * command a week later, so anything older is dead weight.
 */
const RECEIPT_TTL = Duration.days(7);

/**
 * Rows deleted per transaction. The SQLite driver is synchronous, so each
 * batch holds the event loop from its DELETE through its COMMIT (and the WAL
 * checkpoint a COMMIT can trigger), and `deleteAllBatches` gives the loop a
 * turn after every batch. Old events are scattered across a big database, so
 * each row costs a few random page reads: on a 9.5 GB one held in the OS
 * cache, a 25-row batch held the loop under 55 ms, where 5,000-row batches
 * ran back to back and froze the server for the whole prune (3 to 20
 * seconds). A cold cache still makes single batches slower.
 */
export const DELETE_BATCH_SIZE = 25;
/** Diff blobs can each run to megabytes, so fewer go per batch. */
const DIFF_BLOB_DELETE_BATCH_SIZE = 20;
/** Lightweight metadata rows scanned per yielded page when finding settled turns. */
const ACTIVITY_SCAN_PAGE_SIZE = 500;
/** Minimum stored `payload_json` byte size to inspect for historical `tool.*` compaction. */
export const COMPACT_ACTIVITY_PAYLOAD_MIN_BYTES = 1_200;
/** Maximum total estimated payload bytes materialized per compaction batch (~512 KiB). */
export const COMPACT_PAYLOAD_BATCH_MAX_BYTES = 512 * 1024;
/** Stranded freelist threshold (256 MiB) on mode-0 DBs before logging a `compact-db` hint. */
const COMPACT_DB_HINT_MIN_FREELIST_BYTES = 256 * 1024 * 1024;
/** Pages reclaimed per yielded `PRAGMA incremental_vacuum` call (~1 MiB). */
const INCREMENTAL_VACUUM_PAGES_PER_BATCH = 256;
/** Cap on incremental vacuum batches per maintenance run (~64 MiB). */
const INCREMENTAL_VACUUM_MAX_BATCHES = 64;

const INITIAL_DELAY = Duration.minutes(2);
const RUN_INTERVAL = Duration.hours(6);
/** Follow-up delay when a budgeted live pass stopped early while making progress. */
const CONTINUATION_DELAY = Duration.minutes(5);
/** Default elapsed-time slice budget for live background maintenance passes. */
export const DEFAULT_MAX_RUN_DURATION_MILLIS = 5_000;
/** Log even zero-row passes at Info when they exceed this elapsed duration. */
const SLOW_MAINTENANCE_LOG_THRESHOLD_MILLIS = 1_000;

const storageMaintenanceEnabled = () =>
  (process.env.THREADLINES_STORAGE_MAINTENANCE ?? "1") !== "0";

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function coveredByJson(left: unknown, right: unknown, allowExtraFields: boolean): boolean {
  if (Object.is(left, right)) return true;
  if (Array.isArray(left) && Array.isArray(right)) {
    if (left.length !== right.length) return false;
    for (let index = 0; index < left.length; index += 1) {
      if (!coveredByJson(left[index], right[index], false)) return false;
    }
    return true;
  }
  if (isPlainObject(left) && isPlainObject(right)) {
    const leftKeys = Object.keys(left).filter((key) => left[key] !== undefined);
    if (!allowExtraFields && leftKeys.length !== Object.keys(right).length) return false;
    for (const key of leftKeys) {
      if (!Object.hasOwn(right, key) || !coveredByJson(left[key], right[key], allowExtraFields)) {
        return false;
      }
    }
    return true;
  }
  return false;
}

function normalizeToolLifecyclePayload(payload: Record<string, unknown>): Record<string, unknown> {
  const normalized: Record<string, unknown> = Object.create(null);
  for (const key of Object.keys(payload)) {
    if (key === "status" || key === "toolCallId") {
      continue;
    }
    const value = payload[key];
    if (value !== undefined) {
      normalized[key] = value;
    }
  }
  return normalized;
}

/** Recent threads keep intermediate updates. Once inactive, a completion
 * can cover extra fields if every update value and array still matches. */
export function isSupersededToolUpdatePayload(
  updatedJson: string,
  completedJson: string,
  allowExtraFields = false,
): boolean {
  let updated: unknown;
  let completed: unknown;
  try {
    updated = JSON.parse(updatedJson);
    completed = JSON.parse(completedJson);
  } catch {
    return false;
  }
  if (!isPlainObject(updated) || !isPlainObject(completed)) {
    return false;
  }
  if (typeof updated.itemType !== "string" || updated.itemType !== completed.itemType) {
    return false;
  }
  // The timeline reads command previews from updates, even when the
  // completion also carries the output. Keep them for older clients too.
  if (
    updated.itemType === "command_execution" &&
    isPlainObject(updated.data) &&
    isPlainObject(updated.data.item) &&
    typeof updated.data.item.aggregatedOutput === "string" &&
    updated.data.item.aggregatedOutput.trim().length > 0
  ) {
    return false;
  }
  return coveredByJson(
    normalizeToolLifecyclePayload(updated),
    normalizeToolLifecyclePayload(completed),
    allowExtraFields,
  );
}

/** Matches `isResolvableContextWindowActivity` in ProjectionSnapshotQuery.ts. */
function isResolvableContextWindowPayload(payloadJson: string): boolean {
  let parsed: unknown;
  try {
    parsed = JSON.parse(payloadJson);
  } catch {
    return false;
  }
  if (!isPlainObject(parsed)) {
    return false;
  }
  const usedTokens = parsed.usedTokens;
  return typeof usedTokens === "number" && Number.isFinite(usedTokens) && usedTokens > 0;
}

function parseRunningSideTurnIds(sideTurnJson: string | null): ReadonlySet<string> {
  if (!sideTurnJson) return new Set();
  let parsed: unknown;
  try {
    parsed = JSON.parse(sideTurnJson);
  } catch {
    return new Set();
  }
  const ids = new Set<string>();
  const collect = (entry: unknown) => {
    if (
      isPlainObject(entry) &&
      typeof entry.sideTurnId === "string" &&
      entry.sideTurnId.length > 0
    ) {
      ids.add(entry.sideTurnId);
    }
  };
  if (Array.isArray(parsed)) {
    for (const entry of parsed) collect(entry);
  } else {
    collect(parsed);
  }
  return ids;
}

/**
 * Groups weighted items into batches capped by both row count and estimated
 * byte size so multi-MB screenshot payloads are materialized one row at a time
 * instead of stalling the synchronous SQLite event loop.
 */
export function partitionPayloadCompactionBatches<T extends { readonly payloadBytes: number }>(
  items: ReadonlyArray<T>,
  maxRows = DELETE_BATCH_SIZE,
  maxBytes = COMPACT_PAYLOAD_BATCH_MAX_BYTES,
): Array<Array<T>> {
  const batches: Array<Array<T>> = [];
  let current: Array<T> = [];
  let currentBytes = 0;
  for (const item of items) {
    const itemBytes = Math.max(0, item.payloadBytes);
    if (current.length > 0 && (current.length >= maxRows || currentBytes + itemBytes > maxBytes)) {
      batches.push(current);
      current = [];
      currentBytes = 0;
    }
    current.push(item);
    currentBytes += itemBytes;
  }
  if (current.length > 0) {
    batches.push(current);
  }
  return batches;
}

export const readDatabasePageStats = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const row = yield* sql<{
    readonly autoVacuumMode: number;
    readonly freePages: number;
    readonly totalPages: number;
    readonly pageSize: number;
  }>`
    SELECT auto_vacuum AS "autoVacuumMode", freelist_count AS "freePages",
           page_count AS "totalPages", page_size AS "pageSize"
    FROM pragma_auto_vacuum, pragma_freelist_count, pragma_page_count, pragma_page_size
  `.pipe(Effect.head);
  const reusableBytes = row.freePages * row.pageSize;
  return {
    ...row,
    databaseBytes: row.totalPages * row.pageSize,
    reusableBytes,
    strandedBytes: row.autoVacuumMode === 0 ? reusableBytes : 0,
  };
});

const makeStorageMaintenance = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const projectionStateRepository = yield* ProjectionStateRepository;
  const walCheckpointer = yield* Effect.serviceOption(SqliteWalCheckpointer);
  let payloadByteLengthExpr: string | null = null;
  let loggedCompactDbHint = false;
  let deletedThreadsResumeSequence: number | null = null;
  let supersededResumeThreadId: string | null = null;
  let compactionResumeThreadId: string | null = null;
  let nextStartStageIndex = 0;

  interface NullRowKeysetCursor {
    readonly sequence: number | null;
    readonly createdAt: string;
    readonly activityId: string;
  }
  interface HistoricalRevisitProgress {
    readonly nullFinished: boolean;
    readonly nextSequence: number;
  }
  interface TurnScopeRow {
    readonly activityId: string;
    readonly kind: string;
    readonly participantId: string | null;
    readonly sideTurnId: string | null;
    readonly eventSequence: number | null;
  }
  interface ToolGroupAccumulator {
    hasStarted: boolean;
    updates: Array<{ readonly activityId: string; readonly orderIndex: number }>;
    lastCompleted: { readonly activityId: string; readonly orderIndex: number } | null;
  }
  interface InFlightTurnResume {
    readonly threadId: string;
    readonly turnId: string | null;
    readonly historical: boolean;
    readonly minAppliedSequence: number;
    scopeDone: boolean;
    scopeOffset: number;
    scopeRows: TurnScopeRow[];
    bucketIndex: number;
    phase:
      | "contextWindow"
      | "toolCallIds"
      | "toolPayloads"
      | "candidateMedia"
      | "completedMedia"
      | "delete";
    phaseOffset: number;
    cwParticipantIndex: number;
    cwResolvableIds: string[];
    toolGroups: Map<string, ToolGroupAccumulator>;
    payloadById: Map<string, { payloadJson: string; tone: string; summary: string }>;
    matchedPairs: Array<{ readonly candidateId: string; readonly completedId: string }>;
    candidateMediaById: Map<string, Array<string>>;
    completedIdsNeedingMedia: string[];
    completedMediaById: Map<string, ReadonlySet<string>>;
    pendingDeletes: Array<{ readonly activityId: string; readonly deleteMedia: boolean }>;
  }
  interface InFlightRateLimitResume {
    readonly threadId: string;
    readonly minAppliedSequence: number;
    scanDone: boolean;
    offset: number;
    rows: Array<{ readonly activityId: string; readonly isRunning: boolean }>;
    deleteOffset: number;
  }

  const historicalProgressByThread = new Map<string, HistoricalRevisitProgress>();
  const supersededNullCursors = new Map<string, NullRowKeysetCursor>();
  const compactionNullCursors = new Map<string, NullRowKeysetCursor>();
  let inFlightTurnResume: InFlightTurnResume | null = null;
  let inFlightRateLimitResume: InFlightRateLimitResume | null = null;

  const clearAllResumeState = () => {
    deletedThreadsResumeSequence = null;
    supersededResumeThreadId = null;
    compactionResumeThreadId = null;
    nextStartStageIndex = 0;
    historicalProgressByThread.clear();
    supersededNullCursors.clear();
    compactionNullCursors.clear();
    inFlightTurnResume = null;
    inFlightRateLimitResume = null;
  };

  const isPastDeadline = (deadlineMillis: number): Effect.Effect<boolean> =>
    Number.isFinite(deadlineMillis)
      ? Clock.currentTimeMillis.pipe(Effect.map((now) => now >= deadlineMillis))
      : Effect.succeed(false);

  const readNullSequencedActivityPage = <Row extends object>(input: {
    readonly threadId: string;
    readonly selectColumns: string;
    readonly cursor: NullRowKeysetCursor | null;
    readonly limit: number;
  }) => {
    const base = `SELECT ${input.selectColumns} FROM projection_thread_activities WHERE thread_id = ? AND event_sequence IS NULL`;
    if (input.cursor === null) {
      return sql.unsafe<Row>(
        `${base} ORDER BY sequence ASC, created_at ASC, activity_id ASC LIMIT ?`,
        [input.threadId, input.limit],
      );
    }
    if (input.cursor.sequence === null) {
      return sql.unsafe<Row>(
        `${base} AND ((sequence IS NULL AND (created_at > ? OR (created_at = ? AND activity_id > ?))) OR sequence IS NOT NULL) ORDER BY sequence ASC, created_at ASC, activity_id ASC LIMIT ?`,
        [
          input.threadId,
          input.cursor.createdAt,
          input.cursor.createdAt,
          input.cursor.activityId,
          input.limit,
        ],
      );
    }
    return sql.unsafe<Row>(
      `${base} AND (sequence > ? OR (sequence = ? AND (created_at > ? OR (created_at = ? AND activity_id > ?)))) ORDER BY sequence ASC, created_at ASC, activity_id ASC LIMIT ?`,
      [
        input.threadId,
        input.cursor.sequence,
        input.cursor.sequence,
        input.cursor.createdAt,
        input.cursor.createdAt,
        input.cursor.activityId,
        input.limit,
      ],
    );
  };

  const resolvePayloadByteLengthExpr = Effect.gen(function* () {
    if (payloadByteLengthExpr !== null) {
      return payloadByteLengthExpr;
    }
    const supportsOctetLength = yield* sql`SELECT octet_length('a') AS "len"`.pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false),
    );
    payloadByteLengthExpr = supportsOctetLength
      ? "octet_length(payload_json)"
      : "LENGTH(CAST(payload_json AS BLOB))";
    return payloadByteLengthExpr;
  });

  /**
   * Runs one bounded DELETE and returns the affected row count. The delete
   * and the `changes()` read share a transaction so interleaved statements
   * from other fibers (the single connection is shared) cannot skew the
   * count.
   */
  const deleteBatch = (statement: Effect.Effect<unknown, SqlError>) =>
    sql.withTransaction(
      statement.pipe(
        Effect.flatMap(() => sql<{ readonly changes: number }>`SELECT changes() AS changes`),
        Effect.map((rows) => rows[0]?.changes ?? 0),
      ),
    );

  /**
   * Runs `makeStatement` (a DELETE of at most `batchSize` rows) until a batch
   * comes up short. After every batch the fiber yields, which on Effect's
   * default scheduler is a `setImmediate`: a full turn of the event loop, so
   * timers, sockets and other fibers' queries run between batches. Without
   * it Effect yields only every couple of thousand operations, and the
   * batches ran back to back.
   */
  const deleteAllBatches = (
    batchSize: number,
    makeStatement: (limit: number) => Effect.Effect<unknown, SqlError>,
    deadlineMillis: number,
  ) =>
    Effect.gen(function* () {
      let total = 0;
      for (;;) {
        const deleted = yield* deleteBatch(makeStatement(batchSize));
        total += deleted;
        yield* Effect.yieldNow;
        if (deleted < batchSize) {
          return { deleted: total, hitBudget: false };
        }
        if (yield* isPastDeadline(deadlineMillis)) {
          return { deleted: total, hitBudget: true };
        }
      }
    });

  /**
   * Deletes explicit projected activity IDs (and any matching activity media
   * rows) in bounded `DELETE_BATCH_SIZE` transactions, yielding after each.
   */
  const deleteActivityIdsBatched = (
    ids: ReadonlyArray<{ readonly activityId: string; readonly deleteMedia: boolean }>,
    deadlineMillis: number,
  ) =>
    Effect.gen(function* () {
      let deletedActivities = 0;
      let deletedMedia = 0;
      for (let offset = 0; offset < ids.length; offset += DELETE_BATCH_SIZE) {
        if (offset > 0 && (yield* isPastDeadline(deadlineMillis))) {
          return { deletedActivities, deletedMedia, hitBudget: true };
        }
        const batch = ids.slice(offset, offset + DELETE_BATCH_SIZE);
        const mediaSourceIds = batch
          .filter((entry) => entry.deleteMedia)
          .map((entry) => entry.activityId);
        const activityIds = batch.map((entry) => entry.activityId);
        const counts = yield* sql.withTransaction(
          Effect.gen(function* () {
            let batchMedia = 0;
            if (mediaSourceIds.length > 0) {
              yield* sql`
                DELETE FROM projection_thread_media
                WHERE source_kind = 'activity'
                  AND ${sql.in("source_id", mediaSourceIds)}
              `;
              const mediaChanges = yield* sql<{ readonly changes: number }>`
                SELECT changes() AS changes
              `;
              batchMedia = mediaChanges[0]?.changes ?? 0;
            }
            yield* sql`
              DELETE FROM projection_thread_activities
              WHERE ${sql.in("activity_id", activityIds)}
            `;
            const activityChanges = yield* sql<{ readonly changes: number }>`
              SELECT changes() AS changes
            `;
            const batchActivities = activityChanges[0]?.changes ?? 0;
            return { batchActivities, batchMedia };
          }),
        );
        deletedActivities += counts.batchActivities;
        deletedMedia += counts.batchMedia;
        yield* Effect.yieldNow;
      }
      return { deletedActivities, deletedMedia, hitBudget: false };
    });

  const pruneExpiredReceipts = (deadlineMillis: number) =>
    Effect.gen(function* () {
      const nowMillis = yield* Clock.currentTimeMillis;
      const cutoffIso = DateTime.formatIso(
        DateTime.makeUnsafe(nowMillis - Duration.toMillis(RECEIPT_TTL)),
      );
      const result = yield* deleteAllBatches(
        DELETE_BATCH_SIZE,
        (limit) => sql`
          DELETE FROM orchestration_command_receipts
          WHERE command_id IN (
            SELECT command_id
            FROM orchestration_command_receipts
            WHERE accepted_at < ${cutoffIso}
            LIMIT ${limit}
          )
        `,
        deadlineMillis,
      );
      return { deletedReceipts: result.deleted, hitBudget: result.hitBudget };
    });

  // Reads that pick thread events by type (here and in
  // pruneActivityEventsBeyondCap) name `idx_orch_events_thread_maintenance`
  // (migration 068) with INDEXED BY. The planner's saved statistics (`PRAGMA
  // optimize` on shutdown) can go stale enough that it walks every thread
  // event instead: a multi-second synchronous read that stalls the event
  // loop long enough for clients to drop the socket.
  const readDeletedThreads = (minAppliedSequence: number) =>
    sql<{ readonly threadId: string; readonly deletedSequence: number }>`
      SELECT stream_id AS "threadId", sequence AS "deletedSequence"
      FROM orchestration_events INDEXED BY idx_orch_events_thread_maintenance
      WHERE aggregate_kind = 'thread'
        AND event_type = 'thread.deleted'
        AND sequence <= ${minAppliedSequence}
      ORDER BY sequence ASC, stream_id ASC
    `;

  /**
   * Batch-deletes `projection_thread_messages` for a deleted thread while
   * atomically copying any `child-report:<requestId>` message IDs into
   * `deleted_child_report_receipts` first, so `RemoteChildReactor.answerWritten`
   * still acknowledges `delivered: true` if a remote child replays after the
   * deleted parent is pruned.
   */
  const deleteDeletedThreadMessages = (threadId: string, deadlineMillis: number) =>
    Effect.gen(function* () {
      let total = 0;
      for (;;) {
        const deleted = yield* sql.withTransaction(
          Effect.gen(function* () {
            const batchRows = yield* sql<{ readonly messageId: string }>`
              SELECT message_id AS "messageId"
              FROM projection_thread_messages
              WHERE thread_id = ${threadId}
              LIMIT ${DELETE_BATCH_SIZE}
            `;
            if (batchRows.length === 0) {
              return 0;
            }
            const batchIds = batchRows.map((row) => row.messageId);
            const reportIds = batchIds.filter((id) =>
              id.startsWith(CHILD_REPORT_MESSAGE_ID_PREFIX),
            );
            for (const messageId of reportIds) {
              yield* sql`
                INSERT OR IGNORE INTO deleted_child_report_receipts (message_id)
                VALUES (${messageId})
              `;
            }
            yield* sql`
              DELETE FROM projection_thread_messages
              WHERE ${sql.in("message_id", batchIds)}
            `;
            const changesRows = yield* sql<{ readonly changes: number }>`
              SELECT changes() AS changes
            `;
            return changesRows[0]?.changes ?? 0;
          }),
        );
        total += deleted;
        yield* Effect.yieldNow;
        if (deleted < DELETE_BATCH_SIZE) {
          return { deleted: total, hitBudget: false };
        }
        if (yield* isPastDeadline(deadlineMillis)) {
          return { deleted: total, hitBudget: true };
        }
      }
    });

  /**
   * Removes a deleted thread's events below its `thread.deleted` event, plus
   * its checkpoint diff blobs and per-thread projection rows, in bounded
   * batches so deleting a large thread never stalls the event loop. The
   * deletion event itself and the `projection_threads` soft-delete row stay as
   * tombstones. A single read-only indexed `EXISTS` probe skips empty write
   * transactions for already-cleaned deleted threads.
   */
  const pruneDeletedThreadEvents = (
    minAppliedSequence: number,
    deadlineMillis: number,
    ignoreResumeCursor: boolean,
  ) =>
    Effect.gen(function* () {
      const allDeletedThreads = yield* readDeletedThreads(minAppliedSequence);
      const startResumeSequence = ignoreResumeCursor ? null : deletedThreadsResumeSequence;
      // Scan strictly forward from the resume sequence without wrapping back
      // onto already-visited tombstones, so a multi-slice sweep finishes and
      // returns to the regular 6-hour cadence.
      const orderedThreads =
        startResumeSequence === null
          ? allDeletedThreads
          : allDeletedThreads.filter((thread) => thread.deletedSequence >= startResumeSequence);

      let deletedEvents = 0;
      let deletedDiffBlobs = 0;
      let deletedProjectedActivities = 0;
      let deletedProjectedMessages = 0;
      let deletedProjectedThreadRows = 0;
      let deletedProjectedMedia = 0;
      let threadsProbedSinceYield = 0;
      let processedCount = 0;
      let advancedResume = false;

      const returnBudgetExhausted = (resumeSequence: number) => {
        if (!ignoreResumeCursor) {
          if (deletedThreadsResumeSequence !== resumeSequence) {
            advancedResume = true;
          }
          deletedThreadsResumeSequence = resumeSequence;
        }
        return {
          deletedEvents,
          deletedDiffBlobs,
          deletedProjectedActivities,
          deletedProjectedMessages,
          deletedProjectedThreadRows,
          deletedProjectedMedia,
          hitBudget: true,
          advancedResume,
        };
      };

      for (const thread of orderedThreads) {
        if (processedCount > 0 && (yield* isPastDeadline(deadlineMillis))) {
          return returnBudgetExhausted(thread.deletedSequence);
        }
        processedCount += 1;

        const probeRows = yield* sql<{
          readonly hasEvents: number;
          readonly hasDiffBlobs: number;
          readonly hasMedia: number;
          readonly hasActivities: number;
          readonly hasMessages: number;
          readonly hasPlans: number;
          readonly hasTurns: number;
          readonly hasSessions: number;
          readonly hasApprovals: number;
          readonly hasPages: number;
          readonly hasCmdRequests: number;
          readonly hasCmdRuns: number;
          readonly hasSubagents: number;
          readonly hasWorkflowRuns: number;
          readonly hasCursor: number;
        }>`
          SELECT
            EXISTS(
              SELECT 1 FROM orchestration_events
              WHERE aggregate_kind = 'thread'
                AND stream_id = ${thread.threadId}
                AND sequence < ${thread.deletedSequence}
              LIMIT 1
            ) AS "hasEvents",
            EXISTS(SELECT 1 FROM checkpoint_diff_blobs WHERE thread_id = ${thread.threadId} LIMIT 1) AS "hasDiffBlobs",
            EXISTS(SELECT 1 FROM projection_thread_media WHERE thread_id = ${thread.threadId} LIMIT 1) AS "hasMedia",
            EXISTS(SELECT 1 FROM projection_thread_activities WHERE thread_id = ${thread.threadId} LIMIT 1) AS "hasActivities",
            EXISTS(SELECT 1 FROM projection_thread_messages WHERE thread_id = ${thread.threadId} LIMIT 1) AS "hasMessages",
            EXISTS(SELECT 1 FROM projection_thread_proposed_plans WHERE thread_id = ${thread.threadId} LIMIT 1) AS "hasPlans",
            EXISTS(SELECT 1 FROM projection_turns WHERE thread_id = ${thread.threadId} LIMIT 1) AS "hasTurns",
            EXISTS(SELECT 1 FROM projection_thread_sessions WHERE thread_id = ${thread.threadId} LIMIT 1) AS "hasSessions",
            EXISTS(SELECT 1 FROM projection_pending_approvals WHERE thread_id = ${thread.threadId} LIMIT 1) AS "hasApprovals",
            EXISTS(SELECT 1 FROM projection_thread_pages WHERE thread_id = ${thread.threadId} LIMIT 1) AS "hasPages",
            EXISTS(SELECT 1 FROM projection_thread_command_requests WHERE thread_id = ${thread.threadId} LIMIT 1) AS "hasCmdRequests",
            EXISTS(SELECT 1 FROM projection_thread_command_runs WHERE thread_id = ${thread.threadId} LIMIT 1) AS "hasCmdRuns",
            EXISTS(SELECT 1 FROM projection_thread_subagents WHERE thread_id = ${thread.threadId} LIMIT 1) AS "hasSubagents",
            EXISTS(SELECT 1 FROM projection_thread_workflow_runs WHERE thread_id = ${thread.threadId} LIMIT 1) AS "hasWorkflowRuns",
            EXISTS(SELECT 1 FROM storage_maintenance_thread_cursors WHERE thread_id = ${thread.threadId} LIMIT 1) AS "hasCursor"
        `;
        const probe = probeRows[0];
        threadsProbedSinceYield += 1;
        if (threadsProbedSinceYield >= DELETE_BATCH_SIZE) {
          threadsProbedSinceYield = 0;
          yield* Effect.yieldNow;
        }
        if (!probe) {
          continue;
        }

        if (probe.hasEvents) {
          const res = yield* deleteAllBatches(
            DELETE_BATCH_SIZE,
            (limit) => sql`
              DELETE FROM orchestration_events
              WHERE sequence IN (
                SELECT sequence
                FROM orchestration_events
                WHERE aggregate_kind = 'thread'
                  AND stream_id = ${thread.threadId}
                  AND sequence < ${thread.deletedSequence}
                LIMIT ${limit}
              )
            `,
            deadlineMillis,
          );
          deletedEvents += res.deleted;
          if (res.hitBudget) return returnBudgetExhausted(thread.deletedSequence);
        }
        if (probe.hasDiffBlobs) {
          const res = yield* deleteAllBatches(
            DIFF_BLOB_DELETE_BATCH_SIZE,
            (limit) => sql`
              DELETE FROM checkpoint_diff_blobs
              WHERE rowid IN (
                SELECT rowid
                FROM checkpoint_diff_blobs
                WHERE thread_id = ${thread.threadId}
                LIMIT ${limit}
              )
            `,
            deadlineMillis,
          );
          deletedDiffBlobs += res.deleted;
          if (res.hitBudget) return returnBudgetExhausted(thread.deletedSequence);
        }
        if (probe.hasMedia) {
          const res = yield* deleteAllBatches(
            DELETE_BATCH_SIZE,
            (limit) => sql`
              DELETE FROM projection_thread_media
              WHERE media_id IN (
                SELECT media_id
                FROM projection_thread_media
                WHERE thread_id = ${thread.threadId}
                LIMIT ${limit}
              )
            `,
            deadlineMillis,
          );
          deletedProjectedMedia += res.deleted;
          if (res.hitBudget) return returnBudgetExhausted(thread.deletedSequence);
        }
        if (probe.hasActivities) {
          yield* sql`
            DELETE FROM projection_thread_action_reviews WHERE thread_id = ${thread.threadId}
          `;
          const res = yield* deleteAllBatches(
            DELETE_BATCH_SIZE,
            (limit) => sql`
              DELETE FROM projection_thread_activities
              WHERE activity_id IN (
                SELECT activity_id
                FROM projection_thread_activities
                WHERE thread_id = ${thread.threadId}
                LIMIT ${limit}
              )
            `,
            deadlineMillis,
          );
          deletedProjectedActivities += res.deleted;
          if (res.hitBudget) return returnBudgetExhausted(thread.deletedSequence);
        }
        if (probe.hasMessages) {
          const res = yield* deleteDeletedThreadMessages(thread.threadId, deadlineMillis);
          deletedProjectedMessages += res.deleted;
          if (res.hitBudget) return returnBudgetExhausted(thread.deletedSequence);
        }
        if (probe.hasPlans) {
          const res = yield* deleteAllBatches(
            DELETE_BATCH_SIZE,
            (limit) => sql`
              DELETE FROM projection_thread_proposed_plans
              WHERE plan_id IN (
                SELECT plan_id
                FROM projection_thread_proposed_plans
                WHERE thread_id = ${thread.threadId}
                LIMIT ${limit}
              )
            `,
            deadlineMillis,
          );
          deletedProjectedThreadRows += res.deleted;
          if (res.hitBudget) return returnBudgetExhausted(thread.deletedSequence);
        }
        if (probe.hasTurns) {
          const res = yield* deleteAllBatches(
            DELETE_BATCH_SIZE,
            (limit) => sql`
              DELETE FROM projection_turns
              WHERE row_id IN (
                SELECT row_id
                FROM projection_turns
                WHERE thread_id = ${thread.threadId}
                LIMIT ${limit}
              )
            `,
            deadlineMillis,
          );
          deletedProjectedThreadRows += res.deleted;
          if (res.hitBudget) return returnBudgetExhausted(thread.deletedSequence);
        }
        if (probe.hasSessions) {
          deletedProjectedThreadRows += yield* deleteBatch(sql`
            DELETE FROM projection_thread_sessions
            WHERE thread_id = ${thread.threadId}
          `);
          yield* Effect.yieldNow;
        }
        if (probe.hasApprovals) {
          const res = yield* deleteAllBatches(
            DELETE_BATCH_SIZE,
            (limit) => sql`
              DELETE FROM projection_pending_approvals
              WHERE request_id IN (
                SELECT request_id
                FROM projection_pending_approvals
                WHERE thread_id = ${thread.threadId}
                LIMIT ${limit}
              )
            `,
            deadlineMillis,
          );
          deletedProjectedThreadRows += res.deleted;
          if (res.hitBudget) return returnBudgetExhausted(thread.deletedSequence);
        }
        if (probe.hasPages) {
          const res = yield* deleteAllBatches(
            DELETE_BATCH_SIZE,
            (limit) => sql`
              DELETE FROM projection_thread_pages
              WHERE rowid IN (
                SELECT rowid
                FROM projection_thread_pages
                WHERE thread_id = ${thread.threadId}
                LIMIT ${limit}
              )
            `,
            deadlineMillis,
          );
          deletedProjectedThreadRows += res.deleted;
          if (res.hitBudget) return returnBudgetExhausted(thread.deletedSequence);
        }
        if (probe.hasCmdRequests) {
          const res = yield* deleteAllBatches(
            DELETE_BATCH_SIZE,
            (limit) => sql`
              DELETE FROM projection_thread_command_requests
              WHERE rowid IN (
                SELECT rowid
                FROM projection_thread_command_requests
                WHERE thread_id = ${thread.threadId}
                LIMIT ${limit}
              )
            `,
            deadlineMillis,
          );
          deletedProjectedThreadRows += res.deleted;
          if (res.hitBudget) return returnBudgetExhausted(thread.deletedSequence);
        }
        if (probe.hasCmdRuns) {
          const res = yield* deleteAllBatches(
            DELETE_BATCH_SIZE,
            (limit) => sql`
              DELETE FROM projection_thread_command_runs
              WHERE rowid IN (
                SELECT rowid
                FROM projection_thread_command_runs
                WHERE thread_id = ${thread.threadId}
                LIMIT ${limit}
              )
            `,
            deadlineMillis,
          );
          deletedProjectedThreadRows += res.deleted;
          if (res.hitBudget) return returnBudgetExhausted(thread.deletedSequence);
        }
        if (probe.hasSubagents) {
          const res = yield* deleteAllBatches(
            DELETE_BATCH_SIZE,
            (limit) => sql`
              DELETE FROM projection_thread_subagents
              WHERE rowid IN (
                SELECT rowid
                FROM projection_thread_subagents
                WHERE thread_id = ${thread.threadId}
                LIMIT ${limit}
              )
            `,
            deadlineMillis,
          );
          deletedProjectedThreadRows += res.deleted;
          if (res.hitBudget) return returnBudgetExhausted(thread.deletedSequence);
        }
        if (probe.hasWorkflowRuns) {
          const res = yield* deleteAllBatches(
            DELETE_BATCH_SIZE,
            (limit) => sql`
              DELETE FROM projection_thread_workflow_runs
              WHERE rowid IN (
                SELECT rowid
                FROM projection_thread_workflow_runs
                WHERE thread_id = ${thread.threadId}
                LIMIT ${limit}
              )
            `,
            deadlineMillis,
          );
          deletedProjectedThreadRows += res.deleted;
          if (res.hitBudget) return returnBudgetExhausted(thread.deletedSequence);
        }
        if (probe.hasCursor) {
          yield* sql`
            DELETE FROM storage_maintenance_thread_cursors
            WHERE thread_id = ${thread.threadId}
          `;
        }
      }

      if (deletedThreadsResumeSequence !== null) {
        advancedResume = true;
      }
      deletedThreadsResumeSequence = null;

      return {
        deletedEvents,
        deletedDiffBlobs,
        deletedProjectedActivities,
        deletedProjectedMessages,
        deletedProjectedThreadRows,
        deletedProjectedMedia,
        hitBudget: false,
        advancedResume,
      };
    });

  /**
   * Trims `thread.activity-appended` events to the newest
   * `MAX_THREAD_ACTIVITIES` per thread. Older turn steps remain in
   * `projection_thread_activities` for `getTurnActivities`.
   */
  const pruneActivityEventsBeyondCap = (minAppliedSequence: number, deadlineMillis: number) =>
    Effect.gen(function* () {
      const overCapThreads = yield* sql<{ readonly threadId: string }>`
        SELECT stream_id AS "threadId"
        FROM orchestration_events INDEXED BY idx_orch_events_thread_maintenance
        WHERE aggregate_kind = 'thread'
          AND event_type = 'thread.activity-appended'
        GROUP BY stream_id
        HAVING COUNT(*) > ${MAX_THREAD_ACTIVITIES}
        ORDER BY stream_id ASC
      `;

      let deletedEvents = 0;
      let processedThreads = 0;
      for (const thread of overCapThreads) {
        if (processedThreads > 0 && (yield* isPastDeadline(deadlineMillis))) {
          return { deletedEvents, hitBudget: true };
        }
        processedThreads += 1;
        const cutoffRows = yield* sql<{ readonly sequence: number }>`
          SELECT sequence
          FROM orchestration_events INDEXED BY idx_orch_events_thread_maintenance
          WHERE aggregate_kind = 'thread'
            AND stream_id = ${thread.threadId}
            AND event_type = 'thread.activity-appended'
          ORDER BY sequence DESC
          LIMIT 1 OFFSET ${MAX_THREAD_ACTIVITIES - 1}
        `;
        const cutoffSequence = cutoffRows[0]?.sequence;
        if (cutoffSequence === undefined) {
          continue;
        }

        const res = yield* deleteAllBatches(
          DELETE_BATCH_SIZE,
          (limit) => sql`
            DELETE FROM orchestration_events
            WHERE sequence IN (
              SELECT sequence
              FROM orchestration_events INDEXED BY idx_orch_events_thread_maintenance
              WHERE aggregate_kind = 'thread'
                AND stream_id = ${thread.threadId}
                AND event_type = 'thread.activity-appended'
                AND sequence < ${cutoffSequence}
                AND sequence <= ${minAppliedSequence}
              LIMIT ${limit}
            )
          `,
          deadlineMillis,
        );
        deletedEvents += res.deleted;
        if (res.hitBudget) {
          return { deletedEvents, hitBudget: true };
        }
      }
      return { deletedEvents, hitBudget: false };
    });

  const readActivityMediaKeysBatch = (activityIds: ReadonlyArray<string>) =>
    activityIds.length === 0
      ? Effect.succeed(new Map<string, Array<string>>())
      : sql<{
          readonly sourceId: string;
          readonly mediaKind: string;
          readonly origin: string;
          readonly refJson: string;
        }>`
          SELECT
            source_id AS "sourceId",
            media_kind AS "mediaKind",
            origin,
            ref_json AS "refJson"
          FROM projection_thread_media
          WHERE source_kind = 'activity'
            AND ${sql.in("source_id", activityIds)}
        `.pipe(
          Effect.map((rows) => {
            const byActivityId = new Map<string, Array<string>>();
            for (const row of rows) {
              const key = `${row.mediaKind}\u0000${row.origin}\u0000${row.refJson}`;
              const existing = byActivityId.get(row.sourceId);
              if (existing) {
                existing.push(key);
              } else {
                byActivityId.set(row.sourceId, [key]);
              }
            }
            return byActivityId;
          }),
        );

  /**
   * Prunes superseded rows from `projection_thread_activities` on settled
   * foreground turns and settled room side turns, advancing a per-thread
   * watermark so settled history is scanned once:
   * - Redundant `tool.updated` rows covered by a later `tool.completed`
   *   row (preserving timing when `tool.started` is absent, and preserving any
   *   inline media row not covered by `tool.completed`).
   * - Superseded resolvable `context-window.updated` rows per
   *   `(participant, turn, sideTurn)`, leaving malformed rows untouched.
   * - Superseded `account.rate-limits.updated` rows (keeping newest 1 per thread).
   */
  const pruneSupersededProjectedActivities = (
    minAppliedSequence: number,
    historicalThreadLimit: number,
    deadlineMillis: number,
    ignoreResumeCursor: boolean,
  ) =>
    Effect.gen(function* () {
      const allThreads = yield* sql<{
        readonly threadId: string;
        readonly activeTurnId: string | null;
        readonly sideTurnJson: string | null;
        readonly cursorSequence: number | null;
        readonly lastCheckedAt: string | null;
        readonly updatedAt: string;
      }>`
        SELECT
          t.thread_id AS "threadId",
          s.active_turn_id AS "activeTurnId",
          t.side_turn AS "sideTurnJson",
          c.updated_at AS "lastCheckedAt",
          t.updated_at AS "updatedAt",
          c.pruned_through_event_sequence AS "cursorSequence"
        FROM projection_threads AS t
        LEFT JOIN projection_thread_sessions AS s ON s.thread_id = t.thread_id
        LEFT JOIN storage_maintenance_thread_cursors AS c ON c.thread_id = t.thread_id
        WHERE t.deleted_at IS NULL
        ORDER BY t.thread_id ASC
      `;
      const startResumeId = ignoreResumeCursor ? null : supersededResumeThreadId;
      // Scan strictly forward from `startResumeId` without wrapping onto
      // earlier threads so a multi-slice sweep finishes and returns to 6 h.
      const threads =
        startResumeId === null
          ? allThreads
          : allThreads.filter((thread) => thread.threadId >= startResumeId);

      let deletedProjectedActivities = 0;
      let deletedProjectedMedia = 0;
      let threadsCheckedSinceYield = 0;
      const now = yield* Clock.currentTimeMillis;
      const nowIso = DateTime.formatIso(DateTime.makeUnsafe(now));
      let historicalThreadsChecked = 0;
      let prunedCursorThreadsAdvanced = 0;
      let processedCount = 0;
      let advancedResume = false;

      const returnBudgetExhausted = (resumeThreadId: string) => {
        if (!ignoreResumeCursor) {
          if (supersededResumeThreadId !== resumeThreadId) {
            advancedResume = true;
          }
          supersededResumeThreadId = resumeThreadId;
        }
        return {
          deletedProjectedActivities,
          deletedProjectedMedia,
          historicalThreadsChecked,
          prunedCursorThreadsAdvanced,
          hitBudget: true,
          advancedResume,
        };
      };

      const processResumableTurn = (input: {
        readonly threadId: string;
        readonly turnId: string | null;
        readonly historical: boolean;
        readonly runningSideTurnIds: ReadonlySet<string>;
      }) =>
        Effect.gen(function* () {
          let state: InFlightTurnResume;
          if (
            !ignoreResumeCursor &&
            inFlightTurnResume !== null &&
            inFlightTurnResume.threadId === input.threadId &&
            inFlightTurnResume.turnId === input.turnId &&
            inFlightTurnResume.historical === input.historical
          ) {
            state = inFlightTurnResume;
          } else {
            state = {
              threadId: input.threadId,
              turnId: input.turnId,
              historical: input.historical,
              minAppliedSequence,
              scopeDone: false,
              scopeOffset: 0,
              scopeRows: [],
              bucketIndex: 0,
              phase: "contextWindow",
              phaseOffset: 0,
              cwParticipantIndex: 0,
              cwResolvableIds: [],
              toolGroups: new Map(),
              payloadById: new Map(),
              matchedPairs: [],
              candidateMediaById: new Map(),
              completedIdsNeedingMedia: [],
              completedMediaById: new Map(),
              pendingDeletes: [],
            };
          }

          const pauseTurn = () => {
            if (!ignoreResumeCursor) {
              inFlightTurnResume = state;
              advancedResume = true;
            }
            return { hitBudget: true };
          };

          if (!state.scopeDone) {
            for (;;) {
              const page =
                state.turnId === null
                  ? yield* sql<TurnScopeRow>`
                      SELECT
                        activity_id AS "activityId",
                        kind,
                        participant_id AS "participantId",
                        side_turn_id AS "sideTurnId",
                        event_sequence AS "eventSequence"
                      FROM projection_thread_activities
                      WHERE thread_id = ${state.threadId}
                        AND turn_id IS NULL
                        AND COALESCE(event_sequence, 0) <= ${state.minAppliedSequence}
                        AND kind IN (
                          'tool.started',
                          'tool.updated',
                          'tool.completed',
                          'context-window.updated'
                        )
                      ORDER BY event_sequence ASC, sequence ASC, created_at ASC, activity_id ASC
                      LIMIT ${ACTIVITY_SCAN_PAGE_SIZE} OFFSET ${state.scopeOffset}
                    `
                  : yield* sql<TurnScopeRow>`
                      SELECT
                        activity_id AS "activityId",
                        kind,
                        participant_id AS "participantId",
                        side_turn_id AS "sideTurnId",
                        event_sequence AS "eventSequence"
                      FROM projection_thread_activities
                      WHERE thread_id = ${state.threadId}
                        AND turn_id = ${state.turnId}
                        AND COALESCE(event_sequence, 0) <= ${state.minAppliedSequence}
                        AND kind IN (
                          'tool.started',
                          'tool.updated',
                          'tool.completed',
                          'context-window.updated'
                        )
                      ORDER BY event_sequence ASC, sequence ASC, created_at ASC, activity_id ASC
                      LIMIT ${ACTIVITY_SCAN_PAGE_SIZE} OFFSET ${state.scopeOffset}
                    `;
              state.scopeRows.push(...page);
              yield* Effect.yieldNow;
              if (page.length < ACTIVITY_SCAN_PAGE_SIZE) {
                state.scopeDone = true;
                break;
              }
              state.scopeOffset += page.length;
              if (yield* isPastDeadline(deadlineMillis)) {
                return pauseTurn();
              }
            }
          }

          // Partition by sideTurnId so room side answers stay isolated and
          // running side turns are never touched.
          const rowsBySideTurn = new Map<string, Array<TurnScopeRow>>();
          for (const row of state.scopeRows) {
            if (
              state.turnId === null &&
              row.sideTurnId !== null &&
              input.runningSideTurnIds.has(row.sideTurnId)
            ) {
              continue;
            }
            const sideKey = row.sideTurnId ?? "";
            const bucket = rowsBySideTurn.get(sideKey);
            if (bucket) {
              bucket.push(row);
            } else {
              rowsBySideTurn.set(sideKey, [row]);
            }
          }
          const buckets = [...rowsBySideTurn.values()];

          const resetBucketPhase = () => {
            state.phase = "contextWindow";
            state.phaseOffset = 0;
            state.cwParticipantIndex = 0;
            state.cwResolvableIds = [];
            state.toolGroups = new Map();
            state.payloadById = new Map();
            state.matchedPairs = [];
            state.candidateMediaById = new Map();
            state.completedIdsNeedingMedia = [];
            state.completedMediaById = new Map();
            state.pendingDeletes = [];
          };

          while (state.bucketIndex < buckets.length) {
            const bucket = buckets[state.bucketIndex]!;

            // Phase 1: Deduplicate resolvable `context-window.updated` per participant.
            if (state.phase === "contextWindow") {
              const contextWindowByParticipant = new Map<string, Array<string>>();
              for (const row of bucket) {
                if (row.kind !== "context-window.updated") continue;
                const pKey = row.participantId ?? "";
                const list = contextWindowByParticipant.get(pKey);
                if (list) {
                  list.push(row.activityId);
                } else {
                  contextWindowByParticipant.set(pKey, [row.activityId]);
                }
              }
              const cwGroups = [...contextWindowByParticipant.values()];
              while (state.cwParticipantIndex < cwGroups.length) {
                const cwIds = cwGroups[state.cwParticipantIndex]!;
                if (cwIds.length <= 1) {
                  state.cwParticipantIndex += 1;
                  state.phaseOffset = 0;
                  state.cwResolvableIds = [];
                  continue;
                }
                while (state.phaseOffset < cwIds.length) {
                  const chunkIds = cwIds.slice(
                    state.phaseOffset,
                    state.phaseOffset + DELETE_BATCH_SIZE,
                  );
                  const payloadRows = yield* sql<{
                    readonly activityId: string;
                    readonly payloadJson: string;
                  }>`
                    SELECT
                      activity_id AS "activityId",
                      payload_json AS "payloadJson"
                    FROM projection_thread_activities
                    WHERE ${sql.in("activity_id", chunkIds)}
                  `;
                  const payloadById = new Map(
                    payloadRows.map((row) => [row.activityId, row.payloadJson] as const),
                  );
                  for (const activityId of chunkIds) {
                    const payloadJson = payloadById.get(activityId);
                    if (
                      payloadJson !== undefined &&
                      isResolvableContextWindowPayload(payloadJson)
                    ) {
                      state.cwResolvableIds.push(activityId);
                    }
                  }
                  state.phaseOffset += chunkIds.length;
                  yield* Effect.yieldNow;
                  if (state.phaseOffset < cwIds.length && (yield* isPastDeadline(deadlineMillis))) {
                    return pauseTurn();
                  }
                }
                // Keep the newest resolvable reading and every malformed reading.
                for (let index = 0; index < state.cwResolvableIds.length - 1; index += 1) {
                  state.pendingDeletes.push({
                    activityId: state.cwResolvableIds[index]!,
                    deleteMedia: false,
                  });
                }
                state.cwParticipantIndex += 1;
                state.phaseOffset = 0;
                state.cwResolvableIds = [];
                if (
                  state.cwParticipantIndex < cwGroups.length &&
                  (yield* isPastDeadline(deadlineMillis))
                ) {
                  return pauseTurn();
                }
              }
              state.phase = "toolCallIds";
              state.phaseOffset = 0;
            }

            // Phase 2: Remove updates whose data survives in the final tool result.
            const hasAnyToolUpdate = bucket.some((row) => row.kind === "tool.updated");
            const hasAnyToolCompleted = bucket.some((row) => row.kind === "tool.completed");
            if (!hasAnyToolUpdate || !hasAnyToolCompleted) {
              if (state.phase !== "delete") {
                state.phase = "delete";
                state.phaseOffset = 0;
              }
            } else {
              if (state.phase === "toolCallIds") {
                const toolEntries: Array<{
                  readonly activityId: string;
                  readonly kind: string;
                  readonly orderIndex: number;
                }> = [];
                for (let index = 0; index < bucket.length; index += 1) {
                  const row = bucket[index]!;
                  if (
                    row.kind === "tool.started" ||
                    row.kind === "tool.updated" ||
                    row.kind === "tool.completed"
                  ) {
                    toolEntries.push({
                      activityId: row.activityId,
                      kind: row.kind,
                      orderIndex: index,
                    });
                  }
                }
                while (state.phaseOffset < toolEntries.length) {
                  const chunk = toolEntries.slice(
                    state.phaseOffset,
                    state.phaseOffset + DELETE_BATCH_SIZE,
                  );
                  const callRows = yield* sql<{
                    readonly activityId: string;
                    readonly toolCallId: string | null;
                  }>`
                    SELECT
                      activity_id AS "activityId",
                      json_extract(payload_json, '$.toolCallId') AS "toolCallId"
                    FROM projection_thread_activities
                    WHERE ${sql.in(
                      "activity_id",
                      chunk.map((entry) => entry.activityId),
                    )}
                  `;
                  const callIdByActivity = new Map(
                    callRows.map((row) => [row.activityId, row.toolCallId] as const),
                  );
                  for (const entry of chunk) {
                    const toolCallId = callIdByActivity.get(entry.activityId);
                    if (typeof toolCallId !== "string" || toolCallId.length === 0) {
                      continue;
                    }
                    let group = state.toolGroups.get(toolCallId);
                    if (!group) {
                      group = { hasStarted: false, updates: [], lastCompleted: null };
                      state.toolGroups.set(toolCallId, group);
                    }
                    if (entry.kind === "tool.started") {
                      group.hasStarted = true;
                    } else if (entry.kind === "tool.updated") {
                      group.updates.push({
                        activityId: entry.activityId,
                        orderIndex: entry.orderIndex,
                      });
                    } else if (entry.kind === "tool.completed") {
                      group.lastCompleted = {
                        activityId: entry.activityId,
                        orderIndex: entry.orderIndex,
                      };
                    }
                  }
                  state.phaseOffset += chunk.length;
                  yield* Effect.yieldNow;
                  if (
                    state.phaseOffset < toolEntries.length &&
                    (yield* isPastDeadline(deadlineMillis))
                  ) {
                    return pauseTurn();
                  }
                }
                state.phase = "toolPayloads";
                state.phaseOffset = 0;
              }

              const eligibleGroups: Array<{
                readonly completedId: string;
                readonly candidateIds: ReadonlyArray<string>;
              }> = [];
              const neededPayloadIds: string[] = [];
              for (const group of state.toolGroups.values()) {
                if (group.lastCompleted === null || group.updates.length === 0) {
                  continue;
                }
                const priorUpdates = group.updates.filter(
                  (entry) => entry.orderIndex < group.lastCompleted!.orderIndex,
                );
                // When no `tool.started` exists (e.g. ACP), preserve the earliest
                // `tool.updated` so the step keeps its original start timestamp.
                const candidates = group.hasStarted ? priorUpdates : priorUpdates.slice(1);
                if (candidates.length === 0) {
                  continue;
                }
                const candidateIds = candidates.map((entry) => entry.activityId);
                eligibleGroups.push({
                  completedId: group.lastCompleted.activityId,
                  candidateIds,
                });
                neededPayloadIds.push(group.lastCompleted.activityId, ...candidateIds);
              }

              if (state.phase === "toolPayloads") {
                if (eligibleGroups.length > 0) {
                  while (state.phaseOffset < neededPayloadIds.length) {
                    const chunkIds = neededPayloadIds.slice(
                      state.phaseOffset,
                      state.phaseOffset + DELETE_BATCH_SIZE,
                    );
                    const payloadRows = yield* sql<{
                      readonly activityId: string;
                      readonly payloadJson: string;
                      readonly tone: string;
                      readonly summary: string;
                    }>`
                      SELECT
                        activity_id AS "activityId",
                        tone, summary, payload_json AS "payloadJson"
                      FROM projection_thread_activities
                      WHERE ${sql.in("activity_id", chunkIds)}
                    `;
                    for (const row of payloadRows) {
                      state.payloadById.set(row.activityId, row);
                    }
                    state.phaseOffset += chunkIds.length;
                    yield* Effect.yieldNow;
                    if (
                      state.phaseOffset < neededPayloadIds.length &&
                      (yield* isPastDeadline(deadlineMillis))
                    ) {
                      return pauseTurn();
                    }
                  }

                  for (const group of eligibleGroups) {
                    const completedJson = state.payloadById.get(group.completedId);
                    if (completedJson === undefined) {
                      continue;
                    }
                    for (const candidateId of group.candidateIds) {
                      const candidateJson = state.payloadById.get(candidateId);
                      if (
                        candidateJson !== undefined &&
                        isSupersededToolUpdatePayload(
                          candidateJson.payloadJson,
                          completedJson.payloadJson,
                          state.historical &&
                            candidateJson.summary === completedJson.summary &&
                            candidateJson.tone === completedJson.tone,
                        )
                      ) {
                        state.matchedPairs.push({ candidateId, completedId: group.completedId });
                      }
                    }
                  }
                }
                state.phase = state.matchedPairs.length > 0 ? "candidateMedia" : "delete";
                state.phaseOffset = 0;
              }

              if (state.phase === "candidateMedia") {
                const completedSet = new Set(state.completedIdsNeedingMedia);
                while (state.phaseOffset < state.matchedPairs.length) {
                  const chunk = state.matchedPairs.slice(
                    state.phaseOffset,
                    state.phaseOffset + DELETE_BATCH_SIZE,
                  );
                  const chunkMedia = yield* readActivityMediaKeysBatch(
                    chunk.map((entry) => entry.candidateId),
                  );
                  for (const entry of chunk) {
                    const keys = chunkMedia.get(entry.candidateId);
                    if (keys && keys.length > 0) {
                      state.candidateMediaById.set(entry.candidateId, keys);
                      completedSet.add(entry.completedId);
                    }
                  }
                  state.completedIdsNeedingMedia = [...completedSet];
                  state.phaseOffset += chunk.length;
                  yield* Effect.yieldNow;
                  if (
                    state.phaseOffset < state.matchedPairs.length &&
                    (yield* isPastDeadline(deadlineMillis))
                  ) {
                    return pauseTurn();
                  }
                }
                state.phase = "completedMedia";
                state.phaseOffset = 0;
              }

              if (state.phase === "completedMedia") {
                while (state.phaseOffset < state.completedIdsNeedingMedia.length) {
                  const chunkIds = state.completedIdsNeedingMedia.slice(
                    state.phaseOffset,
                    state.phaseOffset + DELETE_BATCH_SIZE,
                  );
                  const chunkMedia = yield* readActivityMediaKeysBatch(chunkIds);
                  for (const completedId of chunkIds) {
                    state.completedMediaById.set(
                      completedId,
                      new Set(chunkMedia.get(completedId) ?? []),
                    );
                  }
                  state.phaseOffset += chunkIds.length;
                  yield* Effect.yieldNow;
                  if (
                    state.phaseOffset < state.completedIdsNeedingMedia.length &&
                    (yield* isPastDeadline(deadlineMillis))
                  ) {
                    return pauseTurn();
                  }
                }

                for (const entry of state.matchedPairs) {
                  const candidateMediaKeys = state.candidateMediaById.get(entry.candidateId);
                  if (candidateMediaKeys && candidateMediaKeys.length > 0) {
                    const completedMediaKeys = state.completedMediaById.get(entry.completedId);
                    const allCovered =
                      completedMediaKeys !== undefined &&
                      candidateMediaKeys.every((key) => completedMediaKeys.has(key));
                    if (!allCovered) {
                      continue;
                    }
                    state.pendingDeletes.push({ activityId: entry.candidateId, deleteMedia: true });
                  } else {
                    state.pendingDeletes.push({
                      activityId: entry.candidateId,
                      deleteMedia: false,
                    });
                  }
                }
                state.phase = "delete";
                state.phaseOffset = 0;
              }
            }

            if (state.phase === "delete") {
              while (state.phaseOffset < state.pendingDeletes.length) {
                const slice = state.pendingDeletes.slice(
                  state.phaseOffset,
                  state.phaseOffset + DELETE_BATCH_SIZE,
                );
                const deleted = yield* deleteActivityIdsBatched(slice, Number.POSITIVE_INFINITY);
                deletedProjectedActivities += deleted.deletedActivities;
                deletedProjectedMedia += deleted.deletedMedia;
                state.phaseOffset += slice.length;
                if (
                  state.phaseOffset < state.pendingDeletes.length &&
                  (yield* isPastDeadline(deadlineMillis))
                ) {
                  return pauseTurn();
                }
              }
            }

            state.bucketIndex += 1;
            resetBucketPhase();
            if (state.bucketIndex < buckets.length && (yield* isPastDeadline(deadlineMillis))) {
              return pauseTurn();
            }
          }

          if (inFlightTurnResume === state) {
            inFlightTurnResume = null;
          }
          return { hitBudget: false };
        });

      const processResumableRateLimits = (input: {
        readonly threadId: string;
        readonly runningTurnIds: ReadonlySet<string>;
        readonly runningSideTurnIds: ReadonlySet<string>;
      }) =>
        Effect.gen(function* () {
          let state: InFlightRateLimitResume;
          if (
            !ignoreResumeCursor &&
            inFlightRateLimitResume !== null &&
            inFlightRateLimitResume.threadId === input.threadId
          ) {
            state = inFlightRateLimitResume;
          } else {
            state = {
              threadId: input.threadId,
              minAppliedSequence,
              scanDone: false,
              offset: 0,
              rows: [],
              deleteOffset: 0,
            };
          }

          const pauseRateLimits = () => {
            if (!ignoreResumeCursor) {
              inFlightRateLimitResume = state;
              advancedResume = true;
            }
            return { hitBudget: true };
          };

          if (!state.scanDone) {
            for (;;) {
              const rlPage = yield* sql<{
                readonly activityId: string;
                readonly kind: string;
                readonly turnId: string | null;
                readonly sideTurnId: string | null;
              }>`
                SELECT
                  activity_id AS "activityId",
                  kind,
                  turn_id AS "turnId",
                  side_turn_id AS "sideTurnId"
                FROM projection_thread_activities
                WHERE thread_id = ${state.threadId}
                  AND COALESCE(event_sequence, 0) <= ${state.minAppliedSequence}
                ORDER BY event_sequence DESC, sequence DESC, created_at DESC, activity_id DESC
                LIMIT ${ACTIVITY_SCAN_PAGE_SIZE} OFFSET ${state.offset}
              `;
              for (const row of rlPage) {
                if (row.kind === "account.rate-limits.updated") {
                  const isRunning =
                    (row.turnId !== null && input.runningTurnIds.has(row.turnId)) ||
                    (row.turnId === null &&
                      row.sideTurnId !== null &&
                      input.runningSideTurnIds.has(row.sideTurnId));
                  state.rows.push({ activityId: row.activityId, isRunning });
                }
              }
              yield* Effect.yieldNow;
              if (rlPage.length < ACTIVITY_SCAN_PAGE_SIZE) {
                state.scanDone = true;
                break;
              }
              state.offset += rlPage.length;
              if (yield* isPastDeadline(deadlineMillis)) {
                return pauseRateLimits();
              }
            }
          }

          const rateLimitDeletes: Array<{
            readonly activityId: string;
            readonly deleteMedia: boolean;
          }> = [];
          for (let index = 1; index < state.rows.length; index += 1) {
            const entry = state.rows[index]!;
            if (!entry.isRunning) {
              rateLimitDeletes.push({ activityId: entry.activityId, deleteMedia: false });
            }
          }
          while (state.deleteOffset < rateLimitDeletes.length) {
            const slice = rateLimitDeletes.slice(
              state.deleteOffset,
              state.deleteOffset + DELETE_BATCH_SIZE,
            );
            const deleted = yield* deleteActivityIdsBatched(slice, Number.POSITIVE_INFINITY);
            deletedProjectedActivities += deleted.deletedActivities;
            deletedProjectedMedia += deleted.deletedMedia;
            state.deleteOffset += slice.length;
            if (
              state.deleteOffset < rateLimitDeletes.length &&
              (yield* isPastDeadline(deadlineMillis))
            ) {
              return pauseRateLimits();
            }
          }

          if (inFlightRateLimitResume === state) {
            inFlightRateLimitResume = null;
          }
          return { hitBudget: false };
        });

      for (const thread of threads) {
        if (processedCount > 0 && (yield* isPastDeadline(deadlineMillis))) {
          return returnBudgetExhausted(thread.threadId);
        }
        processedCount += 1;

        // Revisit an idle thread once, even if the normal pass already saw
        // its last event. The existing cursor timestamp records this pass.
        const idleAt = Date.parse(thread.updatedAt) + Duration.toMillis(Duration.days(14));
        const historical =
          now >= idleAt &&
          thread.activeTurnId === null &&
          parseRunningSideTurnIds(thread.sideTurnJson).size === 0 &&
          (thread.lastCheckedAt === null || Date.parse(thread.lastCheckedAt) < idleAt);
        if (historical && historicalThreadsChecked >= historicalThreadLimit) continue;
        const savedHistorical =
          historical && !ignoreResumeCursor
            ? historicalProgressByThread.get(thread.threadId)
            : undefined;
        const hasCursor = !historical && thread.cursorSequence !== null;
        const skipNullScan = hasCursor || savedHistorical?.nullFinished === true;
        const cursor = historical
          ? (savedHistorical?.nextSequence ?? 0)
          : hasCursor
            ? thread.cursorSequence!
            : 0;

        const maxSeqRows = yield* sql<{ readonly maxSeq: number | null }>`
          SELECT MAX(event_sequence) AS "maxSeq"
          FROM projection_thread_activities
          WHERE thread_id = ${thread.threadId}
            AND event_sequence <= ${minAppliedSequence}
        `;
        threadsCheckedSinceYield += 1;
        if (threadsCheckedSinceYield >= DELETE_BATCH_SIZE) {
          threadsCheckedSinceYield = 0;
          yield* Effect.yieldNow;
        }
        const maxSeq = maxSeqRows[0]?.maxSeq ?? null;
        if (hasCursor && (maxSeq === null || maxSeq <= cursor)) {
          continue;
        }

        const runningTurnRows = yield* sql<{ readonly turnId: string }>`
          SELECT turn_id AS "turnId"
          FROM projection_turns
          WHERE thread_id = ${thread.threadId}
            AND state = 'running'
            AND turn_id IS NOT NULL
        `;
        // A session may have cleared its active turn while the turn row
        // still says running. Leave the slot and cursor for a settled thread.
        if (historical) {
          if (runningTurnRows.length > 0) continue;
          historicalThreadsChecked++;
        }
        const runningTurnIds = new Set<string>(runningTurnRows.map((row) => row.turnId));
        if (thread.activeTurnId !== null) {
          runningTurnIds.add(thread.activeTurnId);
        }
        const runningSideTurnIds = parseRunningSideTurnIds(thread.sideTurnJson);

        const candidateTurnFirstSeq = new Map<string | null, number | null>();
        let hasRateLimitActivity = false;
        let rateLimitFirstSeq: number | null | undefined = undefined;
        let minSkippedEventSequence: number | null = null;
        let skippedLegacyNullRow = false;
        let maxScannedEventSequence = cursor;
        let scanCutShort = false;
        let nullScanCutShort = false;
        let nextNullCursorToPersist: NullRowKeysetCursor | null = null;

        const recordScannedRow = (row: {
          readonly eventSequence: number | null;
          readonly turnId: string | null;
          readonly sideTurnId: string | null;
          readonly kind: string;
        }) => {
          if (row.eventSequence !== null && row.eventSequence > maxScannedEventSequence) {
            maxScannedEventSequence = row.eventSequence;
          }
          const isRunningForeground = row.turnId !== null && runningTurnIds.has(row.turnId);
          const isRunningSide =
            row.turnId === null &&
            row.sideTurnId !== null &&
            runningSideTurnIds.has(row.sideTurnId);
          if (isRunningForeground || isRunningSide) {
            if (row.eventSequence === null) {
              skippedLegacyNullRow = true;
            } else if (
              minSkippedEventSequence === null ||
              row.eventSequence < minSkippedEventSequence
            ) {
              minSkippedEventSequence = row.eventSequence;
            }
            return;
          }
          if (row.kind === "account.rate-limits.updated") {
            hasRateLimitActivity = true;
            if (rateLimitFirstSeq === undefined) {
              rateLimitFirstSeq = row.eventSequence;
            } else if (row.eventSequence === null) {
              rateLimitFirstSeq = null;
            } else if (rateLimitFirstSeq !== null && row.eventSequence < rateLimitFirstSeq) {
              rateLimitFirstSeq = row.eventSequence;
            }
          }
          if (
            row.kind === "tool.updated" ||
            row.kind === "tool.completed" ||
            row.kind === "context-window.updated"
          ) {
            const existing = candidateTurnFirstSeq.get(row.turnId);
            if (existing === undefined) {
              candidateTurnFirstSeq.set(row.turnId, row.eventSequence);
            } else if (row.eventSequence === null) {
              candidateTurnFirstSeq.set(row.turnId, null);
            } else if (existing !== null && row.eventSequence < existing) {
              candidateTurnFirstSeq.set(row.turnId, row.eventSequence);
            }
          }
        };

        // First run for this thread (or an in-progress historical/legacy pass)
        // also covers pre-migration-050 rows whose `event_sequence` is NULL,
        // using a stable keyset cursor so continuations never restart at row 0.
        if (!skipNullScan) {
          type NullMetaRow = {
            readonly activityId: string;
            readonly sequence: number | null;
            readonly createdAt: string;
            readonly eventSequence: number | null;
            readonly turnId: string | null;
            readonly sideTurnId: string | null;
            readonly kind: string;
          };
          let nullCursor: NullRowKeysetCursor | null = ignoreResumeCursor
            ? null
            : (supersededNullCursors.get(thread.threadId) ?? null);
          for (;;) {
            const nullRows = yield* readNullSequencedActivityPage<NullMetaRow>({
              threadId: thread.threadId,
              selectColumns:
                'activity_id AS "activityId", sequence, created_at AS "createdAt", event_sequence AS "eventSequence", turn_id AS "turnId", side_turn_id AS "sideTurnId", kind',
              cursor: nullCursor,
              limit: ACTIVITY_SCAN_PAGE_SIZE,
            });
            for (const row of nullRows) {
              recordScannedRow(row);
            }
            yield* Effect.yieldNow;
            if (nullRows.length < ACTIVITY_SCAN_PAGE_SIZE) {
              nextNullCursorToPersist = null;
              break;
            }
            const tail = nullRows[nullRows.length - 1]!;
            nullCursor = {
              sequence: tail.sequence,
              createdAt: tail.createdAt,
              activityId: tail.activityId,
            };
            if (yield* isPastDeadline(deadlineMillis)) {
              scanCutShort = true;
              nullScanCutShort = true;
              skippedLegacyNullRow = true;
              nextNullCursorToPersist = nullCursor;
              break;
            }
          }
        }

        if (!scanCutShort && maxSeq !== null && maxSeq > cursor) {
          let pageCursor = cursor;
          for (;;) {
            const pageRows = yield* sql<{
              readonly eventSequence: number | null;
              readonly turnId: string | null;
              readonly sideTurnId: string | null;
              readonly kind: string;
            }>`
              SELECT
                event_sequence AS "eventSequence",
                turn_id AS "turnId",
                side_turn_id AS "sideTurnId",
                kind
              FROM projection_thread_activities
              WHERE thread_id = ${thread.threadId}
                AND event_sequence > ${pageCursor}
                AND event_sequence <= ${minAppliedSequence}
              ORDER BY event_sequence ASC, sequence ASC, created_at ASC, activity_id ASC
              LIMIT ${ACTIVITY_SCAN_PAGE_SIZE}
            `;
            if (pageRows.length === 0) {
              break;
            }
            let lastSeq = pageCursor;
            for (const row of pageRows) {
              recordScannedRow(row);
              if (row.eventSequence !== null && row.eventSequence > lastSeq) {
                lastSeq = row.eventSequence;
              }
            }
            yield* Effect.yieldNow;
            if (pageRows.length < ACTIVITY_SCAN_PAGE_SIZE || lastSeq <= pageCursor) {
              break;
            }
            pageCursor = lastSeq;
            if (yield* isPastDeadline(deadlineMillis)) {
              scanCutShort = true;
              break;
            }
          }
        }

        let threadStoppedEarly = scanCutShort;
        let unprocessedLegacyNull = false;
        let unprocessedMinSeq: number | null = null;
        const noteUnprocessed = (seq: number | null | undefined) => {
          if (seq === undefined) return;
          if (seq === null) {
            unprocessedLegacyNull = true;
          } else if (unprocessedMinSeq === null || seq < unprocessedMinSeq) {
            unprocessedMinSeq = seq;
          }
        };

        const candidateTurnEntries = [...candidateTurnFirstSeq.entries()];
        let turnsProcessed = 0;

        for (let turnIdx = 0; turnIdx < candidateTurnEntries.length; turnIdx += 1) {
          const [turnId, turnFirstSeq] = candidateTurnEntries[turnIdx]!;
          if (turnsProcessed > 0 && (yield* isPastDeadline(deadlineMillis))) {
            threadStoppedEarly = true;
            for (let rem = turnIdx; rem < candidateTurnEntries.length; rem += 1) {
              noteUnprocessed(candidateTurnEntries[rem]![1]);
            }
            break;
          }
          turnsProcessed += 1;
          const turnRes = yield* processResumableTurn({
            threadId: thread.threadId,
            turnId,
            historical,
            runningSideTurnIds,
          });
          if (turnRes.hitBudget) {
            threadStoppedEarly = true;
            noteUnprocessed(turnFirstSeq);
            for (let rem = turnIdx + 1; rem < candidateTurnEntries.length; rem += 1) {
              noteUnprocessed(candidateTurnEntries[rem]![1]);
            }
            break;
          }
        }

        if (hasRateLimitActivity) {
          const isResumingRateLimits =
            !ignoreResumeCursor &&
            inFlightRateLimitResume !== null &&
            inFlightRateLimitResume.threadId === thread.threadId;
          if (
            (threadStoppedEarly && !isResumingRateLimits) ||
            (!isResumingRateLimits && (yield* isPastDeadline(deadlineMillis)))
          ) {
            threadStoppedEarly = true;
            noteUnprocessed(rateLimitFirstSeq);
          } else {
            const rlRes = yield* processResumableRateLimits({
              threadId: thread.threadId,
              runningTurnIds,
              runningSideTurnIds,
            });
            if (rlRes.hitBudget) {
              threadStoppedEarly = true;
              noteUnprocessed(rateLimitFirstSeq);
            }
          }
        }

        // Update stable NULL-row keyset cursor ONLY when no NULL-row turns/rate-limits
        // from the scanned pages were left unprocessed.
        if (!ignoreResumeCursor) {
          if (nullScanCutShort && !unprocessedLegacyNull && nextNullCursorToPersist !== null) {
            supersededNullCursors.set(thread.threadId, nextNullCursorToPersist);
            advancedResume = true;
          } else if (!nullScanCutShort && !unprocessedLegacyNull) {
            supersededNullCursors.delete(thread.threadId);
          }
        }

        const safeScannedMax =
          scanCutShort && !nullScanCutShort
            ? Math.max(cursor, maxScannedEventSequence - 1)
            : maxScannedEventSequence;
        const earliestBlocker =
          minSkippedEventSequence !== null && unprocessedMinSeq !== null
            ? Math.min(minSkippedEventSequence, unprocessedMinSeq)
            : (minSkippedEventSequence ?? unprocessedMinSeq);
        const nextCursor =
          earliestBlocker !== null
            ? Math.max(cursor, Math.min(safeScannedMax, earliestBlocker - 1))
            : safeScannedMax;

        if (historical) {
          if (threadStoppedEarly) {
            // Preserve intra-thread historical progress separately from the
            // durable 14-day completion timestamp (`updated_at`).
            if (!ignoreResumeCursor) {
              const prevProgress = historicalProgressByThread.get(thread.threadId);
              const nextNullFinished =
                skipNullScan || (!skippedLegacyNullRow && !unprocessedLegacyNull);
              const nextProgress: HistoricalRevisitProgress = {
                nullFinished: nextNullFinished,
                nextSequence: nextNullFinished ? nextCursor : 0,
              };
              if (
                prevProgress === undefined ||
                prevProgress.nullFinished !== nextProgress.nullFinished ||
                prevProgress.nextSequence !== nextProgress.nextSequence
              ) {
                advancedResume = true;
              }
              historicalProgressByThread.set(thread.threadId, nextProgress);
            }
          } else {
            historicalProgressByThread.delete(thread.threadId);
            if (!skippedLegacyNullRow && !unprocessedLegacyNull) {
              const finalCursor = Math.max(thread.cursorSequence ?? 0, nextCursor);
              yield* sql`
                INSERT INTO storage_maintenance_thread_cursors (
                  thread_id,
                  pruned_through_event_sequence,
                  updated_at
                )
                VALUES (${thread.threadId}, ${finalCursor}, ${nowIso})
                ON CONFLICT (thread_id)
                DO UPDATE SET
                  pruned_through_event_sequence = excluded.pruned_through_event_sequence,
                  updated_at = excluded.updated_at
              `;
              prunedCursorThreadsAdvanced += 1;
            }
          }
        } else if (!skippedLegacyNullRow && !unprocessedLegacyNull) {
          const shouldPersistCursor = (!hasCursor && !threadStoppedEarly) || nextCursor > cursor;
          if (shouldPersistCursor) {
            yield* sql`
              INSERT INTO storage_maintenance_thread_cursors (
                thread_id,
                pruned_through_event_sequence,
                updated_at
              )
              VALUES (${thread.threadId}, ${nextCursor}, ${nowIso})
              ON CONFLICT (thread_id)
              DO UPDATE SET
                pruned_through_event_sequence = excluded.pruned_through_event_sequence,
                updated_at = excluded.updated_at
            `;
            prunedCursorThreadsAdvanced += 1;
          }
        }

        if (threadStoppedEarly) {
          return returnBudgetExhausted(thread.threadId);
        }
      }

      if (supersededResumeThreadId !== null) {
        advancedResume = true;
      }
      supersededResumeThreadId = null;

      return {
        deletedProjectedActivities,
        deletedProjectedMedia,
        historicalThreadsChecked,
        prunedCursorThreadsAdvanced,
        hitBudget: false,
        advancedResume,
      };
    });

  /**
   * Re-compacts oversized stored `tool.started`, `tool.updated`, and
   * `tool.completed` payloads on settled threads using the same rules as live
   * ingestion (`compactStoredToolActivityPayload`).
   *
   * Only visits threads that already have a `storage_maintenance_thread_cursors`
   * row and updates ONLY `compacted_through_event_sequence`, so the existing
   * superseded-row pruning cursor, legacy NULL scan, and 14-day `updated_at`
   * historical revisit checks are never skipped. Metadata pages never read
   * `payload_json`, and payload fetches/updates are bounded by both row count
   * and total byte budget so multi-MB screenshots cannot stall the event loop.
   */
  const compactOversizedProjectedActivities = (
    minAppliedSequence: number,
    compactionThreadLimit: number,
    deadlineMillis: number,
    ignoreResumeCursor: boolean,
  ) =>
    Effect.gen(function* () {
      const byteLenExpr = yield* resolvePayloadByteLengthExpr;
      const allThreads = yield* sql<{
        readonly threadId: string;
        readonly activeTurnId: string | null;
        readonly sideTurnJson: string | null;
        readonly compactedCursor: number | null;
      }>`
        SELECT
          t.thread_id AS "threadId",
          s.active_turn_id AS "activeTurnId",
          t.side_turn AS "sideTurnJson",
          c.compacted_through_event_sequence AS "compactedCursor"
        FROM projection_threads AS t
        INNER JOIN storage_maintenance_thread_cursors AS c ON c.thread_id = t.thread_id
        LEFT JOIN projection_thread_sessions AS s ON s.thread_id = t.thread_id
        WHERE t.deleted_at IS NULL
        ORDER BY t.thread_id ASC
      `;
      const startResumeId = ignoreResumeCursor ? null : compactionResumeThreadId;
      // Scan strictly forward from `startResumeId` without wrapping onto
      // earlier threads so a multi-slice sweep finishes and returns to 6 h.
      const threads =
        startResumeId === null
          ? allThreads
          : allThreads.filter((thread) => thread.threadId >= startResumeId);

      let compactedProjectedActivities = 0;
      let compactedActivityBytes = 0;
      let compactedCursorThreadsAdvanced = 0;
      let threadsCheckedSinceYield = 0;
      let threadsCompacted = 0;
      let processedCount = 0;
      let advancedResume = false;

      const returnBudgetExhausted = (resumeThreadId: string) => {
        if (!ignoreResumeCursor) {
          if (compactionResumeThreadId !== resumeThreadId) {
            advancedResume = true;
          }
          compactionResumeThreadId = resumeThreadId;
        }
        return {
          compactedProjectedActivities,
          compactedActivityBytes,
          compactedCursorThreadsAdvanced,
          hitBudget: true,
          advancedResume,
        };
      };

      const compactCandidateBatches = (
        candidates: ReadonlyArray<{
          readonly activityId: string;
          readonly payloadBytes: number;
          readonly eventSequence: number | null;
          readonly sequence: number | null;
          readonly createdAt: string;
        }>,
      ) =>
        Effect.gen(function* () {
          if (candidates.length === 0) {
            return {
              hitBudget: false,
              minUnfinishedEventSequence: null as number | null,
              lastCompletedNullCursor: null as NullRowKeysetCursor | null,
            };
          }
          const batches = partitionPayloadCompactionBatches(candidates);
          let lastCompletedNullCursor: NullRowKeysetCursor | null = null;
          for (let batchIdx = 0; batchIdx < batches.length; batchIdx += 1) {
            if (batchIdx > 0 && (yield* isPastDeadline(deadlineMillis))) {
              let minUnfinishedEventSequence: number | null = null;
              for (let rem = batchIdx; rem < batches.length; rem += 1) {
                for (const entry of batches[rem]!) {
                  if (
                    entry.eventSequence !== null &&
                    (minUnfinishedEventSequence === null ||
                      entry.eventSequence < minUnfinishedEventSequence)
                  ) {
                    minUnfinishedEventSequence = entry.eventSequence;
                  }
                }
              }
              return { hitBudget: true, minUnfinishedEventSequence, lastCompletedNullCursor };
            }
            const batch = batches[batchIdx]!;
            const batchIds = batch.map((entry) => entry.activityId);
            const payloadRows = yield* sql<{
              readonly activityId: string;
              readonly payloadJson: string;
            }>`
              SELECT
                activity_id AS "activityId",
                payload_json AS "payloadJson"
              FROM projection_thread_activities
              WHERE ${sql.in("activity_id", batchIds)}
            `;
            const updates: Array<{
              readonly activityId: string;
              readonly nextPayloadJson: string;
              readonly savedBytes: number;
            }> = [];
            for (const row of payloadRows) {
              const compacted = compactStoredToolActivityPayload(row.payloadJson, {
                activityId: row.activityId,
              });
              if (compacted !== null) {
                const savedBytes =
                  Buffer.byteLength(row.payloadJson, "utf8") - Buffer.byteLength(compacted, "utf8");
                if (savedBytes > 0) {
                  updates.push({
                    activityId: row.activityId,
                    nextPayloadJson: compacted,
                    savedBytes,
                  });
                }
              }
            }
            if (updates.length > 0) {
              yield* sql.withTransaction(
                Effect.forEach(
                  updates,
                  (entry) => sql`
                    UPDATE projection_thread_activities
                    SET payload_json = ${entry.nextPayloadJson}
                    WHERE activity_id = ${entry.activityId}
                  `,
                  { discard: true },
                ),
              );
              compactedProjectedActivities += updates.length;
              for (const entry of updates) {
                compactedActivityBytes += entry.savedBytes;
              }
            }
            const batchTail = batch[batch.length - 1];
            if (batchTail !== undefined && batchTail.eventSequence === null) {
              lastCompletedNullCursor = {
                sequence: batchTail.sequence,
                createdAt: batchTail.createdAt,
                activityId: batchTail.activityId,
              };
            }
            yield* Effect.yieldNow;
          }
          return {
            hitBudget: false,
            minUnfinishedEventSequence: null as number | null,
            lastCompletedNullCursor,
          };
        });

      for (const thread of threads) {
        if (threadsCompacted >= compactionThreadLimit) {
          break;
        }
        if (processedCount > 0 && (yield* isPastDeadline(deadlineMillis))) {
          return returnBudgetExhausted(thread.threadId);
        }
        processedCount += 1;

        if (thread.activeTurnId !== null || parseRunningSideTurnIds(thread.sideTurnJson).size > 0) {
          continue;
        }

        const maxSeqRows = yield* sql<{ readonly maxSeq: number | null }>`
          SELECT MAX(event_sequence) AS "maxSeq"
          FROM projection_thread_activities
          WHERE thread_id = ${thread.threadId}
            AND event_sequence <= ${minAppliedSequence}
        `;
        threadsCheckedSinceYield += 1;
        if (threadsCheckedSinceYield >= DELETE_BATCH_SIZE) {
          threadsCheckedSinceYield = 0;
          yield* Effect.yieldNow;
        }
        const maxSeq = maxSeqRows[0]?.maxSeq ?? null;
        if (
          thread.compactedCursor !== null &&
          (maxSeq === null || maxSeq <= thread.compactedCursor)
        ) {
          continue;
        }

        const runningTurnRows = yield* sql<{ readonly found: number }>`
          SELECT 1 AS "found"
          FROM projection_turns
          WHERE thread_id = ${thread.threadId}
            AND state = 'running'
            AND turn_id IS NOT NULL
          LIMIT 1
        `;
        if (runningTurnRows.length > 0) {
          continue;
        }

        if (thread.compactedCursor === null && maxSeq === null) {
          const anyRows = yield* sql<{ readonly found: number }>`
            SELECT 1 AS "found"
            FROM projection_thread_activities
            WHERE thread_id = ${thread.threadId}
            LIMIT 1
          `;
          if (anyRows.length === 0) {
            yield* sql`
              UPDATE storage_maintenance_thread_cursors
              SET compacted_through_event_sequence = 0
              WHERE thread_id = ${thread.threadId}
            `;
            compactedCursorThreadsAdvanced += 1;
            continue;
          }
        }

        threadsCompacted += 1;
        let persistedCursor = thread.compactedCursor;
        let threadAdvancedCursor = false;
        const persistCompactedCursor = (nextCursor: number) =>
          Effect.gen(function* () {
            if (persistedCursor === null || nextCursor > persistedCursor) {
              yield* sql`
                UPDATE storage_maintenance_thread_cursors
                SET compacted_through_event_sequence = ${nextCursor}
                WHERE thread_id = ${thread.threadId}
              `;
              persistedCursor = nextCursor;
              if (!threadAdvancedCursor) {
                threadAdvancedCursor = true;
                compactedCursorThreadsAdvanced += 1;
              }
            }
          });

        type ScanRow = {
          readonly activityId: string;
          readonly eventSequence: number | null;
          readonly sequence: number | null;
          readonly createdAt: string;
          readonly kind: string;
          readonly payloadBytes: number;
        };

        const collectPageCandidates = (rows: ReadonlyArray<ScanRow>) => {
          const candidates: Array<{
            readonly activityId: string;
            readonly payloadBytes: number;
            readonly eventSequence: number | null;
            readonly sequence: number | null;
            readonly createdAt: string;
          }> = [];
          for (const row of rows) {
            if (
              (row.kind === "tool.started" ||
                row.kind === "tool.updated" ||
                row.kind === "tool.completed") &&
              !row.activityId.startsWith(CHECKPOINT_FILES_ACTIVITY_ID_PREFIX) &&
              row.payloadBytes > COMPACT_ACTIVITY_PAYLOAD_MIN_BYTES
            ) {
              candidates.push({
                activityId: row.activityId,
                payloadBytes: row.payloadBytes,
                eventSequence: row.eventSequence,
                sequence: row.sequence,
                createdAt: row.createdAt,
              });
            }
          }
          return candidates;
        };

        if (persistedCursor === null) {
          let nullCursor: NullRowKeysetCursor | null = ignoreResumeCursor
            ? null
            : (compactionNullCursors.get(thread.threadId) ?? null);
          for (;;) {
            const nullRows = yield* readNullSequencedActivityPage<ScanRow>({
              threadId: thread.threadId,
              selectColumns: `activity_id AS "activityId", event_sequence AS "eventSequence", sequence, created_at AS "createdAt", kind, ${byteLenExpr} AS "payloadBytes"`,
              cursor: nullCursor,
              limit: ACTIVITY_SCAN_PAGE_SIZE,
            });
            const compactRes = yield* compactCandidateBatches(collectPageCandidates(nullRows));
            if (compactRes.hitBudget) {
              if (!ignoreResumeCursor && compactRes.lastCompletedNullCursor !== null) {
                compactionNullCursors.set(thread.threadId, compactRes.lastCompletedNullCursor);
                advancedResume = true;
              }
              return returnBudgetExhausted(thread.threadId);
            }
            yield* Effect.yieldNow;
            if (nullRows.length < ACTIVITY_SCAN_PAGE_SIZE) {
              break;
            }
            const tail = nullRows[nullRows.length - 1]!;
            nullCursor = {
              sequence: tail.sequence,
              createdAt: tail.createdAt,
              activityId: tail.activityId,
            };
            if (yield* isPastDeadline(deadlineMillis)) {
              if (!ignoreResumeCursor) {
                compactionNullCursors.set(thread.threadId, nullCursor);
                advancedResume = true;
              }
              return returnBudgetExhausted(thread.threadId);
            }
          }
          compactionNullCursors.delete(thread.threadId);
          // All legacy NULL-sequenced rows finished; mark the 0 baseline durably.
          yield* persistCompactedCursor(0);
        }

        const startCursor = persistedCursor ?? 0;
        if (maxSeq !== null && maxSeq > startCursor) {
          type SequencedScanRow = ScanRow;
          let cursor: {
            readonly eventSequence: number;
            readonly sequence: number | null;
            readonly createdAt: string;
            readonly activityId: string;
          } | null = null;
          let maxScannedSequence = startCursor;
          for (;;) {
            // Give SQLite a lower index bound outside the tie breaker so later
            // pages skip earlier events even when sequence can be NULL.
            const pageRows: ReadonlyArray<SequencedScanRow> =
              cursor === null
                ? yield* sql.unsafe<SequencedScanRow>(
                    `SELECT
                       activity_id AS "activityId",
                       event_sequence AS "eventSequence",
                       sequence,
                       created_at AS "createdAt",
                       kind,
                       ${byteLenExpr} AS "payloadBytes"
                     FROM projection_thread_activities
                     WHERE thread_id = ?
                       AND event_sequence > ?
                       AND event_sequence <= ?
                     ORDER BY event_sequence ASC, sequence ASC, created_at ASC, activity_id ASC
                     LIMIT ?`,
                    [thread.threadId, startCursor, minAppliedSequence, ACTIVITY_SCAN_PAGE_SIZE],
                  )
                : cursor.sequence === null
                  ? yield* sql.unsafe<SequencedScanRow>(
                      `SELECT
                         activity_id AS "activityId",
                         event_sequence AS "eventSequence",
                         sequence,
                         created_at AS "createdAt",
                         kind,
                         ${byteLenExpr} AS "payloadBytes"
                       FROM projection_thread_activities
                       WHERE thread_id = ?
                         AND event_sequence >= ?
                         AND event_sequence <= ?
                         AND (
                           event_sequence > ?
                           OR (
                             event_sequence = ?
                             AND (
                               (
                                 sequence IS NULL
                                 AND (
                                   created_at > ?
                                   OR (created_at = ? AND activity_id > ?)
                                 )
                               )
                               OR sequence IS NOT NULL
                             )
                           )
                         )
                       ORDER BY event_sequence ASC, sequence ASC, created_at ASC, activity_id ASC
                       LIMIT ?`,
                      [
                        thread.threadId,
                        cursor.eventSequence,
                        minAppliedSequence,
                        cursor.eventSequence,
                        cursor.eventSequence,
                        cursor.createdAt,
                        cursor.createdAt,
                        cursor.activityId,
                        ACTIVITY_SCAN_PAGE_SIZE,
                      ],
                    )
                  : yield* sql.unsafe<SequencedScanRow>(
                      `SELECT
                         activity_id AS "activityId",
                         event_sequence AS "eventSequence",
                         sequence,
                         created_at AS "createdAt",
                         kind,
                         ${byteLenExpr} AS "payloadBytes"
                       FROM projection_thread_activities
                       WHERE thread_id = ?
                         AND event_sequence >= ?
                         AND event_sequence <= ?
                         AND (
                           event_sequence > ?
                           OR (
                             event_sequence = ?
                             AND (
                               sequence > ?
                               OR (
                                 sequence = ?
                                 AND (
                                   created_at > ?
                                   OR (created_at = ? AND activity_id > ?)
                                 )
                               )
                             )
                           )
                         )
                       ORDER BY event_sequence ASC, sequence ASC, created_at ASC, activity_id ASC
                       LIMIT ?`,
                      [
                        thread.threadId,
                        cursor.eventSequence,
                        minAppliedSequence,
                        cursor.eventSequence,
                        cursor.eventSequence,
                        cursor.sequence,
                        cursor.sequence,
                        cursor.createdAt,
                        cursor.createdAt,
                        cursor.activityId,
                        ACTIVITY_SCAN_PAGE_SIZE,
                      ],
                    );
            if (pageRows.length === 0) {
              break;
            }
            for (const row of pageRows) {
              if (row.eventSequence !== null && row.eventSequence > maxScannedSequence) {
                maxScannedSequence = row.eventSequence;
              }
            }
            const compactRes = yield* compactCandidateBatches(collectPageCandidates(pageRows));
            if (compactRes.hitBudget) {
              if (compactRes.minUnfinishedEventSequence !== null) {
                const safeCursor = Math.max(startCursor, compactRes.minUnfinishedEventSequence - 1);
                yield* persistCompactedCursor(safeCursor);
              }
              return returnBudgetExhausted(thread.threadId);
            }
            yield* Effect.yieldNow;
            const tail = pageRows[pageRows.length - 1];
            if (
              pageRows.length < ACTIVITY_SCAN_PAGE_SIZE ||
              tail === undefined ||
              tail.eventSequence === null
            ) {
              break;
            }
            if (yield* isPastDeadline(deadlineMillis)) {
              // Stay strictly below `tail.eventSequence` in case additional rows
              // on the next page share that event_sequence.
              yield* persistCompactedCursor(Math.max(startCursor, tail.eventSequence - 1));
              return returnBudgetExhausted(thread.threadId);
            }
            cursor = {
              eventSequence: tail.eventSequence,
              sequence: tail.sequence,
              createdAt: tail.createdAt,
              activityId: tail.activityId,
            };
          }
          yield* persistCompactedCursor(Math.max(startCursor, maxScannedSequence));
        } else {
          yield* persistCompactedCursor(startCursor);
        }
      }

      if (compactionResumeThreadId !== null) {
        advancedResume = true;
      }
      compactionResumeThreadId = null;

      return {
        compactedProjectedActivities,
        compactedActivityBytes,
        compactedCursorThreadsAdvanced,
        hitBudget: false,
        advancedResume,
      };
    });

  const readAutoVacuumMode = sql<{ readonly mode: number }>`
    SELECT auto_vacuum AS "mode" FROM pragma_auto_vacuum
  `.pipe(
    Effect.map((rows) => rows[0]?.mode ?? null),
    Effect.orElseSucceed(() => null),
  );

  const readFreePages = sql<{ readonly pages: number }>`
    SELECT freelist_count AS "pages" FROM pragma_freelist_count
  `.pipe(
    Effect.map((rows) => rows[0]?.pages ?? 0),
    Effect.orElseSucceed(() => 0),
  );

  /**
   * Returns freed pages to the OS in bounded yielded steps when the database
   * uses `auto_vacuum = INCREMENTAL` (mode 2). Mode-0 databases skip this
   * silently so live maintenance never stalls on a full VACUUM.
   *
   * When a `SqliteWalCheckpointer` is present, suspends `mmap_size` across the
   * incremental vacuum and trailing PASSIVE checkpoint so Windows `winTruncate`
   * can physically shrink the database file without hitting
   * `ERROR_USER_MAPPED_FILE`.
   */
  const reclaimFreePages = (autoVacuumMode: number | null, deadlineMillis: number) =>
    Effect.gen(function* () {
      if (autoVacuumMode !== 2) {
        return {
          reclaimedPages: 0,
          checkpointed: false,
          hitBudget: false,
          embeddedCheckpointDurationMillis: 0,
        };
      }
      const initialFreePages = yield* readFreePages;
      if (initialFreePages <= 0) {
        return {
          reclaimedPages: 0,
          checkpointed: false,
          hitBudget: false,
          embeddedCheckpointDurationMillis: 0,
        };
      }

      let hitBudget = false;
      const runVacuumBatches = Effect.gen(function* () {
        let reclaimed = 0;
        for (let batch = 0; batch < INCREMENTAL_VACUUM_MAX_BATCHES; batch += 1) {
          const before = yield* readFreePages;
          if (before <= 0) {
            break;
          }
          yield* sql.unsafe(`PRAGMA incremental_vacuum(${INCREMENTAL_VACUUM_PAGES_PER_BATCH});`);
          const after = yield* readFreePages;
          const delta = Math.max(0, before - after);
          reclaimed += delta;
          yield* Effect.yieldNow;
          if (delta === 0) {
            break;
          }
          if (
            batch + 1 < INCREMENTAL_VACUUM_MAX_BATCHES &&
            (yield* isPastDeadline(deadlineMillis))
          ) {
            hitBudget = true;
            break;
          }
        }
        return reclaimed;
      });

      if (Option.isSome(walCheckpointer)) {
        let checkpointed = false;
        let embeddedCheckpointDurationMillis = 0;
        const reclaimedPages = yield* walCheckpointer.value.withMmapSuspended(runVacuumBatches, {
          onCheckpoint: (result, durationMillis) => {
            checkpointed = result !== null && !isIncompleteWalCheckpoint(result);
            embeddedCheckpointDurationMillis += Math.max(0, durationMillis);
          },
        });
        return { reclaimedPages, checkpointed, hitBudget, embeddedCheckpointDurationMillis };
      }
      const reclaimedPages = yield* runVacuumBatches;
      return {
        reclaimedPages,
        checkpointed: false,
        hitBudget,
        embeddedCheckpointDurationMillis: 0,
      };
    });

  const STAGE_ORDER = [
    "expiredReceipts",
    "deletedThreads",
    "activityEventsBeyondCap",
    "supersededActivities",
    "payloadCompaction",
    "incrementalVacuum",
  ] as const;

  const run: StorageMaintenanceShape["run"] = (options?: StorageMaintenanceRunOptions) =>
    Effect.gen(function* () {
      const startedAtMillis = yield* Clock.currentTimeMillis;
      const historicalThreadLimit = options?.historicalThreadLimit ?? DELETE_BATCH_SIZE;
      const compactionThreadLimit = options?.compactionThreadLimit ?? DELETE_BATCH_SIZE;
      const skipIncrementalVacuum = options?.skipIncrementalVacuum === true;
      const maxDurationMillis = options?.maxDurationMillis ?? DEFAULT_MAX_RUN_DURATION_MILLIS;
      const isBounded = Number.isFinite(maxDurationMillis);
      const runDeadlineMillis = isBounded
        ? startedAtMillis + Math.max(0, maxDurationMillis)
        : Number.POSITIVE_INFINITY;
      const ignoreResumeCursor = !isBounded;
      if (ignoreResumeCursor) {
        clearAllResumeState();
      }

      // Event pruning is gated on the slowest projector: everything at or
      // below this sequence is fully materialized everywhere.
      const minAppliedSequence = yield* projectionStateRepository.minLastAppliedSequence();
      const autoVacuumMode = skipIncrementalVacuum ? null : yield* readAutoVacuumMode;

      let deletedReceipts = 0;
      let deletedThreadEvents = 0;
      let deletedActivityEvents = 0;
      let deletedDiffBlobs = 0;
      let deletedProjectedActivities = 0;
      let deletedProjectedMessages = 0;
      let deletedProjectedThreadRows = 0;
      let deletedProjectedMedia = 0;
      let compactedProjectedActivities = 0;
      let compactedActivityBytes = 0;
      let historicalThreadsChecked = 0;
      let prunedCursorThreadsAdvanced = 0;
      let compactedCursorThreadsAdvanced = 0;
      let reclaimedPages = 0;
      let vacuumCheckpointed = false;
      let advancedResumeCursor = false;
      let budgetExhausted = false;

      const stageDurations: {
        expiredReceipts: number;
        deletedThreads: number;
        activityEventsBeyondCap: number;
        supersededActivities: number;
        payloadCompaction: number;
        incrementalVacuum: number;
        walCheckpoint: number;
      } = {
        expiredReceipts: 0,
        deletedThreads: 0,
        activityEventsBeyondCap: 0,
        supersededActivities: 0,
        payloadCompaction: 0,
        incrementalVacuum: 0,
        walCheckpoint: 0,
      };

      const startStageIndex = isBounded ? nextStartStageIndex : 0;
      let firstSkippedStageIndex: number | null = null;
      let firstExhaustedStageIndex: number | null = null;

      for (let offset = 0; offset < STAGE_ORDER.length; offset += 1) {
        const stageIdx = (startStageIndex + offset) % STAGE_ORDER.length;
        const stageName = STAGE_ORDER[stageIdx]!;
        const remainingStages = STAGE_ORDER.length - offset;

        const stageStart = yield* Clock.currentTimeMillis;
        let stageDeadlineMillis = Number.POSITIVE_INFINITY;
        if (isBounded) {
          const remainingRunMs = Math.max(0, runDeadlineMillis - stageStart);
          if (remainingRunMs <= 0) {
            budgetExhausted = true;
            firstSkippedStageIndex ??= stageIdx;
            continue;
          }
          const stageBudgetMs = Math.max(1, Math.floor(remainingRunMs / remainingStages));
          stageDeadlineMillis = Math.min(runDeadlineMillis, stageStart + stageBudgetMs);
        }

        let stageHitBudget = false;
        let embeddedCheckpointMs = 0;

        switch (stageName) {
          case "expiredReceipts": {
            const res = yield* pruneExpiredReceipts(stageDeadlineMillis);
            deletedReceipts = res.deletedReceipts;
            stageHitBudget = res.hitBudget;
            break;
          }
          case "deletedThreads": {
            if (minAppliedSequence !== null) {
              const res = yield* pruneDeletedThreadEvents(
                minAppliedSequence,
                stageDeadlineMillis,
                ignoreResumeCursor,
              );
              deletedThreadEvents = res.deletedEvents;
              deletedDiffBlobs = res.deletedDiffBlobs;
              deletedProjectedActivities += res.deletedProjectedActivities;
              deletedProjectedMessages = res.deletedProjectedMessages;
              deletedProjectedThreadRows = res.deletedProjectedThreadRows;
              deletedProjectedMedia += res.deletedProjectedMedia;
              stageHitBudget = res.hitBudget;
              advancedResumeCursor ||= res.advancedResume;
            }
            break;
          }
          case "activityEventsBeyondCap": {
            if (minAppliedSequence !== null) {
              const res = yield* pruneActivityEventsBeyondCap(
                minAppliedSequence,
                stageDeadlineMillis,
              );
              deletedActivityEvents = res.deletedEvents;
              stageHitBudget = res.hitBudget;
            }
            break;
          }
          case "supersededActivities": {
            if (minAppliedSequence !== null) {
              const res = yield* pruneSupersededProjectedActivities(
                minAppliedSequence,
                historicalThreadLimit,
                stageDeadlineMillis,
                ignoreResumeCursor,
              );
              historicalThreadsChecked = res.historicalThreadsChecked;
              deletedProjectedActivities += res.deletedProjectedActivities;
              deletedProjectedMedia += res.deletedProjectedMedia;
              prunedCursorThreadsAdvanced = res.prunedCursorThreadsAdvanced;
              stageHitBudget = res.hitBudget;
              advancedResumeCursor ||= res.advancedResume;
            }
            break;
          }
          case "payloadCompaction": {
            if (minAppliedSequence !== null) {
              const res = yield* compactOversizedProjectedActivities(
                minAppliedSequence,
                compactionThreadLimit,
                stageDeadlineMillis,
                ignoreResumeCursor,
              );
              compactedProjectedActivities = res.compactedProjectedActivities;
              compactedActivityBytes = res.compactedActivityBytes;
              compactedCursorThreadsAdvanced = res.compactedCursorThreadsAdvanced;
              stageHitBudget = res.hitBudget;
              advancedResumeCursor ||= res.advancedResume;
            }
            break;
          }
          case "incrementalVacuum": {
            if (!skipIncrementalVacuum) {
              const res = yield* reclaimFreePages(autoVacuumMode, stageDeadlineMillis);
              reclaimedPages = res.reclaimedPages;
              vacuumCheckpointed = res.checkpointed;
              stageHitBudget = res.hitBudget;
              embeddedCheckpointMs = res.embeddedCheckpointDurationMillis;
            }
            break;
          }
        }

        const stageEnd = yield* Clock.currentTimeMillis;
        const rawStageDuration = Math.max(0, stageEnd - stageStart);
        if (stageName === "incrementalVacuum" && embeddedCheckpointMs > 0) {
          stageDurations.incrementalVacuum += Math.max(0, rawStageDuration - embeddedCheckpointMs);
          stageDurations.walCheckpoint += embeddedCheckpointMs;
        } else {
          stageDurations[stageName] += rawStageDuration;
        }

        if (stageHitBudget) {
          budgetExhausted = true;
          firstExhaustedStageIndex ??= stageIdx;
        }
      }

      if (isBounded) {
        if (firstSkippedStageIndex !== null) {
          nextStartStageIndex = firstSkippedStageIndex;
        } else if (firstExhaustedStageIndex !== null) {
          nextStartStageIndex =
            firstExhaustedStageIndex === startStageIndex
              ? (startStageIndex + 1) % STAGE_ORDER.length
              : firstExhaustedStageIndex;
        } else {
          nextStartStageIndex = 0;
        }
      }

      const anythingChanged =
        deletedReceipts +
          deletedThreadEvents +
          deletedActivityEvents +
          deletedDiffBlobs +
          deletedProjectedActivities +
          deletedProjectedMessages +
          deletedProjectedThreadRows +
          deletedProjectedMedia +
          compactedProjectedActivities +
          reclaimedPages >
        0;

      // Non-blocking PASSIVE checkpoint drains WAL frames generated by pruning
      // without waiting on concurrent readers (off-thread when the worker is active).
      if (anythingChanged && !vacuumCheckpointed) {
        const checkpointStart = yield* Clock.currentTimeMillis;
        if (Option.isSome(walCheckpointer)) {
          yield* walCheckpointer.value.checkpointNow.pipe(Effect.ignore);
        } else {
          yield* sql.unsafe("PRAGMA wal_checkpoint(PASSIVE);").pipe(Effect.ignore);
        }
        const checkpointEnd = yield* Clock.currentTimeMillis;
        stageDurations.walCheckpoint += Math.max(0, checkpointEnd - checkpointStart);
      }

      // Missing pragma table functions must not fail a maintenance pass.
      const pageStats = yield* readDatabasePageStats.pipe(
        Effect.provideService(SqlClient.SqlClient, sql),
        Effect.orElseSucceed(() => ({
          autoVacuumMode,
          freePages: 0,
          totalPages: 0,
          databaseBytes: 0,
          reusableBytes: 0,
          strandedBytes: 0,
        })),
      );
      const durationMillis = Math.max(0, (yield* Clock.currentTimeMillis) - startedAtMillis);
      const madeProgress =
        anythingChanged ||
        prunedCursorThreadsAdvanced > 0 ||
        compactedCursorThreadsAdvanced > 0 ||
        historicalThreadsChecked > 0 ||
        advancedResumeCursor;
      const stageDurationMillis: StorageMaintenanceStageDurations = { ...stageDurations };
      const report: StorageMaintenanceReport = {
        deletedReceipts,
        deletedThreadEvents,
        deletedActivityEvents,
        deletedDiffBlobs,
        deletedProjectedActivities,
        deletedProjectedMessages,
        deletedProjectedThreadRows,
        deletedProjectedMedia,
        compactedProjectedActivities,
        compactedActivityBytes,
        reclaimedPages,
        freePages: pageStats.freePages,
        totalPages: pageStats.totalPages,
        databaseBytes: pageStats.databaseBytes,
        reusableBytes: pageStats.reusableBytes,
        autoVacuumMode: pageStats.autoVacuumMode,
        strandedBytes: pageStats.strandedBytes,
        historicalThreadsChecked,
        prunedCursorThreadsAdvanced,
        compactedCursorThreadsAdvanced,
        budgetExhausted,
        madeProgress,
        stageDurationMillis,
        durationMillis,
      };

      if (
        !loggedCompactDbHint &&
        !skipIncrementalVacuum &&
        pageStats.strandedBytes >= COMPACT_DB_HINT_MIN_FREELIST_BYTES
      ) {
        loggedCompactDbHint = true;
        yield* Effect.logInfo(
          `SQLite can reuse ${(pageStats.strandedBytes / 1024 ** 2).toFixed(1)} MiB internally (auto_vacuum=NONE). Run \`threadlines compact-db --check\` for offline compaction instructions.`,
        ).pipe(
          Effect.annotateLogs({
            databaseBytes: pageStats.databaseBytes,
            strandedBytes: pageStats.strandedBytes,
            freePages: pageStats.freePages,
          }),
        );
      }

      if (
        anythingChanged ||
        budgetExhausted ||
        durationMillis >= SLOW_MAINTENANCE_LOG_THRESHOLD_MILLIS
      ) {
        const message = anythingChanged
          ? budgetExhausted
            ? "storage maintenance pruned rows (budget reached; will continue)"
            : "storage maintenance pruned rows"
          : budgetExhausted
            ? "storage maintenance paused at slice budget (will continue)"
            : "storage maintenance slow scan found nothing to prune";
        yield* Effect.logInfo(message).pipe(Effect.annotateLogs({ ...report }));
      } else {
        yield* Effect.logDebug("storage maintenance found nothing to prune").pipe(
          Effect.annotateLogs({ ...report }),
        );
      }
      return report;
    }).pipe(
      Effect.catchTag("SqlError", (sqlError) =>
        Effect.fail(toPersistenceSqlError("StorageMaintenance.runOnce:query")(sqlError)),
      ),
    );

  const runOnce: StorageMaintenanceShape["runOnce"] = run();

  return { runOnce, run } satisfies StorageMaintenanceShape;
});

export const StorageMaintenanceLive = Layer.effect(StorageMaintenance, makeStorageMaintenance).pipe(
  Layer.provide(ProjectionStateRepositoryLive),
);

const logMaintenanceFailure = (error: PersistenceSqlError) =>
  Effect.logWarning("storage maintenance run failed", { error });

/**
 * Periodic driver: one pass shortly after boot (delayed so it never
 * competes with startup), then every `RUN_INTERVAL` (or `CONTINUATION_DELAY`
 * when a live pass stopped at its slice budget while making progress).
 * Failures are logged and the schedule keeps going. Disable with
 * `THREADLINES_STORAGE_MAINTENANCE=0`.
 */
export const StorageMaintenanceDaemonLive = Layer.effectDiscard(
  Effect.gen(function* () {
    if (!storageMaintenanceEnabled()) {
      yield* Effect.logInfo("storage maintenance disabled via THREADLINES_STORAGE_MAINTENANCE=0");
      return;
    }
    const storageMaintenance = yield* StorageMaintenance;
    const scheduledPass = storageMaintenance.runOnce.pipe(
      Effect.map((report) =>
        report.budgetExhausted && report.madeProgress ? CONTINUATION_DELAY : RUN_INTERVAL,
      ),
      Effect.catchTag("PersistenceSqlError", (error) =>
        logMaintenanceFailure(error).pipe(Effect.as(RUN_INTERVAL)),
      ),
      Effect.flatMap((nextDelay) => Effect.sleep(nextDelay)),
    );

    yield* Effect.forkScoped(
      Effect.sleep(INITIAL_DELAY).pipe(Effect.andThen(Effect.forever(scheduledPass))),
    );
  }),
).pipe(Layer.provide(StorageMaintenanceLive));
