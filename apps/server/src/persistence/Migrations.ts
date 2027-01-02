/**
 * MigrationsLive - Migration runner with inline loader
 *
 * Uses Migrator.make with fromRecord to define migrations inline.
 * All migrations are statically imported - no dynamic file system loading.
 *
 * Migrations run automatically when the MigrationLayer is provided,
 * ensuring the database schema is always up-to-date before the application starts.
 */

import os from "node:os";

import {
  MIGRATIONS_COMPLETE_LOG_PREFIX,
  MIGRATION_FINISHED_LOG_PREFIX,
  MIGRATION_RUNNING_LOG_PREFIX,
} from "@threadlines/contracts";
import * as Migrator from "effect/sql/Migrator";
import * as Duration from "effect/Duration";
import * as Schedule from "effect/Schedule";
import * as SqlClient from "effect/sql/SqlClient";
import * as Layer from "effect/Layer";
import * as Effect from "effect/Effect";

import type { DatabaseReadAheadResult } from "./readDatabaseFileAhead.ts";

// Import all migrations statically
import Migration0001 from "./Migrations/001_OrchestrationEvents.ts";
import Migration0002 from "./Migrations/002_OrchestrationCommandReceipts.ts";
import Migration0003 from "./Migrations/003_CheckpointDiffBlobs.ts";
import Migration0004 from "./Migrations/004_ProviderSessionRuntime.ts";
import Migration0005 from "./Migrations/005_Projections.ts";
import Migration0006 from "./Migrations/006_ProjectionThreadSessionRuntimeModeColumns.ts";
import Migration0007 from "./Migrations/007_ProjectionThreadMessageAttachments.ts";
import Migration0008 from "./Migrations/008_ProjectionThreadActivitySequence.ts";
import Migration0009 from "./Migrations/009_ProviderSessionRuntimeMode.ts";
import Migration0010 from "./Migrations/010_ProjectionThreadsRuntimeMode.ts";
import Migration0011 from "./Migrations/011_OrchestrationThreadCreatedRuntimeMode.ts";
import Migration0012 from "./Migrations/012_ProjectionThreadsInteractionMode.ts";
import Migration0013 from "./Migrations/013_ProjectionThreadProposedPlans.ts";
import Migration0014 from "./Migrations/014_ProjectionThreadProposedPlanImplementation.ts";
import Migration0015 from "./Migrations/015_ProjectionTurnsSourceProposedPlan.ts";
import Migration0016 from "./Migrations/016_CanonicalizeModelSelections.ts";
import Migration0017 from "./Migrations/017_ProjectionThreadsArchivedAt.ts";
import Migration0018 from "./Migrations/018_ProjectionThreadsArchivedAtIndex.ts";
import Migration0019 from "./Migrations/019_ProjectionSnapshotLookupIndexes.ts";
import Migration0020 from "./Migrations/020_AuthAccessManagement.ts";
import Migration0021 from "./Migrations/021_AuthSessionClientMetadata.ts";
import Migration0022 from "./Migrations/022_AuthSessionLastConnectedAt.ts";
import Migration0023 from "./Migrations/023_ProjectionThreadShellSummary.ts";
import Migration0024 from "./Migrations/024_BackfillProjectionThreadShellSummary.ts";
import Migration0025 from "./Migrations/025_CleanupInvalidProjectionPendingApprovals.ts";
import Migration0026 from "./Migrations/026_CanonicalizeModelSelectionOptions.ts";
import Migration0027 from "./Migrations/027_ProviderSessionRuntimeInstanceId.ts";
import Migration0028 from "./Migrations/028_ProjectionThreadSessionInstanceId.ts";
import Migration0029 from "./Migrations/029_ProjectionThreadDetailOrderingIndexes.ts";
import Migration0030 from "./Migrations/030_ProjectionThreadShellArchiveIndexes.ts";
import Migration0031 from "./Migrations/031_ProjectionThreadSessionPendingBackgroundTasks.ts";
import Migration0032 from "./Migrations/032_ProjectionThreadsPinnedAt.ts";
import Migration0033 from "./Migrations/033_ProjectionProjectsKind.ts";
import Migration0034 from "./Migrations/034_CommandReceiptAcceptedAtIndex.ts";
import Migration0035 from "./Migrations/035_ProjectionThreadsEffectiveCwd.ts";
import Migration0036 from "./Migrations/036_ProjectionThreadMessageSkills.ts";
import Migration0037 from "./Migrations/037_ProjectionThreadMessageSearch.ts";
import Migration0038 from "./Migrations/038_ProjectionThreadsGoal.ts";
import Migration0039 from "./Migrations/039_ProjectionThreadProposedPlansDismissedAt.ts";
import Migration0040 from "./Migrations/040_ProjectionThreadsVoiceActive.ts";
import Migration0041 from "./Migrations/041_ProjectionThreadsDiffStatBaseline.ts";
import Migration0042 from "./Migrations/042_ProjectionThreadsInboxLifecycle.ts";
import Migration0043 from "./Migrations/043_ProjectionThreadSessionCheckoutCwd.ts";
import Migration0044 from "./Migrations/044_ProjectionThreadsEffectiveCwdSource.ts";
import Migration0045 from "./Migrations/045_SettleStoppedProjectionTurns.ts";
import Migration0046 from "./Migrations/046_ProjectionTurnsCheckpointCompletedAt.ts";
import Migration0047 from "./Migrations/047_ProjectionThreadSubagents.ts";
import Migration0048 from "./Migrations/048_BackfillThreadSubagents.ts";
import Migration0049 from "./Migrations/049_ProjectionThreadSubagentsBackgrounded.ts";
import Migration0050 from "./Migrations/050_ProjectionTranscriptEventSequence.ts";
import Migration0051 from "./Migrations/051_ProjectionThreadsBlockingUserInput.ts";
import Migration0052 from "./Migrations/052_ProjectionThreadsPullRequestAutoFix.ts";
import Migration0053 from "./Migrations/053_ProjectionThreadsPullRequestAutoMerge.ts";
import Migration0054 from "./Migrations/054_ProjectionThreadsLinkedPullRequests.ts";
import Migration0055 from "./Migrations/055_ProjectionThreadsQueuedFollowUps.ts";
import Migration0056 from "./Migrations/056_ProjectionRoomParticipants.ts";
import Migration0057 from "./Migrations/057_ProjectionTurnsThreadDiffStat.ts";
import Migration0058 from "./Migrations/058_ProjectionThreadSessionAwaitedBackgroundTasks.ts";
import Migration0059 from "./Migrations/059_ProjectionRoomSideTurns.ts";
import Migration0060 from "./Migrations/060_ProjectionRoomAgentRole.ts";
import Migration0061 from "./Migrations/061_ProjectionRoomAgentRequests.ts";
import Migration0062 from "./Migrations/062_ProjectionRoomAgentInvites.ts";
import Migration0063 from "./Migrations/063_ProjectionMessageAgentModels.ts";
import Migration0064 from "./Migrations/064_ProjectionThreadSessionAwaitedTasks.ts";
import Migration0065 from "./Migrations/065_RelayDevices.ts";
import Migration0066 from "./Migrations/066_ProjectionThreadLineage.ts";
import Migration0067 from "./Migrations/067_ProjectionThreadSubagentsProvider.ts";
import Migration0068 from "./Migrations/068_OrchestrationEventsMaintenanceIndex.ts";
import Migration0069 from "./Migrations/069_ProjectionThreadPages.ts";
import Migration0070 from "./Migrations/070_ProjectionThreadActivityKindIndexes.ts";
import Migration0071 from "./Migrations/071_ProjectionThreadsClearSubagentCwd.ts";
import Migration0072 from "./Migrations/072_ProjectionThreadCommands.ts";
import Migration0073 from "./Migrations/073_ProjectionWorkflowRuns.ts";
import Migration0074 from "./Migrations/074_ProjectionThreadsCheckBacks.ts";
import Migration0075 from "./Migrations/075_McpAppCalls.ts";
import Migration0076 from "./Migrations/076_ProjectionThreadsDismissedPullRequests.ts";
import Migration0077 from "./Migrations/077_ProjectionThreadSubagentsRepairClaudeRows.ts";
import Migration0078 from "./Migrations/078_ComputerLinks.ts";
import Migration0079 from "./Migrations/079_ComputerLinkPinnedEnvironment.ts";
import Migration0080 from "./Migrations/080_LinkStopsOwed.ts";
import Migration0081 from "./Migrations/081_ScheduledTasks.ts";
import Migration0082 from "./Migrations/082_ThreadMoves.ts";
import Migration0083 from "./Migrations/083_ProjectionThreadSessionStartup.ts";
import Migration0084 from "./Migrations/084_ProjectSetups.ts";
import Migration0085 from "./Migrations/085_RelayHooks.ts";
import Migration0086 from "./Migrations/086_EventTasks.ts";
import Migration0087 from "./Migrations/087_ProjectionThreadMessagesSentFrom.ts";
import Migration0088 from "./Migrations/088_PushAlerts.ts";
import Migration0089 from "./Migrations/089_OutsideAgents.ts";
import Migration0090 from "./Migrations/090_AuthSessionClientName.ts";
import Migration0091 from "./Migrations/091_ProjectionThreadSessionErrorState.ts";
import Migration0092 from "./Migrations/092_UsageLimitContinueAtReset.ts";
import Migration0093 from "./Migrations/093_OutsideAgentAssistants.ts";
import Migration0094 from "./Migrations/094_AssistantEvents.ts";
import Migration0095 from "./Migrations/095_OutsideWork.ts";
import Migration0096 from "./Migrations/096_AssistantAlertTargets.ts";
import Migration0097 from "./Migrations/097_OutsideAgentAssistantPick.ts";
import Migration0098 from "./Migrations/098_ProjectionThreadSettingsRequests.ts";
import Migration0099 from "./Migrations/099_ProjectionThreadActivityTurnIndex.ts";
import Migration0100 from "./Migrations/100_PhoneAlertControls.ts";
import Migration0101 from "./Migrations/101_AssistantEventSubscriptions.ts";
import Migration0102 from "./Migrations/102_AssistantAlertAsks.ts";
import Migration0103 from "./Migrations/103_OutsideAgentVia.ts";
import Migration0104 from "./Migrations/104_ThemeLibrary.ts";
import Migration0105 from "./Migrations/105_ProjectionThreadMedia.ts";
import Migration0106 from "./Migrations/106_ThemeShowcaseSubmissions.ts";
import Migration0107 from "./Migrations/107_ThemeEntryOffer.ts";
import Migration0108 from "./Migrations/108_ThemePick.ts";
import Migration0109 from "./Migrations/109_ThemeShowcaseTakenBack.ts";
import Migration0110 from "./Migrations/110_ThreadWorktreeOrigin.ts";
import Migration0111 from "./Migrations/111_ThreadPendingMove.ts";
import Migration0112 from "./Migrations/112_ThreadMoveBatches.ts";
import Migration0113 from "./Migrations/113_LinkMoveStagedApproval.ts";
import Migration0114 from "./Migrations/114_LinkMoveAbortCode.ts";
import Migration0115 from "./Migrations/115_ThreadNativeSession.ts";
import Migration0116 from "./Migrations/116_ProjectLeadThread.ts";
import Migration0117 from "./Migrations/117_ThreadMoveCarry.ts";
import Migration0118 from "./Migrations/118_SessionStopRequestedTurn.ts";
import Migration0119 from "./Migrations/119_LinkMoveFamilies.ts";
import Migration0120 from "./Migrations/120_ThreadAdoptedFromLink.ts";
import Migration0121 from "./Migrations/121_ProjectionThreadSecretRequests.ts";
import Migration0122 from "./Migrations/122_ProjectBriefs.ts";
import Migration0123 from "./Migrations/123_ProjectNotes.ts";
import Migration0124 from "./Migrations/124_ChildAccessAndStopColumns.ts";
import Migration0125 from "./Migrations/125_ThemeShowcaseUpdateBaseSha.ts";
import Migration0126 from "./Migrations/126_DropRedundantIndexes.ts";
import Migration0127 from "./Migrations/127_ProjectionRoomMainParticipant.ts";
import Migration0128 from "./Migrations/128_StandbyWorktrees.ts";
import Migration0129 from "./Migrations/129_PullRequestViewedFiles.ts";
import Migration0130 from "./Migrations/130_IssuesSeenWatermarks.ts";
import Migration0131 from "./Migrations/131_StorageMaintenanceCursors.ts";
import Migration0132 from "./Migrations/132_ProjectionTurnsProviderInitiated.ts";
import Migration0134 from "./Migrations/134_FleetUpdates.ts";
import Migration0133 from "./Migrations/133_ProjectionThreadPeerMessages.ts";
import Migration0135 from "./Migrations/135_ProjectionThreadRequesterQuestions.ts";
import Migration0136 from "./Migrations/136_ProjectionThreadSessionUsageLimitIndex.ts";
import Migration0137 from "./Migrations/137_StorageMaintenanceCompactionAndReceipts.ts";
import Migration0138 from "./Migrations/138_ProjectionThreadVerification.ts";
import Migration0139 from "./Migrations/139_FleetForceUpdates.ts";
import Migration0140 from "./Migrations/140_ProjectionThreadActionReviews.ts";
import Migration0141 from "./Migrations/141_PullRequestReceipts.ts";
import Migration0142 from "./Migrations/142_WorktreePorts.ts";
import Migration0143 from "./Migrations/143_ProjectionThreadMessagesPastedRanges.ts";
import Migration0144 from "./Migrations/144_CiFailures.ts";
import Migration0145 from "./Migrations/145_StorageMaintenanceNewestReading.ts";
import Migration0146 from "./Migrations/146_ProjectionThreadMessagesHeadline.ts";
import Migration0147 from "./Migrations/147_RestartContinues.ts";
import Migration0148 from "./Migrations/148_CiFailureRunEnd.ts";
import Migration0149 from "./Migrations/149_ProjectionThreadPlacement.ts";
import Migration0150 from "./Migrations/150_ProjectionThreadMessageRemovedPictures.ts";
import Migration0151 from "./Migrations/151_CiHistory.ts";
import Migration0152 from "./Migrations/152_PullRequestWatches.ts";
import Migration0153 from "./Migrations/153_ProjectionThreadSessionLeftRunningTasks.ts";
import Migration0154 from "./Migrations/154_ProjectionThreadSessionOtherAgentsTasks.ts";
import Migration0155 from "./Migrations/155_ChatReads.ts";
import Migration0156 from "./Migrations/156_ScheduledAttention.ts";

