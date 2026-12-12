import { MAX_THREAD_ACTIVITIES } from "@threadlines/shared/threadLimits";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";

import { toPersistenceSqlError, type PersistenceSqlError } from "../Errors.ts";
import { ProjectionStateRepository } from "../Services/ProjectionState.ts";
import { ProjectionStateRepositoryLive } from "./ProjectionState.ts";
import {
  StorageMaintenance,
  type StorageMaintenanceReport,
  type StorageMaintenanceShape,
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
/** Pages reclaimed per yielded `PRAGMA incremental_vacuum` call (~1 MiB). */
const INCREMENTAL_VACUUM_PAGES_PER_BATCH = 256;
/** Cap on incremental vacuum batches per maintenance run (~64 MiB). */
const INCREMENTAL_VACUUM_MAX_BATCHES = 64;

const INITIAL_DELAY = Duration.minutes(2);
const RUN_INTERVAL = Duration.hours(6);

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

const makeStorageMaintenance = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const projectionStateRepository = yield* ProjectionStateRepository;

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
  ) =>
    Effect.gen(function* () {
      let total = 0;
      for (;;) {
        const deleted = yield* deleteBatch(makeStatement(batchSize));
        total += deleted;
        yield* Effect.yieldNow;
        if (deleted < batchSize) {
          return total;
        }
      }
    });

  /**
   * Deletes explicit projected activity IDs (and any matching activity media
   * rows) in bounded `DELETE_BATCH_SIZE` transactions, yielding after each.
   */
  const deleteActivityIdsBatched = (
    ids: ReadonlyArray<{ readonly activityId: string; readonly deleteMedia: boolean }>,
  ) =>
    Effect.gen(function* () {
      let deletedActivities = 0;
      let deletedMedia = 0;
      for (let offset = 0; offset < ids.length; offset += DELETE_BATCH_SIZE) {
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
      return { deletedActivities, deletedMedia };
    });

  const pruneExpiredReceipts = Effect.gen(function* () {
    const nowMillis = yield* Clock.currentTimeMillis;
    const cutoffIso = DateTime.formatIso(
      DateTime.makeUnsafe(nowMillis - Duration.toMillis(RECEIPT_TTL)),
    );
    return yield* deleteAllBatches(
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
    );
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
    `;

  /**
   * Removes a deleted thread's events below its `thread.deleted` event, plus
   * its checkpoint diff blobs and projected activity/media rows, in bounded
   * batches so deleting a large thread never stalls the event loop. The
   * deletion event itself is kept as a tombstone so consumers replaying the
   * tail of the log still observe the removal.
   */
  const pruneDeletedThreadEvents = (minAppliedSequence: number) =>
    Effect.gen(function* () {
      const deletedThreads = yield* readDeletedThreads(minAppliedSequence);
      let deletedEvents = 0;
      let deletedDiffBlobs = 0;
      let deletedProjectedActivities = 0;
      let deletedProjectedMedia = 0;

      for (const thread of deletedThreads) {
        deletedEvents += yield* deleteAllBatches(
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
        );
        deletedDiffBlobs += yield* deleteAllBatches(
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
        );
        deletedProjectedMedia += yield* deleteAllBatches(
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
        );
        deletedProjectedActivities += yield* deleteAllBatches(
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
        );
        yield* sql`
          DELETE FROM storage_maintenance_thread_cursors
          WHERE thread_id = ${thread.threadId}
        `;
      }

      return {
        deletedEvents,
        deletedDiffBlobs,
        deletedProjectedActivities,
        deletedProjectedMedia,
      };
    });

  /**
   * Trims `thread.activity-appended` events to the newest
   * `MAX_THREAD_ACTIVITIES` per thread. Older turn steps remain in
   * `projection_thread_activities` for `getTurnActivities`.
   */
  const pruneActivityEventsBeyondCap = (minAppliedSequence: number) =>
    Effect.gen(function* () {
      const overCapThreads = yield* sql<{ readonly threadId: string }>`
        SELECT stream_id AS "threadId"
        FROM orchestration_events INDEXED BY idx_orch_events_thread_maintenance
        WHERE aggregate_kind = 'thread'
          AND event_type = 'thread.activity-appended'
        GROUP BY stream_id
        HAVING COUNT(*) > ${MAX_THREAD_ACTIVITIES}
      `;

      let deletedEvents = 0;
      for (const thread of overCapThreads) {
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

        deletedEvents += yield* deleteAllBatches(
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
        );
      }
      return deletedEvents;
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
  const pruneSupersededProjectedActivities = (minAppliedSequence: number) =>
    Effect.gen(function* () {
      const threads = yield* sql<{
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
      `;

      let deletedProjectedActivities = 0;
      let deletedProjectedMedia = 0;
      let threadsCheckedSinceYield = 0;
      const now = yield* Clock.currentTimeMillis;
      const nowIso = DateTime.formatIso(DateTime.makeUnsafe(now));
      let historicalThreadsChecked = 0;

      for (const thread of threads) {
        // Revisit an idle thread once, even if the normal pass already saw
        // its last event. The existing cursor timestamp records this pass.
        const idleAt = Date.parse(thread.updatedAt) + Duration.toMillis(Duration.days(14));
        const historical =
          now >= idleAt &&
          thread.activeTurnId === null &&
          parseRunningSideTurnIds(thread.sideTurnJson).size === 0 &&
          (thread.lastCheckedAt === null || Date.parse(thread.lastCheckedAt) < idleAt);
        if (historical && historicalThreadsChecked >= DELETE_BATCH_SIZE) continue;
        const hasCursor = !historical && thread.cursorSequence !== null;
        const cursor = hasCursor ? thread.cursorSequence! : 0;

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

        const candidateTurnIds = new Set<string | null>();
        let hasRateLimitActivity = false;
        let minSkippedEventSequence: number | null = null;
        let skippedLegacyNullRow = false;
        let maxScannedEventSequence = cursor;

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
          }
          if (
            row.kind === "tool.updated" ||
            row.kind === "tool.completed" ||
            row.kind === "context-window.updated"
          ) {
            candidateTurnIds.add(row.turnId);
          }
        };

        // First run for this thread also covers pre-migration-050 rows whose
        // `event_sequence` is NULL.
        if (!hasCursor) {
          let nullOffset = 0;
          for (;;) {
            const nullRows = yield* sql<{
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
                AND event_sequence IS NULL
              ORDER BY sequence ASC, created_at ASC, activity_id ASC
              LIMIT ${ACTIVITY_SCAN_PAGE_SIZE} OFFSET ${nullOffset}
            `;
            for (const row of nullRows) {
              recordScannedRow(row);
            }
            yield* Effect.yieldNow;
            if (nullRows.length < ACTIVITY_SCAN_PAGE_SIZE) {
              break;
            }
            nullOffset += nullRows.length;
          }
        }

        if (maxSeq !== null && maxSeq > cursor) {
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
          }
        }

        const toDelete: Array<{ readonly activityId: string; readonly deleteMedia: boolean }> = [];

        for (const turnId of candidateTurnIds) {
          type ScopeRow = {
            readonly activityId: string;
            readonly kind: string;
            readonly participantId: string | null;
            readonly sideTurnId: string | null;
            readonly eventSequence: number | null;
          };
          const scopeRows: ScopeRow[] = [];
          let scopeOffset = 0;
          for (;;) {
            const page =
              turnId === null
                ? yield* sql<ScopeRow>`
                    SELECT
                      activity_id AS "activityId",
                      kind,
                      participant_id AS "participantId",
                      side_turn_id AS "sideTurnId",
                      event_sequence AS "eventSequence"
                    FROM projection_thread_activities
                    WHERE thread_id = ${thread.threadId}
                      AND turn_id IS NULL
                      AND COALESCE(event_sequence, 0) <= ${minAppliedSequence}
                      AND kind IN (
                        'tool.started',
                        'tool.updated',
                        'tool.completed',
                        'context-window.updated'
                      )
                    ORDER BY event_sequence ASC, sequence ASC, created_at ASC, activity_id ASC
                    LIMIT ${ACTIVITY_SCAN_PAGE_SIZE} OFFSET ${scopeOffset}
                  `
                : yield* sql<ScopeRow>`
                    SELECT
                      activity_id AS "activityId",
                      kind,
                      participant_id AS "participantId",
                      side_turn_id AS "sideTurnId",
                      event_sequence AS "eventSequence"
                    FROM projection_thread_activities
                    WHERE thread_id = ${thread.threadId}
                      AND turn_id = ${turnId}
                      AND COALESCE(event_sequence, 0) <= ${minAppliedSequence}
                      AND kind IN (
                        'tool.started',
                        'tool.updated',
                        'tool.completed',
                        'context-window.updated'
                      )
                    ORDER BY event_sequence ASC, sequence ASC, created_at ASC, activity_id ASC
                    LIMIT ${ACTIVITY_SCAN_PAGE_SIZE} OFFSET ${scopeOffset}
                  `;
            scopeRows.push(...page);
            yield* Effect.yieldNow;
            if (page.length < ACTIVITY_SCAN_PAGE_SIZE) {
              break;
            }
            scopeOffset += page.length;
          }

          // Partition by sideTurnId so room side answers stay isolated and
          // running side turns are never touched.
          const rowsBySideTurn = new Map<string, Array<ScopeRow>>();
          for (const row of scopeRows) {
            if (
              turnId === null &&
              row.sideTurnId !== null &&
              runningSideTurnIds.has(row.sideTurnId)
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

          for (const bucket of rowsBySideTurn.values()) {
            // 1. Deduplicate resolvable `context-window.updated` per participant.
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
            for (const cwIds of contextWindowByParticipant.values()) {
              if (cwIds.length <= 1) continue;
              const resolvableIds: string[] = [];
              for (let offset = 0; offset < cwIds.length; offset += DELETE_BATCH_SIZE) {
                const chunkIds = cwIds.slice(offset, offset + DELETE_BATCH_SIZE);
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
                  if (payloadJson !== undefined && isResolvableContextWindowPayload(payloadJson)) {
                    resolvableIds.push(activityId);
                  }
                }
                yield* Effect.yieldNow;
              }
              // Keep the newest resolvable reading and every malformed reading.
              for (let index = 0; index < resolvableIds.length - 1; index += 1) {
                toDelete.push({ activityId: resolvableIds[index]!, deleteMedia: false });
              }
            }

            // 2. Remove updates whose data survives in the final tool result.
            const hasAnyToolUpdate = bucket.some((row) => row.kind === "tool.updated");
            const hasAnyToolCompleted = bucket.some((row) => row.kind === "tool.completed");
            if (!hasAnyToolUpdate || !hasAnyToolCompleted) {
              continue;
            }

            const toolGroups = new Map<
              string,
              {
                hasStarted: boolean;
                updates: Array<{ readonly activityId: string; readonly orderIndex: number }>;
                lastCompleted: { readonly activityId: string; readonly orderIndex: number } | null;
              }
            >();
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
                toolEntries.push({ activityId: row.activityId, kind: row.kind, orderIndex: index });
              }
            }
            for (let offset = 0; offset < toolEntries.length; offset += DELETE_BATCH_SIZE) {
              const chunk = toolEntries.slice(offset, offset + DELETE_BATCH_SIZE);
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
                let group = toolGroups.get(toolCallId);
                if (!group) {
                  group = { hasStarted: false, updates: [], lastCompleted: null };
                  toolGroups.set(toolCallId, group);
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
              yield* Effect.yieldNow;
            }

            const eligibleGroups: Array<{
              readonly completedId: string;
              readonly candidateIds: ReadonlyArray<string>;
            }> = [];
            const neededPayloadIds: string[] = [];
            for (const group of toolGroups.values()) {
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

            if (eligibleGroups.length > 0) {
              const payloadById = new Map<
                string,
                { payloadJson: string; tone: string; summary: string }
              >();
              for (let offset = 0; offset < neededPayloadIds.length; offset += DELETE_BATCH_SIZE) {
                const chunkIds = neededPayloadIds.slice(offset, offset + DELETE_BATCH_SIZE);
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
                  payloadById.set(row.activityId, row);
                }
                yield* Effect.yieldNow;
              }

              const matchedPairs: Array<{
                readonly candidateId: string;
                readonly completedId: string;
              }> = [];
              for (const group of eligibleGroups) {
                const completedJson = payloadById.get(group.completedId);
                if (completedJson === undefined) {
                  continue;
                }
                for (const candidateId of group.candidateIds) {
                  const candidateJson = payloadById.get(candidateId);
                  if (
                    candidateJson !== undefined &&
                    isSupersededToolUpdatePayload(
                      candidateJson.payloadJson,
                      completedJson.payloadJson,
                      historical &&
                        candidateJson.summary === completedJson.summary &&
                        candidateJson.tone === completedJson.tone,
                    )
                  ) {
                    matchedPairs.push({ candidateId, completedId: group.completedId });
                  }
                }
              }

              if (matchedPairs.length > 0) {
                const candidateMediaById = new Map<string, Array<string>>();
                const completedIdsNeedingMedia = new Set<string>();
                for (let offset = 0; offset < matchedPairs.length; offset += DELETE_BATCH_SIZE) {
                  const chunk = matchedPairs.slice(offset, offset + DELETE_BATCH_SIZE);
                  const chunkMedia = yield* readActivityMediaKeysBatch(
                    chunk.map((entry) => entry.candidateId),
                  );
                  for (const entry of chunk) {
                    const keys = chunkMedia.get(entry.candidateId);
                    if (keys && keys.length > 0) {
                      candidateMediaById.set(entry.candidateId, keys);
                      completedIdsNeedingMedia.add(entry.completedId);
                    }
                  }
                  yield* Effect.yieldNow;
                }

                const completedMediaById = new Map<string, ReadonlySet<string>>();
                if (completedIdsNeedingMedia.size > 0) {
                  const completedIdList = [...completedIdsNeedingMedia];
                  for (
                    let offset = 0;
                    offset < completedIdList.length;
                    offset += DELETE_BATCH_SIZE
                  ) {
                    const chunkIds = completedIdList.slice(offset, offset + DELETE_BATCH_SIZE);
                    const chunkMedia = yield* readActivityMediaKeysBatch(chunkIds);
                    for (const completedId of chunkIds) {
                      completedMediaById.set(
                        completedId,
                        new Set(chunkMedia.get(completedId) ?? []),
                      );
                    }
                    yield* Effect.yieldNow;
                  }
                }

                for (const entry of matchedPairs) {
                  const candidateMediaKeys = candidateMediaById.get(entry.candidateId);
                  if (candidateMediaKeys && candidateMediaKeys.length > 0) {
                    const completedMediaKeys = completedMediaById.get(entry.completedId);
                    const allCovered =
                      completedMediaKeys !== undefined &&
                      candidateMediaKeys.every((key) => completedMediaKeys.has(key));
                    if (!allCovered) {
                      continue;
                    }
                    toDelete.push({ activityId: entry.candidateId, deleteMedia: true });
                  } else {
                    toDelete.push({ activityId: entry.candidateId, deleteMedia: false });
                  }
                }
              }
            }
          }
        }

        if (hasRateLimitActivity) {
          // Paginate in yielded chunks via `idx_projection_thread_activities_event_order`
          // so even a thread with thousands of rate-limit updates never stalls.
          const rateLimitRows: Array<{
            readonly activityId: string;
            readonly isRunning: boolean;
          }> = [];
          let rlOffset = 0;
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
              WHERE thread_id = ${thread.threadId}
                AND COALESCE(event_sequence, 0) <= ${minAppliedSequence}
              ORDER BY event_sequence DESC, sequence DESC, created_at DESC, activity_id DESC
              LIMIT ${ACTIVITY_SCAN_PAGE_SIZE} OFFSET ${rlOffset}
            `;
            for (const row of rlPage) {
              if (row.kind === "account.rate-limits.updated") {
                const isRunning =
                  (row.turnId !== null && runningTurnIds.has(row.turnId)) ||
                  (row.turnId === null &&
                    row.sideTurnId !== null &&
                    runningSideTurnIds.has(row.sideTurnId));
                rateLimitRows.push({ activityId: row.activityId, isRunning });
              }
            }
            yield* Effect.yieldNow;
            if (rlPage.length < ACTIVITY_SCAN_PAGE_SIZE) {
              break;
            }
            rlOffset += rlPage.length;
          }
          // Keep the newest reading overall plus every reading belonging to an
          // active foreground or side turn until that turn settles.
          for (let index = 1; index < rateLimitRows.length; index += 1) {
            const entry = rateLimitRows[index]!;
            if (!entry.isRunning) {
              toDelete.push({ activityId: entry.activityId, deleteMedia: false });
            }
          }
        }

        if (toDelete.length > 0) {
          const deleted = yield* deleteActivityIdsBatched(toDelete);
          deletedProjectedActivities += deleted.deletedActivities;
          deletedProjectedMedia += deleted.deletedMedia;
        }

        // If a legacy `event_sequence IS NULL` row was skipped because its turn
        // is still running, keep the thread without a cursor so the next pass
        // after settlement still visits NULL-sequenced rows.
        if (!skippedLegacyNullRow) {
          const nextCursor =
            minSkippedEventSequence !== null
              ? Math.max(cursor, minSkippedEventSequence - 1)
              : maxScannedEventSequence;
          if (!hasCursor || nextCursor > cursor) {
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
          }
        }
      }

      return { deletedProjectedActivities, deletedProjectedMedia, historicalThreadsChecked };
    });

  const readPageStats = Effect.gen(function* () {
    const freeRows = yield* sql<{ readonly pages: number }>`
      SELECT freelist_count AS "pages" FROM pragma_freelist_count
    `;
    const totalRows = yield* sql<{ readonly pages: number; readonly pageSize: number }>`
      SELECT page_count AS "pages", page_size AS "pageSize" FROM pragma_page_count, pragma_page_size
    `;
    return {
      freePages: freeRows[0]?.pages ?? 0,
      totalPages: totalRows[0]?.pages ?? 0,
      pageSize: totalRows[0]?.pageSize ?? 0,
    };
  }).pipe(
    // Purely informational; a build without pragma table-valued functions
    // must not fail the maintenance pass.
    Effect.orElseSucceed(() => ({ freePages: 0, totalPages: 0, pageSize: 0 })),
  );

  /**
   * Returns freed pages to the OS in bounded yielded steps when the database
   * uses `auto_vacuum = INCREMENTAL` (mode 2). Mode-0 databases skip this
   * silently so live maintenance never stalls on a full VACUUM.
   */
  const reclaimFreePages = Effect.gen(function* () {
    const modeRows = yield* sql<{ readonly mode: number }>`
      SELECT auto_vacuum AS "mode" FROM pragma_auto_vacuum
    `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<{ readonly mode: number }>));
    if (modeRows[0]?.mode !== 2) {
      return 0;
    }

    let reclaimed = 0;
    for (let batch = 0; batch < INCREMENTAL_VACUUM_MAX_BATCHES; batch += 1) {
      const before = (yield* readPageStats).freePages;
      if (before <= 0) {
        break;
      }
      yield* sql.unsafe(`PRAGMA incremental_vacuum(${INCREMENTAL_VACUUM_PAGES_PER_BATCH});`);
      const after = (yield* readPageStats).freePages;
      const delta = Math.max(0, before - after);
      reclaimed += delta;
      yield* Effect.yieldNow;
      if (delta === 0) {
        break;
      }
    }
    return reclaimed;
  });

  const runOnce: StorageMaintenanceShape["runOnce"] = Effect.gen(function* () {
    const startedAtMillis = yield* Clock.currentTimeMillis;

    const deletedReceipts = yield* pruneExpiredReceipts;

    // Event pruning is gated on the slowest projector: everything at or
    // below this sequence is fully materialized everywhere.
    const minAppliedSequence = yield* projectionStateRepository.minLastAppliedSequence();
    let deletedThreadEvents = 0;
    let deletedActivityEvents = 0;
    let deletedDiffBlobs = 0;
    let deletedProjectedActivities = 0;
    let deletedProjectedMedia = 0;
    let historicalThreadsChecked = 0;
    if (minAppliedSequence !== null) {
      const deletedThreadResult = yield* pruneDeletedThreadEvents(minAppliedSequence);
      deletedThreadEvents = deletedThreadResult.deletedEvents;
      deletedDiffBlobs = deletedThreadResult.deletedDiffBlobs;
      deletedProjectedActivities += deletedThreadResult.deletedProjectedActivities;
      deletedProjectedMedia += deletedThreadResult.deletedProjectedMedia;
      deletedActivityEvents = yield* pruneActivityEventsBeyondCap(minAppliedSequence);
      const projectedPruneResult = yield* pruneSupersededProjectedActivities(minAppliedSequence);
      historicalThreadsChecked = projectedPruneResult.historicalThreadsChecked;
      deletedProjectedActivities += projectedPruneResult.deletedProjectedActivities;
      deletedProjectedMedia += projectedPruneResult.deletedProjectedMedia;
    }

    const reclaimedPages = yield* reclaimFreePages;

    const anythingDeleted =
      deletedReceipts +
        deletedThreadEvents +
        deletedActivityEvents +
        deletedDiffBlobs +
        deletedProjectedActivities +
        deletedProjectedMedia +
        reclaimedPages >
      0;

    // Non-blocking PASSIVE checkpoint drains WAL frames generated by pruning
    // without waiting on concurrent readers (unlike TRUNCATE).
    if (anythingDeleted) {
      yield* sql.unsafe("PRAGMA wal_checkpoint(PASSIVE);").pipe(Effect.ignore);
    }

    const pageStats = yield* readPageStats;
    const report: StorageMaintenanceReport = {
      deletedReceipts,
      deletedThreadEvents,
      deletedActivityEvents,
      deletedDiffBlobs,
      deletedProjectedActivities,
      deletedProjectedMedia,
      reclaimedPages,
      freePages: pageStats.freePages,
      totalPages: pageStats.totalPages,
      databaseBytes: pageStats.totalPages * pageStats.pageSize,
      reusableBytes: pageStats.freePages * pageStats.pageSize,
      historicalThreadsChecked,
      durationMillis: (yield* Clock.currentTimeMillis) - startedAtMillis,
    };

    if (anythingDeleted) {
      yield* Effect.logInfo("storage maintenance pruned rows").pipe(
        Effect.annotateLogs({ ...report }),
      );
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

  return { runOnce } satisfies StorageMaintenanceShape;
});

export const StorageMaintenanceLive = Layer.effect(StorageMaintenance, makeStorageMaintenance).pipe(
  Layer.provide(ProjectionStateRepositoryLive),
);

const logMaintenanceFailure = (error: PersistenceSqlError) =>
  Effect.logWarning("storage maintenance run failed", { error });

/**
 * Periodic driver: one pass shortly after boot (delayed so it never
 * competes with startup), then every `RUN_INTERVAL`. Failures are logged
 * and the schedule keeps going. Disable with
 * `THREADLINES_STORAGE_MAINTENANCE=0`.
 */
export const StorageMaintenanceDaemonLive = Layer.effectDiscard(
  Effect.gen(function* () {
    if (!storageMaintenanceEnabled()) {
      yield* Effect.logInfo("storage maintenance disabled via THREADLINES_STORAGE_MAINTENANCE=0");
      return;
    }
    const storageMaintenance = yield* StorageMaintenance;
    const scheduledRun = storageMaintenance.runOnce.pipe(
      Effect.asVoid,
      Effect.catchTag("PersistenceSqlError", logMaintenanceFailure),
    );

    yield* Effect.forkScoped(
      Effect.sleep(INITIAL_DELAY).pipe(
        Effect.andThen(
          Effect.forever(scheduledRun.pipe(Effect.andThen(Effect.sleep(RUN_INTERVAL)))),
        ),
      ),
    );
  }),
).pipe(Layer.provide(StorageMaintenanceLive));
