// @effect-diagnostics nodeBuiltinImport:off
import { randomUUID } from "node:crypto";
import * as NodeFs from "node:fs/promises";
import * as NodePath from "node:path";

import {
  OrchestrationEstimateThreadStorageError,
  type OrchestrationEstimateThreadStorageResult,
  type OrchestrationMeasureDeletedThreadRecoveryResult,
  type OrchestrationOrphanedWorktreeEstimate,
  type ThreadId,
} from "@threadlines/contracts";
import { areFilesystemPathsEqual } from "@threadlines/shared/path";
import {
  findWorktreeBlockingThreads,
  type WorktreeUsageThread,
} from "@threadlines/shared/worktreeUsage";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import {
  parseAttachmentIdFromRelativePath,
  parseThreadSegmentFromAttachmentId,
  toSafeThreadAttachmentSegment,
} from "../../attachmentStore.ts";
import { ServerConfig } from "../../config.ts";
import { GitWorkflowService } from "../../git/GitWorkflowService.ts";
import { AgentPages } from "../../pages/AgentPages.ts";
import { PAGE_FILE_GRACE_MS, PAGE_VERSION_FILE_PATTERN } from "../../pages/PageFileSweep.ts";
import { isPageFileId } from "../../pages/PageStore.ts";
import { PICTURE_FILE_GRACE_MS } from "../../pictures/PictureFileSweep.ts";
import { picturesDirOf } from "../../pictures/pictureFiles.ts";
import { ProjectionThreadPageRepository } from "../../persistence/Services/ProjectionThreadPages.ts";
import { ProviderService } from "../../provider/Services/ProviderService.ts";
import { measurePathBytes } from "../../storage/measurePathBytes.ts";
import {
  CATALOG_FILE_SUFFIX,
  legacySafeThreadId,
  toSafeThreadId,
} from "../../terminal/Layers/Manager.ts";
import { ThreadDeletionReactor } from "../Services/ThreadDeletionReactor.ts";
import {
  ThreadStorageEstimator,
  type ThreadStorageEstimatorShape,
} from "../Services/ThreadStorageEstimator.ts";

const ESTIMATE_CACHE_MAX_ENTRIES = 16;
const ESTIMATE_CACHE_TTL_MS = 15 * 60_000;
const SQL_EVENT_SLICE_LIMIT = 2_000;
const SQL_DIFF_SLICE_LIMIT = 100;
const SQL_ROW_SLICE_LIMIT = 500;
const SQL_TIME_BUDGET_MS = 2_000;
const DIR_SCAN_YIELD_EVERY = 256;
const WORKTREE_TOTAL_TIME_BUDGET_MS = 2_500;
const WORKTREE_MAX_ENTRIES_PER_DIR = 50_000;
const DELETION_DRAIN_TIMEOUT = Duration.seconds(4);

const yieldEventLoop = () =>
  new Promise<void>((resolve) => {
    setImmediate(resolve);
  });

interface ThreadRow {
  readonly threadId: ThreadId;
  readonly projectId: string;
  readonly worktreePath: string | null;
  readonly effectiveCwd: string | null;
  readonly worktreeOriginJson: string | null;
  readonly projectWorkspaceRoot: string | null;
  readonly sessionStatus: string | null;
  readonly sessionCheckoutCwd: string | null;
}

interface ProjectRootRow {
  readonly projectId: string;
  readonly workspaceRoot: string;
}

interface TrackedFileTarget {
  readonly path: string;
  readonly bytes: number;
  readonly threadIds: ReadonlyArray<ThreadId>;
}

interface ThreadDatabaseMeasurement {
  readonly maintenanceBytes: number;
  readonly maxEventSequence: number;
  readonly mcpAppCallBytes: number;
}

interface CachedEstimateSnapshot {
  readonly createdAtMs: number;
  readonly databaseAutoReclaimsSpace: boolean;
  readonly databaseBytesPartial: boolean;
  readonly immediateFiles: ReadonlyArray<TrackedFileTarget>;
  readonly sweepableFiles: ReadonlyArray<TrackedFileTarget>;
  readonly databaseByThread: ReadonlyMap<ThreadId, ThreadDatabaseMeasurement>;
  readonly unmeasuredProviderThreadIds: ReadonlySet<ThreadId>;
  readonly orphanedWorktrees: ReadonlyArray<OrchestrationOrphanedWorktreeEstimate>;
}

type DiskPresence = "exists" | "absent" | "unreadable";

/**
 * Checks whether a path is confirmed absent (`ENOENT` / `ENOTDIR`), still on
 * disk, or unreadable (`EACCES`, `EPERM`, etc.). Only confirmed absence earns
 * recovery credit.
 */
async function checkDiskPresence(targetPath: string): Promise<DiskPresence> {
  try {
    await NodeFs.lstat(targetPath);
    return "exists";
  } catch (error) {
    const code =
      typeof error === "object" && error !== null && "code" in error
        ? (error as { code?: unknown }).code
        : undefined;
    if (code === "ENOENT" || code === "ENOTDIR") {
      return "absent";
    }
    return "unreadable";
  }
}

async function realPathOrSelf(targetPath: string, cache: Map<string, string>): Promise<string> {
  const existing = cache.get(targetPath);
  if (existing !== undefined) {
    return existing;
  }
  const resolved = await NodeFs.realpath(targetPath).catch(() => NodePath.resolve(targetPath));
  cache.set(targetPath, resolved);
  return resolved;
}