/**
 * Migration loader with all migrations defined inline.
 *
 * Key format: "{id}_{name}" where:
 * - id: numeric migration ID (determines execution order)
 * - name: descriptive name for the migration
 *
 * Uses Migrator.fromRecord which parses the key format and
 * returns migrations sorted by ID.
 */
export const migrationEntries = [
  [1, "OrchestrationEvents", Migration0001],
  [2, "OrchestrationCommandReceipts", Migration0002],
  [3, "CheckpointDiffBlobs", Migration0003],
  [4, "ProviderSessionRuntime", Migration0004],
  [5, "Projections", Migration0005],
  [6, "ProjectionThreadSessionRuntimeModeColumns", Migration0006],
  [7, "ProjectionThreadMessageAttachments", Migration0007],
  [8, "ProjectionThreadActivitySequence", Migration0008],
  [9, "ProviderSessionRuntimeMode", Migration0009],
  [10, "ProjectionThreadsRuntimeMode", Migration0010],
  [11, "OrchestrationThreadCreatedRuntimeMode", Migration0011],
  [12, "ProjectionThreadsInteractionMode", Migration0012],
  [13, "ProjectionThreadProposedPlans", Migration0013],
  [14, "ProjectionThreadProposedPlanImplementation", Migration0014],
  [15, "ProjectionTurnsSourceProposedPlan", Migration0015],
  [16, "CanonicalizeModelSelections", Migration0016],
  [17, "ProjectionThreadsArchivedAt", Migration0017],
  [18, "ProjectionThreadsArchivedAtIndex", Migration0018],
  [19, "ProjectionSnapshotLookupIndexes", Migration0019],
  [20, "AuthAccessManagement", Migration0020],
  [21, "AuthSessionClientMetadata", Migration0021],
  [22, "AuthSessionLastConnectedAt", Migration0022],
  [23, "ProjectionThreadShellSummary", Migration0023],
  [24, "BackfillProjectionThreadShellSummary", Migration0024],
  [25, "CleanupInvalidProjectionPendingApprovals", Migration0025],
  [26, "CanonicalizeModelSelectionOptions", Migration0026],
  [27, "ProviderSessionRuntimeInstanceId", Migration0027],
  [28, "ProjectionThreadSessionInstanceId", Migration0028],
  [29, "ProjectionThreadDetailOrderingIndexes", Migration0029],
  [30, "ProjectionThreadShellArchiveIndexes", Migration0030],
  [31, "ProjectionThreadSessionPendingBackgroundTasks", Migration0031],
  [32, "ProjectionThreadsPinnedAt", Migration0032],
  [33, "ProjectionProjectsKind", Migration0033],
  [34, "CommandReceiptAcceptedAtIndex", Migration0034],
  [35, "ProjectionThreadsEffectiveCwd", Migration0035],
  [36, "ProjectionThreadMessageSkills", Migration0036],
  [37, "ProjectionThreadMessageSearch", Migration0037],
  [38, "ProjectionThreadsGoal", Migration0038],
  [39, "ProjectionThreadProposedPlansDismissedAt", Migration0039],
  [40, "ProjectionThreadsVoiceActive", Migration0040],
  [41, "ProjectionThreadsDiffStatBaseline", Migration0041],
  [42, "ProjectionThreadsInboxLifecycle", Migration0042],
  [43, "ProjectionThreadSessionCheckoutCwd", Migration0043],
  [44, "ProjectionThreadsEffectiveCwdSource", Migration0044],
  [45, "SettleStoppedProjectionTurns", Migration0045],
  [46, "ProjectionTurnsCheckpointCompletedAt", Migration0046],
  [47, "ProjectionThreadSubagents", Migration0047],
  [48, "BackfillThreadSubagents", Migration0048],
  [49, "ProjectionThreadSubagentsBackgrounded", Migration0049],
  [50, "ProjectionTranscriptEventSequence", Migration0050],
  [51, "ProjectionThreadsBlockingUserInput", Migration0051],
  [52, "ProjectionThreadsPullRequestAutoFix", Migration0052],
  [53, "ProjectionThreadsPullRequestAutoMerge", Migration0053],
  [54, "ProjectionThreadsLinkedPullRequests", Migration0054],
  [55, "ProjectionThreadsQueuedFollowUps", Migration0055],
  [56, "ProjectionRoomParticipants", Migration0056],
  [57, "ProjectionTurnsThreadDiffStat", Migration0057],
  [58, "ProjectionThreadSessionAwaitedBackgroundTasks", Migration0058],
  [59, "ProjectionRoomSideTurns", Migration0059],
  [60, "ProjectionRoomAgentRole", Migration0060],
  [61, "ProjectionRoomAgentRequests", Migration0061],
  [62, "ProjectionRoomAgentInvites", Migration0062],
  [63, "ProjectionMessageAgentModels", Migration0063],
  [64, "ProjectionThreadSessionAwaitedTasks", Migration0064],
  [65, "RelayDevices", Migration0065],
  [66, "ProjectionThreadLineage", Migration0066],
  [67, "ProjectionThreadSubagentsProvider", Migration0067],
  [68, "OrchestrationEventsMaintenanceIndex", Migration0068],
  [69, "ProjectionThreadPages", Migration0069],
  [70, "ProjectionThreadActivityKindIndexes", Migration0070],
  [71, "ProjectionThreadsClearSubagentCwd", Migration0071],
  [72, "ProjectionThreadCommands", Migration0072],
  [73, "ProjectionWorkflowRuns", Migration0073],
  [74, "ProjectionThreadsCheckBacks", Migration0074],
  [75, "McpAppCalls", Migration0075],
  [76, "ProjectionThreadsDismissedPullRequests", Migration0076],
  [77, "ProjectionThreadSubagentsRepairClaudeRows", Migration0077],
  [78, "ComputerLinks", Migration0078],
  [79, "ComputerLinkPinnedEnvironment", Migration0079],
  [80, "LinkStopsOwed", Migration0080],
  [81, "ScheduledTasks", Migration0081],
  [82, "ThreadMoves", Migration0082],
  [83, "ProjectionThreadSessionStartup", Migration0083],
  [84, "ProjectSetups", Migration0084],
  [85, "RelayHooks", Migration0085],
  [86, "EventTasks", Migration0086],
  [87, "ProjectionThreadMessagesSentFrom", Migration0087],
  [88, "PushAlerts", Migration0088],
  [89, "OutsideAgents", Migration0089],
  [90, "AuthSessionClientName", Migration0090],
  [91, "ProjectionThreadSessionErrorState", Migration0091],
  [92, "UsageLimitContinueAtReset", Migration0092],
  [93, "OutsideAgentAssistants", Migration0093],
  [94, "AssistantEvents", Migration0094],
  [95, "OutsideWork", Migration0095],
  [96, "AssistantAlertTargets", Migration0096],
  [97, "OutsideAgentAssistantPick", Migration0097],
  [98, "ProjectionThreadSettingsRequests", Migration0098],
  [99, "ProjectionThreadActivityTurnIndex", Migration0099],
  [100, "PhoneAlertControls", Migration0100],
  [101, "AssistantEventSubscriptions", Migration0101],
  [102, "AssistantAlertAsks", Migration0102],
  [103, "OutsideAgentVia", Migration0103],
  [104, "ThemeLibrary", Migration0104],
  [105, "ProjectionThreadMedia", Migration0105],
  [106, "ThemeShowcaseSubmissions", Migration0106],
  [107, "ThemeEntryOffer", Migration0107],
  [108, "ThemePick", Migration0108],
  [109, "ThemeShowcaseTakenBack", Migration0109],
  [110, "ThreadWorktreeOrigin", Migration0110],
  [111, "ThreadPendingMove", Migration0111],
  [112, "ThreadMoveBatches", Migration0112],
  [113, "LinkMoveStagedApproval", Migration0113],
  [114, "LinkMoveAbortCode", Migration0114],
  [115, "ThreadNativeSession", Migration0115],
  [116, "ProjectLeadThread", Migration0116],
  [117, "ThreadMoveCarry", Migration0117],
  [118, "SessionStopRequestedTurn", Migration0118],
  [119, "LinkMoveFamilies", Migration0119],
  [120, "ThreadAdoptedFromLink", Migration0120],
  [121, "ProjectionThreadSecretRequests", Migration0121],
  [122, "ProjectBriefs", Migration0122],
  [123, "ProjectNotes", Migration0123],
  [124, "ChildAccessAndStopColumns", Migration0124],
  [125, "ThemeShowcaseUpdateBaseSha", Migration0125],
  [126, "DropRedundantIndexes", Migration0126],
  [127, "ProjectionRoomMainParticipant", Migration0127],
  [128, "StandbyWorktrees", Migration0128],
  [129, "PullRequestViewedFiles", Migration0129],
  [130, "IssuesSeenWatermarks", Migration0130],
  [131, "StorageMaintenanceCursors", Migration0131],
  [132, "ProjectionTurnsProviderInitiated", Migration0132],
  [133, "ProjectionThreadPeerMessages", Migration0133],
  [134, "FleetUpdates", Migration0134],
  [135, "ProjectionThreadRequesterQuestions", Migration0135],
  [136, "ProjectionThreadSessionUsageLimitIndex", Migration0136],
  [137, "StorageMaintenanceCompactionAndReceipts", Migration0137],
  [138, "ProjectionThreadVerification", Migration0138],
  [139, "FleetForceUpdates", Migration0139],
  [140, "ProjectionThreadActionReviews", Migration0140],
  [141, "PullRequestReceipts", Migration0141],
  [142, "WorktreePorts", Migration0142],
  [143, "ProjectionThreadMessagesPastedRanges", Migration0143],
  [144, "CiFailures", Migration0144],
  [145, "StorageMaintenanceNewestReading", Migration0145],
  [146, "ProjectionThreadMessagesHeadline", Migration0146],
  [147, "RestartContinues", Migration0147],
  [148, "CiFailureRunEnd", Migration0148],
  [149, "ProjectionThreadPlacement", Migration0149],
  [150, "ProjectionThreadMessageRemovedPictures", Migration0150],
  [151, "CiHistory", Migration0151],
  [152, "PullRequestWatches", Migration0152],
  [153, "ProjectionThreadSessionLeftRunningTasks", Migration0153],
  [154, "ProjectionThreadSessionOtherAgentsTasks", Migration0154],
  [155, "ChatReads", Migration0155],
  [156, "ScheduledAttention", Migration0156],
] as const;

