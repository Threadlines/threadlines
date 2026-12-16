/**
 * StorageMaintenance - Retention for the append-only orchestration store.
 *
 * The event log, command receipts, and checkpoint diff blobs grow without
 * bound during normal use (a delta-flush command lands roughly every 50ms
 * per streaming session). This service prunes the categories that are safe
 * to forget:
 *
 * - Command receipts older than the idempotency window.
 * - Events and projections of deleted threads (batched, once projected).
 * - `thread.activity-appended` events beyond the per-thread projection cap
 *   (`MAX_THREAD_ACTIVITIES`).
 * - Superseded rows in `projection_thread_activities` (redundant
 *   `tool.updated` rows covered by `tool.completed`, superseded
 *   `context-window.updated` and `account.rate-limits.updated` snapshots).
 * - Freed SQLite pages via bounded `PRAGMA incremental_vacuum` when
 *   `auto_vacuum = INCREMENTAL`.
 *
 * Event pruning never crosses the minimum projector checkpoint, so a
 * lagging or newly added projector can still replay everything it has not
 * applied yet.
 *
 * @module StorageMaintenance
 */
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";

import type { ProjectionRepositoryError } from "../Errors.ts";

export interface StorageMaintenanceStageDurations {
  readonly expiredReceipts: number;
  readonly deletedThreads: number;
  readonly activityEventsBeyondCap: number;
  readonly supersededActivities: number;
  readonly payloadCompaction: number;
  readonly incrementalVacuum: number;
  readonly walCheckpoint: number;
}

export interface StorageMaintenanceReport {
  /** Command receipts removed by TTL. */
  readonly deletedReceipts: number;
  /** Events removed for threads whose `thread.deleted` event is fully projected. */
  readonly deletedThreadEvents: number;
  /** Activity events removed beyond the per-thread projection cap. */
  readonly deletedActivityEvents: number;
  /** Checkpoint diff blobs removed for deleted threads. */
  readonly deletedDiffBlobs: number;
  /** Projected activity rows removed (deleted threads + superseded updates/telemetry). */
  readonly deletedProjectedActivities: number;
  /** Projected message rows removed for deleted threads (also cleans FTS5 via trigger). */
  readonly deletedProjectedMessages: number;
  /** Other per-thread projection rows removed for deleted threads (plans, turns, sessions, etc.). */
  readonly deletedProjectedThreadRows: number;
  /** Projected media rows removed alongside deleted/superseded activities. */
  readonly deletedProjectedMedia: number;
  /** Oversized stored `tool.*` activity rows compacted in place. */
  readonly compactedProjectedActivities: number;
  /** UTF-8 bytes reclaimed from `projection_thread_activities.payload_json` by compaction. */
  readonly compactedActivityBytes: number;
  /** SQLite freelist pages returned to the filesystem by incremental_vacuum. */
  readonly reclaimedPages: number;
  /** SQLite freelist page count after the run (space reusable in-place). */
  readonly freePages: number;
  /** SQLite total page count after the run. */
  readonly totalPages: number;
  /** Main database and reusable space. Excludes the write-ahead log. */
  readonly databaseBytes: number;
  readonly reusableBytes: number;
  readonly autoVacuumMode: number | null;
  /** Free pages that require offline compaction to return space to the OS. */
  readonly strandedBytes: number;
  readonly historicalThreadsChecked: number;
  /** Threads whose superseded-activity pruning cursor advanced during this pass. */
  readonly prunedCursorThreadsAdvanced: number;
  /** Threads whose oversized-payload compaction cursor advanced during this pass. */
  readonly compactedCursorThreadsAdvanced: number;
  /** True when this pass stopped early because its elapsed-time slice budget ran out. */
  readonly budgetExhausted: boolean;
  /** True when the pass deleted/compacted/reclaimed data or advanced durable/resume cursors. */
  readonly madeProgress: boolean;
  /** Elapsed milliseconds spent in each maintenance stage. */
  readonly stageDurationMillis: StorageMaintenanceStageDurations;
  readonly durationMillis: number;
}

export interface StorageMaintenanceRunOptions {
  /** Maximum idle threads to revisit for historical superseded-update pruning. */
  readonly historicalThreadLimit?: number;
  /** Maximum settled threads to scan for oversized `tool.*` payload compaction. */
  readonly compactionThreadLimit?: number;
  /** Skip `PRAGMA incremental_vacuum` (used by offline `compact-db` before full `VACUUM`). */
  readonly skipIncrementalVacuum?: boolean;
  /**
   * Elapsed-time slice budget for the pass in milliseconds. Defaults to a short
   * live budget; pass `Number.POSITIVE_INFINITY` for unbounded offline runs.
   */
  readonly maxDurationMillis?: number;
}

export interface StorageMaintenanceShape {
  /** Run one full maintenance pass with default live limits and report what was pruned. */
  readonly runOnce: Effect.Effect<StorageMaintenanceReport, ProjectionRepositoryError>;
  /** Run one maintenance pass with custom limits (e.g. unbounded offline `compact-db`). */
  readonly run: (
    options?: StorageMaintenanceRunOptions,
  ) => Effect.Effect<StorageMaintenanceReport, ProjectionRepositoryError>;
}

export class StorageMaintenance extends Context.Service<
  StorageMaintenance,
  StorageMaintenanceShape
>()("threadlines/persistence/Services/StorageMaintenance") {}