const makeThreadStorageEstimator = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const config = yield* ServerConfig;
  const providerService = yield* ProviderService;
  const gitWorkflowOption = yield* Effect.serviceOption(GitWorkflowService);
  const agentPagesOption = yield* Effect.serviceOption(AgentPages);
  const projectionThreadPagesOption = yield* Effect.serviceOption(ProjectionThreadPageRepository);
  const threadDeletionReactorOption = yield* Effect.serviceOption(ThreadDeletionReactor);

  const estimateCache = new Map<string, CachedEstimateSnapshot>();

  const pruneEstimateCache = (nowMs: number) => {
    for (const [token, snapshot] of estimateCache) {
      if (nowMs - snapshot.createdAtMs > ESTIMATE_CACHE_TTL_MS) {
        estimateCache.delete(token);
      }
    }
    while (estimateCache.size > ESTIMATE_CACHE_MAX_ENTRIES) {
      const oldestKey = estimateCache.keys().next().value;
      if (oldestKey === undefined) break;
      estimateCache.delete(oldestKey);
    }
  };

  const readAutoVacuumIncremental = sql<{ readonly auto_vacuum: number }>`PRAGMA auto_vacuum`.pipe(
    Effect.map((rows) => Number(rows[0]?.auto_vacuum ?? 0) === 2),
    Effect.catchCause(() => Effect.succeed(false)),
  );

  const readNonDeletedThreads = sql<ThreadRow>`
    SELECT
      t.thread_id AS "threadId",
      t.project_id AS "projectId",
      t.worktree_path AS "worktreePath",
      t.effective_cwd AS "effectiveCwd",
      t.worktree_origin_json AS "worktreeOriginJson",
      p.workspace_root AS "projectWorkspaceRoot",
      s.status AS "sessionStatus",
      s.checkout_cwd AS "sessionCheckoutCwd"
    FROM projection_threads AS t
    LEFT JOIN projection_projects AS p
      ON p.project_id = t.project_id
      AND p.deleted_at IS NULL
    LEFT JOIN projection_thread_sessions AS s
      ON s.thread_id = t.thread_id
    WHERE t.deleted_at IS NULL
  `;

  const readNonDeletedProjects = sql<ProjectRootRow>`
    SELECT
      project_id AS "projectId",
      workspace_root AS "workspaceRoot"
    FROM projection_projects
    WHERE deleted_at IS NULL
  `;

  /**
   * Sums SQLite payload bytes across the four maintenance-pruned tables for one
   * thread using keyset-paginated SQL slices and event-loop yields so large
   * threads never stall `DatabaseSync`. When `maxEventSequence` is given, only
   * events up to that pre-delete boundary are checked (excluding any
   * `thread.deleted` tombstone retained by `StorageMaintenance`).
   */
  const measureThreadMaintenanceDbBytes = (
    threadId: ThreadId,
    deadlineMs: number,
    maxEventSequence?: number,
  ) =>
    Effect.gen(function* () {
      let totalBytes = 0;
      let highestEventSequence = 0;

      // 1. orchestration_events (indexed by idx_orch_events_stream_sequence)
      let afterSequence = 0;
      while (true) {
        if (Date.now() >= deadlineMs) {
          return { bytes: totalBytes, maxEventSequence: highestEventSequence, partial: true };
        }
        const rows =
          maxEventSequence !== undefined
            ? yield* sql<{
                readonly bytes: number | null;
                readonly lastSequence: number | null;
                readonly rowCount: number;
              }>`
                SELECT
                  COALESCE(SUM(LENGTH(CAST(payload_json AS BLOB)) + LENGTH(CAST(metadata_json AS BLOB))), 0) AS "bytes",
                  MAX(sequence) AS "lastSequence",
                  COUNT(*) AS "rowCount"
                FROM (
                  SELECT sequence, payload_json, metadata_json
                  FROM orchestration_events
                  WHERE aggregate_kind = 'thread'
                    AND stream_id = ${threadId}
                    AND sequence > ${afterSequence}
                    AND sequence <= ${maxEventSequence}
                    AND event_type != 'thread.deleted'
                  ORDER BY sequence ASC
                  LIMIT ${SQL_EVENT_SLICE_LIMIT}
                )
              `
            : yield* sql<{
                readonly bytes: number | null;
                readonly lastSequence: number | null;
                readonly rowCount: number;
              }>`
                SELECT
                  COALESCE(SUM(LENGTH(CAST(payload_json AS BLOB)) + LENGTH(CAST(metadata_json AS BLOB))), 0) AS "bytes",
                  MAX(sequence) AS "lastSequence",
                  COUNT(*) AS "rowCount"
                FROM (
                  SELECT sequence, payload_json, metadata_json
                  FROM orchestration_events
                  WHERE aggregate_kind = 'thread'
                    AND stream_id = ${threadId}
                    AND sequence > ${afterSequence}
                    AND event_type != 'thread.deleted'
                  ORDER BY sequence ASC
                  LIMIT ${SQL_EVENT_SLICE_LIMIT}
                )
              `;
        const row = rows[0];
        totalBytes += Number(row?.bytes ?? 0);
        const rowCount = Number(row?.rowCount ?? 0);
        const lastSequence = row?.lastSequence ?? null;
        if (lastSequence !== null && lastSequence > highestEventSequence) {
          highestEventSequence = lastSequence;
        }
        yield* Effect.yieldNow;
        if (rowCount < SQL_EVENT_SLICE_LIMIT || lastSequence === null) {
          break;
        }
        afterSequence = lastSequence;
      }

      // 2. checkpoint_diff_blobs (keyset paginated via idx_checkpoint_diff_blobs_thread_to_turn)
      interface DiffPageRow {
        readonly toTurn: number;
        readonly fromTurn: number;
        readonly bytes: number | null;
      }
      let diffCursor: { readonly toTurn: number; readonly fromTurn: number } | null = null;
      while (true) {
        if (Date.now() >= deadlineMs) {
          return { bytes: totalBytes, maxEventSequence: highestEventSequence, partial: true };
        }
        const currentDiffCursor = diffCursor;
        const rows: ReadonlyArray<DiffPageRow> =
          currentDiffCursor !== null
            ? yield* sql<DiffPageRow>`
                SELECT
                  to_turn_count AS "toTurn",
                  from_turn_count AS "fromTurn",
                  LENGTH(CAST(diff AS BLOB)) AS "bytes"
                FROM checkpoint_diff_blobs
                WHERE thread_id = ${threadId}
                  AND (
                    to_turn_count > ${currentDiffCursor.toTurn}
                    OR (to_turn_count = ${currentDiffCursor.toTurn} AND from_turn_count > ${currentDiffCursor.fromTurn})
                  )
                ORDER BY to_turn_count ASC, from_turn_count ASC
                LIMIT ${SQL_DIFF_SLICE_LIMIT}
              `
            : yield* sql<DiffPageRow>`
                SELECT
                  to_turn_count AS "toTurn",
                  from_turn_count AS "fromTurn",
                  LENGTH(CAST(diff AS BLOB)) AS "bytes"
                FROM checkpoint_diff_blobs
                WHERE thread_id = ${threadId}
                ORDER BY to_turn_count ASC, from_turn_count ASC
                LIMIT ${SQL_DIFF_SLICE_LIMIT}
              `;
        for (const row of rows) {
          totalBytes += Number(row.bytes ?? 0);
        }
        yield* Effect.yieldNow;
        const tail: DiffPageRow | undefined = rows[rows.length - 1];
        if (rows.length < SQL_DIFF_SLICE_LIMIT || !tail) {
          break;
        }
        diffCursor = { toTurn: tail.toTurn, fromTurn: tail.fromTurn };
      }

      // 3. projection_thread_activities (keyset paginated via idx_projection_thread_activities_event_order)
      interface ActivityPageRow {
        readonly eventSequence: number | null;
        readonly sequence: number | null;
        readonly createdAt: string;
        readonly activityId: string;
        readonly bytes: number | null;
      }
      let activityCursor: {
        readonly eventSequence: number | null;
        readonly sequence: number | null;
        readonly createdAt: string;
        readonly activityId: string;
      } | null = null;
      while (true) {
        if (Date.now() >= deadlineMs) {
          return { bytes: totalBytes, maxEventSequence: highestEventSequence, partial: true };
        }
        const currentActivityCursor = activityCursor;
        const rows: ReadonlyArray<ActivityPageRow> =
          currentActivityCursor === null
            ? yield* sql<ActivityPageRow>`
                SELECT
                  event_sequence AS "eventSequence",
                  sequence AS "sequence",
                  created_at AS "createdAt",
                  activity_id AS "activityId",
                  LENGTH(CAST(summary AS BLOB)) + LENGTH(CAST(payload_json AS BLOB)) AS "bytes"
                FROM projection_thread_activities
                WHERE thread_id = ${threadId}
                ORDER BY event_sequence ASC, sequence ASC, created_at ASC, activity_id ASC
                LIMIT ${SQL_ROW_SLICE_LIMIT}
              `
            : currentActivityCursor.eventSequence === null &&
                currentActivityCursor.sequence === null
              ? yield* sql<ActivityPageRow>`
                  SELECT
                    event_sequence AS "eventSequence",
                    sequence AS "sequence",
                    created_at AS "createdAt",
                    activity_id AS "activityId",
                    LENGTH(CAST(summary AS BLOB)) + LENGTH(CAST(payload_json AS BLOB)) AS "bytes"
                  FROM projection_thread_activities
                  WHERE thread_id = ${threadId}
                    AND (
                      (
                        event_sequence IS NULL
                        AND sequence IS NULL
                        AND (
                          created_at > ${currentActivityCursor.createdAt}
                          OR (created_at = ${currentActivityCursor.createdAt} AND activity_id > ${currentActivityCursor.activityId})
                        )
                      )
                      OR (event_sequence IS NULL AND sequence IS NOT NULL)
                      OR event_sequence IS NOT NULL
                    )
                  ORDER BY event_sequence ASC, sequence ASC, created_at ASC, activity_id ASC
                  LIMIT ${SQL_ROW_SLICE_LIMIT}
                `
              : currentActivityCursor.eventSequence === null &&
                  currentActivityCursor.sequence !== null
                ? yield* sql<ActivityPageRow>`
                    SELECT
                      event_sequence AS "eventSequence",
                      sequence AS "sequence",
                      created_at AS "createdAt",
                      activity_id AS "activityId",
                      LENGTH(CAST(summary AS BLOB)) + LENGTH(CAST(payload_json AS BLOB)) AS "bytes"
                    FROM projection_thread_activities
                    WHERE thread_id = ${threadId}
                      AND (
                        (
                          event_sequence IS NULL
                          AND (
                            sequence > ${currentActivityCursor.sequence}
                            OR (
                              sequence = ${currentActivityCursor.sequence}
                              AND (
                                created_at > ${currentActivityCursor.createdAt}
                                OR (created_at = ${currentActivityCursor.createdAt} AND activity_id > ${currentActivityCursor.activityId})
                              )
                            )
                          )
                        )
                        OR event_sequence IS NOT NULL
                      )
                    ORDER BY event_sequence ASC, sequence ASC, created_at ASC, activity_id ASC
                    LIMIT ${SQL_ROW_SLICE_LIMIT}
                  `
                : currentActivityCursor.eventSequence !== null &&
                    currentActivityCursor.sequence === null
                  ? yield* sql<ActivityPageRow>`
                      SELECT
                        event_sequence AS "eventSequence",
                        sequence AS "sequence",
                        created_at AS "createdAt",
                        activity_id AS "activityId",
                        LENGTH(CAST(summary AS BLOB)) + LENGTH(CAST(payload_json AS BLOB)) AS "bytes"
                      FROM projection_thread_activities
                      WHERE thread_id = ${threadId}
                        AND (
                          event_sequence > ${currentActivityCursor.eventSequence}
                          OR (
                            event_sequence = ${currentActivityCursor.eventSequence}
                            AND (
                              (
                                sequence IS NULL
                                AND (
                                  created_at > ${currentActivityCursor.createdAt}
                                  OR (created_at = ${currentActivityCursor.createdAt} AND activity_id > ${currentActivityCursor.activityId})
                                )
                              )
                              OR sequence IS NOT NULL
                            )
                          )
                        )
                      ORDER BY event_sequence ASC, sequence ASC, created_at ASC, activity_id ASC
                      LIMIT ${SQL_ROW_SLICE_LIMIT}
                    `
                  : yield* sql<ActivityPageRow>`
                      SELECT
                        event_sequence AS "eventSequence",
                        sequence AS "sequence",
                        created_at AS "createdAt",
                        activity_id AS "activityId",
                        LENGTH(CAST(summary AS BLOB)) + LENGTH(CAST(payload_json AS BLOB)) AS "bytes"
                      FROM projection_thread_activities
                      WHERE thread_id = ${threadId}
                        AND (
                          event_sequence > ${currentActivityCursor.eventSequence}
                          OR (
                            event_sequence = ${currentActivityCursor.eventSequence}
                            AND (
                              sequence > ${currentActivityCursor.sequence}
                              OR (
                                sequence = ${currentActivityCursor.sequence}
                                AND (
                                  created_at > ${currentActivityCursor.createdAt}
                                  OR (created_at = ${currentActivityCursor.createdAt} AND activity_id > ${currentActivityCursor.activityId})
                                )
                              )
                            )
                          )
                        )
                      ORDER BY event_sequence ASC, sequence ASC, created_at ASC, activity_id ASC
                      LIMIT ${SQL_ROW_SLICE_LIMIT}
                    `;
        for (const row of rows) {
          totalBytes += Number(row.bytes ?? 0);
        }
        yield* Effect.yieldNow;
        const tail: ActivityPageRow | undefined = rows[rows.length - 1];
        if (rows.length < SQL_ROW_SLICE_LIMIT || !tail) {
          break;
        }
        activityCursor = {
          eventSequence: tail.eventSequence,
          sequence: tail.sequence,
          createdAt: tail.createdAt,
          activityId: tail.activityId,
        };
      }

      // 4. projection_thread_media (keyset paginated via idx_projection_thread_media_thread_shared)
      interface MediaPageRow {
        readonly sharedAt: string;
        readonly mediaId: string;
        readonly bytes: number | null;
      }
      let mediaCursor: { readonly sharedAt: string; readonly mediaId: string } | null = null;
      while (true) {
        if (Date.now() >= deadlineMs) {
          return { bytes: totalBytes, maxEventSequence: highestEventSequence, partial: true };
        }
        const currentMediaCursor = mediaCursor;
        const rows: ReadonlyArray<MediaPageRow> =
          currentMediaCursor !== null
            ? yield* sql<MediaPageRow>`
                SELECT
                  shared_at AS "sharedAt",
                  media_id AS "mediaId",
                  LENGTH(CAST(name AS BLOB)) + LENGTH(CAST(ref_json AS BLOB)) AS "bytes"
                FROM projection_thread_media
                WHERE thread_id = ${threadId}
                  AND (
                    shared_at > ${currentMediaCursor.sharedAt}
                    OR (shared_at = ${currentMediaCursor.sharedAt} AND media_id > ${currentMediaCursor.mediaId})
                  )
                ORDER BY shared_at ASC, media_id ASC
                LIMIT ${SQL_ROW_SLICE_LIMIT}
              `
            : yield* sql<MediaPageRow>`
                SELECT
                  shared_at AS "sharedAt",
                  media_id AS "mediaId",
                  LENGTH(CAST(name AS BLOB)) + LENGTH(CAST(ref_json AS BLOB)) AS "bytes"
                FROM projection_thread_media
                WHERE thread_id = ${threadId}
                ORDER BY shared_at ASC, media_id ASC
                LIMIT ${SQL_ROW_SLICE_LIMIT}
              `;
        for (const row of rows) {
          totalBytes += Number(row.bytes ?? 0);
        }
        yield* Effect.yieldNow;
        const tail: MediaPageRow | undefined = rows[rows.length - 1];
        if (rows.length < SQL_ROW_SLICE_LIMIT || !tail) {
          break;
        }
        mediaCursor = { sharedAt: tail.sharedAt, mediaId: tail.mediaId };
      }

      return { bytes: totalBytes, maxEventSequence: highestEventSequence, partial: false };
    });

  /**
   * Keyset-paginated `mcp_app_calls` measurement on primary key
   * `(thread_id, tool_call_id)`. Does not swallow SQL errors so callers never
   * misread a failed query as 0 bytes cleared.
   */
  const measureThreadMcpAppCallBytes = (threadId: ThreadId, deadlineMs: number) =>
    Effect.gen(function* () {
      interface McpPageRow {
        readonly toolCallId: string;
        readonly bytes: number | null;
      }
      let totalBytes = 0;
      let afterToolCallId: string | null = null;
      while (true) {
        if (Date.now() >= deadlineMs) {
          return { bytes: totalBytes, partial: true };
        }
        const currentCursor = afterToolCallId;
        const rows: ReadonlyArray<McpPageRow> =
          currentCursor !== null
            ? yield* sql<McpPageRow>`
                SELECT
                  tool_call_id AS "toolCallId",
                  LENGTH(CAST(call_json AS BLOB)) + COALESCE(LENGTH(CAST(view_json AS BLOB)), 0) AS "bytes"
                FROM mcp_app_calls
                WHERE thread_id = ${threadId}
                  AND tool_call_id > ${currentCursor}
                ORDER BY tool_call_id ASC
                LIMIT ${SQL_ROW_SLICE_LIMIT}
              `
            : yield* sql<McpPageRow>`
                SELECT
                  tool_call_id AS "toolCallId",
                  LENGTH(CAST(call_json AS BLOB)) + COALESCE(LENGTH(CAST(view_json AS BLOB)), 0) AS "bytes"
                FROM mcp_app_calls
                WHERE thread_id = ${threadId}
                ORDER BY tool_call_id ASC
                LIMIT ${SQL_ROW_SLICE_LIMIT}
              `;
        for (const row of rows) {
          totalBytes += Number(row.bytes ?? 0);
        }
        yield* Effect.yieldNow;
        const tail: McpPageRow | undefined = rows[rows.length - 1];
        if (rows.length < SQL_ROW_SLICE_LIMIT || !tail) {
          break;
        }
        afterToolCallId = tail.toolCallId;
      }
      return { bytes: totalBytes, partial: false };
    });

  const measureAttachments = (
    targetThreadIds: ReadonlyArray<ThreadId>,
  ): Effect.Effect<ReadonlyArray<TrackedFileTarget>> =>
    Effect.promise(async () => {
      const threadsBySegment = new Map<string, Array<ThreadId>>();
      for (const threadId of targetThreadIds) {
        const segment = toSafeThreadAttachmentSegment(threadId);
        if (segment === null) continue;
        const list = threadsBySegment.get(segment) ?? [];
        list.push(threadId);
        threadsBySegment.set(segment, list);
      }
      if (threadsBySegment.size === 0) return [];

      let dirHandle: Awaited<ReturnType<typeof NodeFs.opendir>>;
      try {
        dirHandle = await NodeFs.opendir(config.attachmentsDir);
      } catch {
        return [];
      }

      const targets: Array<TrackedFileTarget> = [];
      let scanned = 0;
      try {
        for await (const entry of dirHandle) {
          scanned += 1;
          if (scanned % DIR_SCAN_YIELD_EVERY === 0) {
            await yieldEventLoop();
          }
          if (!entry.isFile() || entry.isSymbolicLink()) continue;
          const attachmentId = parseAttachmentIdFromRelativePath(entry.name);
          if (attachmentId === null) continue;
          const segment = parseThreadSegmentFromAttachmentId(attachmentId);
          if (segment === null) continue;
          const owners = threadsBySegment.get(segment);
          if (!owners) continue;
          const filePath = NodePath.join(config.attachmentsDir, entry.name);
          const stat = await NodeFs.lstat(filePath).catch(() => null);
          if (!stat || !stat.isFile() || stat.isSymbolicLink()) continue;
          targets.push({ path: filePath, bytes: stat.size, threadIds: owners });
        }
      } catch {
        // Keep targets already scanned if directory changes mid-iteration.
      } finally {
        await dirHandle.close().catch(() => undefined);
      }
      return targets;
    });

  const measureTerminalFiles = (
    targetThreadIds: ReadonlyArray<ThreadId>,
  ): Effect.Effect<ReadonlyArray<TrackedFileTarget>> =>
    Effect.promise(async () => {
      if (targetThreadIds.length === 0) return [];
      const exactNames = new Map<string, Array<ThreadId>>();
      const ownersBySafePrefix = new Map<string, Array<ThreadId>>();

      const addExact = (name: string, threadId: ThreadId) => {
        const list = exactNames.get(name) ?? [];
        if (!list.includes(threadId)) list.push(threadId);
        exactNames.set(name, list);
      };

      for (const threadId of targetThreadIds) {
        const safeId = toSafeThreadId(threadId);
        addExact(`${safeId}.log`, threadId);
        addExact(`${legacySafeThreadId(threadId)}.log`, threadId);
        addExact(`${safeId}${CATALOG_FILE_SUFFIX}`, threadId);
        const prefixOwners = ownersBySafePrefix.get(safeId) ?? [];
        if (!prefixOwners.includes(threadId)) prefixOwners.push(threadId);
        ownersBySafePrefix.set(safeId, prefixOwners);
      }

      let dirHandle: Awaited<ReturnType<typeof NodeFs.opendir>>;
      try {
        dirHandle = await NodeFs.opendir(config.terminalLogsDir);
      } catch {
        return [];
      }

      const targets: Array<TrackedFileTarget> = [];
      let scanned = 0;
      try {
        for await (const entry of dirHandle) {
          scanned += 1;
          if (scanned % DIR_SCAN_YIELD_EVERY === 0) {
            await yieldEventLoop();
          }
          if (!entry.isFile() || entry.isSymbolicLink()) continue;

          const matchedOwners = new Set<ThreadId>(exactNames.get(entry.name) ?? []);
          // Indexed prefix lookup for `${safeId}_*` files: walk `_` boundaries
          // in the filename instead of scanning every target thread prefix.
          if (entry.name.startsWith("terminal_")) {
            let underscoreIdx = entry.name.indexOf("_", "terminal_".length);
            while (underscoreIdx !== -1) {
              const candidateSafeId = entry.name.slice(0, underscoreIdx);
              const prefixOwners = ownersBySafePrefix.get(candidateSafeId);
              if (prefixOwners) {
                for (const owner of prefixOwners) matchedOwners.add(owner);
              }
              underscoreIdx = entry.name.indexOf("_", underscoreIdx + 1);
            }
          }

          if (matchedOwners.size === 0) continue;
          const filePath = NodePath.join(config.terminalLogsDir, entry.name);
          const stat = await NodeFs.lstat(filePath).catch(() => null);
          if (!stat || !stat.isFile() || stat.isSymbolicLink()) continue;
          targets.push({ path: filePath, bytes: stat.size, threadIds: [...matchedOwners] });
        }
      } catch {
        // Keep targets already scanned if directory changes mid-iteration.
      } finally {
        await dirHandle.close().catch(() => undefined);
      }
      return targets;
    });

  const measureSweepableFiles = (
    targetThreadIds: ReadonlyArray<ThreadId>,
    nowMs: number,
  ): Effect.Effect<ReadonlyArray<TrackedFileTarget>> =>
    Effect.gen(function* () {
      const targetSet = new Set<ThreadId>(targetThreadIds);
      const threadsBySegment = new Map<string, Array<ThreadId>>();
      for (const threadId of targetThreadIds) {
        const segment = toSafeThreadAttachmentSegment(threadId);
        if (segment === null) continue;
        const list = threadsBySegment.get(segment) ?? [];
        list.push(threadId);
        threadsBySegment.set(segment, list);
      }
      if (threadsBySegment.size === 0) return [];

      const liveVersions = Option.isSome(projectionThreadPagesOption)
        ? yield* projectionThreadPagesOption.value
            .listLiveVersions()
            .pipe(Effect.catchCause(() => Effect.succeed([])))
        : [];
      const nonTargetKeep = new Set<string>();
      for (const ref of liveVersions) {
        if (targetSet.has(ref.threadId)) continue;
        const segment = toSafeThreadAttachmentSegment(ref.threadId);
        if (segment !== null) {
          nonTargetKeep.add(
            `${segment}/${ref.pageId.toLowerCase()}/${ref.versionId.toLowerCase()}`,
          );
        }
      }
      const pending = Option.isSome(agentPagesOption)
        ? new Set(
            [
              ...(yield* agentPagesOption.value.pendingVersionIds.pipe(
                Effect.catchCause(() => Effect.succeed(new Set<string>())),
              )),
            ].map((id) => id.toLowerCase()),
          )
        : new Set<string>();

      return yield* Effect.promise(async () => {
        const targets: Array<TrackedFileTarget> = [];
        for (const [segment, owners] of threadsBySegment) {
          const threadDir = NodePath.join(config.pagesDir, segment);
          const pageDirs = await NodeFs.readdir(threadDir, { withFileTypes: true }).catch(() => []);
          for (const pageEntry of pageDirs) {
            if (!pageEntry.isDirectory() || pageEntry.isSymbolicLink()) continue;
            const pageDir = NodePath.join(threadDir, pageEntry.name);
            const files = await NodeFs.readdir(pageDir, { withFileTypes: true }).catch(() => []);
            for (const fileEntry of files) {
              if (!fileEntry.isFile() || fileEntry.isSymbolicLink()) continue;
              const match = PAGE_VERSION_FILE_PATTERN.exec(fileEntry.name);
              const versionId = match?.[1]?.toLowerCase();
              const key = `${segment}/${pageEntry.name.toLowerCase()}/${versionId ?? ""}`;
              if (
                versionId !== undefined &&
                isPageFileId(versionId) &&
                (nonTargetKeep.has(key) || pending.has(versionId))
              ) {
                continue;
              }
              const filePath = NodePath.join(pageDir, fileEntry.name);
              const info = await NodeFs.lstat(filePath).catch(() => null);
              if (
                info === null ||
                !info.isFile() ||
                info.isSymbolicLink() ||
                nowMs - info.mtimeMs < PAGE_FILE_GRACE_MS
              ) {
                continue;
              }
              targets.push({ path: filePath, bytes: info.size, threadIds: owners });
            }
          }
          // The pictures its tool steps show go the same way (PictureFileSweep).
          const pictureDir = NodePath.join(picturesDirOf(config.attachmentsDir), segment);
          for (const fileName of await NodeFs.readdir(pictureDir).catch(() => [])) {
            const filePath = NodePath.join(pictureDir, fileName);
            const info = await NodeFs.lstat(filePath).catch(() => null);
            if (!info?.isFile() || nowMs - info.mtimeMs < PICTURE_FILE_GRACE_MS) continue;
            targets.push({ path: filePath, bytes: info.size, threadIds: owners });
          }
        }
        return targets;
      });
    });

  const resolveOrphanedWorktrees = (input: {
    readonly allThreads: ReadonlyArray<ThreadRow>;
    readonly allProjects: ReadonlyArray<ProjectRootRow>;
    readonly targetThreadIdSet: ReadonlySet<ThreadId>;
    readonly includeWorktrees: boolean;
  }): Effect.Effect<ReadonlyArray<OrchestrationOrphanedWorktreeEstimate>> =>
    Effect.gen(function* () {
      const targetThreads = input.allThreads.filter((row) =>
        input.targetThreadIdSet.has(row.threadId),
      );
      const nonTargetThreads = input.allThreads.filter(
        (row) => !input.targetThreadIdSet.has(row.threadId),
      );

      const candidateProjects = new Set<string>();
      for (const row of targetThreads) {
        const trimmedWorktree = row.worktreePath?.trim();
        const trimmedRoot = row.projectWorkspaceRoot?.trim();
        if (trimmedWorktree && trimmedRoot && row.worktreeOriginJson === null) {
          candidateProjects.add(trimmedRoot);
        }
      }
      if (candidateProjects.size === 0) {
        return [];
      }

      const realPathCache = new Map<string, string>();
      const resolvePath = (value: string) =>
        Effect.promise(() => realPathOrSelf(value, realPathCache));

      // Resolve every non-deleted project's workspace root so a worktree that
      // is opened directly as another project is never offered for removal.
      const allProjectRealRoots: Array<string> = [];
      for (const project of input.allProjects) {
        const trimmed = project.workspaceRoot.trim();
        if (trimmed.length > 0) {
          allProjectRealRoots.push(yield* resolvePath(trimmed));
        }
      }

      // Query git worktree registrations once per candidate project so main
      // checkouts, prunable entries, and locked worktrees are excluded.
      const removableWorktreesByProject = new Map<
        string,
        ReadonlyArray<{ readonly path: string; readonly realPath: string }>
      >();
      for (const projectCwd of candidateProjects) {
        if (Option.isNone(gitWorkflowOption)) {
          continue;
        }
        const entries = yield* gitWorkflowOption.value
          .listWorktrees({ cwd: projectCwd })
          .pipe(Effect.catchCause(() => Effect.succeed([])));
        const removable: Array<{ readonly path: string; readonly realPath: string }> = [];
        for (const entry of entries) {
          if (entry.isMain === true || entry.prunable === true || entry.lockReason !== undefined) {
            continue;
          }
          const realEntryPath = yield* resolvePath(entry.path);
          if (allProjectRealRoots.some((root) => areFilesystemPathsEqual(realEntryPath, root))) {
            continue;
          }
          removable.push({ path: entry.path, realPath: realEntryPath });
        }
        removableWorktreesByProject.set(projectCwd, removable);
      }

      // Pre-resolve non-target threads for WorktreeRemovalGuard's shared ownership check.
      // A thread with worktreePath === null still uses its project's workspaceRoot.
      const nonTargetUsageThreads: Array<WorktreeUsageThread> = [];
      for (const row of nonTargetThreads) {
        const configuredCheckout = row.worktreePath?.trim() || row.projectWorkspaceRoot?.trim();
        const resolvedWorktree = configuredCheckout ? yield* resolvePath(configuredCheckout) : null;
        const resolvedEffective = row.effectiveCwd?.trim()
          ? yield* resolvePath(row.effectiveCwd.trim())
          : null;
        const resolvedCheckout = row.sessionCheckoutCwd?.trim()
          ? yield* resolvePath(row.sessionCheckoutCwd.trim())
          : null;
        nonTargetUsageThreads.push({
          id: row.threadId,
          worktreePath: resolvedWorktree,
          effectiveCwd: resolvedEffective,
          session:
            row.sessionStatus !== null
              ? { status: row.sessionStatus, checkoutCwd: resolvedCheckout }
              : null,
        });
      }

      // Group eligible worktrees by canonical realPath across the entire batch.
      const orphanedByRealPath = new Map<
        string,
        {
          readonly worktreePath: string;
          readonly projectCwd: string;
          readonly realPath: string;
          readonly threadIds: Set<ThreadId>;
        }
      >();

      for (const row of targetThreads) {
        const trimmedWorktree = row.worktreePath?.trim();
        const trimmedRoot = row.projectWorkspaceRoot?.trim();
        if (!trimmedWorktree || !trimmedRoot || row.worktreeOriginJson !== null) {
          continue;
        }
        const projectRemovable = removableWorktreesByProject.get(trimmedRoot) ?? [];
        const candidateRealPath = yield* resolvePath(trimmedWorktree);
        const matched = projectRemovable.find((entry) =>
          areFilesystemPathsEqual(entry.realPath, candidateRealPath),
        );
        if (!matched) {
          continue;
        }
        const blocking = findWorktreeBlockingThreads({
          worktreePath: matched.realPath,
          threads: nonTargetUsageThreads,
        });
        if (blocking.length > 0) {
          continue;
        }
        const key =
          process.platform === "win32" || process.platform === "darwin"
            ? matched.realPath.toLowerCase()
            : matched.realPath;
        const existing = orphanedByRealPath.get(key);
        if (existing) {
          existing.threadIds.add(row.threadId);
        } else {
          orphanedByRealPath.set(key, {
            worktreePath: matched.path,
            projectCwd: trimmedRoot,
            realPath: matched.realPath,
            threadIds: new Set([row.threadId]),
          });
        }
      }

      // Include any other target thread in the batch (including borrowed-worktree
      // threads) that also points at a candidate worktree, so removal waits for
      // every referencing batch thread to succeed.
      if (orphanedByRealPath.size > 0) {
        for (const row of targetThreads) {
          const paths = [
            row.worktreePath?.trim() || row.projectWorkspaceRoot?.trim(),
            row.effectiveCwd?.trim(),
            row.sessionStatus !== null && row.sessionStatus !== "stopped"
              ? row.sessionCheckoutCwd?.trim()
              : undefined,
          ].filter((value): value is string => Boolean(value));
          for (const candidatePath of paths) {
            const realCandidate = yield* resolvePath(candidatePath);
            for (const entry of orphanedByRealPath.values()) {
              if (areFilesystemPathsEqual(entry.realPath, realCandidate)) {
                entry.threadIds.add(row.threadId);
              }
            }
          }
        }
      }

      const worktreeDeadlineMs = Date.now() + WORKTREE_TOTAL_TIME_BUDGET_MS;
      const results: Array<OrchestrationOrphanedWorktreeEstimate> = [];
      for (const entry of orphanedByRealPath.values()) {
        if (!input.includeWorktrees) {
          results.push({
            worktreePath: entry.worktreePath,
            projectCwd: entry.projectCwd,
            bytes: null,
            bytesPartial: false,
            threadIds: [...entry.threadIds],
          });
          continue;
        }
        if (Date.now() >= worktreeDeadlineMs) {
          results.push({
            worktreePath: entry.worktreePath,
            projectCwd: entry.projectCwd,
            bytes: 0,
            bytesPartial: true,
            threadIds: [...entry.threadIds],
          });
          continue;
        }
        const measured = yield* Effect.promise(() =>
          measurePathBytes(entry.realPath, {
            maxEntries: WORKTREE_MAX_ENTRIES_PER_DIR,
            deadlineMs: worktreeDeadlineMs,
          }),
        );
        if (!measured.exists) {
          continue;
        }
        results.push({
          worktreePath: entry.worktreePath,
          projectCwd: entry.projectCwd,
          bytes: measured.bytes,
          bytesPartial: measured.partial,
          threadIds: [...entry.threadIds],
        });
      }

      return results;
    });

  const estimateThreadStorage: ThreadStorageEstimatorShape["estimateThreadStorage"] = Effect.fn(
    "ThreadStorageEstimator.estimateThreadStorage",
  )(function* (input) {
    const requestedIds = [...new Set(input.threadIds)];
    const nowMs = Date.now();
    pruneEstimateCache(nowMs);
    const databaseAutoReclaimsSpace = yield* readAutoVacuumIncremental;

    if (requestedIds.length === 0) {
      const estimateToken = randomUUID();
      estimateCache.set(estimateToken, {
        createdAtMs: nowMs,
        databaseAutoReclaimsSpace,
        databaseBytesPartial: false,
        immediateFiles: [],
        sweepableFiles: [],
        databaseByThread: new Map(),
        unmeasuredProviderThreadIds: new Set(),
        orphanedWorktrees: [],
      });
      return {
        estimateToken,
        threadCount: 0,
        fileBytes: 0,
        databaseBytes: 0,
        databaseBytesPartial: false,
        databaseAutoReclaimsSpace,
        unmeasuredProviderCount: 0,
        orphanedWorktrees: [],
      } satisfies OrchestrationEstimateThreadStorageResult;
    }

    const [allThreads, allProjects] = yield* Effect.all([
      readNonDeletedThreads,
      readNonDeletedProjects,
    ]).pipe(
      Effect.mapError(
        (cause) =>
          new OrchestrationEstimateThreadStorageError({
            message: "Failed to read threads for storage estimate",
            cause,
          }),
      ),
    );
    const requestedSet = new Set<ThreadId>(requestedIds);
    const validThreadIds = allThreads
      .filter((row) => requestedSet.has(row.threadId))
      .map((row) => row.threadId);
    const validThreadIdSet = new Set<ThreadId>(validThreadIds);

    const [
      attachmentTargets,
      terminalTargets,
      sweepableTargets,
      providerInspection,
      orphanedWorktrees,
    ] = yield* Effect.all([
      measureAttachments(validThreadIds),
      measureTerminalFiles(validThreadIds),
      measureSweepableFiles(validThreadIds, nowMs),
      providerService.inspectThreadStoredSessions
        ? providerService.inspectThreadStoredSessions(validThreadIds).pipe(
            Effect.catchCause(() =>
              Effect.succeed({
                targets: [],
                unmeasuredThreadIds: [] as ReadonlyArray<ThreadId>,
              }),
            ),
          )
        : Effect.succeed({ targets: [], unmeasuredThreadIds: [] as ReadonlyArray<ThreadId> }),
      resolveOrphanedWorktrees({
        allThreads,
        allProjects,
        targetThreadIdSet: validThreadIdSet,
        includeWorktrees: input.includeWorktrees === true,
      }),
    ]);

    // Deduplicate all immediate file/directory targets by resolved path.
    const immediateByPath = new Map<
      string,
      { readonly path: string; bytes: number; readonly threadIds: Set<ThreadId> }
    >();
    for (const target of [
      ...attachmentTargets,
      ...terminalTargets,
      ...providerInspection.targets,
    ]) {
      const canonical = NodePath.resolve(target.path);
      const existing = immediateByPath.get(canonical);
      if (existing) {
        existing.bytes = Math.max(existing.bytes, target.bytes);
        for (const id of target.threadIds) existing.threadIds.add(id);
      } else {
        immediateByPath.set(canonical, {
          path: canonical,
          bytes: target.bytes,
          threadIds: new Set(target.threadIds),
        });
      }
    }
    const immediateFiles: Array<TrackedFileTarget> = [...immediateByPath.values()].map((entry) => ({
      path: entry.path,
      bytes: entry.bytes,
      threadIds: [...entry.threadIds],
    }));

    const sqlDeadlineMs = Date.now() + SQL_TIME_BUDGET_MS;
    const databaseByThread = new Map<ThreadId, ThreadDatabaseMeasurement>();
    let databaseBytes = 0;
    let databaseBytesPartial = false;

    for (const threadId of validThreadIds) {
      if (Date.now() >= sqlDeadlineMs) {
        databaseBytesPartial = true;
        break;
      }
      const maintenance = yield* measureThreadMaintenanceDbBytes(threadId, sqlDeadlineMs).pipe(
        Effect.catchCause(() => Effect.succeed({ bytes: 0, maxEventSequence: 0, partial: true })),
      );
      const mcp = maintenance.partial
        ? { bytes: 0, partial: true }
        : yield* measureThreadMcpAppCallBytes(threadId, sqlDeadlineMs).pipe(
            Effect.catchCause(() => Effect.succeed({ bytes: 0, partial: true })),
          );
      if (maintenance.partial || mcp.partial) {
        databaseBytesPartial = true;
      }
      databaseByThread.set(threadId, {
        maintenanceBytes: maintenance.bytes,
        maxEventSequence: maintenance.maxEventSequence,
        mcpAppCallBytes: mcp.bytes,
      });
      databaseBytes += maintenance.bytes + mcp.bytes;
      if (maintenance.partial || mcp.partial) {
        break;
      }
    }

    const fileBytes =
      immediateFiles.reduce((sum, item) => sum + item.bytes, 0) +
      sweepableTargets.reduce((sum, item) => sum + item.bytes, 0);
    const unmeasuredProviderThreadIds = new Set<ThreadId>(providerInspection.unmeasuredThreadIds);
    const estimateToken = randomUUID();
    estimateCache.set(estimateToken, {
      createdAtMs: nowMs,
      databaseAutoReclaimsSpace,
      databaseBytesPartial,
      immediateFiles,
      sweepableFiles: sweepableTargets,
      databaseByThread,
      unmeasuredProviderThreadIds,
      orphanedWorktrees,
    });
    pruneEstimateCache(nowMs);

    return {
      estimateToken,
      threadCount: validThreadIds.length,
      fileBytes,
      databaseBytes,
      databaseBytesPartial,
      databaseAutoReclaimsSpace,
      unmeasuredProviderCount: unmeasuredProviderThreadIds.size,
      orphanedWorktrees,
    } satisfies OrchestrationEstimateThreadStorageResult;
  });

  const measureDeletedThreadRecovery: ThreadStorageEstimatorShape["measureDeletedThreadRecovery"] =
    Effect.fn("ThreadStorageEstimator.measureDeletedThreadRecovery")(function* (input) {
      pruneEstimateCache(Date.now());
      const snapshot = estimateCache.get(input.estimateToken);
      const databaseAutoReclaimsSpace =
        snapshot?.databaseAutoReclaimsSpace ?? (yield* readAutoVacuumIncremental);

      if (!snapshot) {
        return {
          verified: false,
          freedFileBytes: 0,
          pendingFileBytes: 0,
          remainingFileBytes: 0,
          clearedDatabaseBytes: 0,
          queuedDatabaseBytes: 0,
          databaseBytesPartial: false,
          databaseAutoReclaimsSpace,
          removedWorktreeCount: 0,
          removedWorktreeBytes: 0,
          removedWorktreeBytesPartial: false,
          removedWorktreeBytesUnknownCount: 0,
          unmeasuredProviderCount: 0,
        } satisfies OrchestrationMeasureDeletedThreadRecoveryResult;
      }

      // Give asynchronous thread deletion cleanup (terminal history, provider
      // stored sessions, MCP app calls) a bounded window to finish before checking disk.
      if (Option.isSome(threadDeletionReactorOption)) {
        yield* threadDeletionReactorOption.value.drain.pipe(
          Effect.timeoutOption(DELETION_DRAIN_TIMEOUT),
          Effect.catchCause(() => Effect.void),
        );
      }

      const deletedSet = new Set<ThreadId>(input.deletedThreadIds);
      let freedFileBytes = 0;
      let pendingFileBytes = 0;
      let remainingFileBytes = 0;

      for (const target of snapshot.immediateFiles) {
        if (!target.threadIds.some((id) => deletedSet.has(id))) {
          continue;
        }
        const presence = yield* Effect.promise(() => checkDiskPresence(target.path));
        if (presence === "absent") {
          freedFileBytes += target.bytes;
        } else if (target.threadIds.every((id) => deletedSet.has(id))) {
          // Both "exists" and "unreadable" avoid crediting unverified bytes.
          remainingFileBytes += target.bytes;
        }
      }

      for (const target of snapshot.sweepableFiles) {
        if (!target.threadIds.some((id) => deletedSet.has(id))) {
          continue;
        }
        const presence = yield* Effect.promise(() => checkDiskPresence(target.path));
        if (presence === "absent") {
          freedFileBytes += target.bytes;
        } else if (presence === "exists" && target.threadIds.every((id) => deletedSet.has(id))) {
          pendingFileBytes += target.bytes;
        } else if (
          presence === "unreadable" &&
          target.threadIds.every((id) => deletedSet.has(id))
        ) {
          remainingFileBytes += target.bytes;
        }
      }

      // Check database rows for succeeded deleted threads: mcp_app_calls are
      // deleted immediately by ThreadDeletionReactor, while orchestration
      // events/diffs/activities/media wait for StorageMaintenance unless
      // maintenance already ran.
      const sqlDeadlineMs = Date.now() + SQL_TIME_BUDGET_MS;
      let clearedDatabaseBytes = 0;
      let queuedDatabaseBytes = 0;
      let databaseBytesPartial = snapshot.databaseBytesPartial;

      for (const threadId of deletedSet) {
        const before = snapshot.databaseByThread.get(threadId);
        if (!before) continue;
        if (before.mcpAppCallBytes > 0) {
          if (Date.now() >= sqlDeadlineMs) {
            databaseBytesPartial = true;
          } else {
            const remainingMcp = yield* measureThreadMcpAppCallBytes(threadId, sqlDeadlineMs).pipe(
              Effect.catchCause(() =>
                Effect.succeed({ bytes: before.mcpAppCallBytes, partial: true }),
              ),
            );
            if (remainingMcp.partial) {
              databaseBytesPartial = true;
            } else {
              clearedDatabaseBytes += Math.max(0, before.mcpAppCallBytes - remainingMcp.bytes);
            }
          }
        }
        if (before.maintenanceBytes > 0) {
          if (Date.now() >= sqlDeadlineMs) {
            queuedDatabaseBytes += before.maintenanceBytes;
            databaseBytesPartial = true;
            continue;
          }
          const remainingMaintenance = yield* measureThreadMaintenanceDbBytes(
            threadId,
            sqlDeadlineMs,
            before.maxEventSequence,
          ).pipe(
            Effect.catchCause(() =>
              Effect.succeed({
                bytes: before.maintenanceBytes,
                maxEventSequence: before.maxEventSequence,
                partial: true,
              }),
            ),
          );
          if (remainingMaintenance.partial) {
            queuedDatabaseBytes += before.maintenanceBytes;
            databaseBytesPartial = true;
          } else {
            const cleared = Math.max(0, before.maintenanceBytes - remainingMaintenance.bytes);
            clearedDatabaseBytes += cleared;
            queuedDatabaseBytes += Math.min(before.maintenanceBytes, remainingMaintenance.bytes);
          }
        }
      }

      // Verify only worktrees that came from this estimate snapshot and were
      // confirmed absent (`ENOENT` / `ENOTDIR`) on disk.
      const requestedRemovedWorktrees = input.removedWorktreePaths ?? [];
      let removedWorktreeCount = 0;
      let removedWorktreeBytes = 0;
      let removedWorktreeBytesPartial = false;
      let removedWorktreeBytesUnknownCount = 0;

      for (const worktree of snapshot.orphanedWorktrees) {
        const wasRequestedRemoved = requestedRemovedWorktrees.some((removedPath) =>
          areFilesystemPathsEqual(removedPath, worktree.worktreePath),
        );
        if (!wasRequestedRemoved) continue;
        const presence = yield* Effect.promise(() => checkDiskPresence(worktree.worktreePath));
        if (presence !== "absent") continue;
        removedWorktreeCount += 1;
        if (worktree.bytes === null) {
          removedWorktreeBytesUnknownCount += 1;
        } else {
          removedWorktreeBytes += worktree.bytes;
          if (worktree.bytesPartial) {
            removedWorktreeBytesPartial = true;
          }
        }
      }

      let unmeasuredProviderCount = 0;
      for (const threadId of deletedSet) {
        if (snapshot.unmeasuredProviderThreadIds.has(threadId)) {
          unmeasuredProviderCount += 1;
        }
      }

      estimateCache.delete(input.estimateToken);

      return {
        verified: true,
        freedFileBytes,
        pendingFileBytes,
        remainingFileBytes,
        clearedDatabaseBytes,
        queuedDatabaseBytes,
        databaseBytesPartial,
        databaseAutoReclaimsSpace,
        removedWorktreeCount,
        removedWorktreeBytes,
        removedWorktreeBytesPartial,
        removedWorktreeBytesUnknownCount,
        unmeasuredProviderCount,
      } satisfies OrchestrationMeasureDeletedThreadRecoveryResult;
    });

  return {
    estimateThreadStorage,
    measureDeletedThreadRecovery,
  } satisfies ThreadStorageEstimatorShape;
});

export const ThreadStorageEstimatorLive = Layer.effect(
  ThreadStorageEstimator,
  makeThreadStorageEstimator,
);