/** Highest id in the full registry, so the "n of total" count is the real total. */
const latestMigrationId = migrationEntries.reduce((latest, [id]) => Math.max(latest, id), 0);

/**
 * Migrations that read or walk a whole large table or large index B-tree
 * (`orchestration_events`, `projection_thread_activities`,
 * `projection_thread_messages`, `orchestration_command_receipts`): an index
 * built or dropped over one, or an update/backfill no index narrows. Before
 * the first pending one, the runner warms the database file
 * (`readDatabaseFileAhead.ts`, or a bounded `mmap_size` fallback when the file
 * exceeds half of RAM) and raises the SQLite page cache for the run. Add a new
 * migration's id when it does the same.
 */
export const WHOLE_TABLE_MIGRATION_IDS: ReadonlySet<number> = new Set([
  8, 11, 16, 24, 25, 26, 29, 34, 37, 47, 48, 50, 68, 70, 99, 126, 135,
]);

/** Steady-state SQLite page cache set in `Layers/Sqlite.ts` (32 MiB). */
export const DEFAULT_SQLITE_CACHE_SIZE_KIB = 32_768;
/** Cap on the temporary migration page cache boost (128 MiB). */
const MAX_MIGRATION_CACHE_SIZE_KIB = 131_072;
/** Cap on the temporary `mmap_size` fallback when read-ahead is skipped (2 GiB). */
const MAX_MIGRATION_MMAP_BYTES = 2 * 1024 * 1024 * 1024;

/** Bounded page cache boost for heavy migrations: at most 1/32 of RAM, 32..128 MiB. */
export function resolveMigrationCacheSizeKiB(totalMemoryBytes: number): number {
  if (!Number.isFinite(totalMemoryBytes) || totalMemoryBytes <= 0) {
    return DEFAULT_SQLITE_CACHE_SIZE_KIB;
  }
  const shareKiB = Math.floor(totalMemoryBytes / 32 / 1024);
  return Math.max(DEFAULT_SQLITE_CACHE_SIZE_KIB, Math.min(MAX_MIGRATION_CACHE_SIZE_KIB, shareKiB));
}

/** Bounded `mmap_size` fallback when a DB exceeds the 50% RAM read-ahead cap. */
export function resolveMigrationMmapBytes(fileBytes: number, totalMemoryBytes: number): number {
  if (
    !Number.isFinite(fileBytes) ||
    fileBytes <= 0 ||
    !Number.isFinite(totalMemoryBytes) ||
    totalMemoryBytes <= 0
  ) {
    return 0;
  }
  const memoryShare = Math.floor(totalMemoryBytes * 0.25);
  return Math.max(0, Math.min(Math.floor(fileBytes), memoryShare, MAX_MIGRATION_MMAP_BYTES));
}

/** A duration for the logs, to the millisecond. */
const formatMillis = (millis: number) =>
  millis < 1 ? "under 1ms" : Duration.format(Duration.millis(Math.round(millis)));

const readCpuMillis = () => {
  const usage = process.cpuUsage();
  return (usage.user + usage.system) / 1000;
};

/** Max retries when another process holds SQLite's write lock during a long migration. */
const SQLITE_BUSY_RETRY_ATTEMPTS = 240;
const SQLITE_BUSY_RETRY_DELAY = Duration.millis(250);

function isSqliteBusyError(error: unknown, depth = 0): boolean {
  if (depth > 6 || error === null || error === undefined) return false;
  if (typeof error === "string") {
    return /SQLITE_BUSY|SQLITE_LOCKED|database is locked|database table is locked/i.test(error);
  }
  if (typeof error !== "object") return false;
  const candidate = error as {
    readonly code?: unknown;
    readonly errstr?: unknown;
    readonly message?: unknown;
    readonly cause?: unknown;
    readonly reason?: unknown;
  };
  if (
    isSqliteBusyError(candidate.code, depth + 1) ||
    isSqliteBusyError(candidate.errstr, depth + 1) ||
    isSqliteBusyError(candidate.message, depth + 1)
  ) {
    return true;
  }
  return (
    isSqliteBusyError(candidate.cause, depth + 1) || isSqliteBusyError(candidate.reason, depth + 1)
  );
}

export interface RunMigrationsOptions {
  readonly toMigrationInclusive?: number | undefined;
  /**
   * Brings the database file into the system's file cache
   * (`readDatabaseFileAhead.ts`). Runs at most once, before the first pending
   * migration in WHOLE_TABLE_MIGRATION_IDS. An in-memory database has none.
   */
  readonly readAhead?: Effect.Effect<DatabaseReadAheadResult | void> | undefined;
}

/**
 * Run all pending migrations, committing each migration in its own transaction.
 *
 * Creates the migrations tracking table (`effect_sql_migrations`) if it doesn't
 * exist, then runs any migrations with ID greater than the latest recorded
 * migration. Per-migration commits keep completed steps if the user quits
 * partway through a multi-nightly catch-up, keep WAL commits bounded, and make
 * each migration's logged duration include its commit.
 *
 * @returns Effect containing array of executed `[id, name]` tuples
 */
export const runMigrations = Effect.fn("runMigrations")(function* ({
  toMigrationInclusive,
  readAhead,
}: RunMigrationsOptions = {}) {
  const sql = yield* SqlClient.SqlClient;

  yield* Effect.log(
    toMigrationInclusive === undefined
      ? "Running all migrations..."
      : `Running migrations 1 through ${toMigrationInclusive}...`,
  );

  yield* sql`
    CREATE TABLE IF NOT EXISTS effect_sql_migrations (
      migration_id integer PRIMARY KEY NOT NULL,
      created_at datetime NOT NULL DEFAULT current_timestamp,
      name VARCHAR(255) NOT NULL
    )
  `;

  const latestRows = yield* sql<{ readonly migration_id: number | bigint }>`
    SELECT migration_id
    FROM effect_sql_migrations
    ORDER BY migration_id DESC
    LIMIT 1
  `;
  const latestRecordedId = Number(latestRows[0]?.migration_id ?? 0);

  const pending = migrationEntries.filter(
    ([id]) =>
      id > latestRecordedId && (toMigrationInclusive === undefined || id <= toMigrationInclusive),
  );

  if (pending.length === 0) {
    yield* Effect.log(MIGRATIONS_COMPLETE_LOG_PREFIX);
    return [] as ReadonlyArray<readonly [id: number, name: string]>;
  }

  let preparedHeavy = false;
  let appliedCacheBoost = false;
  let appliedMmap = false;
  let previousMmapBytes = 0;
  const executedMigrations: Array<readonly [id: number, name: string]> = [];

  const prepareForHeavyMigration = Effect.gen(function* () {
    if (preparedHeavy) return;
    preparedHeavy = true;
    const readAheadResult = readAhead ? yield* readAhead : undefined;
    const migrationCacheKiB = resolveMigrationCacheSizeKiB(os.totalmem());
    if (migrationCacheKiB > DEFAULT_SQLITE_CACHE_SIZE_KIB) {
      yield* sql.unsafe(`PRAGMA cache_size = -${migrationCacheKiB};`);
      appliedCacheBoost = true;
    }
    if (
      readAheadResult !== undefined &&
      typeof readAheadResult === "object" &&
      readAheadResult.status === "skipped-large"
    ) {
      const mmapBytes = resolveMigrationMmapBytes(
        readAheadResult.fileBytes,
        readAheadResult.totalMemoryBytes,
      );
      const currentMmapRows = yield* sql<{ readonly mmap_size: number }>`PRAGMA mmap_size`.pipe(
        Effect.orElseSucceed(() => [] as ReadonlyArray<{ readonly mmap_size: number }>),
      );
      previousMmapBytes = Math.max(0, Number(currentMmapRows[0]?.mmap_size ?? 0));
      if (mmapBytes > previousMmapBytes) {
        yield* sql.unsafe(`PRAGMA mmap_size = ${mmapBytes};`);
        appliedMmap = true;
        yield* Effect.log(
          `Enabled temporary mmap_size (${Math.round(mmapBytes / (1024 * 1024))} MB) for database migration`,
        );
      }
    }
  });

  const restorePragmas = Effect.gen(function* () {
    if (appliedCacheBoost) {
      yield* sql
        .unsafe(`PRAGMA cache_size = -${DEFAULT_SQLITE_CACHE_SIZE_KIB};`)
        .pipe(Effect.ignore);
    }
    if (appliedMmap) {
      yield* sql.unsafe(`PRAGMA mmap_size = ${previousMmapBytes};`).pipe(Effect.ignore);
    }
  });

  const [totalDuration] = yield* Effect.timed(
    Effect.forEach(
      pending,
      ([id, name, migration], index) =>
        Effect.gen(function* () {
          const step = index + 1;
          yield* Effect.log(
            `${MIGRATION_RUNNING_LOG_PREFIX}${id}_${name} (${id} of ${latestMigrationId}) [step ${step} of ${pending.length}]`,
          ).pipe(
            Effect.annotateLogs({
              migration_id: String(id),
              migration_name: name,
              migration_step: String(step),
              migration_total: String(pending.length),
            }),
          );

          const cpuBefore = readCpuMillis();
          const [stepDuration, applied] = yield* Effect.timed(
            Effect.gen(function* () {
              // After the running line above so desktop progress and duration
              // include read-ahead, pragma setup, SQL execution, and commit.
              if (WHOLE_TABLE_MIGRATION_IDS.has(id)) {
                yield* prepareForHeavyMigration;
              }
              return yield* sql
                .withTransaction(
                  Effect.gen(function* () {
                    // INSERT OR IGNORE acquires SQLite's write lock up front
                    // and detects if another runner already committed this id.
                    yield* sql`
                      INSERT OR IGNORE INTO effect_sql_migrations (migration_id, name)
                      VALUES (${id}, ${name})
                    `;
                    const changed = yield* sql<{ readonly count: number }>`
                      SELECT changes() AS count
                    `;
                    if ((changed[0]?.count ?? 0) === 0) {
                      return false;
                    }
                    yield* migration;
                    return true;
                  }),
                )
                .pipe(
                  // If another server holds the write lock for longer than
                  // SQLite's busy_timeout (for example during a heavy index
                  // build or drop), retry after rollback instead of failing.
                  Effect.retry({
                    schedule: Schedule.spaced(SQLITE_BUSY_RETRY_DELAY),
                    times: SQLITE_BUSY_RETRY_ATTEMPTS,
                    while: (error) => isSqliteBusyError(error),
                  }),
                  Effect.mapError(
                    (error) =>
                      new Migrator.MigrationError({
                        cause: error,
                        kind: "Failed",
                        message: `Migration "${id}_${name}" failed`,
                      }),
                  ),
                );
            }),
          );
          const durationMs = Duration.toMillis(stepDuration);
          const cpuMillis = readCpuMillis() - cpuBefore;
          if (applied) {
            executedMigrations.push([id, name]);
          }
          yield* Effect.log(
            `${MIGRATION_FINISHED_LOG_PREFIX}${id}_${name} in ${formatMillis(durationMs)} (${Math.round(durationMs)}ms, CPU ${formatMillis(cpuMillis)})${applied ? "" : " (already applied)"}`,
          ).pipe(
            Effect.annotateLogs({
              migration_id: String(id),
              migration_name: name,
            }),
          );
        }).pipe(Effect.withSpan(`Migrator ${id}_${name}`)),
      { discard: true },
    ).pipe(Effect.ensuring(restorePragmas)),
  );

  yield* Effect.log(
    `${MIGRATIONS_COMPLETE_LOG_PREFIX} in ${formatMillis(Duration.toMillis(totalDuration))}`,
  ).pipe(
    Effect.annotateLogs({
      migrations: executedMigrations.map(([id, name]) => `${id}_${name}`),
    }),
  );

  return executedMigrations as ReadonlyArray<readonly [id: number, name: string]>;
});

/**
 * Layer that runs migrations when the layer is built.
 *
 * Use this to ensure migrations run before your application starts.
 * Migrations are run automatically - no separate script is needed.
 *
 * @example
 * ```typescript
 * import { MigrationsLive } from "@acme/db/Migrations"
 * import * as SqliteClient from "@acme/db/SqliteClient"
 *
 * // Migrations run automatically when SqliteClient is provided
 * const AppLayer = MigrationsLive.pipe(
 *   Layer.provideMerge(SqliteClient.layer({ filename: "database.sqlite" }))
 * )
 * ```
 */
export const MigrationsLive = Layer.effectDiscard(runMigrations());
