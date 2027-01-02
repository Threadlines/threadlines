import {
  ChatAttachmentListLenient,
  ChatSkillReferenceList,
  CheckpointRef,
  IsoDateTime,
  LeadPassCeiling,
  MessageId,
  NonNegativeInt,
  OrchestrationCheckpointFile,
  OrchestrationProjectCatalogSnapshot,
  OrchestrationProposedPlanId,
  OrchestrationReadModel,
  OrchestrationShellSnapshot,
  OrchestrationThread,
  ProjectScript,
  TurnId,
  type OrchestrationCheckpointSummary,
  type OrchestrationLatestTurn,
  type OrchestrationMessage,
  type OrchestrationProjectShell,
  type OrchestrationProposedPlan,
  type OrchestrationAgentPage,
  OrchestrationCommandRequest,
  OrchestrationCommandRun,
  type OrchestrationProject,
  type OrchestrationSession,
  type OrchestrationSubagent,
  type OrchestrationWorkflowRun,
  type OrchestrationThreadActivity,
  OrchestrationThreadDiffStat,
  type OrchestrationThreadDoneOverride,
  type OrchestrationThreadShell,
  type ThreadEffectiveCwdSource,
  MessageAgentModel,
  MessageComposer,
  MessagePastedRanges,
  MessageSentFrom,
  MessageTrigger,
  ModelSelection,
  OrchestrationCheckBack,
  OrchestrationThreadGoal,
  OrchestrationThreadVerificationState,
  SidebarVerificationStatus,
  OrchestrationQueuedFollowUp,
  OrchestrationThreadLinkedPullRequest,
  OrchestrationThreadParticipant,
  PositiveInt,
  OrchestrationRoomContextCursor,
  OrchestrationSideTurn,
  SideTurnId,
  ProjectId,
  ThreadId,
  WorktreeVariables,
  ThreadParticipantId,
  EMPTY_AGENT_REQUEST_STATE,
  EMPTY_CHILD_REQUEST_STATE,
  OrchestrationAgentRequestState,
  OrchestrationChildRequestState,
  OrchestrationSecretRequest,
  PeerMessageState,
  OrchestrationSettingsChangeRequest,
  OrchestrationAwaitedBackgroundTask,
  OrchestrationRoomAgentTask,
  OrchestrationSessionStartup,
  OrchestrationSessionUsageLimit,
  OrchestrationContinueAtReset,
  RoomAgentMessageKind,
  RoomAgentRef,
  RoomAgentRequestId,
  RoomAgentRequestOutcome,
  RoomAgentInvite,
  ThreadMessageOrigin,
  OrchestrationThreadMove,
  ThreadPendingMove,
  ThreadMovedFrom,
  ThreadMoveOutcome,
  ThreadMoveRestore,
  ThreadAdoptedFromLink,
  ThreadRemoteOrigin,
  ThreadScheduledRun,
  ScheduledAttention,
  ThreadWorktreeOrigin,
  OrchestrationOutsideWork,
  OutsideAgentRef,
  RoomReviewInput,
  TrimmedNonEmptyString,
} from "@threadlines/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlSchema from "effect/sql/SqlSchema";
import type * as Statement from "effect/sql/Statement";
import { normalizeFilesystemPathForComparison } from "@threadlines/shared/path";
import { resolveThreadWorkingCwd } from "@threadlines/shared/threadCwd";
import { awaitingInvite } from "@threadlines/shared/roomAgentRequests";
import { liveSideTurnFields } from "@threadlines/shared/sideTurns";
import { hasPendingSettingsChange } from "@threadlines/shared/settingsChangeState";
import { hasPendingSecretRequest } from "@threadlines/shared/secretRequestState";
import {
  THREAD_ACTION_ANSWERED,
  THREAD_ACTION_REQUESTED,
} from "@threadlines/shared/threadActionRequest";
import {
  awaitedChildRequestCount,
  hasPendingChildApproval,
  remoteChildrenOf,
  remoteChildStartsOf,
  localChildStartsOf,
} from "@threadlines/shared/childThreads";
import { MAX_THREAD_ACTIVITIES, MAX_THREAD_MESSAGES } from "@threadlines/shared/threadLimits";
import {
  APPROVAL_ACTIVITY_KINDS,
  collectOpenPendingRequests,
  USER_INPUT_ACTIVITY_KINDS,
} from "@threadlines/shared/pendingRequests";
import { roomAgentKey } from "@threadlines/shared/threadParticipants";
import { compareTranscriptOrder } from "@threadlines/shared/transcriptOrder";
import {
  MAX_THREAD_COMMAND_REQUESTS,
  MAX_THREAD_COMMAND_RUNS,
} from "@threadlines/shared/commandRuns";
import {
  MAX_RETAINED_PLAN_UPDATES,
  PROMPT_SUGGESTION_ACTIVITY_KIND,
  retainThreadActivities,
} from "@threadlines/shared/threadActivityRetention";

import {
  isPersistenceError,
  toPersistenceDecodeError,
  toPersistenceSqlError,
  type ProjectionRepositoryError,
} from "../../persistence/Errors.ts";
import { SqliteReadWorker } from "../../persistence/readWorker.ts";
import { ProjectionCheckpoint } from "../../persistence/Services/ProjectionCheckpoints.ts";
import { ProjectionProject } from "../../persistence/Services/ProjectionProjects.ts";
import { ProjectionState } from "../../persistence/Services/ProjectionState.ts";
import { ProjectionThreadActivityRepositoryLive } from "../../persistence/Layers/ProjectionThreadActivities.ts";
import {
  ProjectionThreadActivity,
  ProjectionThreadActivityRepository,
} from "../../persistence/Services/ProjectionThreadActivities.ts";
import { ProjectionThreadMessage } from "../../persistence/Services/ProjectionThreadMessages.ts";
import { MAX_THREAD_AGENT_PAGES } from "@threadlines/shared/agentPages";
import { ProjectionThreadProposedPlan } from "../../persistence/Services/ProjectionThreadProposedPlans.ts";
import {
  ProjectionThreadPageDbRowSchema,
  projectionThreadPageFromDbRow,
} from "../../persistence/Layers/ProjectionThreadPages.ts";
import { ProjectionThreadSession } from "../../persistence/Services/ProjectionThreadSessions.ts";
import {
  ProjectionThreadSubagentDbRowSchema,
  toProjectionThreadSubagent,
} from "../../persistence/Layers/ProjectionThreadSubagents.ts";
import { decodeWorkflowRunRows } from "../../persistence/Layers/ProjectionThreadWorkflowRuns.ts";
import {
  ProjectionSideTurnsJson,
  ProjectionThread,
} from "../../persistence/Services/ProjectionThreads.ts";
import { RepositoryIdentityResolver } from "../../project/Services/RepositoryIdentityResolver.ts";
import { ORCHESTRATION_PROJECTOR_NAMES } from "./ProjectionPipeline.ts";
import {
  ProjectionSnapshotQuery,
  type CommandThreadDetails,
  type ProjectionFullThreadDiffContext,
  type ProjectionSnapshotCounts,
  type ProjectionThreadCheckpointContext,
  type ProjectionThreadIngestionContext,
  type ProjectionThreadMoveSummary,
  type ProjectionThreadTurnStartGuard,
  type ProjectionSnapshotQueryShape,
} from "../Services/ProjectionSnapshotQuery.ts";

import { isAutomaticContinue } from "../continueTurns.ts";
import { previousMessageSentFrom } from "../messageSentFrom.ts";
import { readSequenceThenThread } from "../threadDetailSnapshot.ts";

const decodeReadModel = Schema.decodeUnknownEffect(OrchestrationReadModel);
const decodeProjectCatalog = Schema.decodeUnknownEffect(OrchestrationProjectCatalogSnapshot);
const decodeShellSnapshot = Schema.decodeUnknownEffect(OrchestrationShellSnapshot);
const decodeThread = Schema.decodeUnknownEffect(OrchestrationThread);
const ProjectionProjectDbRowSchema = ProjectionProject.mapFields(
  Struct.assign({
    defaultModelSelection: Schema.NullOr(Schema.fromJsonString(ModelSelection)),
    scripts: Schema.fromJsonString(Schema.Array(ProjectScript)),
    phoneAlertsMuted: Schema.BooleanFromBit,
    worktreeVariables: Schema.fromJsonString(WorktreeVariables),
  }),
);
const ProjectionProjectCatalogDbRowSchema = Schema.Struct({
  projectId: ProjectionProject.fields.projectId,
  kind: ProjectionProject.fields.kind,
  title: ProjectionProject.fields.title,
  workspaceRoot: ProjectionProject.fields.workspaceRoot,
  leadThreadId: Schema.NullOr(ThreadId),
  createdAt: ProjectionProject.fields.createdAt,
  updatedAt: ProjectionProject.fields.updatedAt,
  deletedAt: ProjectionProject.fields.deletedAt,
});
/** An agent's invite waits for the user: the thread needs them, like a question. */
const hasAwaitingInvite = (state: OrchestrationAgentRequestState | null | undefined) =>
  state != null && awaitingInvite(state) !== undefined;

type ThreadLineageRow = Pick<
  ProjectionThread,
  | "parentThreadId"
  | "parentTurnId"
  | "attachedToParent"
  | "stopsWithParent"
  | "placedUnderThreadId"
  | "childOrder"
  | "parentAttachmentEpoch"
  | "handedBackAt"
  | "handedBackTurnId"
  | "archivedWithParentAt"
  | "childRequests"
  | "remoteOrigin"
  | "scheduledRun"
  | "scheduledAttention"
  | "worktreeOrigin"
  | "outsideOrigin"
  | "outsideWork"
  | "move"
  | "pendingMove"
  | "movedFrom"
  | "lastMoveOutcome"
  | "moveRestoreOwed"
  | "adoptedFromLink"
  | "historySeedOwed"
  | "historySeedMessageId"
  | "nativeSession"
>;

/** Where the user put a thread in the sidebar, and the order they gave the ones under it. */
const threadPlacementFields = (
  row: Pick<ProjectionThread, "placedUnderThreadId" | "childOrder">,
) => ({
  ...(row.placedUnderThreadId ? { placedUnderThreadId: row.placedUnderThreadId } : {}),
  ...(row.childOrder && row.childOrder.length > 0 ? { childOrder: row.childOrder } : {}),
});

/** Child threads: lineage and family as the decider and the thread detail read them. */
const threadLineageFields = (row: ThreadLineageRow) => ({
  parentThreadId: row.parentThreadId ?? null,
  parentTurnId: row.parentTurnId ?? null,
  attachedToParent: (row.attachedToParent ?? 0) > 0,
  ...((row.stopsWithParent ?? 0) > 0 ? { stopsWithParent: true as const } : {}),
  ...threadPlacementFields(row),
  parentAttachmentEpoch: row.parentAttachmentEpoch ?? 0,
  handedBackAt: row.handedBackAt ?? null,
  handedBackTurnId: row.handedBackTurnId ?? null,
  archivedWithParentAt: row.archivedWithParentAt ?? null,
  childRequests: row.childRequests ?? EMPTY_CHILD_REQUEST_STATE,
  ...(row.remoteOrigin ? { remoteOrigin: row.remoteOrigin } : {}),
  ...(row.adoptedFromLink ? { adoptedFromLink: row.adoptedFromLink } : {}),
  ...(row.scheduledRun ? { scheduledRun: row.scheduledRun } : {}),
  ...(row.scheduledAttention ? { scheduledAttention: row.scheduledAttention } : {}),
  ...(row.worktreeOrigin ? { worktreeOrigin: row.worktreeOrigin } : {}),
  ...(row.outsideOrigin ? { outsideOrigin: row.outsideOrigin } : {}),
  ...(row.outsideWork && row.outsideWork.length > 0 ? { outsideWork: row.outsideWork } : {}),
  ...threadMoveFields(row),
  // What a move that didn't happen owes back: the server's alone, never on a shell.
  ...(row.moveRestoreOwed ? { moveRestoreOwed: row.moveRestoreOwed } : {}),
  ...((row.historySeedOwed ?? 0) > 0 ? { historySeedOwed: true } : {}),
  ...(row.historySeedMessageId ? { historySeedMessageId: row.historySeedMessageId } : {}),
  ...(row.nativeSession ? { nativeSession: row.nativeSession } : {}),
});

/** Moving a thread to a linked computer, or moved here from one (OrchestrationThreadMove). */
const threadMoveFields = (
  row: Pick<ProjectionThread, "move" | "pendingMove" | "movedFrom" | "lastMoveOutcome">,
) => ({
  ...(row.move ? { move: row.move } : {}),
  ...(row.pendingMove ? { pendingMove: row.pendingMove } : {}),
  ...(row.movedFrom ? { movedFrom: row.movedFrom } : {}),
  ...(row.lastMoveOutcome ? { lastMoveOutcome: row.lastMoveOutcome } : {}),
});

/**
 * Child threads as the sidebar reads them: lineage, and on a parent the
 * answers still owed, whether threads wait for the user's yes, and its
 * children on linked computers (so its family shows them even where the app
 * can't reach that computer), without shipping the open requests to every row.
 */
const shellLineageFields = (row: ThreadLineageRow) => {
  const childRequests = row.childRequests ?? EMPTY_CHILD_REQUEST_STATE;
  const remoteChildren = remoteChildrenOf(childRequests);
  const remoteChildStarts = remoteChildStartsOf(childRequests);
  const localChildStarts = localChildStartsOf(childRequests);
  return {
    parentThreadId: row.parentThreadId ?? null,
    parentTurnId: row.parentTurnId ?? null,
    attachedToParent: (row.attachedToParent ?? 0) > 0,
    ...((row.stopsWithParent ?? 0) > 0 ? { stopsWithParent: true as const } : {}),
    ...threadPlacementFields(row),
    handedBackAt: row.handedBackAt ?? null,
    handedBackTurnId: row.handedBackTurnId ?? null,
    awaitedChildThreadCount: awaitedChildRequestCount(childRequests),
    pendingChildApproval: hasPendingChildApproval(childRequests),
    ...(row.remoteOrigin ? { remoteOrigin: row.remoteOrigin } : {}),
    ...(row.adoptedFromLink ? { adoptedFromLink: row.adoptedFromLink } : {}),
    ...(row.scheduledRun ? { scheduledRun: row.scheduledRun } : {}),
    ...(row.scheduledAttention ? { scheduledAttention: row.scheduledAttention } : {}),
    ...(row.worktreeOrigin ? { worktreeOrigin: row.worktreeOrigin } : {}),
    ...(row.outsideOrigin ? { outsideOrigin: row.outsideOrigin } : {}),
    ...(row.outsideWork && row.outsideWork.length > 0 ? { outsideWork: row.outsideWork } : {}),
    ...threadMoveFields(row),
    ...(remoteChildren.length > 0 ? { remoteChildren } : {}),
    ...(remoteChildStarts.length > 0 ? { remoteChildStarts } : {}),
    ...(localChildStarts.length > 0 ? { localChildStarts } : {}),
  };
};

const ProjectionThreadMessageDbRowSchema = ProjectionThreadMessage.mapFields(
  Struct.assign({
    isStreaming: Schema.Number,
    eventSequence: Schema.NullOr(NonNegativeInt),
    attachments: Schema.NullOr(Schema.fromJsonString(ChatAttachmentListLenient)),
    skills: Schema.NullOr(Schema.fromJsonString(ChatSkillReferenceList)),
    participantId: Schema.NullOr(ThreadParticipantId),
    sideTurnId: Schema.NullOr(SideTurnId),
    fromAgent: Schema.NullOr(Schema.fromJsonString(RoomAgentRef)),
    requestId: Schema.NullOr(RoomAgentRequestId),
    requestKind: Schema.NullOr(RoomAgentMessageKind),
    requestOutcome: Schema.NullOr(RoomAgentRequestOutcome),
    requestError: Schema.NullOr(TrimmedNonEmptyString),
    reviewInput: Schema.NullOr(Schema.fromJsonString(RoomReviewInput)),
    invite: Schema.NullOr(Schema.fromJsonString(RoomAgentInvite)),
    fromThread: Schema.NullOr(Schema.fromJsonString(ThreadMessageOrigin)),
    fromOutside: Schema.NullOr(Schema.fromJsonString(OutsideAgentRef)),
    imported: Schema.NullOr(Schema.Number),
    agentModels: Schema.NullOr(
      Schema.fromJsonString(Schema.Record(Schema.String, MessageAgentModel)),
    ),
    composer: Schema.NullOr(MessageComposer),
    pastedRanges: Schema.NullOr(Schema.fromJsonString(MessagePastedRanges)),
    headline: Schema.NullOr(Schema.String),
    sentFrom: Schema.NullOr(Schema.fromJsonString(MessageSentFrom)),
    trigger: Schema.NullOr(MessageTrigger),
    notSent: Schema.NullOr(Schema.Number),
    removedPictures: Schema.optional(Schema.NullOr(PositiveInt)),
    afterMove: Schema.optional(Schema.NullOr(Schema.Number)),
    pullRequestWatch: Schema.optional(Schema.NullOr(Schema.Number)),
    requestCeiling: Schema.optional(Schema.NullOr(Schema.fromJsonString(LeadPassCeiling))),
    passBlocked: Schema.optional(Schema.NullOr(Schema.Number)),
  }),
);
const ProjectionThreadProposedPlanDbRowSchema = ProjectionThreadProposedPlan.mapFields(
  Struct.assign({ eventSequence: Schema.NullOr(NonNegativeInt) }),
);
const ProjectionThreadDbRowSchema = ProjectionThread.mapFields(
  Struct.assign({
    modelSelection: Schema.fromJsonString(ModelSelection),
    goal: Schema.NullOr(Schema.fromJsonString(OrchestrationThreadGoal)),
    checkBacks: Schema.optional(
      Schema.NullOr(Schema.fromJsonString(Schema.Array(OrchestrationCheckBack))),
    ),
    linkedPullRequests: Schema.fromJsonString(Schema.Array(OrchestrationThreadLinkedPullRequest)),
    dismissedPullRequests: Schema.optional(
      Schema.NullOr(Schema.fromJsonString(Schema.Array(PositiveInt))),
    ),
    queuedFollowUps: Schema.fromJsonString(Schema.Array(OrchestrationQueuedFollowUp)),
    participants: Schema.fromJsonString(Schema.Array(OrchestrationThreadParticipant)),
    sideTurns: Schema.optional(Schema.NullOr(ProjectionSideTurnsJson)),
    roomContext: Schema.optional(
      Schema.fromJsonString(Schema.Record(Schema.String, OrchestrationRoomContextCursor)),
    ),
    sentModels: Schema.optional(
      Schema.fromJsonString(Schema.Record(Schema.String, ModelSelection)),
    ),
    agentRequests: Schema.optional(
      Schema.NullOr(Schema.fromJsonString(OrchestrationAgentRequestState)),
    ),
    childRequests: Schema.optional(
      Schema.NullOr(Schema.fromJsonString(OrchestrationChildRequestState)),
    ),
    settingsRequests: Schema.optional(
      Schema.NullOr(Schema.fromJsonString(Schema.Array(OrchestrationSettingsChangeRequest))),
    ),
    peerMessages: Schema.optional(Schema.NullOr(Schema.fromJsonString(PeerMessageState))),
    verification: Schema.optional(
      Schema.NullOr(Schema.fromJsonString(OrchestrationThreadVerificationState)),
    ),
    secretRequests: Schema.optional(
      Schema.NullOr(Schema.fromJsonString(Schema.Array(OrchestrationSecretRequest))),
    ),
    childOrder: Schema.optional(Schema.NullOr(Schema.fromJsonString(Schema.Array(ThreadId)))),
    remoteOrigin: Schema.optional(Schema.NullOr(Schema.fromJsonString(ThreadRemoteOrigin))),
    scheduledRun: Schema.optional(Schema.NullOr(Schema.fromJsonString(ThreadScheduledRun))),
    scheduledAttention: Schema.optional(Schema.NullOr(Schema.fromJsonString(ScheduledAttention))),
    worktreeOrigin: Schema.optional(Schema.NullOr(Schema.fromJsonString(ThreadWorktreeOrigin))),
    outsideOrigin: Schema.optional(Schema.NullOr(Schema.fromJsonString(OutsideAgentRef))),
    outsideWork: Schema.optional(
      Schema.NullOr(Schema.fromJsonString(Schema.Array(OrchestrationOutsideWork))),
    ),
    move: Schema.optional(Schema.NullOr(Schema.fromJsonString(OrchestrationThreadMove))),
    pendingMove: Schema.optional(Schema.NullOr(Schema.fromJsonString(ThreadPendingMove))),
    movedFrom: Schema.optional(Schema.NullOr(Schema.fromJsonString(ThreadMovedFrom))),
    lastMoveOutcome: Schema.optional(Schema.NullOr(Schema.fromJsonString(ThreadMoveOutcome))),
    moveRestoreOwed: Schema.optional(Schema.NullOr(Schema.fromJsonString(ThreadMoveRestore))),
    adoptedFromLink: Schema.optional(Schema.NullOr(Schema.fromJsonString(ThreadAdoptedFromLink))),
  }),
);
const ProjectionThreadShellDbRowSchema = ProjectionThreadDbRowSchema.mapFields(
  Struct.assign({
    pendingPeerMessage: Schema.Number,
    verificationStatus: Schema.optional(Schema.NullOr(SidebarVerificationStatus)),
    verificationPaused: Schema.optional(Schema.Number),
  }),
);
const ProjectionThreadActivityDbRowSchema = ProjectionThreadActivity.mapFields(
  Struct.assign({
    payload: Schema.fromJsonString(Schema.Unknown),
    sequence: Schema.NullOr(NonNegativeInt),
    eventSequence: Schema.NullOr(NonNegativeInt),
    sideTurnId: Schema.NullOr(SideTurnId),
    participantId: Schema.NullOr(ThreadParticipantId),
  }),
);
const ProjectionThreadSessionDbRowSchema = ProjectionThreadSession.mapFields(
  Struct.assign({
    awaitedBackgroundTasks: Schema.fromJsonString(Schema.Array(OrchestrationAwaitedBackgroundTask)),
    leftRunningTasks: Schema.fromJsonString(Schema.Array(OrchestrationAwaitedBackgroundTask)),
    otherAgentsLeftRunningTasks: Schema.fromJsonString(Schema.Array(OrchestrationRoomAgentTask)),
    startup: Schema.optional(Schema.NullOr(Schema.fromJsonString(OrchestrationSessionStartup))),
    lastErrorUsageLimit: Schema.optional(
      Schema.NullOr(Schema.fromJsonString(OrchestrationSessionUsageLimit)),
    ),
    continueAtReset: Schema.optional(
      Schema.NullOr(Schema.fromJsonString(OrchestrationContinueAtReset)),
    ),
  }),
);
const ProjectionCheckpointDbRowSchema = ProjectionCheckpoint.mapFields(
  Struct.assign({
    files: Schema.fromJsonString(Schema.Array(OrchestrationCheckpointFile)),
    threadDiffStat: Schema.NullOr(Schema.fromJsonString(OrchestrationThreadDiffStat)),
  }),
);

function mapCheckpointRow(
  row: Schema.Schema.Type<typeof ProjectionCheckpointDbRowSchema>,
): OrchestrationCheckpointSummary {
  return {
    turnId: row.turnId,
    checkpointTurnCount: row.checkpointTurnCount,
    checkpointRef: row.checkpointRef,
    status: row.status,
    files: row.files,
    ...(row.threadDiffStat !== null ? { threadDiffStat: row.threadDiffStat } : {}),
    assistantMessageId: row.assistantMessageId,
    completedAt: row.completedAt,
  };
}

function projectEffectiveCwdSource(input: {
  readonly effectiveCwd: string | null;
  readonly effectiveCwdSource?: ThreadEffectiveCwdSource | null | undefined;
}): { readonly effectiveCwdSource?: ThreadEffectiveCwdSource } {
  const source =
    input.effectiveCwdSource ?? (input.effectiveCwd === null ? null : ("session" as const));
  return source === null ? {} : { effectiveCwdSource: source };
}
/**
 * Per-thread rollup of the turn file summaries the checkpoints projector
 * writes into `projection_turns.checkpoint_files_json`. Aggregated in SQL so a
 * shell payload never has to carry the file lists themselves.
 */
const ProjectionThreadDiffStatDbRowSchema = Schema.Struct({
  threadId: ThreadId,
  additions: NonNegativeInt,
  deletions: NonNegativeInt,
});
const ProjectionThreadDiffStatBaselineDbRowSchema = Schema.Struct({
  threadId: ThreadId,
  projectId: ProjectId,
  workspaceRoot: Schema.String,
  worktreePath: Schema.NullOr(Schema.String),
  effectiveCwd: Schema.NullOr(Schema.String),
  baselineTurnCount: NonNegativeInt,
});
const ProjectionThreadTurnOverlapDbRowSchema = Schema.Struct({
  threadId: ThreadId,
  workspaceRoot: Schema.String,
  worktreePath: Schema.NullOr(Schema.String),
  effectiveCwd: Schema.NullOr(Schema.String),
});
const ThreadTurnOverlapLookupInput = Schema.Struct({
  excludeThreadId: ThreadId,
  sinceIso: Schema.String,
  untilIso: Schema.optional(Schema.String),
});
const ProjectionLatestTurnDbRowSchema = Schema.Struct({
  threadId: ProjectionThread.fields.threadId,
  turnId: TurnId,
  state: Schema.String,
  requestedAt: IsoDateTime,
  startedAt: Schema.NullOr(IsoDateTime),
  completedAt: Schema.NullOr(IsoDateTime),
  assistantMessageId: Schema.NullOr(MessageId),
  sourceProposedPlanThreadId: Schema.NullOr(ThreadId),
  sourceProposedPlanId: Schema.NullOr(OrchestrationProposedPlanId),
  providerInitiated: Schema.NullOr(Schema.Number),
});
const ProjectionStateDbRowSchema = ProjectionState;
const ProjectionCountsRowSchema = Schema.Struct({
  projectCount: Schema.Number,
  threadCount: Schema.Number,
  leadChatCount: Schema.Number,
  projectsWithBriefCount: Schema.Number,
  projectNoteCount: Schema.Number,
  singleAgentThreadCount: Schema.Number,
  roomThreadCount: Schema.Number,
  roomTwoAgentThreadCount: Schema.Number,
  roomThreePlusAgentThreadCount: Schema.Number,
});
const WorkspaceRootLookupInput = Schema.Struct({
  workspaceRoot: Schema.String,
});
const ProjectIdLookupInput = Schema.Struct({
  projectId: ProjectId,
});
const ThreadIdLookupInput = Schema.Struct({
  threadId: ThreadId,
});
const ThreadActivitiesLookupInput = Schema.Struct({
  threadId: ThreadId,
  latestTurnId: Schema.NullOr(TurnId),
});
const ThreadRowLookupInput = Schema.Struct({
  threadId: ThreadId,
  includeArchived: Schema.optional(Schema.Boolean),
  requireGoal: Schema.optional(Schema.Boolean),
});
const WorkspacePathLookupInput = Schema.Struct({
  path: Schema.String,
});
const WorkspacePathInUseRowSchema = Schema.Struct({
  inUse: Schema.Number,
});
const ActiveWorkspacePathRowSchema = Schema.Struct({
  workspacePath: Schema.String,
});
const ProjectionThreadIngestionRowSchema = Schema.Struct({
  threadId: ThreadId,
  sideTurns: Schema.optional(Schema.NullOr(ProjectionSideTurnsJson)),
});
const ProjectionThreadTurnStartGuardRowSchema = Schema.Struct({
  threadId: ThreadId,
  archivedAt: Schema.NullOr(IsoDateTime),
  deletedAt: Schema.NullOr(IsoDateTime),
  parentThreadId: Schema.optional(Schema.NullOr(ThreadId)),
  attachedToParent: Schema.optional(Schema.NullOr(Schema.Number)),
  parentAttachmentEpoch: Schema.optional(Schema.NullOr(NonNegativeInt)),
  agentRequests: Schema.optional(
    Schema.NullOr(Schema.fromJsonString(OrchestrationAgentRequestState)),
  ),
  childRequests: Schema.optional(
    Schema.NullOr(Schema.fromJsonString(OrchestrationChildRequestState)),
  ),
  pendingMove: Schema.optional(Schema.NullOr(Schema.fromJsonString(ThreadPendingMove))),
  move: Schema.optional(Schema.NullOr(Schema.fromJsonString(OrchestrationThreadMove))),
  queuedFollowUps: Schema.optional(
    Schema.NullOr(Schema.fromJsonString(Schema.Array(OrchestrationQueuedFollowUp))),
  ),
  goal: Schema.optional(Schema.NullOr(Schema.fromJsonString(OrchestrationThreadGoal))),
  scheduledRun: Schema.optional(Schema.NullOr(Schema.fromJsonString(ThreadScheduledRun))),
  scheduledAttention: Schema.optional(Schema.NullOr(Schema.fromJsonString(ScheduledAttention))),
  remoteOrigin: Schema.optional(Schema.NullOr(Schema.fromJsonString(ThreadRemoteOrigin))),
  outsideOrigin: Schema.optional(Schema.NullOr(Schema.fromJsonString(OutsideAgentRef))),
  outsideWork: Schema.optional(
    Schema.NullOr(Schema.fromJsonString(Schema.Array(OrchestrationOutsideWork))),
  ),
});
const ProjectionThreadMoveSummaryDbRowSchema = Schema.Struct({
  threadId: ThreadId,
  deletedAt: Schema.NullOr(IsoDateTime),
  move: Schema.fromJsonString(OrchestrationThreadMove),
});
const TurnActivityLookupInput = Schema.Struct({
  threadId: ThreadId,
  turnId: TurnId,
});
const ProjectionProjectLookupRowSchema = ProjectionProjectDbRowSchema;
const ProjectionThreadCheckpointContextThreadRowSchema = Schema.Struct({
  threadId: ThreadId,
  projectId: ProjectId,
  workspaceRoot: Schema.String,
  worktreePath: Schema.NullOr(Schema.String),
});
const FullThreadDiffContextLookupInput = Schema.Struct({
  threadId: ThreadId,
  checkpointTurnCount: NonNegativeInt,
});
const ProjectionFullThreadDiffContextRowSchema = Schema.Struct({
  threadId: ThreadId,
  projectId: ProjectId,
  workspaceRoot: Schema.String,
  worktreePath: Schema.NullOr(Schema.String),
  latestCheckpointTurnCount: Schema.NullOr(NonNegativeInt),
  toCheckpointRef: Schema.NullOr(CheckpointRef),
  attributedFilePaths: Schema.fromJsonString(Schema.Array(Schema.String)),
});

const REQUIRED_SNAPSHOT_PROJECTORS = [
  ORCHESTRATION_PROJECTOR_NAMES.projects,
  ORCHESTRATION_PROJECTOR_NAMES.threads,
  ORCHESTRATION_PROJECTOR_NAMES.threadMessages,
  ORCHESTRATION_PROJECTOR_NAMES.threadProposedPlans,
  ORCHESTRATION_PROJECTOR_NAMES.threadActivities,
  ORCHESTRATION_PROJECTOR_NAMES.threadSessions,
  ORCHESTRATION_PROJECTOR_NAMES.checkpoints,
] as const;

function maxIso(left: string | null, right: string): string {
  if (left === null) {
    return right;
  }
  return left > right ? left : right;
}

function computeSnapshotSequence(
  stateRows: ReadonlyArray<Schema.Schema.Type<typeof ProjectionStateDbRowSchema>>,
): number {
  if (stateRows.length === 0) {
    return 0;
  }
  const sequenceByProjector = new Map(
    stateRows.map((row) => [row.projector, row.lastAppliedSequence] as const),
  );

  let minSequence = Number.POSITIVE_INFINITY;
  for (const projector of REQUIRED_SNAPSHOT_PROJECTORS) {
    const sequence = sequenceByProjector.get(projector);
    if (sequence === undefined) {
      return 0;
    }
    if (sequence < minSequence) {
      minSequence = sequence;
    }
  }

  return Number.isFinite(minSequence) ? minSequence : 0;
}

function mapLatestTurn(
  row: Schema.Schema.Type<typeof ProjectionLatestTurnDbRowSchema>,
): OrchestrationLatestTurn {
  return {
    turnId: row.turnId,
    state:
      row.state === "error"
        ? "error"
        : row.state === "interrupted"
          ? "interrupted"
          : row.state === "completed"
            ? "completed"
            : "running",
    requestedAt: row.requestedAt,
    startedAt: row.startedAt,
    completedAt: row.completedAt,
    assistantMessageId: row.assistantMessageId,
    ...(row.sourceProposedPlanThreadId !== null && row.sourceProposedPlanId !== null
      ? {
          sourceProposedPlan: {
            threadId: row.sourceProposedPlanThreadId,
            planId: row.sourceProposedPlanId,
          },
        }
      : {}),
    ...(row.providerInitiated === 1 ? { providerInitiated: true as const } : {}),
  };
}

function mapThreadDoneOverride(
  row: Schema.Schema.Type<typeof ProjectionThreadDbRowSchema>,
): OrchestrationThreadDoneOverride | null {
  if (row.doneOverride == null || row.doneOverrideAt == null) {
    return null;
  }
  return { state: row.doneOverride, at: row.doneOverrideAt };
}

function mapThreadDiffStat(
  row: Schema.Schema.Type<typeof ProjectionThreadDiffStatDbRowSchema> | undefined,
): OrchestrationThreadDiffStat | null {
  if (row === undefined) {
    return null;
  }
  return { additions: row.additions, deletions: row.deletions };
}

function mapSessionRow(
  row: Schema.Schema.Type<typeof ProjectionThreadSessionDbRowSchema>,
): OrchestrationSession {
  return {
    threadId: row.threadId,
    status: row.status,
    providerName: row.providerName,
    ...(row.providerInstanceId !== null ? { providerInstanceId: row.providerInstanceId } : {}),
    providerSessionId: row.providerSessionId,
    providerThreadId: row.providerThreadId,
    runtimeMode: row.runtimeMode,
    checkoutCwd: row.checkoutCwd,
    ...(row.participantId ? { participantId: row.participantId } : {}),
    activeTurnId: row.activeTurnId,
    pendingBackgroundTaskCount: row.pendingBackgroundTaskCount,
    awaitedBackgroundTaskCount: row.awaitedBackgroundTaskCount,
    awaitedBackgroundTasks: row.awaitedBackgroundTasks,
    leftRunningTasks: row.leftRunningTasks,
    ...(row.otherAgentsLeftRunningTasks.length > 0
      ? { otherAgentsLeftRunningTasks: row.otherAgentsLeftRunningTasks }
      : {}),
    ...(row.startup ? { startup: row.startup } : {}),
    lastError: row.lastError,
    ...(row.lastErrorAt ? { lastErrorAt: row.lastErrorAt } : {}),
    ...(row.lastErrorDismissedAt ? { lastErrorDismissedAt: row.lastErrorDismissedAt } : {}),
    ...(row.lastErrorUsageLimit ? { lastErrorUsageLimit: row.lastErrorUsageLimit } : {}),
    ...(row.continueAtReset ? { continueAtReset: row.continueAtReset } : {}),
    ...(row.stopRequestedTurnId ? { stopRequestedTurnId: row.stopRequestedTurnId } : {}),
    updatedAt: row.updatedAt,
  };
}

/** A thread row as the sidebar shows it, with its newest turn, session and diff rollup. */
function mapThreadShellRow(
  row: Schema.Schema.Type<typeof ProjectionThreadShellDbRowSchema>,
  related: {
    readonly latestTurn: OrchestrationLatestTurn | null;
    readonly session: OrchestrationSession | null;
    readonly diffStat: Schema.Schema.Type<typeof ProjectionThreadDiffStatDbRowSchema> | undefined;
  },
): OrchestrationThreadShell {
  return {
    id: row.threadId,
    projectId: row.projectId,
    title: row.title,
    modelSelection: row.modelSelection,
    runtimeMode: row.runtimeMode,
    interactionMode: row.interactionMode,
    branch: row.branch,
    worktreePath: row.worktreePath,
    effectiveCwd: row.effectiveCwd,
    ...projectEffectiveCwdSource(row),
    goal: row.goal,
    ...(row.checkBacks ? { checkBacks: row.checkBacks } : {}),
    voiceActive: (row.voiceActive ?? 0) > 0,
    latestTurn: related.latestTurn,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    archivedAt: row.archivedAt,
    pinnedAt: row.pinnedAt,
    pullRequestAutoFix: (row.pullRequestAutoFix ?? 0) > 0,
    pullRequestAutoMerge: row.pullRequestAutoMerge ?? null,
    linkedPullRequests: row.linkedPullRequests ?? [],
    ...(row.dismissedPullRequests && row.dismissedPullRequests.length > 0
      ? { dismissedPullRequests: row.dismissedPullRequests }
      : {}),
    queuedFollowUps: row.queuedFollowUps ?? [],
    participants: row.participants ?? [],
    ...liveSideTurnFields(row.sideTurns),
    ...(row.agentRole ? { agentRole: row.agentRole } : {}),
    ...(row.mainParticipantId ? { mainParticipantId: row.mainParticipantId } : {}),
    doneOverride: mapThreadDoneOverride(row),
    lastSeenAt: row.lastSeenAt ?? null,
    session: related.session,
    latestUserMessageAt: row.latestUserMessageAt,
    ...shellLineageFields(row),
    pendingSettingsChange: hasPendingSettingsChange(row.settingsRequests ?? []),
    ...(row.pendingPeerMessage > 0 ? { pendingPeerMessage: true } : {}),
    pendingSecretRequest: hasPendingSecretRequest(row.secretRequests ?? []),
    hasPendingApprovals:
      row.pendingApprovalCount > 0 ||
      hasPendingChildApproval(row.childRequests ?? EMPTY_CHILD_REQUEST_STATE) ||
      hasPendingSettingsChange(row.settingsRequests ?? []) ||
      row.pendingPeerMessage > 0 ||
      hasPendingSecretRequest(row.secretRequests ?? []),
    hasPendingUserInput: row.pendingUserInputCount > 0 || hasAwaitingInvite(row.agentRequests),
    hasBlockingUserInput: row.blockingUserInputCount > 0,
    hasActionableProposedPlan: row.hasActionableProposedPlan > 0,
    cumulativeDiffStat: mapThreadDiffStat(related.diffStat),
    diffStatBaselineTurnCount: row.diffStatBaselineTurnCount ?? 0,
    ...(row.verificationStatus ? { verificationStatus: row.verificationStatus } : {}),
    ...(row.verificationPaused && row.verificationPaused > 0 ? { verificationPaused: true } : {}),
  };
}

function mapThreadMessageRow(
  row: Schema.Schema.Type<typeof ProjectionThreadMessageDbRowSchema>,
): OrchestrationMessage {
  return {
    id: row.messageId,
    ...(row.eventSequence !== null ? { eventSequence: row.eventSequence } : {}),
    role: row.role,
    text: row.text,
    ...(row.attachments !== null ? { attachments: row.attachments } : {}),
    ...(row.skills !== null ? { skills: row.skills } : {}),
    ...(row.participantId !== null ? { participantId: row.participantId } : {}),
    ...(row.sideTurnId !== null ? { sideTurnId: row.sideTurnId } : {}),
    ...(row.fromAgent !== null ? { fromAgent: row.fromAgent } : {}),
    ...(row.requestId !== null ? { requestId: row.requestId } : {}),
    ...(row.requestKind !== null ? { requestKind: row.requestKind } : {}),
    ...(row.requestOutcome !== null ? { requestOutcome: row.requestOutcome } : {}),
    ...(row.requestError !== null ? { requestError: row.requestError } : {}),
    ...(row.reviewInput !== null ? { reviewInput: row.reviewInput } : {}),
    ...(row.invite !== null ? { invite: row.invite } : {}),
    ...(row.fromThread !== null ? { fromThread: row.fromThread } : {}),
    ...(row.fromOutside !== null ? { fromOutside: row.fromOutside } : {}),
    ...(row.imported === 1 ? { imported: true as const } : {}),
    ...(row.agentModels !== null ? { agentModels: row.agentModels } : {}),
    ...(row.composer !== null ? { composer: row.composer } : {}),
    ...(row.pastedRanges !== null ? { pastedRanges: row.pastedRanges } : {}),
    ...(row.headline !== null ? { headline: row.headline } : {}),
    ...(row.sentFrom !== null ? { sentFrom: row.sentFrom } : {}),
    ...(row.trigger !== null ? { trigger: row.trigger } : {}),
    ...(row.notSent === 1 ? { notSent: true as const } : {}),
    ...(row.removedPictures != null ? { removedPictures: row.removedPictures } : {}),
    ...(row.afterMove === 1 ? { afterMove: true as const } : {}),
    ...(row.pullRequestWatch === 1 ? { pullRequestWatch: true as const } : {}),
    ...(row.requestCeiling != null ? { requestCeiling: row.requestCeiling } : {}),
    ...(row.passBlocked === 1 ? { passBlocked: true as const } : {}),
    turnId: row.turnId,
    streaming: row.isStreaming === 1,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function mapThreadActivityRow(
  row: Schema.Schema.Type<typeof ProjectionThreadActivityDbRowSchema> | ProjectionThreadActivity,
): OrchestrationThreadActivity {
  return {
    id: row.activityId,
    ...(row.eventSequence != null ? { eventSequence: row.eventSequence } : {}),
    tone: row.tone,
    kind: row.kind,
    summary: row.summary,
    payload: row.payload,
    turnId: row.turnId,
    ...(row.sideTurnId != null ? { sideTurnId: row.sideTurnId } : {}),
    ...(row.participantId != null ? { participantId: row.participantId } : {}),
    ...(row.sequence != null ? { sequence: row.sequence } : {}),
    createdAt: row.createdAt,
  };
}

const WorkflowRunDbRow = Schema.Struct({ threadId: ThreadId, runJson: Schema.String });

/** Runs by thread. A run that no longer decodes (written by a newer build) is
 *  skipped, never failing the snapshot. */
function workflowRunsByThreadOf(
  rows: ReadonlyArray<typeof WorkflowRunDbRow.Type>,
): ReadonlyMap<string, ReadonlyArray<OrchestrationWorkflowRun>> {
  const byThread = new Map<string, Array<OrchestrationWorkflowRun>>();
  for (const { threadId, run } of decodeWorkflowRunRows(rows)) {
    const runs = byThread.get(threadId) ?? [];
    runs.push(run);
    byThread.set(threadId, runs);
  }
  return byThread;
}

function mapThreadSubagentRow(
  row: Schema.Schema.Type<typeof ProjectionThreadSubagentDbRowSchema>,
): OrchestrationSubagent {
  const { threadId: _threadId, ...subagent } = toProjectionThreadSubagent(row);
  return subagent;
}

function isResolvableContextWindowActivity(activity: OrchestrationThreadActivity): boolean {
  if (activity.kind !== "context-window.updated") {
    return false;
  }
  if (typeof activity.payload !== "object" || activity.payload === null) {
    return false;
  }
  const usedTokens = (activity.payload as Record<string, unknown>).usedTokens;
  return typeof usedTokens === "number" && Number.isFinite(usedTokens) && usedTokens > 0;
}

/**
 * Context-window activities are state snapshots rather than timeline entries.
 * Keep the latest usable value per turn, and per agent in a room, so the full
 * snapshot does not repeat superseded token telemetry. Not for a thread's
 * detail: that feed's size says whether its window is full.
 * Retaining one value per turn preserves the meter when a later turn is
 * reverted; keeping one per agent keeps each room agent's meter when their
 * readings share no turn. Malformed rows remain visible and cannot shadow the
 * last value the web client can resolve.
 */
function dropStaleContextWindowActivities(
  activities: ReadonlyArray<OrchestrationThreadActivity>,
): ReadonlyArray<OrchestrationThreadActivity> {
  const readingKey = (activity: OrchestrationThreadActivity) =>
    `${activity.participantId ?? ""}\u0000${activity.turnId ?? ""}`;
  const latestIndexByKey = new Map<string, number>();
  for (let index = 0; index < activities.length; index += 1) {
    const activity = activities[index];
    if (activity !== undefined && isResolvableContextWindowActivity(activity)) {
      latestIndexByKey.set(readingKey(activity), index);
    }
  }
  if (latestIndexByKey.size === 0) {
    return activities;
  }
  return activities.filter(
    (activity, index) =>
      !isResolvableContextWindowActivity(activity) ||
      latestIndexByKey.get(readingKey(activity)) === index,
  );
}

function mapProjectShellRow(
  row: Schema.Schema.Type<typeof ProjectionProjectDbRowSchema>,
  repositoryIdentity: OrchestrationProject["repositoryIdentity"],
): OrchestrationProjectShell {
  return {
    id: row.projectId,
    kind: row.kind,
    title: row.title,
    workspaceRoot: row.workspaceRoot,
    repositoryIdentity,
    defaultModelSelection: row.defaultModelSelection,
    scripts: row.scripts,
    ...(row.phoneAlertsMuted ? { phoneAlertsMuted: true } : {}),
    ...(row.worktreeVariables.length > 0 ? { worktreeVariables: row.worktreeVariables } : {}),
    ...((row.leadThreadId ?? null) !== null ? { leadThreadId: row.leadThreadId } : {}),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

/** A page row as the thread detail carries it. */
function mapPageRow(row: typeof ProjectionThreadPageDbRowSchema.Type): OrchestrationAgentPage {
  const { threadId: _threadId, ...page } = projectionThreadPageFromDbRow(row);
  return page;
}

/** Page rows grouped by thread, newest kept when a thread has more than its cap. */
function pagesByThreadOf(
  rows: ReadonlyArray<typeof ProjectionThreadPageDbRowSchema.Type>,
): Map<string, Array<OrchestrationAgentPage>> {
  const byThread = new Map<string, Array<OrchestrationAgentPage>>();
  for (const row of rows) {
    const pages = byThread.get(row.threadId) ?? [];
    pages.push(mapPageRow(row));
    byThread.set(row.threadId, pages);
  }
  for (const [threadId, pages] of byThread) {
    byThread.set(threadId, pages.slice(-MAX_THREAD_AGENT_PAGES));
  }
  return byThread;
}

const CommandRequestJsonRow = Schema.Struct({
  threadId: ThreadId,
  json: Schema.fromJsonString(OrchestrationCommandRequest),
});
const CommandRunJsonRow = Schema.Struct({
  threadId: ThreadId,
  json: Schema.fromJsonString(OrchestrationCommandRun),
});

function rowsByThread<Row extends { readonly threadId: string }, Item>(
  rows: ReadonlyArray<Row>,
  decode: (row: Row) => Item,
): Map<string, Array<Item>> {
  const byThread = new Map<string, Array<Item>>();
  for (const row of rows) {
    const items = byThread.get(row.threadId) ?? [];
    items.push(decode(row));
    byThread.set(row.threadId, items);
  }
  return byThread;
}

/** Suggested command rows grouped by thread, newest kept past the cap. */
function commandItemsByThreadOf<Item>(
  rows: ReadonlyArray<{ readonly threadId: string; readonly json: Item }>,
  cap: number,
): Map<string, Array<Item>> {
  const byThread = rowsByThread(rows, (row) => row.json);
  for (const [threadId, items] of byThread) {
    byThread.set(threadId, items.slice(-cap));
  }
  return byThread;
}

function mapProposedPlanRow(
  row: Schema.Schema.Type<typeof ProjectionThreadProposedPlanDbRowSchema>,
): OrchestrationProposedPlan {
  return {
    id: row.planId,
    ...(row.eventSequence !== null ? { eventSequence: row.eventSequence } : {}),
    turnId: row.turnId,
    planMarkdown: row.planMarkdown,
    implementedAt: row.implementedAt,
    implementationThreadId: row.implementationThreadId,
    dismissedAt: row.dismissedAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function toPersistenceSqlOrDecodeError(sqlOperation: string, decodeOperation: string) {
  return (cause: unknown): ProjectionRepositoryError =>
    Schema.isSchemaError(cause)
      ? toPersistenceDecodeError(decodeOperation)(cause)
      : toPersistenceSqlError(sqlOperation)(cause);
}

const makeProjectionSnapshotQuery = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const activityRepository = yield* ProjectionThreadActivityRepository;
  const repositoryIdentityResolver = yield* RepositoryIdentityResolver;
  const repositoryIdentityResolutionConcurrency = 4;
  const resolveRepositoryIdentitiesForProjects = Effect.fn(
    "ProjectionSnapshotQuery.resolveRepositoryIdentitiesForProjects",
  )(function* (
    projectRows: ReadonlyArray<Schema.Schema.Type<typeof ProjectionProjectDbRowSchema>>,
    options?: {
      readonly includeDeleted?: boolean;
    },
  ) {
    const filteredProjectRows =
      options?.includeDeleted === true
        ? projectRows
        : projectRows.filter((row) => row.deletedAt === null);
    const uniqueWorkspaceRoots = [...new Set(filteredProjectRows.map((row) => row.workspaceRoot))];
    const repositoryIdentityByWorkspaceRoot = new Map(
      yield* Effect.forEach(
        uniqueWorkspaceRoots,
        (workspaceRoot) =>
          repositoryIdentityResolver
            .resolve(workspaceRoot)
            .pipe(Effect.map((identity) => [workspaceRoot, identity] as const)),
        { concurrency: repositoryIdentityResolutionConcurrency },
      ),
    );

    return new Map(
      filteredProjectRows.map((row) => [
        row.projectId,
        repositoryIdentityByWorkspaceRoot.get(row.workspaceRoot) ?? null,
      ]),
    );
  });

  const listProjectRows = SqlSchema.findAll({
    Request: Schema.Void,
    Result: ProjectionProjectDbRowSchema,
    execute: () =>
      sql`
        SELECT
          project_id AS "projectId",
          kind,
          title,
          workspace_root AS "workspaceRoot",
          default_model_selection_json AS "defaultModelSelection",
          scripts_json AS "scripts",
          phone_alerts_muted AS "phoneAlertsMuted",
          worktree_variables_json AS "worktreeVariables",
          lead_thread_id AS "leadThreadId",
          created_at AS "createdAt",
          updated_at AS "updatedAt",
          deleted_at AS "deletedAt"
        FROM projection_projects
        ORDER BY created_at ASC, project_id ASC
      `,
  });

  const listProjectCatalogRows = SqlSchema.findAll({
    Request: Schema.Void,
    Result: ProjectionProjectCatalogDbRowSchema,
    execute: () =>
      sql`
        SELECT
          p.project_id AS "projectId",
          p.kind,
          p.title,
          p.workspace_root AS "workspaceRoot",
          lead.thread_id AS "leadThreadId",
          p.created_at AS "createdAt",
          p.updated_at AS "updatedAt",
          p.deleted_at AS "deletedAt"
        FROM projection_projects p
        -- A pointer at an archived, deleted or missing thread is no lead.
        LEFT JOIN projection_threads lead
          ON lead.thread_id = p.lead_thread_id
          AND lead.project_id = p.project_id
          AND lead.archived_at IS NULL
          AND lead.deleted_at IS NULL
        ORDER BY p.created_at ASC, p.project_id ASC
      `,
  });

  const listThreadRows = SqlSchema.findAll({
    Request: Schema.Void,
    Result: ProjectionThreadDbRowSchema,
    execute: () =>
      sql`
        SELECT
          thread_id AS "threadId",
          project_id AS "projectId",
          title,
          model_selection_json AS "modelSelection",
          runtime_mode AS "runtimeMode",
          interaction_mode AS "interactionMode",
          branch,
          worktree_path AS "worktreePath",
          effective_cwd AS "effectiveCwd",
          effective_cwd_source AS "effectiveCwdSource",
          goal AS "goal",
          check_backs AS "checkBacks",
          voice_active AS "voiceActive",
          diff_stat_baseline_turn_count AS "diffStatBaselineTurnCount",
          latest_turn_id AS "latestTurnId",
          created_at AS "createdAt",
          updated_at AS "updatedAt",
          archived_at AS "archivedAt",
          pinned_at AS "pinnedAt",
          pull_request_auto_fix AS "pullRequestAutoFix",
          pull_request_auto_merge AS "pullRequestAutoMerge",
          linked_pull_requests AS "linkedPullRequests",
          dismissed_pull_requests AS "dismissedPullRequests",
          queued_follow_ups AS "queuedFollowUps",
          participants AS "participants",
          side_turn AS "sideTurns",
          agent_role AS "agentRole",
          main_participant_id AS "mainParticipantId",
          room_context AS "roomContext",
          sent_models AS "sentModels",
          agent_requests AS "agentRequests",
          parent_thread_id AS "parentThreadId",
          parent_turn_id AS "parentTurnId",
          attached_to_parent AS "attachedToParent",
          stops_with_parent AS "stopsWithParent",
          placed_under_thread_id AS "placedUnderThreadId",
          child_order AS "childOrder",
          parent_attachment_epoch AS "parentAttachmentEpoch",
          handed_back_at AS "handedBackAt",
          handed_back_turn_id AS "handedBackTurnId",
          archived_with_parent_at AS "archivedWithParentAt",
          child_requests AS "childRequests",
          settings_requests AS "settingsRequests",
          peer_messages AS "peerMessages",
          verification_json AS "verification",
          secret_requests AS "secretRequests",
          remote_origin_json AS "remoteOrigin",
          scheduled_run_json AS "scheduledRun",
  scheduled_attention_json AS "scheduledAttention",
          worktree_origin_json AS "worktreeOrigin",
          outside_origin_json AS "outsideOrigin",
          outside_work_json AS "outsideWork",
          move_json AS "move",
          pending_move_json AS "pendingMove",
          moved_from_json AS "movedFrom",
          last_move_outcome_json AS "lastMoveOutcome",
          move_restore_owed_json AS "moveRestoreOwed",
          adopted_from_link_json AS "adoptedFromLink",
          history_seed_owed AS "historySeedOwed",
          history_seed_message_id AS "historySeedMessageId",
          native_session AS "nativeSession",
          done_override AS "doneOverride",
          done_override_at AS "doneOverrideAt",
          last_seen_at AS "lastSeenAt",
          latest_user_message_at AS "latestUserMessageAt",
          pending_approval_count AS "pendingApprovalCount",
          pending_user_input_count AS "pendingUserInputCount",
          blocking_user_input_count AS "blockingUserInputCount",
          has_actionable_proposed_plan AS "hasActionableProposedPlan",
          deleted_at AS "deletedAt"
        FROM projection_threads
        ORDER BY created_at ASC, thread_id ASC
      `,
  });

  // Shell queries need the approval badge, not the sender's receipts or recipient's inbox.
  const pendingPeerMessageColumn = sql.literal(
    `coalesce(json_array_length(peer_messages, '$.pending'), 0) > 0 AS "pendingPeerMessage"`,
  );

  const listActiveThreadRows = SqlSchema.findAll({
    Request: Schema.Void,
    Result: ProjectionThreadShellDbRowSchema,
    execute: () =>
      sql`
        SELECT
          thread_id AS "threadId",
          project_id AS "projectId",
          title,
          model_selection_json AS "modelSelection",
          runtime_mode AS "runtimeMode",
          interaction_mode AS "interactionMode",
          branch,
          worktree_path AS "worktreePath",
          effective_cwd AS "effectiveCwd",
          effective_cwd_source AS "effectiveCwdSource",
          goal AS "goal",
          check_backs AS "checkBacks",
          voice_active AS "voiceActive",
          diff_stat_baseline_turn_count AS "diffStatBaselineTurnCount",
          latest_turn_id AS "latestTurnId",
          created_at AS "createdAt",
          updated_at AS "updatedAt",
          archived_at AS "archivedAt",
          pinned_at AS "pinnedAt",
          pull_request_auto_fix AS "pullRequestAutoFix",
          pull_request_auto_merge AS "pullRequestAutoMerge",
          linked_pull_requests AS "linkedPullRequests",
          dismissed_pull_requests AS "dismissedPullRequests",
          queued_follow_ups AS "queuedFollowUps",
          participants AS "participants",
          side_turn AS "sideTurns",
          agent_role AS "agentRole",
          main_participant_id AS "mainParticipantId",
          room_context AS "roomContext",
          sent_models AS "sentModels",
          agent_requests AS "agentRequests",
          parent_thread_id AS "parentThreadId",
          parent_turn_id AS "parentTurnId",
          attached_to_parent AS "attachedToParent",
          stops_with_parent AS "stopsWithParent",
          placed_under_thread_id AS "placedUnderThreadId",
          child_order AS "childOrder",
          parent_attachment_epoch AS "parentAttachmentEpoch",
          handed_back_at AS "handedBackAt",
          handed_back_turn_id AS "handedBackTurnId",
          archived_with_parent_at AS "archivedWithParentAt",
          child_requests AS "childRequests",
          settings_requests AS "settingsRequests",
          ${pendingPeerMessageColumn},
          verification_status AS "verificationStatus",
          verification_paused AS "verificationPaused",
          secret_requests AS "secretRequests",
          remote_origin_json AS "remoteOrigin",
          scheduled_run_json AS "scheduledRun",
  scheduled_attention_json AS "scheduledAttention",
          worktree_origin_json AS "worktreeOrigin",
          outside_origin_json AS "outsideOrigin",
          outside_work_json AS "outsideWork",
          move_json AS "move",
          pending_move_json AS "pendingMove",
          moved_from_json AS "movedFrom",
          last_move_outcome_json AS "lastMoveOutcome",
          move_restore_owed_json AS "moveRestoreOwed",
          adopted_from_link_json AS "adoptedFromLink",
          history_seed_owed AS "historySeedOwed",
          history_seed_message_id AS "historySeedMessageId",
          native_session AS "nativeSession",
          done_override AS "doneOverride",
          done_override_at AS "doneOverrideAt",
          last_seen_at AS "lastSeenAt",
          latest_user_message_at AS "latestUserMessageAt",
          pending_approval_count AS "pendingApprovalCount",
          pending_user_input_count AS "pendingUserInputCount",
          blocking_user_input_count AS "blockingUserInputCount",
          has_actionable_proposed_plan AS "hasActionableProposedPlan",
          deleted_at AS "deletedAt"
        FROM projection_threads
        WHERE deleted_at IS NULL
          AND archived_at IS NULL
        ORDER BY project_id ASC, created_at ASC, thread_id ASC
      `,
  });

  const listArchivedThreadRows = SqlSchema.findAll({
    Request: Schema.Void,
    Result: ProjectionThreadShellDbRowSchema,
    execute: () =>
      sql`
        SELECT
          thread_id AS "threadId",
          project_id AS "projectId",
          title,
          model_selection_json AS "modelSelection",
          runtime_mode AS "runtimeMode",
          interaction_mode AS "interactionMode",
          branch,
          worktree_path AS "worktreePath",
          effective_cwd AS "effectiveCwd",
          effective_cwd_source AS "effectiveCwdSource",
          goal AS "goal",
          check_backs AS "checkBacks",
          voice_active AS "voiceActive",
          diff_stat_baseline_turn_count AS "diffStatBaselineTurnCount",
          latest_turn_id AS "latestTurnId",
          created_at AS "createdAt",
          updated_at AS "updatedAt",
          archived_at AS "archivedAt",
          pinned_at AS "pinnedAt",
          pull_request_auto_fix AS "pullRequestAutoFix",
          pull_request_auto_merge AS "pullRequestAutoMerge",
          linked_pull_requests AS "linkedPullRequests",
          dismissed_pull_requests AS "dismissedPullRequests",
          queued_follow_ups AS "queuedFollowUps",
          participants AS "participants",
          side_turn AS "sideTurns",
          agent_role AS "agentRole",
          main_participant_id AS "mainParticipantId",
          room_context AS "roomContext",
          sent_models AS "sentModels",
          agent_requests AS "agentRequests",
          parent_thread_id AS "parentThreadId",
          parent_turn_id AS "parentTurnId",
          attached_to_parent AS "attachedToParent",
          stops_with_parent AS "stopsWithParent",
          placed_under_thread_id AS "placedUnderThreadId",
          child_order AS "childOrder",
          parent_attachment_epoch AS "parentAttachmentEpoch",
          handed_back_at AS "handedBackAt",
          handed_back_turn_id AS "handedBackTurnId",
          archived_with_parent_at AS "archivedWithParentAt",
          child_requests AS "childRequests",
          settings_requests AS "settingsRequests",
          ${pendingPeerMessageColumn},
          verification_status AS "verificationStatus",
          verification_paused AS "verificationPaused",
          secret_requests AS "secretRequests",
          remote_origin_json AS "remoteOrigin",
          scheduled_run_json AS "scheduledRun",
  scheduled_attention_json AS "scheduledAttention",
          worktree_origin_json AS "worktreeOrigin",
          outside_origin_json AS "outsideOrigin",
          outside_work_json AS "outsideWork",
          move_json AS "move",
          pending_move_json AS "pendingMove",
          moved_from_json AS "movedFrom",
          last_move_outcome_json AS "lastMoveOutcome",
          move_restore_owed_json AS "moveRestoreOwed",
          adopted_from_link_json AS "adoptedFromLink",
          history_seed_owed AS "historySeedOwed",
          history_seed_message_id AS "historySeedMessageId",
          native_session AS "nativeSession",
          done_override AS "doneOverride",
          done_override_at AS "doneOverrideAt",
          last_seen_at AS "lastSeenAt",
          latest_user_message_at AS "latestUserMessageAt",
          pending_approval_count AS "pendingApprovalCount",
          pending_user_input_count AS "pendingUserInputCount",
          blocking_user_input_count AS "blockingUserInputCount",
          has_actionable_proposed_plan AS "hasActionableProposedPlan",
          deleted_at AS "deletedAt"
        FROM projection_threads
        WHERE deleted_at IS NULL
          AND archived_at IS NOT NULL
        ORDER BY project_id ASC, archived_at DESC, thread_id DESC
      `,
  });

  /** Every column a thread message row is read with. */
  const threadMessageColumns = sql`
    message_id AS "messageId",
    event_sequence AS "eventSequence",
    thread_id AS "threadId",
    turn_id AS "turnId",
    role,
    text,
    attachments_json AS "attachments",
    skills_json AS "skills",
    participant_id AS "participantId",
    side_turn_id AS "sideTurnId",
    from_agent AS "fromAgent",
    from_thread AS "fromThread",
    from_outside AS "fromOutside",
    imported AS "imported",
    request_id AS "requestId",
    request_kind AS "requestKind",
    request_outcome AS "requestOutcome",
    request_error AS "requestError",
    review_input AS "reviewInput",
    invite,
    agent_models AS "agentModels",
    composer,
    pasted_ranges AS "pastedRanges",
    headline,
    sent_from AS "sentFrom",
    message_trigger AS "trigger",
    not_sent AS "notSent",
    removed_pictures AS "removedPictures",
    after_move AS "afterMove",
    pull_request_watch AS "pullRequestWatch",
    request_ceiling AS "requestCeiling",
    pass_blocked AS "passBlocked",
    is_streaming AS "isStreaming",
    created_at AS "createdAt",
    updated_at AS "updatedAt"
  `;

  const listThreadMessageRows = SqlSchema.findAll({
    Request: Schema.Void,
    Result: ProjectionThreadMessageDbRowSchema,
    execute: () =>
      sql`
        SELECT ${threadMessageColumns}
        FROM projection_thread_messages
        ORDER BY thread_id ASC, event_sequence ASC, created_at ASC, message_id ASC
      `,
  });

  // Restart must restore the same message tail the projector keeps for retries
  // and forks. Rank only the oversized threads, using the event-order index.
  // Filtering out old rowids lets SQLite read the remaining bodies in order
  // without sorting every chat's text and review diffs before HTTP can start.
  const listCappedThreadMessageRows = SqlSchema.findAll({
    Request: Schema.Void,
    Result: ProjectionThreadMessageDbRowSchema,
    execute: () =>
      sql`
        WITH oversized_threads AS (
          SELECT thread_id
          FROM projection_thread_messages
          GROUP BY thread_id
          HAVING COUNT(*) > ${MAX_THREAD_MESSAGES}
        ), ranked_messages AS (
          SELECT
            rowid AS message_rowid,
            ROW_NUMBER() OVER (
              PARTITION BY thread_id
              ORDER BY event_sequence DESC, created_at DESC, message_id DESC
            ) AS message_rank
          FROM projection_thread_messages
          WHERE thread_id IN (SELECT thread_id FROM oversized_threads)
        )
        SELECT ${threadMessageColumns}
        FROM projection_thread_messages
        WHERE rowid NOT IN (
          SELECT message_rowid FROM ranked_messages WHERE message_rank > ${MAX_THREAD_MESSAGES}
        )
        ORDER BY thread_id ASC, event_sequence ASC, created_at ASC, message_id ASC
      `,
  });

  const listThreadProposedPlanRows = SqlSchema.findAll({
    Request: Schema.Void,
    Result: ProjectionThreadProposedPlanDbRowSchema,
    execute: () =>
      sql`
        SELECT
          plan_id AS "planId",
          event_sequence AS "eventSequence",
          thread_id AS "threadId",
          turn_id AS "turnId",
          plan_markdown AS "planMarkdown",
          implemented_at AS "implementedAt",
          implementation_thread_id AS "implementationThreadId",
          dismissed_at AS "dismissedAt",
          created_at AS "createdAt",
          updated_at AS "updatedAt"
        FROM projection_thread_proposed_plans
        ORDER BY thread_id ASC, event_sequence ASC, created_at ASC, plan_id ASC
      `,
  });

  const listThreadActivityRows = SqlSchema.findAll({
    Request: Schema.Void,
    Result: ProjectionThreadActivityDbRowSchema,
    execute: () =>
      sql`
        WITH ranked_activities AS (
          SELECT
            activity.*,
            ROW_NUMBER() OVER (
              PARTITION BY activity.thread_id
              ORDER BY
                activity.event_sequence DESC,
                activity.sequence DESC,
                activity.created_at DESC,
                activity.activity_id DESC
            ) AS activity_rank
          FROM projection_thread_activities AS activity
        ), plan_rows AS MATERIALIZED (
          -- Ranking only the plan rows keeps this one cheap side scan instead
          -- of a second sort of the whole table; both uses below read it.
          SELECT
            activity.thread_id,
            activity.turn_id,
            activity.activity_id,
            ROW_NUMBER() OVER (
              PARTITION BY activity.thread_id
              ORDER BY
                activity.event_sequence DESC,
                activity.sequence DESC,
                activity.created_at DESC,
                activity.activity_id DESC
            ) AS plan_rank
          FROM projection_thread_activities AS activity
          WHERE activity.kind = 'turn.plan.updated'
        ), latest_plan_activities AS (
          -- The newest plan update, and the rest of its turn's among the
          -- newest plan updates, so the task list can time its steps.
          SELECT plan.activity_id
          FROM plan_rows AS plan
          JOIN plan_rows AS latest
            ON latest.thread_id = plan.thread_id
            AND latest.plan_rank = 1
          WHERE plan.plan_rank = 1
            OR (
              plan.turn_id = latest.turn_id
              AND plan.plan_rank <= ${MAX_RETAINED_PLAN_UPDATES}
            )
        )
        SELECT
          ranked_activities.activity_id AS "activityId",
          ranked_activities.event_sequence AS "eventSequence",
          ranked_activities.thread_id AS "threadId",
          ranked_activities.turn_id AS "turnId",
          ranked_activities.side_turn_id AS "sideTurnId",
          ranked_activities.participant_id AS "participantId",
          ranked_activities.tone,
          ranked_activities.kind,
          ranked_activities.summary,
          ranked_activities.payload_json AS "payload",
          ranked_activities.sequence,
          ranked_activities.created_at AS "createdAt"
        FROM ranked_activities
        LEFT JOIN projection_threads AS thread
          ON thread.thread_id = ranked_activities.thread_id
        WHERE ranked_activities.activity_rank <= ${MAX_THREAD_ACTIVITIES}
          OR ranked_activities.kind IN (
            'approval.requested', 'approval.resolved', 'provider.approval.respond.failed',
            'user-input.requested', 'user-input.resolved', 'provider.user-input.respond.failed', 'agent.requester-question'
          )
          OR (
            ranked_activities.kind IN (
              ${THREAD_ACTION_REQUESTED}, ${THREAD_ACTION_ANSWERED},
              ${PROMPT_SUGGESTION_ACTIVITY_KIND}
            )
            AND ranked_activities.turn_id = thread.latest_turn_id
          )
          -- The newest plan update and the rest of its turn's keep the task
          -- list alive past the window (see retainThreadActivities).
          OR ranked_activities.activity_id IN (SELECT activity_id FROM latest_plan_activities)
        ORDER BY
          ranked_activities.thread_id ASC,
          ranked_activities.event_sequence ASC,
          ranked_activities.sequence ASC,
          ranked_activities.created_at ASC,
          ranked_activities.activity_id ASC
      `,
  });

  const listThreadSessionRows = SqlSchema.findAll({
    Request: Schema.Void,
    Result: ProjectionThreadSessionDbRowSchema,
    execute: () =>
      sql`
        SELECT
          thread_id AS "threadId",
          status,
          provider_name AS "providerName",
          provider_instance_id AS "providerInstanceId",
          provider_session_id AS "providerSessionId",
          provider_thread_id AS "providerThreadId",
          runtime_mode AS "runtimeMode",
          checkout_cwd AS "checkoutCwd",
          participant_id AS "participantId",
          active_turn_id AS "activeTurnId",
          pending_background_task_count AS "pendingBackgroundTaskCount",
          awaited_background_task_count AS "awaitedBackgroundTaskCount",
          awaited_background_tasks AS "awaitedBackgroundTasks",
          left_running_tasks AS "leftRunningTasks",
          other_agents_left_running_tasks AS "otherAgentsLeftRunningTasks",
          startup,
          last_error AS "lastError",
          last_error_at AS "lastErrorAt",
          last_error_dismissed_at AS "lastErrorDismissedAt",
          last_error_usage_limit AS "lastErrorUsageLimit",
          continue_at_reset AS "continueAtReset",
          stop_requested_turn_id AS "stopRequestedTurnId",
          updated_at AS "updatedAt"
        FROM projection_thread_sessions
        ORDER BY thread_id ASC
      `,
  });

  const listThreadSubagentRows = SqlSchema.findAll({
    Request: Schema.Boolean,
    Result: ProjectionThreadSubagentDbRowSchema,
    execute: (liveOnly) => sql`
      SELECT
        thread_id AS "threadId", subagent_id AS "id", agent_thread_id AS "agentThreadId",
        parent_agent_thread_id AS "parentAgentThreadId",
        spawn_call_id AS "spawnCallId", transcript_agent_id AS "transcriptAgentId",
        turn_id AS "turnId", agent_path AS "agentPath", parent_agent_path AS "parentAgentPath",
        tree_depth AS "treeDepth", is_backgrounded AS "isBackgrounded",
        agent_provider AS "agentProvider", session_provider AS "sessionProvider",
        session_provider_instance_id AS "sessionProviderInstanceId",
        nickname, role, objective, status,
        requested_model AS "requestedModel", resolved_model AS "resolvedModel",
        reasoning_effort AS "reasoningEffort", model_provenance AS "modelProvenance",
        reasoning_effort_provenance AS "reasoningEffortProvenance",
        result_body AS "resultBody", result_created_at AS "resultCreatedAt",
        result_event_sequence AS "resultEventSequence", live_event_sequence AS "liveEventSequence",
        created_at AS "createdAt", updated_at AS "updatedAt"
      FROM projection_thread_subagents
      WHERE ${liveOnly ? 1 : 0} = 0 OR status IN ('starting', 'running', 'waiting')
      ORDER BY thread_id ASC, created_at ASC, subagent_id ASC
    `,
  });

  const listActiveThreadSessionRows = SqlSchema.findAll({
    Request: Schema.Void,
    Result: ProjectionThreadSessionDbRowSchema,
    execute: () =>
      sql`
        SELECT
          sessions.thread_id AS "threadId",
          sessions.status,
          sessions.provider_name AS "providerName",
          sessions.provider_instance_id AS "providerInstanceId",
          sessions.provider_session_id AS "providerSessionId",
          sessions.provider_thread_id AS "providerThreadId",
          sessions.runtime_mode AS "runtimeMode",
          sessions.checkout_cwd AS "checkoutCwd",
          sessions.participant_id AS "participantId",
          sessions.active_turn_id AS "activeTurnId",
          sessions.pending_background_task_count AS "pendingBackgroundTaskCount",
          sessions.awaited_background_task_count AS "awaitedBackgroundTaskCount",
          sessions.awaited_background_tasks AS "awaitedBackgroundTasks",
          sessions.left_running_tasks AS "leftRunningTasks",
          sessions.other_agents_left_running_tasks AS "otherAgentsLeftRunningTasks",
          sessions.startup,
          sessions.last_error AS "lastError",
          sessions.last_error_at AS "lastErrorAt",
          sessions.last_error_dismissed_at AS "lastErrorDismissedAt",
          sessions.last_error_usage_limit AS "lastErrorUsageLimit",
          sessions.continue_at_reset AS "continueAtReset",
          sessions.stop_requested_turn_id AS "stopRequestedTurnId",
          sessions.updated_at AS "updatedAt"
        FROM projection_thread_sessions sessions
        INNER JOIN projection_threads threads
          ON threads.thread_id = sessions.thread_id
        WHERE threads.deleted_at IS NULL
          AND threads.archived_at IS NULL
        ORDER BY sessions.thread_id ASC
      `,
  });

  const listArchivedThreadSessionRows = SqlSchema.findAll({
    Request: Schema.Void,
    Result: ProjectionThreadSessionDbRowSchema,
    execute: () =>
      sql`
        SELECT
          sessions.thread_id AS "threadId",
          sessions.status,
          sessions.provider_name AS "providerName",
          sessions.provider_instance_id AS "providerInstanceId",
          sessions.provider_session_id AS "providerSessionId",
          sessions.provider_thread_id AS "providerThreadId",
          sessions.runtime_mode AS "runtimeMode",
          sessions.checkout_cwd AS "checkoutCwd",
          sessions.participant_id AS "participantId",
          sessions.active_turn_id AS "activeTurnId",
          sessions.pending_background_task_count AS "pendingBackgroundTaskCount",
          sessions.awaited_background_task_count AS "awaitedBackgroundTaskCount",
          sessions.awaited_background_tasks AS "awaitedBackgroundTasks",
          sessions.left_running_tasks AS "leftRunningTasks",
          sessions.other_agents_left_running_tasks AS "otherAgentsLeftRunningTasks",
          sessions.startup,
          sessions.last_error AS "lastError",
          sessions.last_error_at AS "lastErrorAt",
          sessions.last_error_dismissed_at AS "lastErrorDismissedAt",
          sessions.last_error_usage_limit AS "lastErrorUsageLimit",
          sessions.continue_at_reset AS "continueAtReset",
          sessions.stop_requested_turn_id AS "stopRequestedTurnId",
          sessions.updated_at AS "updatedAt"
        FROM projection_thread_sessions sessions
        INNER JOIN projection_threads threads
          ON threads.thread_id = sessions.thread_id
        WHERE threads.deleted_at IS NULL
          AND threads.archived_at IS NOT NULL
        ORDER BY sessions.thread_id ASC
      `,
  });

  const listArchivedSideTurnRows = SqlSchema.findAll({
    Request: Schema.Void,
    Result: Schema.Struct({
      threadId: ThreadId,
      sideTurns: ProjectionSideTurnsJson,
    }),
    execute: () =>
      sql`
        SELECT
          thread_id AS "threadId",
          side_turn AS "sideTurns"
        FROM projection_threads
        WHERE deleted_at IS NULL
          AND archived_at IS NOT NULL
          AND side_turn IS NOT NULL
      `,
  });

  const listCheckpointRows = SqlSchema.findAll({
    Request: Schema.Void,
    Result: ProjectionCheckpointDbRowSchema,
    execute: () =>
      sql`
        SELECT
          thread_id AS "threadId",
          turn_id AS "turnId",
          checkpoint_turn_count AS "checkpointTurnCount",
          checkpoint_ref AS "checkpointRef",
          checkpoint_status AS "status",
          checkpoint_files_json AS "files",
          checkpoint_thread_diff_stat_json AS "threadDiffStat",
          assistant_message_id AS "assistantMessageId",
          checkpoint_completed_at AS "completedAt"
        FROM projection_turns
        WHERE checkpoint_turn_count IS NOT NULL
        ORDER BY thread_id ASC, checkpoint_turn_count ASC
      `,
  });

  // The badge starts from the newest measurement among the counted turns (the
  // thread's share of what was uncommitted when that turn finished) and adds
  // the file summaries of every counted turn after it, which is how a running
  // turn's live edits still move the number. A thread with no measurement yet
  // sums every counted turn, as it did before measurements existed. The
  // measurement is picked on its own, not through `json_each`, so a turn that
  // measured zero with no files of its own still wins over older turns.
  //
  // `json_each` expands each turn's stored file summary in place, so the sum
  // costs one pass over projection_turns instead of shipping every file list to
  // the process. Threads with neither a measurement nor a summary produce no
  // row at all, which is how "nothing to report" stays distinguishable from
  // "+0 -0".
  //
  // Deliberately unfiltered by checkpoint_status: a "missing" row is a
  // provider-reported diff captured when a git checkpoint was unavailable (a
  // shared checkout, say), and the turn timeline renders those files the same
  // as a "ready" capture. Filtering here would make the sidebar disagree with
  // the transcript. projection_turns holds one row per turn, and the projector
  // refuses to let a placeholder overwrite a real capture, so no turn is
  // counted twice.
  //
  // The join to projection_threads is what makes the badge resettable: turns at
  // or below the thread's baseline were already committed (or discarded) out of
  // the checkout, so neither their summaries nor their measurements count. A
  // baseline of 0 -- every thread until its checkout is first observed clean --
  // counts every turn, since turn counts start at 1.
  const threadDiffStatQuery = (turnFilter: Statement.Fragment) => sql`
    WITH counted_turns AS (
      SELECT
        turns.thread_id,
        turns.checkpoint_turn_count,
        turns.checkpoint_files_json,
        turns.checkpoint_thread_diff_stat_json
      FROM projection_turns turns
      JOIN projection_threads threads
        ON threads.thread_id = turns.thread_id
        AND turns.checkpoint_turn_count > COALESCE(threads.diff_stat_baseline_turn_count, 0)
      ${turnFilter}
    ),
    latest_measurement AS (
      SELECT thread_id, measured_turn_count, additions, deletions
      FROM (
        SELECT
          thread_id,
          checkpoint_turn_count AS measured_turn_count,
          CAST(json_extract(checkpoint_thread_diff_stat_json, '$.additions') AS INTEGER) AS additions,
          CAST(json_extract(checkpoint_thread_diff_stat_json, '$.deletions') AS INTEGER) AS deletions,
          ROW_NUMBER() OVER (
            PARTITION BY thread_id
            ORDER BY checkpoint_turn_count DESC
          ) AS recency
        FROM counted_turns
        WHERE checkpoint_thread_diff_stat_json IS NOT NULL
      )
      WHERE recency = 1
    ),
    later_files AS (
      SELECT
        counted_turns.thread_id,
        SUM(CAST(json_extract(checkpoint_file.value, '$.additions') AS INTEGER)) AS additions,
        SUM(CAST(json_extract(checkpoint_file.value, '$.deletions') AS INTEGER)) AS deletions
      FROM counted_turns
      LEFT JOIN latest_measurement
        ON latest_measurement.thread_id = counted_turns.thread_id
      CROSS JOIN json_each(counted_turns.checkpoint_files_json) AS checkpoint_file
      WHERE counted_turns.checkpoint_turn_count > COALESCE(latest_measurement.measured_turn_count, 0)
      GROUP BY counted_turns.thread_id
    )
    SELECT
      thread_id AS "threadId",
      COALESCE(SUM(additions), 0) AS "additions",
      COALESCE(SUM(deletions), 0) AS "deletions"
    FROM (
      SELECT thread_id, additions, deletions FROM latest_measurement
      UNION ALL
      SELECT thread_id, additions, deletions FROM later_files
    )
    GROUP BY thread_id
  `;

  const listActiveThreadDiffStatRows = SqlSchema.findAll({
    Request: Schema.Void,
    Result: ProjectionThreadDiffStatDbRowSchema,
    execute: () =>
      threadDiffStatQuery(sql`WHERE threads.deleted_at IS NULL AND threads.archived_at IS NULL`),
  });

  const listArchivedThreadDiffStatRows = SqlSchema.findAll({
    Request: Schema.Void,
    Result: ProjectionThreadDiffStatDbRowSchema,
    execute: () =>
      threadDiffStatQuery(
        sql`WHERE threads.deleted_at IS NULL AND threads.archived_at IS NOT NULL`,
      ),
  });

  const getThreadDiffStatRow = SqlSchema.findOneOption({
    Request: ThreadIdLookupInput,
    Result: ProjectionThreadDiffStatDbRowSchema,
    execute: (request) => threadDiffStatQuery(sql`WHERE turns.thread_id = ${request.threadId}`),
  });

  // A clean status is frequent. Match the checkout before looking up any turns.
  const listThreadDiffStatBaselineRows = SqlSchema.findAll({
    Request: Schema.Void,
    Result: ProjectionThreadDiffStatBaselineDbRowSchema,
    execute: () =>
      sql`
        SELECT
          threads.thread_id AS "threadId",
          threads.project_id AS "projectId",
          projects.workspace_root AS "workspaceRoot",
          threads.worktree_path AS "worktreePath",
          threads.effective_cwd AS "effectiveCwd",
          COALESCE(threads.diff_stat_baseline_turn_count, 0) AS "baselineTurnCount"
        FROM projection_threads threads
        JOIN projection_projects projects
          ON projects.project_id = threads.project_id
        WHERE threads.deleted_at IS NULL
          AND projects.deleted_at IS NULL
        ORDER BY threads.thread_id ASC
      `,
  });

  // One bound array avoids SQLite's variable limit for a busy checkout. Each
  // matching thread can seek its last finished turn in the checkpoint index.
  const listCompletedCheckpointCounts = SqlSchema.findAll({
    Request: Schema.Array(ThreadId),
    Result: Schema.Struct({
      threadId: ThreadId,
      latestCompletedCheckpointTurnCount: Schema.NullOr(NonNegativeInt),
    }),
    execute: (threadIds) => sql`
      SELECT selected.value AS "threadId", (
        SELECT MAX(turns.checkpoint_turn_count)
        FROM projection_turns turns
        WHERE turns.thread_id = selected.value
          AND turns.checkpoint_turn_count IS NOT NULL
          AND turns.completed_at IS NOT NULL
      ) AS "latestCompletedCheckpointTurnCount"
      FROM json_each(${JSON.stringify(threadIds)}) AS selected
    `,
  });

  const listThreadAgentRequestRows = SqlSchema.findAll({
    Request: Schema.Void,
    Result: Schema.Struct({
      threadId: ThreadId,
      agentRequests: Schema.fromJsonString(OrchestrationAgentRequestState),
    }),
    execute: () =>
      sql`
        SELECT
          thread_id AS "threadId",
          agent_requests AS "agentRequests"
        FROM projection_threads
        WHERE deleted_at IS NULL
          AND agent_requests IS NOT NULL
      `,
  });

  // Threads holding a settings change an answer was making (`claimed`); the
  // JSON text match only narrows the rows, the decoded state decides.
  const listClaimedSettingsChangeRows = SqlSchema.findAll({
    Request: Schema.Void,
    Result: Schema.Struct({
      threadId: ThreadId,
      settingsRequests: Schema.fromJsonString(Schema.Array(OrchestrationSettingsChangeRequest)),
    }),
    execute: () =>
      sql`
        SELECT
          thread_id AS "threadId",
          settings_requests AS "settingsRequests"
        FROM projection_threads
        WHERE deleted_at IS NULL
          AND settings_requests LIKE '%"claimed"%'
      `,
  });

  // Threads holding key requests: startup recovery of claimed ones and the
  // expiry timers of saved `commands` files.
  const listSecretRequestRows = SqlSchema.findAll({
    Request: Schema.Void,
    Result: Schema.Struct({
      threadId: ThreadId,
      secretRequests: Schema.fromJsonString(Schema.Array(OrchestrationSecretRequest)),
    }),
    execute: () =>
      sql`
        SELECT
          thread_id AS "threadId",
          secret_requests AS "secretRequests"
        FROM projection_threads
        WHERE deleted_at IS NULL
          AND secret_requests IS NOT NULL
      `,
  });

  // ISO-8601 UTC stamps compare lexicographically, so the window predicate is
  // plain string comparison. A turn overlaps the window if it started or
  // completed at/after `sinceIso`; a turn that started earlier and is still
  // running is covered by the caller's live-session check instead, so a
  // crashed turn that never completed cannot mark the checkout shared forever.
  const listThreadTurnOverlapRows = SqlSchema.findAll({
    Request: ThreadTurnOverlapLookupInput,
    Result: ProjectionThreadTurnOverlapDbRowSchema,
    execute: (request) =>
      sql`
        SELECT DISTINCT
          threads.thread_id AS "threadId",
          projects.workspace_root AS "workspaceRoot",
          threads.worktree_path AS "worktreePath",
          threads.effective_cwd AS "effectiveCwd"
        FROM projection_threads threads
        JOIN projection_projects projects
          ON projects.project_id = threads.project_id
        JOIN projection_turns turns
          ON turns.thread_id = threads.thread_id
        WHERE threads.deleted_at IS NULL
          AND projects.deleted_at IS NULL
          AND threads.thread_id != ${request.excludeThreadId}
          AND (
            turns.started_at >= ${request.sinceIso}
            OR turns.completed_at >= ${request.sinceIso}
          )
          ${request.untilIso === undefined ? sql`` : sql`AND turns.started_at <= ${request.untilIso}`}
      `,
  });

  const listLatestTurnRows = SqlSchema.findAll({
    Request: Schema.Void,
    Result: ProjectionLatestTurnDbRowSchema,
    execute: () =>
      sql`
        SELECT
          turns.thread_id AS "threadId",
          turns.turn_id AS "turnId",
          turns.state,
          turns.requested_at AS "requestedAt",
          turns.started_at AS "startedAt",
          turns.completed_at AS "completedAt",
          turns.assistant_message_id AS "assistantMessageId",
          turns.source_proposed_plan_thread_id AS "sourceProposedPlanThreadId",
          turns.source_proposed_plan_id AS "sourceProposedPlanId",
          turns.provider_initiated AS "providerInitiated"
        FROM projection_threads threads
        JOIN projection_turns turns
          ON turns.thread_id = threads.thread_id
          AND turns.turn_id = threads.latest_turn_id
        WHERE threads.latest_turn_id IS NOT NULL
        ORDER BY turns.thread_id ASC
      `,
  });

  const listActiveLatestTurnRows = SqlSchema.findAll({
    Request: Schema.Void,
    Result: ProjectionLatestTurnDbRowSchema,
    execute: () =>
      sql`
        SELECT
          turns.thread_id AS "threadId",
          turns.turn_id AS "turnId",
          turns.state,
          turns.requested_at AS "requestedAt",
          turns.started_at AS "startedAt",
          turns.completed_at AS "completedAt",
          turns.assistant_message_id AS "assistantMessageId",
          turns.source_proposed_plan_thread_id AS "sourceProposedPlanThreadId",
          turns.source_proposed_plan_id AS "sourceProposedPlanId",
          turns.provider_initiated AS "providerInitiated"
        FROM projection_threads threads
        JOIN projection_turns turns
          ON turns.thread_id = threads.thread_id
          AND turns.turn_id = threads.latest_turn_id
        WHERE threads.deleted_at IS NULL
          AND threads.archived_at IS NULL
          AND threads.latest_turn_id IS NOT NULL
        ORDER BY turns.thread_id ASC
      `,
  });

  const listArchivedLatestTurnRows = SqlSchema.findAll({
    Request: Schema.Void,
    Result: ProjectionLatestTurnDbRowSchema,
    execute: () =>
      sql`
        SELECT
          turns.thread_id AS "threadId",
          turns.turn_id AS "turnId",
          turns.state,
          turns.requested_at AS "requestedAt",
          turns.started_at AS "startedAt",
          turns.completed_at AS "completedAt",
          turns.assistant_message_id AS "assistantMessageId",
          turns.source_proposed_plan_thread_id AS "sourceProposedPlanThreadId",
          turns.source_proposed_plan_id AS "sourceProposedPlanId",
          turns.provider_initiated AS "providerInitiated"
        FROM projection_threads threads
        JOIN projection_turns turns
          ON turns.thread_id = threads.thread_id
          AND turns.turn_id = threads.latest_turn_id
        WHERE threads.deleted_at IS NULL
          AND threads.archived_at IS NOT NULL
          AND threads.latest_turn_id IS NOT NULL
        ORDER BY turns.thread_id ASC
      `,
  });

  const listProjectionStateRows = SqlSchema.findAll({
    Request: Schema.Void,
    Result: ProjectionStateDbRowSchema,
    execute: () =>
      sql`
        SELECT
          projector,
          last_applied_sequence AS "lastAppliedSequence",
          updated_at AS "updatedAt"
        FROM projection_state
      `,
  });

  const readProjectionCounts = SqlSchema.findOne({
    Request: Schema.Void,
    Result: ProjectionCountsRowSchema,
    execute: () =>
      sql`
        WITH eligible_threads AS (
          SELECT
            CASE
              WHEN json_valid(t.participants) AND json_type(t.participants) = 'array' THEN (
                SELECT COUNT(*)
                FROM json_each(t.participants) AS p
                WHERE json_extract(p.value, '$.leftAt') IS NULL
              )
              ELSE 0
            END AS active_added
          FROM projection_threads t
          WHERE t.deleted_at IS NULL
            AND (
              t.move_json IS NULL
              OR NOT json_valid(t.move_json)
              OR json_extract(t.move_json, '$.movedAway') IS NULL
            )
        )
        SELECT
          (SELECT COUNT(*) FROM projection_projects) AS "projectCount",
          (SELECT COUNT(*) FROM projection_threads) AS "threadCount",
          (
            SELECT COUNT(*)
            FROM projection_projects p
            INNER JOIN projection_threads lead
              ON lead.thread_id = p.lead_thread_id
              AND lead.project_id = p.project_id
              AND lead.archived_at IS NULL
              AND lead.deleted_at IS NULL
            WHERE p.deleted_at IS NULL
          ) AS "leadChatCount",
          (
            SELECT COUNT(*)
            FROM project_briefs b
            INNER JOIN projection_projects p ON p.project_id = b.project_id
            WHERE p.deleted_at IS NULL AND TRIM(b.text) != ''
          ) AS "projectsWithBriefCount",
          (
            SELECT COUNT(*)
            FROM project_notes n
            INNER JOIN projection_projects p ON p.project_id = n.project_id
            WHERE p.deleted_at IS NULL
          ) AS "projectNoteCount",
          (
            SELECT COALESCE(SUM(CASE WHEN active_added = 0 THEN 1 ELSE 0 END), 0)
            FROM eligible_threads
          ) AS "singleAgentThreadCount",
          (
            SELECT COALESCE(SUM(CASE WHEN active_added >= 1 THEN 1 ELSE 0 END), 0)
            FROM eligible_threads
          ) AS "roomThreadCount",
          (
            SELECT COALESCE(SUM(CASE WHEN active_added = 1 THEN 1 ELSE 0 END), 0)
            FROM eligible_threads
          ) AS "roomTwoAgentThreadCount",
          (
            SELECT COALESCE(SUM(CASE WHEN active_added >= 2 THEN 1 ELSE 0 END), 0)
            FROM eligible_threads
          ) AS "roomThreePlusAgentThreadCount"
      `,
  });

  const getActiveProjectRowByWorkspaceRoot = SqlSchema.findOneOption({
    Request: WorkspaceRootLookupInput,
    Result: ProjectionProjectLookupRowSchema,
    execute: ({ workspaceRoot }) =>
      sql`
        SELECT
          project_id AS "projectId",
          kind,
          title,
          workspace_root AS "workspaceRoot",
          default_model_selection_json AS "defaultModelSelection",
          scripts_json AS "scripts",
          phone_alerts_muted AS "phoneAlertsMuted",
          worktree_variables_json AS "worktreeVariables",
          lead_thread_id AS "leadThreadId",
          created_at AS "createdAt",
          updated_at AS "updatedAt",
          deleted_at AS "deletedAt"
        FROM projection_projects
        WHERE workspace_root = ${workspaceRoot}
          AND deleted_at IS NULL
        ORDER BY created_at ASC, project_id ASC
        LIMIT 1
      `,
  });

  const getActiveProjectRowById = SqlSchema.findOneOption({
    Request: ProjectIdLookupInput,
    Result: ProjectionProjectLookupRowSchema,
    execute: ({ projectId }) =>
      sql`
        SELECT
          project_id AS "projectId",
          kind,
          title,
          workspace_root AS "workspaceRoot",
          default_model_selection_json AS "defaultModelSelection",
          scripts_json AS "scripts",
          phone_alerts_muted AS "phoneAlertsMuted",
          worktree_variables_json AS "worktreeVariables",
          lead_thread_id AS "leadThreadId",
          created_at AS "createdAt",
          updated_at AS "updatedAt",
          deleted_at AS "deletedAt"
        FROM projection_projects
        WHERE project_id = ${projectId}
          AND deleted_at IS NULL
        LIMIT 1
      `,
  });

  const getThreadCheckpointContextThreadRow = SqlSchema.findOneOption({
    Request: ThreadIdLookupInput,
    Result: ProjectionThreadCheckpointContextThreadRowSchema,
    execute: ({ threadId }) =>
      sql`
        SELECT
          threads.thread_id AS "threadId",
          threads.project_id AS "projectId",
          projects.workspace_root AS "workspaceRoot",
          threads.worktree_path AS "worktreePath"
        FROM projection_threads AS threads
        INNER JOIN projection_projects AS projects
          ON projects.project_id = threads.project_id
        WHERE threads.thread_id = ${threadId}
          AND threads.deleted_at IS NULL
        LIMIT 1
      `,
  });

  const getActiveThreadRowById = SqlSchema.findOneOption({
    Request: ThreadRowLookupInput,
    Result: ProjectionThreadDbRowSchema,
    execute: ({ threadId, includeArchived, requireGoal }) =>
      sql`
        SELECT
          thread_id AS "threadId",
          project_id AS "projectId",
          title,
          model_selection_json AS "modelSelection",
          runtime_mode AS "runtimeMode",
          interaction_mode AS "interactionMode",
          branch,
          worktree_path AS "worktreePath",
          effective_cwd AS "effectiveCwd",
          effective_cwd_source AS "effectiveCwdSource",
          goal AS "goal",
          check_backs AS "checkBacks",
          voice_active AS "voiceActive",
          diff_stat_baseline_turn_count AS "diffStatBaselineTurnCount",
          latest_turn_id AS "latestTurnId",
          created_at AS "createdAt",
          updated_at AS "updatedAt",
          archived_at AS "archivedAt",
          pinned_at AS "pinnedAt",
          pull_request_auto_fix AS "pullRequestAutoFix",
          pull_request_auto_merge AS "pullRequestAutoMerge",
          linked_pull_requests AS "linkedPullRequests",
          dismissed_pull_requests AS "dismissedPullRequests",
          queued_follow_ups AS "queuedFollowUps",
          participants AS "participants",
          side_turn AS "sideTurns",
          agent_role AS "agentRole",
          main_participant_id AS "mainParticipantId",
          room_context AS "roomContext",
          sent_models AS "sentModels",
          agent_requests AS "agentRequests",
          parent_thread_id AS "parentThreadId",
          parent_turn_id AS "parentTurnId",
          attached_to_parent AS "attachedToParent",
          stops_with_parent AS "stopsWithParent",
          placed_under_thread_id AS "placedUnderThreadId",
          child_order AS "childOrder",
          parent_attachment_epoch AS "parentAttachmentEpoch",
          handed_back_at AS "handedBackAt",
          handed_back_turn_id AS "handedBackTurnId",
          archived_with_parent_at AS "archivedWithParentAt",
          child_requests AS "childRequests",
          settings_requests AS "settingsRequests",
          peer_messages AS "peerMessages",
          verification_json AS "verification",
          secret_requests AS "secretRequests",
          remote_origin_json AS "remoteOrigin",
          scheduled_run_json AS "scheduledRun",
  scheduled_attention_json AS "scheduledAttention",
          worktree_origin_json AS "worktreeOrigin",
          outside_origin_json AS "outsideOrigin",
          outside_work_json AS "outsideWork",
          move_json AS "move",
          pending_move_json AS "pendingMove",
          moved_from_json AS "movedFrom",
          last_move_outcome_json AS "lastMoveOutcome",
          move_restore_owed_json AS "moveRestoreOwed",
          adopted_from_link_json AS "adoptedFromLink",
          history_seed_owed AS "historySeedOwed",
          history_seed_message_id AS "historySeedMessageId",
          native_session AS "nativeSession",
          done_override AS "doneOverride",
          done_override_at AS "doneOverrideAt",
          last_seen_at AS "lastSeenAt",
          latest_user_message_at AS "latestUserMessageAt",
          pending_approval_count AS "pendingApprovalCount",
          pending_user_input_count AS "pendingUserInputCount",
          blocking_user_input_count AS "blockingUserInputCount",
          has_actionable_proposed_plan AS "hasActionableProposedPlan",
          deleted_at AS "deletedAt"
        FROM projection_threads
        WHERE thread_id = ${threadId}
          AND deleted_at IS NULL
          AND (archived_at IS NULL OR ${includeArchived === true ? 1 : 0} = 1)
          AND (${requireGoal === true ? 1 : 0} = 0 OR goal IS NOT NULL)
        LIMIT 1
      `,
  });

  const listCappedThreadMessageRowsByThread = SqlSchema.findAll({
    Request: ThreadIdLookupInput,
    Result: ProjectionThreadMessageDbRowSchema,
    execute: ({ threadId }) =>
      sql`
        SELECT ${threadMessageColumns}
        FROM (
          SELECT *
          FROM projection_thread_messages
          WHERE thread_id = ${threadId}
          ORDER BY event_sequence DESC, created_at DESC, message_id DESC
          LIMIT ${MAX_THREAD_MESSAGES}
        )
        ORDER BY event_sequence ASC, created_at ASC, message_id ASC
      `,
  });

  const listThreadMessageRowsByThread = SqlSchema.findAll({
    Request: ThreadIdLookupInput,
    Result: ProjectionThreadMessageDbRowSchema,
    execute: ({ threadId }) =>
      sql`
        SELECT ${threadMessageColumns}
        FROM projection_thread_messages
        WHERE thread_id = ${threadId}
        ORDER BY event_sequence ASC, created_at ASC, message_id ASC
      `,
  });

  const getThreadMessageRow = SqlSchema.findOneOption({
    Request: Schema.Struct({ threadId: ThreadId, messageId: MessageId }),
    Result: ProjectionThreadMessageDbRowSchema,
    execute: ({ threadId, messageId }) =>
      sql`
        SELECT ${threadMessageColumns}
        FROM projection_thread_messages
        WHERE thread_id = ${threadId} AND message_id = ${messageId}
      `,
  });

  /**
   * The messages one turn's prompt is built from: its own, those a room agent
   * has missed (`afterSequence`, and `messageIds` it is still owed), and the
   * user's when the turn's origin has to be traced back.
   */
  const listTurnMessageRows = SqlSchema.findAll({
    Request: Schema.Struct({
      threadId: ThreadId,
      messageIds: Schema.Array(MessageId),
      afterSequence: Schema.NullOr(NonNegativeInt),
      userMessages: Schema.Boolean,
    }),
    Result: ProjectionThreadMessageDbRowSchema,
    execute: ({ threadId, messageIds, afterSequence, userMessages }) =>
      sql`
        SELECT ${threadMessageColumns}
        FROM projection_thread_messages
        WHERE rowid IN (
          SELECT rowid FROM projection_thread_messages
          WHERE thread_id = ${threadId} AND ${sql.in("message_id", messageIds)}
          UNION
          SELECT rowid FROM projection_thread_messages
          WHERE thread_id = ${threadId} AND event_sequence > ${afterSequence}
          UNION
          SELECT rowid FROM projection_thread_messages
          WHERE ${userMessages ? 1 : 0} = 1 AND thread_id = ${threadId} AND role = 'user'
        )
        ORDER BY event_sequence ASC, created_at ASC, message_id ASC
      `,
  });

  /** Every message of the given room requests, so a reply is named for what it answers. */
  const listRequestMessageRows = SqlSchema.findAll({
    Request: Schema.Struct({ threadId: ThreadId, requestIds: Schema.Array(RoomAgentRequestId) }),
    Result: ProjectionThreadMessageDbRowSchema,
    execute: ({ threadId, requestIds }) =>
      sql`
        SELECT ${threadMessageColumns}
        FROM projection_thread_messages
        WHERE thread_id = ${threadId} AND ${sql.in("request_id", requestIds)}
      `,
  });

  /** From the ordering index alone: no row is read. */
  const countThreadMessages = (threadId: ThreadId) =>
    sql<{ readonly count: number }>`
      SELECT COUNT(*) AS count FROM projection_thread_messages WHERE thread_id = ${threadId}
    `.pipe(
      Effect.map((rows) => rows[0]?.count ?? 0),
      Effect.mapError(toPersistenceSqlError("ProjectionSnapshotQuery.countThreadMessages")),
    );

  // A failed turn never told the agent about the device. Read backwards
  // through answered turns, including steers, without fetching transcripts.
  const previousDeviceRows = SqlSchema.findAll({
    Request: Schema.Struct({
      threadId: ThreadId,
      messageId: MessageId,
      participantId: Schema.NullOr(ThreadParticipantId),
      limit: Schema.Number,
    }),
    Result: Schema.Struct({
      id: MessageId,
      role: Schema.Literals(["assistant", "user"]),
      turnId: Schema.NullOr(TurnId),
      sentFrom: Schema.NullOr(Schema.fromJsonString(MessageSentFrom)),
      text: Schema.String,
    }),
    execute: ({ threadId, messageId, participantId, limit }) => sql`
      SELECT message_id AS id, role, turn_id AS "turnId", sent_from AS "sentFrom",
        CASE WHEN role = 'user' AND sent_from IS NOT NULL THEN text ELSE '' END AS text
      FROM projection_thread_messages
      WHERE thread_id = ${threadId} AND role IN ('assistant', 'user')
        AND participant_id IS ${participantId} AND side_turn_id IS NULL AND imported IS NOT 1
        AND (coalesce(event_sequence,-1), created_at, message_id) < (
          SELECT coalesce(event_sequence,-1), created_at, message_id FROM projection_thread_messages
          WHERE thread_id = ${threadId} AND message_id = ${messageId}
        )
      ORDER BY event_sequence DESC, created_at DESC, message_id DESC LIMIT ${limit}
    `,
  });

  const previousDevice = (
    threadId: ThreadId,
    messageId: MessageId,
    participantId: ThreadParticipantId | null,
  ) =>
    Effect.gen(function* () {
      for (let limit = 8; ; limit *= 2) {
        const rows = yield* previousDeviceRows({ threadId, messageId, participantId, limit }).pipe(
          Effect.mapError(
            toPersistenceSqlOrDecodeError(
              "ProjectionSnapshotQuery.previousDevice:query",
              "ProjectionSnapshotQuery.previousDevice:decodeRows",
            ),
          ),
        );
        const previous = previousMessageSentFrom(
          rows.map(({ sentFrom, ...row }) => (sentFrom ? { ...row, sentFrom } : row)).toReversed(),
          null,
          null,
        );
        if (previous || rows.length < limit) return previous;
        // A first desktop send in a legacy transcript has no earlier device.
        // Leave that history in SQLite instead of decoding it page by page.
        if (limit === 8) {
          const earlier = yield* sql`SELECT 1 FROM projection_thread_messages
            WHERE thread_id = ${threadId} AND role = 'user' AND sent_from IS NOT NULL
              AND message_id <> ${messageId} AND participant_id IS ${participantId}
              AND side_turn_id IS NULL AND imported IS NOT 1 LIMIT 1`.pipe(
            Effect.mapError(toPersistenceSqlError("ProjectionSnapshotQuery.hasEarlierDevice")),
          );
          if (earlier.length === 0) return undefined;
        }
      }
    });

  // Fork and setup records only survive in the recent activity window.
  // Limit by the ordering index before inspecting kinds, without decoding
  // tool payloads. A finished setup needs no note after an assistant reply, and
  // a skipped one needs a note only when a restore left packages out.
  const needsTurnHistory = (threadId: ThreadId, worktree: boolean) =>
    sql`
    WITH recent AS (
      SELECT rowid AS id FROM projection_thread_activities WHERE thread_id = ${threadId}
      ORDER BY event_sequence DESC, sequence DESC, created_at DESC, activity_id DESC
      LIMIT ${MAX_THREAD_ACTIVITIES}
    ), relevant AS (
      SELECT kind, payload_json, created_at, event_sequence, sequence, activity_id
      FROM projection_thread_activities
      WHERE rowid IN (SELECT id FROM recent)
        AND (kind = 'thread.fork.context' OR (${worktree ? 1 : 0} AND kind GLOB 'setup-script.*'))
    ), setup AS (
      SELECT * FROM relevant WHERE kind GLOB 'setup-script.*'
      ORDER BY event_sequence DESC, sequence DESC, created_at DESC, activity_id DESC LIMIT 1
    )
    SELECT 1 FROM relevant WHERE kind = 'thread.fork.context'
    UNION ALL SELECT 1 FROM setup WHERE (
      kind <> 'setup-script.skipped' OR json_extract(payload_json, '$.clearedPackages') = 1
    ) AND (
      kind NOT IN ('setup-script.finished', 'setup-script.failed', 'setup-script.skipped') OR NOT EXISTS (
        SELECT 1 FROM projection_thread_messages WHERE thread_id = ${threadId}
          AND role = 'assistant' AND created_at > setup.created_at
      )
    ) LIMIT 1
  `.pipe(
      Effect.map((rows) => rows.length > 0),
      Effect.mapError(toPersistenceSqlError("ProjectionSnapshotQuery.needsTurnHistory")),
    );

  const getAssistantMessageIdForTurnRow = SqlSchema.findOneOption({
    Request: Schema.Struct({ threadId: ThreadId, turnId: TurnId }),
    Result: Schema.Struct({ messageId: MessageId }),
    execute: ({ threadId, turnId }) =>
      sql`
        SELECT message_id AS "messageId"
        FROM projection_thread_messages
        WHERE thread_id = ${threadId} AND turn_id = ${turnId} AND role = 'assistant'
        LIMIT 1
      `,
  });

  // Walks back from the chat's newest message and stops at the turn's last reply.
  const getLastAssistantMessageIdRow = SqlSchema.findOneOption({
    Request: Schema.Struct({ threadId: ThreadId, turnId: TurnId }),
    Result: Schema.Struct({ messageId: MessageId }),
    execute: ({ threadId, turnId }) =>
      sql`
        SELECT message_id AS "messageId"
        FROM (
          SELECT message_id, turn_id, role, event_sequence, created_at
          FROM projection_thread_messages
          WHERE thread_id = ${threadId}
          ORDER BY event_sequence DESC, created_at DESC, message_id DESC
          LIMIT ${MAX_THREAD_MESSAGES}
        )
        WHERE turn_id = ${turnId} AND role = 'assistant'
        ORDER BY event_sequence DESC, created_at DESC, message_id DESC
        LIMIT 1
      `,
  });

  // Workflow runs: the run is stored as JSON (see ProjectionThreadWorkflowRuns).
  const listThreadWorkflowRunRows = SqlSchema.findAll({
    Request: Schema.Void,
    Result: WorkflowRunDbRow,
    execute: () =>
      sql`
        SELECT runs.thread_id AS "threadId", runs.run_json AS "runJson"
        FROM projection_thread_workflow_runs AS runs
        ORDER BY runs.thread_id ASC, runs.started_at ASC, runs.task_id ASC
      `,
  });

  const listThreadWorkflowRunRowsByThread = SqlSchema.findAll({
    Request: Schema.Struct({ threadId: ThreadId }),
    Result: WorkflowRunDbRow,
    execute: ({ threadId }) =>
      sql`
        SELECT thread_id AS "threadId", run_json AS "runJson"
        FROM projection_thread_workflow_runs
        WHERE thread_id = ${threadId}
        ORDER BY started_at ASC, task_id ASC
      `,
  });

  const listRunningWorkflowRunRows = SqlSchema.findAll({
    Request: Schema.Void,
    Result: WorkflowRunDbRow,
    execute: () =>
      sql`
        SELECT thread_id AS "threadId", run_json AS "runJson"
        FROM projection_thread_workflow_runs
        WHERE status = 'running'
      `,
  });

  const listRunningWorkflowRuns: ProjectionSnapshotQueryShape["listRunningWorkflowRuns"] = () =>
    listRunningWorkflowRunRows(undefined).pipe(
      Effect.map(decodeWorkflowRunRows),
      Effect.mapError(
        toPersistenceSqlOrDecodeError(
          "ProjectionSnapshotQuery.listRunningWorkflowRuns:query",
          "ProjectionSnapshotQuery.listRunningWorkflowRuns:decodeRows",
        ),
      ),
    );

  const listStartupActiveThreadRows = SqlSchema.findAll({
    Request: Schema.Void,
    Result: Schema.Struct({
      threadId: ThreadId,
      modelSelection: ProjectionThreadShellDbRowSchema.fields.modelSelection,
      goal: ProjectionThreadShellDbRowSchema.fields.goal,
      participants: ProjectionThreadShellDbRowSchema.fields.participants,
      sideTurns: ProjectionThreadShellDbRowSchema.fields.sideTurns,
    }),
    execute: () =>
      sql`
        SELECT
          thread_id AS "threadId",
          model_selection_json AS "modelSelection",
          goal AS "goal",
          participants AS "participants",
          side_turn AS "sideTurns"
        FROM projection_threads
        WHERE deleted_at IS NULL
          AND archived_at IS NULL
        ORDER BY created_at ASC, thread_id ASC
      `,
  });

  const listStartupSessionSettlementState: NonNullable<
    ProjectionSnapshotQueryShape["listStartupSessionSettlementState"]
  > = () =>
    sql
      .withTransaction(
        Effect.all([
          listStartupActiveThreadRows(undefined),
          listActiveThreadSessionRows(undefined),
          listArchivedThreadSessionRows(undefined),
          listArchivedSideTurnRows(undefined),
        ]),
      )
      .pipe(
        Effect.map(([activeRows, activeSessionRows, archivedSessionRows, archivedSideTurnRows]) => {
          const activeSessionByThread = new Map(
            activeSessionRows.map((row) => [row.threadId, mapSessionRow(row)] as const),
          );
          const activeThreads = activeRows.map((row) => ({
            id: row.threadId,
            session: activeSessionByThread.get(row.threadId) ?? null,
            sideTurns: row.sideTurns ?? [],
            goal: row.goal,
            participants: row.participants,
            modelSelection: row.modelSelection,
          }));
          const archivedByThread = new Map<
            ThreadId,
            {
              readonly threadId: ThreadId;
              session: OrchestrationSession | null;
              sideTurns: ReadonlyArray<OrchestrationSideTurn>;
            }
          >();
          const archivedEntryFor = (threadId: ThreadId) => {
            const existing = archivedByThread.get(threadId);
            if (existing !== undefined) return existing;
            const created = { threadId, session: null, sideTurns: [] };
            archivedByThread.set(threadId, created);
            return created;
          };
          for (const row of archivedSessionRows) {
            archivedEntryFor(row.threadId).session = mapSessionRow(row);
          }
          for (const row of archivedSideTurnRows) {
            archivedEntryFor(row.threadId).sideTurns = row.sideTurns;
          }
          return {
            activeThreads,
            archivedThreads: [...archivedByThread.values()],
          };
        }),
        Effect.mapError(
          toPersistenceSqlOrDecodeError(
            "ProjectionSnapshotQuery.listStartupSessionSettlementState:query",
            "ProjectionSnapshotQuery.listStartupSessionSettlementState:decodeRows",
          ),
        ),
      );

  const listArchivedThreadsLiveState: ProjectionSnapshotQueryShape["listArchivedThreadsLiveState"] =
    () =>
      sql
        .withTransaction(
          Effect.all([
            listArchivedThreadSessionRows(undefined),
            listArchivedSideTurnRows(undefined),
          ]),
        )
        .pipe(
          Effect.map(([sessionRows, sideTurnRows]) => {
            const byThread = new Map<
              ThreadId,
              {
                readonly threadId: ThreadId;
                session: OrchestrationSession | null;
                sideTurns: ReadonlyArray<OrchestrationSideTurn>;
              }
            >();
            const entryFor = (threadId: ThreadId) => {
              const existing = byThread.get(threadId);
              if (existing !== undefined) return existing;
              const created = { threadId, session: null, sideTurns: [] };
              byThread.set(threadId, created);
              return created;
            };
            for (const row of sessionRows) entryFor(row.threadId).session = mapSessionRow(row);
            for (const row of sideTurnRows) entryFor(row.threadId).sideTurns = row.sideTurns;
            return [...byThread.values()];
          }),
          Effect.mapError(
            toPersistenceSqlOrDecodeError(
              "ProjectionSnapshotQuery.listArchivedThreadsLiveState:query",
              "ProjectionSnapshotQuery.listArchivedThreadsLiveState:decodeRows",
            ),
          ),
        );

  const listThreadPageRows = SqlSchema.findAll({
    Request: Schema.Void,
    Result: ProjectionThreadPageDbRowSchema,
    execute: () =>
      sql`
        SELECT
          thread_id AS "threadId",
          page_id AS "pageId",
          turn_id AS "turnId",
          version_id AS "versionId",
          version,
          participant_id AS "participantId",
          title,
          kind,
          height,
          heights_json AS "heights",
          icon,
          share_url AS "shareUrl",
          placement_sequence AS "placementSequence",
          event_sequence AS "eventSequence",
          created_at AS "createdAt",
          updated_at AS "updatedAt"
        FROM projection_thread_pages
        ORDER BY thread_id ASC, placement_sequence ASC, created_at ASC, version_id ASC
      `,
  });

  const listThreadPageRowsByThread = SqlSchema.findAll({
    Request: ThreadIdLookupInput,
    Result: ProjectionThreadPageDbRowSchema,
    execute: ({ threadId }) =>
      sql`
        SELECT
          thread_id AS "threadId",
          page_id AS "pageId",
          turn_id AS "turnId",
          version_id AS "versionId",
          version,
          participant_id AS "participantId",
          title,
          kind,
          height,
          heights_json AS "heights",
          icon,
          share_url AS "shareUrl",
          placement_sequence AS "placementSequence",
          event_sequence AS "eventSequence",
          created_at AS "createdAt",
          updated_at AS "updatedAt"
        FROM projection_thread_pages
        WHERE thread_id = ${threadId}
        ORDER BY placement_sequence ASC, created_at ASC, version_id ASC
      `,
  });

  const listCommandRequestRows = SqlSchema.findAll({
    Request: Schema.Void,
    Result: CommandRequestJsonRow,
    execute: () =>
      sql`
        SELECT thread_id AS "threadId", request_json AS "json"
        FROM projection_thread_command_requests
        ORDER BY thread_id ASC, event_sequence ASC, request_id ASC
      `,
  });
  const listCommandRequestRowsByThread = SqlSchema.findAll({
    Request: ThreadIdLookupInput,
    Result: CommandRequestJsonRow,
    execute: ({ threadId }) =>
      sql`
        SELECT thread_id AS "threadId", request_json AS "json"
        FROM projection_thread_command_requests
        WHERE thread_id = ${threadId}
        ORDER BY event_sequence ASC, request_id ASC
      `,
  });
  const listCommandRunRows = SqlSchema.findAll({
    Request: Schema.Void,
    Result: CommandRunJsonRow,
    execute: () =>
      sql`
        SELECT thread_id AS "threadId", run_json AS "json"
        FROM projection_thread_command_runs
        ORDER BY thread_id ASC, event_sequence ASC, run_id ASC
      `,
  });
  const listCommandRunRowsByThread = SqlSchema.findAll({
    Request: ThreadIdLookupInput,
    Result: CommandRunJsonRow,
    execute: ({ threadId }) =>
      sql`
        SELECT thread_id AS "threadId", run_json AS "json"
        FROM projection_thread_command_runs
        WHERE thread_id = ${threadId}
        ORDER BY event_sequence ASC, run_id ASC
      `,
  });

  const listThreadProposedPlanRowsByThread = SqlSchema.findAll({
    Request: ThreadIdLookupInput,
    Result: ProjectionThreadProposedPlanDbRowSchema,
    execute: ({ threadId }) =>
      sql`
        SELECT
          plan_id AS "planId",
          event_sequence AS "eventSequence",
          thread_id AS "threadId",
          turn_id AS "turnId",
          plan_markdown AS "planMarkdown",
          implemented_at AS "implementedAt",
          implementation_thread_id AS "implementationThreadId",
          dismissed_at AS "dismissedAt",
          created_at AS "createdAt",
          updated_at AS "updatedAt"
        FROM projection_thread_proposed_plans
        WHERE thread_id = ${threadId}
        ORDER BY event_sequence ASC, created_at ASC, plan_id ASC
      `,
  });

  const listThreadActivityRowsByThread = SqlSchema.findAll({
    Request: ThreadActivitiesLookupInput,
    Result: ProjectionThreadActivityDbRowSchema,
    execute: ({ threadId, latestTurnId }) =>
      sql`
        WITH limited_activities AS (
          SELECT rowid AS activity_rowid
          FROM projection_thread_activities
          WHERE thread_id = ${threadId}
          ORDER BY
            event_sequence DESC,
            sequence DESC,
            created_at DESC,
            activity_id DESC
          LIMIT ${MAX_THREAD_ACTIVITIES}
        ), latest_plan AS (
          SELECT rowid AS activity_rowid, turn_id
          FROM projection_thread_activities
          WHERE thread_id = ${threadId}
            AND kind = 'turn.plan.updated'
          ORDER BY event_sequence DESC, sequence DESC, created_at DESC, activity_id DESC
          LIMIT 1
        ), recent_plans AS (
          SELECT rowid AS activity_rowid, turn_id
          FROM projection_thread_activities
          WHERE thread_id = ${threadId}
            AND kind = 'turn.plan.updated'
          ORDER BY event_sequence DESC, sequence DESC, created_at DESC, activity_id DESC
          LIMIT ${MAX_RETAINED_PLAN_UPDATES}
        )
        SELECT
          activity_id AS "activityId",
          event_sequence AS "eventSequence",
          thread_id AS "threadId",
          turn_id AS "turnId",
          side_turn_id AS "sideTurnId",
          participant_id AS "participantId",
          tone,
          kind,
          summary,
          payload_json AS "payload",
          sequence,
          created_at AS "createdAt"
        FROM projection_thread_activities
        -- IN handles overlapping ids before SQLite reads the activity payloads.
        WHERE rowid IN (
          SELECT activity_rowid FROM limited_activities
          UNION ALL
          -- Match migration 070's prompt index exactly. Migration 135 indexes
          -- questions for the requesting agent separately.
          SELECT rowid FROM projection_thread_activities
          WHERE thread_id = ${threadId}
            AND kind IN (
              'approval.requested', 'approval.resolved', 'provider.approval.respond.failed',
              'user-input.requested', 'user-input.resolved', 'provider.user-input.respond.failed'
            )
          UNION ALL
          SELECT rowid FROM projection_thread_activities
          WHERE thread_id = ${threadId} AND kind = 'agent.requester-question'
          UNION ALL
          -- Only the latest turn can hold an active thread action review, and
          -- its prompt suggestion is the one the composer offers. (In a room
          -- it can offer an earlier turn's, which lasts only as long as the
          -- window.) Use the turn index so the six-kind prompt index stays
          -- intact.
          SELECT rowid FROM projection_thread_activities
          WHERE thread_id = ${threadId}
            AND turn_id = ${latestTurnId}
            AND kind IN (
              ${THREAD_ACTION_REQUESTED}, ${THREAD_ACTION_ANSWERED},
              ${PROMPT_SUGGESTION_ACTIVITY_KIND}
            )
          UNION ALL
          -- Keep the newest plan even when it has no turn. Also keep recent
          -- updates for that turn, as in retainThreadActivities.
          SELECT activity_rowid FROM latest_plan
          UNION ALL
          SELECT activity_rowid FROM recent_plans
          WHERE turn_id = (SELECT turn_id FROM latest_plan)
        )
        ORDER BY
          event_sequence ASC,
          sequence ASC,
          created_at ASC,
          activity_id ASC
      `,
  });

  // Startup needs only the latest turn's review and receipt. Start with the
  // short list of them (migration 140): finding them by kind reads every
  // activity of the turn, which takes seconds when the file is not cached.
  const listThreadActionReviewRows = SqlSchema.findAll({
    Request: Schema.Void,
    Result: ProjectionThreadActivityDbRowSchema,
    execute: () => sql`
      SELECT
        a.activity_id AS "activityId", a.event_sequence AS "eventSequence",
        a.thread_id AS "threadId", a.turn_id AS "turnId",
        a.side_turn_id AS "sideTurnId", a.participant_id AS "participantId",
        a.tone, a.kind, a.summary, a.payload_json AS "payload", a.sequence,
        a.created_at AS "createdAt"
      FROM projection_thread_action_reviews AS r
        CROSS JOIN projection_threads AS t
        CROSS JOIN projection_thread_activities AS a
      WHERE t.thread_id = r.thread_id AND t.latest_turn_id = r.turn_id
        AND t.deleted_at IS NULL AND t.archived_at IS NULL
        AND a.activity_id = r.activity_id
        AND a.thread_id = r.thread_id AND a.turn_id = r.turn_id
      ORDER BY a.thread_id, a.event_sequence, a.sequence, a.created_at, a.activity_id
    `,
  });

  const listThreadActivityRowsByTurn = SqlSchema.findAll({
    Request: TurnActivityLookupInput,
    Result: ProjectionThreadActivityDbRowSchema,
    execute: ({ threadId, turnId }) =>
      sql`
        SELECT
          activity_id AS "activityId",
          event_sequence AS "eventSequence",
          thread_id AS "threadId",
          turn_id AS "turnId",
          side_turn_id AS "sideTurnId",
          participant_id AS "participantId",
          tone,
          kind,
          summary,
          payload_json AS "payload",
          sequence,
          created_at AS "createdAt"
        FROM projection_thread_activities
        WHERE thread_id = ${threadId}
          AND turn_id = ${turnId}
        ORDER BY
          event_sequence ASC,
          sequence ASC,
          created_at ASC,
          activity_id ASC
      `,
  });

  const getThreadSessionRowByThread = SqlSchema.findOneOption({
    Request: ThreadIdLookupInput,
    Result: ProjectionThreadSessionDbRowSchema,
    execute: ({ threadId }) =>
      sql`
        SELECT
          thread_id AS "threadId",
          status,
          provider_name AS "providerName",
          provider_instance_id AS "providerInstanceId",
          provider_session_id AS "providerSessionId",
          provider_thread_id AS "providerThreadId",
          runtime_mode AS "runtimeMode",
          checkout_cwd AS "checkoutCwd",
          participant_id AS "participantId",
          active_turn_id AS "activeTurnId",
          pending_background_task_count AS "pendingBackgroundTaskCount",
          awaited_background_task_count AS "awaitedBackgroundTaskCount",
          awaited_background_tasks AS "awaitedBackgroundTasks",
          left_running_tasks AS "leftRunningTasks",
          other_agents_left_running_tasks AS "otherAgentsLeftRunningTasks",
          startup,
          last_error AS "lastError",
          last_error_at AS "lastErrorAt",
          last_error_dismissed_at AS "lastErrorDismissedAt",
          last_error_usage_limit AS "lastErrorUsageLimit",
          continue_at_reset AS "continueAtReset",
          stop_requested_turn_id AS "stopRequestedTurnId",
          updated_at AS "updatedAt"
        FROM projection_thread_sessions
        WHERE thread_id = ${threadId}
        LIMIT 1
      `,
  });

  const listThreadIdsNeedingStartupReconciliationRows = SqlSchema.findAll({
    Request: Schema.Void,
    Result: Schema.Struct({ threadId: ThreadId }),
    execute: () =>
      sql`
        SELECT thread_id AS "threadId"
        FROM projection_thread_sessions
        WHERE status != 'stopped'
        UNION
        SELECT thread_id AS "threadId"
        FROM projection_threads
        WHERE deleted_at IS NULL
          AND check_backs IS NOT NULL
          AND check_backs != '[]'
      `,
  });

  const listThreadSubagentRowsByThread = SqlSchema.findAll({
    Request: ThreadIdLookupInput,
    Result: ProjectionThreadSubagentDbRowSchema,
    execute: ({ threadId }) =>
      sql`
        SELECT
          thread_id AS "threadId",
          subagent_id AS "id",
          agent_thread_id AS "agentThreadId",
          parent_agent_thread_id AS "parentAgentThreadId",
          spawn_call_id AS "spawnCallId",
          transcript_agent_id AS "transcriptAgentId",
          turn_id AS "turnId",
          agent_path AS "agentPath",
          parent_agent_path AS "parentAgentPath",
          tree_depth AS "treeDepth",
          is_backgrounded AS "isBackgrounded",
          agent_provider AS "agentProvider",
          session_provider AS "sessionProvider",
          session_provider_instance_id AS "sessionProviderInstanceId",
          nickname,
          role,
          objective,
          status,
          requested_model AS "requestedModel",
          resolved_model AS "resolvedModel",
          reasoning_effort AS "reasoningEffort",
          model_provenance AS "modelProvenance",
          reasoning_effort_provenance AS "reasoningEffortProvenance",
          result_body AS "resultBody",
          result_created_at AS "resultCreatedAt",
          result_event_sequence AS "resultEventSequence",
          live_event_sequence AS "liveEventSequence",
          created_at AS "createdAt",
          updated_at AS "updatedAt"
        FROM projection_thread_subagents
        WHERE thread_id = ${threadId}
        ORDER BY created_at ASC, subagent_id ASC
      `,
  });

  const getLatestTurnRowByThread = SqlSchema.findOneOption({
    Request: ThreadIdLookupInput,
    Result: ProjectionLatestTurnDbRowSchema,
    execute: ({ threadId }) =>
      sql`
        SELECT
          turns.thread_id AS "threadId",
          turns.turn_id AS "turnId",
          turns.state,
          turns.requested_at AS "requestedAt",
          turns.started_at AS "startedAt",
          turns.completed_at AS "completedAt",
          turns.assistant_message_id AS "assistantMessageId",
          turns.source_proposed_plan_thread_id AS "sourceProposedPlanThreadId",
          turns.source_proposed_plan_id AS "sourceProposedPlanId",
          turns.provider_initiated AS "providerInitiated"
        FROM projection_threads threads
        JOIN projection_turns turns
          ON turns.thread_id = threads.thread_id
          AND turns.turn_id = threads.latest_turn_id
        WHERE threads.thread_id = ${threadId}
          AND threads.deleted_at IS NULL
          AND threads.archived_at IS NULL
        LIMIT 1
      `,
  });

  const checkpointColumns = sql`
    thread_id AS "threadId",
    turn_id AS "turnId",
    checkpoint_turn_count AS "checkpointTurnCount",
    checkpoint_ref AS "checkpointRef",
    checkpoint_status AS "status",
    checkpoint_files_json AS "files",
    checkpoint_thread_diff_stat_json AS "threadDiffStat",
    assistant_message_id AS "assistantMessageId",
    checkpoint_completed_at AS "completedAt"
  `;

  const listCheckpointRowsByThread = SqlSchema.findAll({
    Request: ThreadIdLookupInput,
    Result: ProjectionCheckpointDbRowSchema,
    execute: ({ threadId }) =>
      sql`
        SELECT ${checkpointColumns}
        FROM projection_turns
        WHERE thread_id = ${threadId}
          AND checkpoint_turn_count IS NOT NULL
        ORDER BY checkpoint_turn_count ASC
      `,
  });

  const listCheckpointRowsByMessages = SqlSchema.findAll({
    Request: Schema.Struct({ threadId: ThreadId, messageIds: Schema.Array(MessageId) }),
    Result: ProjectionCheckpointDbRowSchema,
    execute: ({ threadId, messageIds }) =>
      sql`
        SELECT ${checkpointColumns}
        FROM projection_turns
        WHERE thread_id = ${threadId}
          AND checkpoint_turn_count IS NOT NULL
          AND ${sql.in("assistant_message_id", messageIds)}
        ORDER BY checkpoint_turn_count ASC
      `,
  });

  const getFullThreadDiffContextRow = SqlSchema.findOneOption({
    Request: FullThreadDiffContextLookupInput,
    Result: ProjectionFullThreadDiffContextRowSchema,
    execute: ({ threadId, checkpointTurnCount }) =>
      sql`
        SELECT
          threads.thread_id AS "threadId",
          threads.project_id AS "projectId",
          projects.workspace_root AS "workspaceRoot",
          threads.worktree_path AS "worktreePath",
          (
            SELECT MAX(turns.checkpoint_turn_count)
            FROM projection_turns AS turns
            WHERE turns.thread_id = threads.thread_id
              AND turns.checkpoint_turn_count IS NOT NULL
          ) AS "latestCheckpointTurnCount",
          (
            SELECT turns.checkpoint_ref
            FROM projection_turns AS turns
            WHERE turns.thread_id = threads.thread_id
              AND turns.checkpoint_turn_count = ${checkpointTurnCount}
            LIMIT 1
          ) AS "toCheckpointRef",
          (
            SELECT json_group_array(DISTINCT json_extract(checkpoint_file.value, '$.path'))
            FROM projection_turns AS turns
            CROSS JOIN json_each(turns.checkpoint_files_json) AS checkpoint_file
            WHERE turns.thread_id = threads.thread_id
              AND turns.checkpoint_turn_count IS NOT NULL
              AND turns.checkpoint_turn_count <= ${checkpointTurnCount}
          ) AS "attributedFilePaths"
        FROM projection_threads AS threads
        INNER JOIN projection_projects AS projects
          ON projects.project_id = threads.project_id
        WHERE threads.thread_id = ${threadId}
          AND threads.deleted_at IS NULL
        LIMIT 1
      `,
  });

  const getProjectCatalog: ProjectionSnapshotQueryShape["getProjectCatalog"] = () =>
    sql
      .withTransaction(
        Effect.all([
          listProjectCatalogRows(undefined).pipe(
            Effect.mapError(
              toPersistenceSqlOrDecodeError(
                "ProjectionSnapshotQuery.getProjectCatalog:listProjects:query",
                "ProjectionSnapshotQuery.getProjectCatalog:listProjects:decodeRows",
              ),
            ),
          ),
          listProjectionStateRows(undefined).pipe(
            Effect.mapError(
              toPersistenceSqlOrDecodeError(
                "ProjectionSnapshotQuery.getProjectCatalog:listProjectionState:query",
                "ProjectionSnapshotQuery.getProjectCatalog:listProjectionState:decodeRows",
              ),
            ),
          ),
        ]),
      )
      .pipe(
        Effect.flatMap(([projectRows, stateRows]) => {
          let updatedAt: string | null = null;
          for (const row of projectRows) {
            updatedAt = maxIso(updatedAt, row.updatedAt);
          }
          for (const row of stateRows) {
            updatedAt = maxIso(updatedAt, row.updatedAt);
          }

          return decodeProjectCatalog({
            snapshotSequence: computeSnapshotSequence(stateRows),
            projects: projectRows.map((row) => ({
              id: row.projectId,
              kind: row.kind,
              title: row.title,
              workspaceRoot: row.workspaceRoot,
              ...(row.leadThreadId !== null ? { leadThreadId: row.leadThreadId } : {}),
              createdAt: row.createdAt,
              updatedAt: row.updatedAt,
              deletedAt: row.deletedAt,
            })),
            updatedAt: updatedAt ?? "1970-01-01T00:00:00.000Z",
          }).pipe(
            Effect.mapError(
              toPersistenceDecodeError(
                "ProjectionSnapshotQuery.getProjectCatalog:decodeProjectCatalog",
              ),
            ),
          );
        }),
        Effect.mapError((error) => {
          if (isPersistenceError(error)) {
            return error;
          }
          return toPersistenceSqlError("ProjectionSnapshotQuery.getProjectCatalog:query")(error);
        }),
      );

  const getSnapshot: ProjectionSnapshotQueryShape["getSnapshot"] = () =>
    sql
      .withTransaction(
        Effect.all([
          listProjectRows(undefined).pipe(
            Effect.mapError(
              toPersistenceSqlOrDecodeError(
                "ProjectionSnapshotQuery.getSnapshot:listProjects:query",
                "ProjectionSnapshotQuery.getSnapshot:listProjects:decodeRows",
              ),
            ),
          ),
          listThreadRows(undefined).pipe(
            Effect.mapError(
              toPersistenceSqlOrDecodeError(
                "ProjectionSnapshotQuery.getSnapshot:listThreads:query",
                "ProjectionSnapshotQuery.getSnapshot:listThreads:decodeRows",
              ),
            ),
          ),
          listThreadMessageRows(undefined).pipe(
            Effect.mapError(
              toPersistenceSqlOrDecodeError(
                "ProjectionSnapshotQuery.getSnapshot:listThreadMessages:query",
                "ProjectionSnapshotQuery.getSnapshot:listThreadMessages:decodeRows",
              ),
            ),
          ),
          listThreadProposedPlanRows(undefined).pipe(
            Effect.mapError(
              toPersistenceSqlOrDecodeError(
                "ProjectionSnapshotQuery.getSnapshot:listThreadProposedPlans:query",
                "ProjectionSnapshotQuery.getSnapshot:listThreadProposedPlans:decodeRows",
              ),
            ),
          ),
          listThreadActivityRows(undefined).pipe(
            Effect.mapError(
              toPersistenceSqlOrDecodeError(
                "ProjectionSnapshotQuery.getSnapshot:listThreadActivities:query",
                "ProjectionSnapshotQuery.getSnapshot:listThreadActivities:decodeRows",
              ),
            ),
          ),
          listThreadSessionRows(undefined).pipe(
            Effect.mapError(
              toPersistenceSqlOrDecodeError(
                "ProjectionSnapshotQuery.getSnapshot:listThreadSessions:query",
                "ProjectionSnapshotQuery.getSnapshot:listThreadSessions:decodeRows",
              ),
            ),
          ),
          listThreadSubagentRows(false).pipe(
            Effect.mapError(
              toPersistenceSqlOrDecodeError(
                "ProjectionSnapshotQuery.getSnapshot:listThreadSubagents:query",
                "ProjectionSnapshotQuery.getSnapshot:listThreadSubagents:decodeRows",
              ),
            ),
          ),
          listCheckpointRows(undefined).pipe(
            Effect.mapError(
              toPersistenceSqlOrDecodeError(
                "ProjectionSnapshotQuery.getSnapshot:listCheckpoints:query",
                "ProjectionSnapshotQuery.getSnapshot:listCheckpoints:decodeRows",
              ),
            ),
          ),
          listLatestTurnRows(undefined).pipe(
            Effect.mapError(
              toPersistenceSqlOrDecodeError(
                "ProjectionSnapshotQuery.getSnapshot:listLatestTurns:query",
                "ProjectionSnapshotQuery.getSnapshot:listLatestTurns:decodeRows",
              ),
            ),
          ),
          listProjectionStateRows(undefined).pipe(
            Effect.mapError(
              toPersistenceSqlOrDecodeError(
                "ProjectionSnapshotQuery.getSnapshot:listProjectionState:query",
                "ProjectionSnapshotQuery.getSnapshot:listProjectionState:decodeRows",
              ),
            ),
          ),
          listThreadPageRows(undefined).pipe(
            Effect.mapError(
              toPersistenceSqlOrDecodeError(
                "ProjectionSnapshotQuery.getSnapshot:listThreadPages:query",
                "ProjectionSnapshotQuery.getSnapshot:listThreadPages:decodeRows",
              ),
            ),
          ),
          listThreadWorkflowRunRows(undefined).pipe(
            Effect.mapError(
              toPersistenceSqlOrDecodeError(
                "ProjectionSnapshotQuery.getSnapshot:listThreadWorkflowRuns:query",
                "ProjectionSnapshotQuery.getSnapshot:listThreadWorkflowRuns:decodeRows",
              ),
            ),
          ),
          listCommandRequestRows(undefined).pipe(
            Effect.mapError(
              toPersistenceSqlOrDecodeError(
                "ProjectionSnapshotQuery.getSnapshot:listCommandRequests:query",
                "ProjectionSnapshotQuery.getSnapshot:listCommandRequests:decodeRows",
              ),
            ),
          ),
          listCommandRunRows(undefined).pipe(
            Effect.mapError(
              toPersistenceSqlOrDecodeError(
                "ProjectionSnapshotQuery.getSnapshot:listCommandRuns:query",
                "ProjectionSnapshotQuery.getSnapshot:listCommandRuns:decodeRows",
              ),
            ),
          ),
        ]),
      )
      .pipe(
        Effect.flatMap(
          ([
            projectRows,
            threadRows,
            messageRows,
            proposedPlanRows,
            activityRows,
            sessionRows,
            subagentRows,
            checkpointRows,
            latestTurnRows,
            stateRows,
            pageRows,
            workflowRunRows,
            commandRequestRows,
            commandRunRows,
          ]) =>
            Effect.gen(function* () {
              const pagesByThread = pagesByThreadOf(pageRows);
              const workflowRunsByThread = workflowRunsByThreadOf(workflowRunRows);
              const commandRequestsByThread = commandItemsByThreadOf(
                commandRequestRows,
                MAX_THREAD_COMMAND_REQUESTS,
              );
              const commandRunsByThread = commandItemsByThreadOf(
                commandRunRows,
                MAX_THREAD_COMMAND_RUNS,
              );
              const messagesByThread = new Map<string, Array<OrchestrationMessage>>();
              const proposedPlansByThread = new Map<string, Array<OrchestrationProposedPlan>>();
              const activitiesByThread = new Map<string, Array<OrchestrationThreadActivity>>();
              const subagentsByThread = new Map<string, Array<OrchestrationSubagent>>();
              const checkpointsByThread = new Map<string, Array<OrchestrationCheckpointSummary>>();
              const sessionsByThread = new Map<string, OrchestrationSession>();
              const latestTurnByThread = new Map<string, OrchestrationLatestTurn>();

              let updatedAt: string | null = null;

              for (const row of projectRows) {
                updatedAt = maxIso(updatedAt, row.updatedAt);
              }
              for (const row of threadRows) {
                updatedAt = maxIso(updatedAt, row.updatedAt);
              }
              for (const row of stateRows) {
                updatedAt = maxIso(updatedAt, row.updatedAt);
              }

              for (const row of messageRows) {
                updatedAt = maxIso(updatedAt, row.updatedAt);
                const threadMessages = messagesByThread.get(row.threadId) ?? [];
                threadMessages.push(mapThreadMessageRow(row));
                messagesByThread.set(row.threadId, threadMessages);
              }

              for (const row of proposedPlanRows) {
                updatedAt = maxIso(updatedAt, row.updatedAt);
                const threadProposedPlans = proposedPlansByThread.get(row.threadId) ?? [];
                threadProposedPlans.push({
                  id: row.planId,
                  ...(row.eventSequence !== null ? { eventSequence: row.eventSequence } : {}),
                  turnId: row.turnId,
                  planMarkdown: row.planMarkdown,
                  implementedAt: row.implementedAt,
                  implementationThreadId: row.implementationThreadId,
                  dismissedAt: row.dismissedAt,
                  createdAt: row.createdAt,
                  updatedAt: row.updatedAt,
                });
                proposedPlansByThread.set(row.threadId, threadProposedPlans);
              }

              for (const row of activityRows) {
                updatedAt = maxIso(updatedAt, row.createdAt);
                const threadActivities = activitiesByThread.get(row.threadId) ?? [];
                threadActivities.push(mapThreadActivityRow(row));
                activitiesByThread.set(row.threadId, threadActivities);
              }

              for (const row of subagentRows) {
                updatedAt = maxIso(updatedAt, row.updatedAt);
                const threadSubagents = subagentsByThread.get(row.threadId) ?? [];
                threadSubagents.push(mapThreadSubagentRow(row));
                subagentsByThread.set(row.threadId, threadSubagents);
              }

              for (const row of checkpointRows) {
                updatedAt = maxIso(updatedAt, row.completedAt);
                const threadCheckpoints = checkpointsByThread.get(row.threadId) ?? [];
                threadCheckpoints.push(mapCheckpointRow(row));
                checkpointsByThread.set(row.threadId, threadCheckpoints);
              }

              for (const row of latestTurnRows) {
                updatedAt = maxIso(updatedAt, row.requestedAt);
                if (row.startedAt !== null) {
                  updatedAt = maxIso(updatedAt, row.startedAt);
                }
                if (row.completedAt !== null) {
                  updatedAt = maxIso(updatedAt, row.completedAt);
                }
                if (latestTurnByThread.has(row.threadId)) {
                  continue;
                }
                latestTurnByThread.set(row.threadId, mapLatestTurn(row));
              }

              for (const row of sessionRows) {
                updatedAt = maxIso(updatedAt, row.updatedAt);
                sessionsByThread.set(row.threadId, mapSessionRow(row));
              }

              const repositoryIdentities = yield* resolveRepositoryIdentitiesForProjects(
                projectRows,
                { includeDeleted: true },
              );

              const projects: ReadonlyArray<OrchestrationProject> = projectRows.map((row) => ({
                id: row.projectId,
                kind: row.kind,
                title: row.title,
                workspaceRoot: row.workspaceRoot,
                repositoryIdentity: repositoryIdentities.get(row.projectId) ?? null,
                defaultModelSelection: row.defaultModelSelection,
                scripts: row.scripts,
                ...(row.phoneAlertsMuted ? { phoneAlertsMuted: true } : {}),
                ...(row.worktreeVariables.length > 0
                  ? { worktreeVariables: row.worktreeVariables }
                  : {}),
                ...((row.leadThreadId ?? null) !== null ? { leadThreadId: row.leadThreadId } : {}),
                createdAt: row.createdAt,
                updatedAt: row.updatedAt,
                deletedAt: row.deletedAt,
              }));

              const threads: ReadonlyArray<OrchestrationThread> = threadRows.map((row) => ({
                id: row.threadId,
                projectId: row.projectId,
                title: row.title,
                modelSelection: row.modelSelection,
                runtimeMode: row.runtimeMode,
                interactionMode: row.interactionMode,
                branch: row.branch,
                worktreePath: row.worktreePath,
                effectiveCwd: row.effectiveCwd,
                ...projectEffectiveCwdSource(row),
                goal: row.goal,
                ...(row.checkBacks ? { checkBacks: row.checkBacks } : {}),
                voiceActive: (row.voiceActive ?? 0) > 0,
                latestTurn: latestTurnByThread.get(row.threadId) ?? null,
                createdAt: row.createdAt,
                updatedAt: row.updatedAt,
                archivedAt: row.archivedAt,
                pinnedAt: row.pinnedAt,
                pullRequestAutoFix: (row.pullRequestAutoFix ?? 0) > 0,
                pullRequestAutoMerge: row.pullRequestAutoMerge ?? null,
                linkedPullRequests: row.linkedPullRequests ?? [],
                ...(row.dismissedPullRequests && row.dismissedPullRequests.length > 0
                  ? { dismissedPullRequests: row.dismissedPullRequests }
                  : {}),
                queuedFollowUps: row.queuedFollowUps ?? [],
                participants: row.participants ?? [],
                agentRequests: row.agentRequests ?? EMPTY_AGENT_REQUEST_STATE,
                ...threadLineageFields(row),
                ...liveSideTurnFields(row.sideTurns),
                ...(row.agentRole ? { agentRole: row.agentRole } : {}),
                ...(row.mainParticipantId ? { mainParticipantId: row.mainParticipantId } : {}),
                ...(row.roomContext && Object.keys(row.roomContext).length > 0
                  ? { roomContext: row.roomContext }
                  : {}),
                ...(row.sentModels && Object.keys(row.sentModels).length > 0
                  ? { sentModels: row.sentModels }
                  : {}),
                doneOverride: mapThreadDoneOverride(row),
                lastSeenAt: row.lastSeenAt ?? null,
                deletedAt: row.deletedAt,
                messages: messagesByThread.get(row.threadId) ?? [],
                proposedPlans: proposedPlansByThread.get(row.threadId) ?? [],
                pages: pagesByThread.get(row.threadId) ?? [],
                commandRequests: commandRequestsByThread.get(row.threadId) ?? [],
                commandRuns: commandRunsByThread.get(row.threadId) ?? [],
                settingsRequests: row.settingsRequests ?? [],
                ...(row.peerMessages ? { peerMessages: row.peerMessages } : {}),
                ...(row.verification ? { verification: row.verification } : {}),
                secretRequests: row.secretRequests ?? [],
                activities: dropStaleContextWindowActivities(
                  retainThreadActivities(
                    activitiesByThread.get(row.threadId) ?? [],
                    MAX_THREAD_ACTIVITIES,
                  ),
                ),
                subagents: subagentsByThread.get(row.threadId) ?? [],
                workflowRuns: workflowRunsByThread.get(row.threadId) ?? [],
                checkpoints: checkpointsByThread.get(row.threadId) ?? [],
                session: sessionsByThread.get(row.threadId) ?? null,
                diffStatBaselineTurnCount: row.diffStatBaselineTurnCount ?? 0,
              }));

              const snapshot = {
                snapshotSequence: computeSnapshotSequence(stateRows),
                projects,
                threads,
                updatedAt: updatedAt ?? "1970-01-01T00:00:00.000Z",
              };

              return yield* decodeReadModel(snapshot).pipe(
                Effect.mapError(
                  toPersistenceDecodeError("ProjectionSnapshotQuery.getSnapshot:decodeReadModel"),
                ),
              );
            }),
        ),
        Effect.mapError((error) => {
          if (isPersistenceError(error)) {
            return error;
          }
          return toPersistenceSqlError("ProjectionSnapshotQuery.getSnapshot:query")(error);
        }),
      );

  // Questions can outlive the turn that posted them. Restore what the
  // decider needs for dismissal and room changes, even on idle threads.
  const withOpenQuestions = Effect.fn("ProjectionSnapshotQuery.withOpenQuestions")(function* (
    threadRows: ReadonlyArray<typeof ProjectionThreadDbRowSchema.Type>,
  ) {
    const questionsByThread = new Map<ThreadId, OrchestrationThreadActivity[]>();
    for (const { threadId, pendingUserInputCount, deletedAt } of threadRows) {
      if (!pendingUserInputCount || deletedAt !== null) continue;
      // Replay the same indexed prompt rows and order as the shell counts.
      const prompts = yield* activityRepository.listPromptsByThreadId({ threadId });
      const activities = prompts.map(mapThreadActivityRow).sort(compareTranscriptOrder);
      const open = collectOpenPendingRequests(activities, USER_INPUT_ACTIVITY_KINDS);
      questionsByThread.set(
        threadId,
        open.map(({ activity }) => activity),
      );
    }
    return { threadRows, questionsByThread };
  });

  const SQL_IN_CHUNK_SIZE = 500;

  const listThreadRowsByIds = SqlSchema.findAll({
    Request: Schema.Struct({ threadIds: Schema.Array(ThreadId) }),
    Result: ProjectionThreadDbRowSchema,
    execute: ({ threadIds }) =>
      sql`
        SELECT
          thread_id AS "threadId",
          project_id AS "projectId",
          title,
          model_selection_json AS "modelSelection",
          runtime_mode AS "runtimeMode",
          interaction_mode AS "interactionMode",
          branch,
          worktree_path AS "worktreePath",
          effective_cwd AS "effectiveCwd",
          effective_cwd_source AS "effectiveCwdSource",
          goal AS "goal",
          check_backs AS "checkBacks",
          voice_active AS "voiceActive",
          diff_stat_baseline_turn_count AS "diffStatBaselineTurnCount",
          latest_turn_id AS "latestTurnId",
          created_at AS "createdAt",
          updated_at AS "updatedAt",
          archived_at AS "archivedAt",
          pinned_at AS "pinnedAt",
          pull_request_auto_fix AS "pullRequestAutoFix",
          pull_request_auto_merge AS "pullRequestAutoMerge",
          linked_pull_requests AS "linkedPullRequests",
          dismissed_pull_requests AS "dismissedPullRequests",
          queued_follow_ups AS "queuedFollowUps",
          participants AS "participants",
          side_turn AS "sideTurns",
          agent_role AS "agentRole",
          main_participant_id AS "mainParticipantId",
          room_context AS "roomContext",
          sent_models AS "sentModels",
          agent_requests AS "agentRequests",
          parent_thread_id AS "parentThreadId",
          parent_turn_id AS "parentTurnId",
          attached_to_parent AS "attachedToParent",
          stops_with_parent AS "stopsWithParent",
          placed_under_thread_id AS "placedUnderThreadId",
          child_order AS "childOrder",
          parent_attachment_epoch AS "parentAttachmentEpoch",
          handed_back_at AS "handedBackAt",
          handed_back_turn_id AS "handedBackTurnId",
          archived_with_parent_at AS "archivedWithParentAt",
          child_requests AS "childRequests",
          settings_requests AS "settingsRequests",
          peer_messages AS "peerMessages",
          verification_json AS "verification",
          secret_requests AS "secretRequests",
          remote_origin_json AS "remoteOrigin",
          scheduled_run_json AS "scheduledRun",
  scheduled_attention_json AS "scheduledAttention",
          worktree_origin_json AS "worktreeOrigin",
          outside_origin_json AS "outsideOrigin",
          outside_work_json AS "outsideWork",
          move_json AS "move",
          pending_move_json AS "pendingMove",
          moved_from_json AS "movedFrom",
          last_move_outcome_json AS "lastMoveOutcome",
          move_restore_owed_json AS "moveRestoreOwed",
          adopted_from_link_json AS "adoptedFromLink",
          history_seed_owed AS "historySeedOwed",
          history_seed_message_id AS "historySeedMessageId",
          native_session AS "nativeSession",
          done_override AS "doneOverride",
          done_override_at AS "doneOverrideAt",
          last_seen_at AS "lastSeenAt",
          latest_user_message_at AS "latestUserMessageAt",
          pending_approval_count AS "pendingApprovalCount",
          pending_user_input_count AS "pendingUserInputCount",
          blocking_user_input_count AS "blockingUserInputCount",
          has_actionable_proposed_plan AS "hasActionableProposedPlan",
          deleted_at AS "deletedAt"
        FROM projection_threads
        WHERE deleted_at IS NULL
          AND ${sql.in("thread_id", threadIds)}
        ORDER BY created_at ASC, thread_id ASC
      `,
  });

  const listThreadSessionRowsByIds = SqlSchema.findAll({
    Request: Schema.Struct({ threadIds: Schema.Array(ThreadId) }),
    Result: ProjectionThreadSessionDbRowSchema,
    execute: ({ threadIds }) =>
      sql`
        SELECT
          thread_id AS "threadId",
          status,
          provider_name AS "providerName",
          provider_instance_id AS "providerInstanceId",
          provider_session_id AS "providerSessionId",
          provider_thread_id AS "providerThreadId",
          runtime_mode AS "runtimeMode",
          checkout_cwd AS "checkoutCwd",
          participant_id AS "participantId",
          active_turn_id AS "activeTurnId",
          pending_background_task_count AS "pendingBackgroundTaskCount",
          awaited_background_task_count AS "awaitedBackgroundTaskCount",
          awaited_background_tasks AS "awaitedBackgroundTasks",
          left_running_tasks AS "leftRunningTasks",
          other_agents_left_running_tasks AS "otherAgentsLeftRunningTasks",
          startup,
          last_error AS "lastError",
          last_error_at AS "lastErrorAt",
          last_error_dismissed_at AS "lastErrorDismissedAt",
          last_error_usage_limit AS "lastErrorUsageLimit",
          continue_at_reset AS "continueAtReset",
          stop_requested_turn_id AS "stopRequestedTurnId",
          updated_at AS "updatedAt"
        FROM projection_thread_sessions
        WHERE ${sql.in("thread_id", threadIds)}
      `,
  });

  const listLatestTurnRowsByIds = SqlSchema.findAll({
    Request: Schema.Struct({ threadIds: Schema.Array(ThreadId) }),
    Result: ProjectionLatestTurnDbRowSchema,
    execute: ({ threadIds }) =>
      sql`
        SELECT
          turns.thread_id AS "threadId",
          turns.turn_id AS "turnId",
          turns.state,
          turns.requested_at AS "requestedAt",
          turns.started_at AS "startedAt",
          turns.completed_at AS "completedAt",
          turns.assistant_message_id AS "assistantMessageId",
          turns.source_proposed_plan_thread_id AS "sourceProposedPlanThreadId",
          turns.source_proposed_plan_id AS "sourceProposedPlanId",
          turns.provider_initiated AS "providerInitiated"
        FROM projection_threads threads
        JOIN projection_turns turns
          ON turns.thread_id = threads.thread_id
          AND turns.turn_id = threads.latest_turn_id
        WHERE threads.latest_turn_id IS NOT NULL
          AND ${sql.in("threads.thread_id", threadIds)}
      `,
  });

  const listRunningWorkflowRunRowsByIds = SqlSchema.findAll({
    Request: Schema.Struct({ threadIds: Schema.Array(ThreadId) }),
    Result: WorkflowRunDbRow,
    execute: ({ threadIds }) =>
      sql`
        SELECT thread_id AS "threadId", run_json AS "runJson"
        FROM projection_thread_workflow_runs
        WHERE status = 'running'
          AND ${sql.in("thread_id", threadIds)}
      `,
  });

  // Load all plans for any neighbor that still has at least one unanswered plan.
  // Keeping newer dismissed/implemented rows preserves `waitingPlanOf`'s rule
  // for turnless threads (which inspects the newest plan overall, not the newest
  // unanswered plan).
  const listOpenProposedPlanRowsByIds = SqlSchema.findAll({
    Request: Schema.Struct({ threadIds: Schema.Array(ThreadId) }),
    Result: ProjectionThreadProposedPlanDbRowSchema,
    execute: ({ threadIds }) =>
      sql`
        SELECT
          plan_id AS "planId",
          event_sequence AS "eventSequence",
          thread_id AS "threadId",
          turn_id AS "turnId",
          plan_markdown AS "planMarkdown",
          implemented_at AS "implementedAt",
          implementation_thread_id AS "implementationThreadId",
          dismissed_at AS "dismissedAt",
          created_at AS "createdAt",
          updated_at AS "updatedAt"
        FROM projection_thread_proposed_plans
        WHERE ${sql.in("thread_id", threadIds)}
          AND EXISTS (
            SELECT 1
            FROM projection_thread_proposed_plans open_plan
            WHERE open_plan.thread_id = projection_thread_proposed_plans.thread_id
              AND open_plan.implemented_at IS NULL
              AND open_plan.dismissed_at IS NULL
          )
        ORDER BY thread_id ASC, event_sequence ASC, created_at ASC, plan_id ASC
      `,
  });

  const listLiveCommandRunRowsByIds = SqlSchema.findAll({
    Request: Schema.Struct({ threadIds: Schema.Array(ThreadId) }),
    Result: CommandRunJsonRow,
    execute: ({ threadIds }) =>
      sql`
        SELECT thread_id AS "threadId", run_json AS "json"
        FROM projection_thread_command_runs
        WHERE ${sql.in("thread_id", threadIds)}
          AND COALESCE(json_extract(run_json, '$.status'), '') NOT IN (
            'submitted',
            'finished',
            'cancelled',
            'interrupted',
            'failed'
          )
        ORDER BY thread_id ASC, event_sequence ASC, run_id ASC
      `,
  });

  // Uses migration 070's partial index (`idx_projection_thread_activities_prompt_kinds`)
  // by matching its exact six prompt kinds.
  const listPromptActivityRowsByThreadIds = SqlSchema.findAll({
    Request: Schema.Struct({ threadIds: Schema.Array(ThreadId) }),
    Result: ProjectionThreadActivityDbRowSchema,
    execute: ({ threadIds }) =>
      sql`
        SELECT
          activity_id AS "activityId",
          event_sequence AS "eventSequence",
          thread_id AS "threadId",
          turn_id AS "turnId",
          side_turn_id AS "sideTurnId",
          participant_id AS "participantId",
          tone,
          kind,
          summary,
          payload_json AS "payload",
          sequence,
          created_at AS "createdAt"
        FROM projection_thread_activities
        WHERE ${sql.in("thread_id", threadIds)}
          AND kind IN (
            'approval.requested', 'approval.resolved', 'provider.approval.respond.failed',
            'user-input.requested', 'user-input.resolved', 'provider.user-input.respond.failed'
          )
        ORDER BY
          thread_id ASC,
          event_sequence ASC,
          sequence ASC,
          created_at ASC,
          activity_id ASC
      `,
  });

  const assembleCommandReadModel = (input: {
    readonly projectRows: ReadonlyArray<Schema.Schema.Type<typeof ProjectionProjectDbRowSchema>>;
    readonly threadRows: ReadonlyArray<typeof ProjectionThreadDbRowSchema.Type>;
    readonly questionsByThread: ReadonlyMap<ThreadId, OrchestrationThreadActivity[]>;
    readonly messageRows: ReadonlyArray<
      Schema.Schema.Type<typeof ProjectionThreadMessageDbRowSchema>
    >;
    readonly proposedPlanRows: ReadonlyArray<
      Schema.Schema.Type<typeof ProjectionThreadProposedPlanDbRowSchema>
    >;
    readonly sessionRows: ReadonlyArray<
      Schema.Schema.Type<typeof ProjectionThreadSessionDbRowSchema>
    >;
    readonly latestTurnRows: ReadonlyArray<
      Schema.Schema.Type<typeof ProjectionLatestTurnDbRowSchema>
    >;
    readonly stateRows: ReadonlyArray<Schema.Schema.Type<typeof ProjectionStateDbRowSchema>>;
    readonly pageRows: ReadonlyArray<typeof ProjectionThreadPageDbRowSchema.Type>;
    readonly workflowRunRows: ReadonlyArray<typeof WorkflowRunDbRow.Type>;
    readonly commandRequestRows: ReadonlyArray<typeof CommandRequestJsonRow.Type>;
    readonly commandRunRows: ReadonlyArray<typeof CommandRunJsonRow.Type>;
    readonly threadActionReviewRows: ReadonlyArray<
      Schema.Schema.Type<typeof ProjectionThreadActivityDbRowSchema>
    >;
    readonly liveSubagentRows: ReadonlyArray<typeof ProjectionThreadSubagentDbRowSchema.Type>;
  }): OrchestrationReadModel => {
    const {
      projectRows,
      threadRows,
      questionsByThread,
      messageRows,
      proposedPlanRows,
      sessionRows,
      latestTurnRows,
      stateRows,
      pageRows,
      workflowRunRows,
      commandRequestRows,
      commandRunRows,
      threadActionReviewRows,
      liveSubagentRows,
    } = input;
    const reviews = rowsByThread(threadActionReviewRows, mapThreadActivityRow);
    const liveSubagents = rowsByThread(liveSubagentRows, mapThreadSubagentRow);
    const pagesByThread = pagesByThreadOf(pageRows);
    // Only live runs: the decider acts on those (Stop, the revert
    // guard); finished ones are history, read from the projection.
    // This model loads no checkpoints, so it could not tell which
    // finished run a later revert takes back anyway.
    const workflowRunsByThread = workflowRunsByThreadOf(workflowRunRows);
    const commandRequestsByThread = commandItemsByThreadOf(
      commandRequestRows,
      MAX_THREAD_COMMAND_REQUESTS,
    );
    const commandRunsByThread = commandItemsByThreadOf(commandRunRows, MAX_THREAD_COMMAND_RUNS);
    let updatedAt: string | null = null;
    const projects: OrchestrationProject[] = [];
    const threads: OrchestrationThread[] = [];

    for (let index = 0; index < projectRows.length; index += 1) {
      const row = projectRows[index];
      if (!row) {
        continue;
      }
      updatedAt = maxIso(updatedAt, row.updatedAt);
      projects.push({
        id: row.projectId,
        kind: row.kind,
        title: row.title,
        workspaceRoot: row.workspaceRoot,
        defaultModelSelection: row.defaultModelSelection,
        scripts: row.scripts,
        ...(row.phoneAlertsMuted ? { phoneAlertsMuted: true } : {}),
        ...(row.worktreeVariables.length > 0 ? { worktreeVariables: row.worktreeVariables } : {}),
        ...((row.leadThreadId ?? null) !== null ? { leadThreadId: row.leadThreadId } : {}),
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
        deletedAt: row.deletedAt,
      });
    }
    for (let index = 0; index < threadRows.length; index += 1) {
      const row = threadRows[index];
      if (!row) {
        continue;
      }
      updatedAt = maxIso(updatedAt, row.updatedAt);
    }
    for (let index = 0; index < messageRows.length; index += 1) {
      const row = messageRows[index];
      if (!row) {
        continue;
      }
      updatedAt = maxIso(updatedAt, row.updatedAt);
    }
    for (let index = 0; index < proposedPlanRows.length; index += 1) {
      const row = proposedPlanRows[index];
      if (!row) {
        continue;
      }
      updatedAt = maxIso(updatedAt, row.updatedAt);
    }
    for (let index = 0; index < sessionRows.length; index += 1) {
      const row = sessionRows[index];
      if (!row) {
        continue;
      }
      updatedAt = maxIso(updatedAt, row.updatedAt);
    }
    for (let index = 0; index < latestTurnRows.length; index += 1) {
      const row = latestTurnRows[index];
      if (!row) {
        continue;
      }
      updatedAt = maxIso(updatedAt, row.requestedAt);
      if (row.startedAt !== null) {
        updatedAt = maxIso(updatedAt, row.startedAt);
      }
      if (row.completedAt !== null) {
        updatedAt = maxIso(updatedAt, row.completedAt);
      }
    }
    for (let index = 0; index < stateRows.length; index += 1) {
      const row = stateRows[index];
      if (!row) {
        continue;
      }
      updatedAt = maxIso(updatedAt, row.updatedAt);
    }

    const latestTurnByThread = new Map<string, OrchestrationLatestTurn>();
    for (let index = 0; index < latestTurnRows.length; index += 1) {
      const row = latestTurnRows[index];
      if (!row) {
        continue;
      }
      latestTurnByThread.set(row.threadId, mapLatestTurn(row));
    }
    const messagesByThread = new Map<string, Array<OrchestrationMessage>>();
    for (let index = 0; index < messageRows.length; index += 1) {
      const row = messageRows[index];
      if (!row) {
        continue;
      }
      const threadMessages = messagesByThread.get(row.threadId) ?? [];
      threadMessages.push(mapThreadMessageRow(row));
      messagesByThread.set(row.threadId, threadMessages);
    }
    const proposedPlansByThread = new Map<string, Array<OrchestrationProposedPlan>>();
    const sessionByThread = new Map<string, OrchestrationSession>();

    for (let index = 0; index < sessionRows.length; index += 1) {
      const row = sessionRows[index];
      if (!row) {
        continue;
      }
      sessionByThread.set(row.threadId, mapSessionRow(row));
    }

    for (let index = 0; index < proposedPlanRows.length; index += 1) {
      const row = proposedPlanRows[index];
      if (!row) {
        continue;
      }
      const threadProposedPlans = proposedPlansByThread.get(row.threadId) ?? [];
      threadProposedPlans.push(mapProposedPlanRow(row));
      proposedPlansByThread.set(row.threadId, threadProposedPlans);
    }

    for (let index = 0; index < threadRows.length; index += 1) {
      const row = threadRows[index];
      if (!row) {
        continue;
      }
      threads.push({
        id: row.threadId,
        projectId: row.projectId,
        title: row.title,
        modelSelection: row.modelSelection,
        runtimeMode: row.runtimeMode,
        interactionMode: row.interactionMode,
        branch: row.branch,
        worktreePath: row.worktreePath,
        effectiveCwd: row.effectiveCwd,
        ...projectEffectiveCwdSource(row),
        goal: row.goal,
        ...(row.checkBacks ? { checkBacks: row.checkBacks } : {}),
        voiceActive: (row.voiceActive ?? 0) > 0,
        latestTurn: latestTurnByThread.get(row.threadId) ?? null,
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
        archivedAt: row.archivedAt,
        pinnedAt: row.pinnedAt,
        pullRequestAutoFix: (row.pullRequestAutoFix ?? 0) > 0,
        pullRequestAutoMerge: row.pullRequestAutoMerge ?? null,
        linkedPullRequests: row.linkedPullRequests ?? [],
        ...(row.dismissedPullRequests && row.dismissedPullRequests.length > 0
          ? { dismissedPullRequests: row.dismissedPullRequests }
          : {}),
        queuedFollowUps: row.queuedFollowUps ?? [],
        participants: row.participants ?? [],
        agentRequests: row.agentRequests ?? EMPTY_AGENT_REQUEST_STATE,
        ...threadLineageFields(row),
        ...liveSideTurnFields(row.sideTurns),
        ...(row.agentRole ? { agentRole: row.agentRole } : {}),
        ...(row.mainParticipantId ? { mainParticipantId: row.mainParticipantId } : {}),
        ...(row.roomContext && Object.keys(row.roomContext).length > 0
          ? { roomContext: row.roomContext }
          : {}),
        ...(row.sentModels && Object.keys(row.sentModels).length > 0
          ? { sentModels: row.sentModels }
          : {}),
        doneOverride: mapThreadDoneOverride(row),
        lastSeenAt: row.lastSeenAt ?? null,
        deletedAt: row.deletedAt,
        messages: messagesByThread.get(row.threadId) ?? [],
        proposedPlans: proposedPlansByThread.get(row.threadId) ?? [],
        pages: pagesByThread.get(row.threadId) ?? [],
        commandRequests: commandRequestsByThread.get(row.threadId) ?? [],
        commandRuns: commandRunsByThread.get(row.threadId) ?? [],
        settingsRequests: row.settingsRequests ?? [],
        ...(row.peerMessages ? { peerMessages: row.peerMessages } : {}),
        ...(row.verification ? { verification: row.verification } : {}),
        secretRequests: row.secretRequests ?? [],
        activities: [
          ...(questionsByThread.get(row.threadId) ?? []),
          ...(reviews.get(row.threadId) ?? []),
        ],
        subagents: liveSubagents.get(row.threadId) ?? [],
        workflowRuns: workflowRunsByThread.get(row.threadId) ?? [],
        checkpoints: [],
        session: sessionByThread.get(row.threadId) ?? null,
        diffStatBaselineTurnCount: row.diffStatBaselineTurnCount ?? 0,
      });
    }

    return {
      snapshotSequence: computeSnapshotSequence(stateRows),
      projects,
      threads,
      updatedAt: updatedAt ?? "1970-01-01T00:00:00.000Z",
    } satisfies OrchestrationReadModel;
  };

  const getCommandReadModel: ProjectionSnapshotQueryShape["getCommandReadModel"] = () =>
    sql
      .withTransaction(
        Effect.all([
          listProjectRows(undefined).pipe(
            Effect.mapError(
              toPersistenceSqlOrDecodeError(
                "ProjectionSnapshotQuery.getCommandReadModel:listProjects:query",
                "ProjectionSnapshotQuery.getCommandReadModel:listProjects:decodeRows",
              ),
            ),
          ),
          listThreadRows(undefined).pipe(
            Effect.mapError(
              toPersistenceSqlOrDecodeError(
                "ProjectionSnapshotQuery.getCommandReadModel:listThreads:query",
                "ProjectionSnapshotQuery.getCommandReadModel:listThreads:decodeRows",
              ),
            ),
            Effect.flatMap(withOpenQuestions),
          ),
          listCappedThreadMessageRows(undefined).pipe(
            Effect.mapError(
              toPersistenceSqlOrDecodeError(
                "ProjectionSnapshotQuery.getCommandReadModel:listThreadMessages:query",
                "ProjectionSnapshotQuery.getCommandReadModel:listThreadMessages:decodeRows",
              ),
            ),
          ),
          listThreadProposedPlanRows(undefined).pipe(
            Effect.mapError(
              toPersistenceSqlOrDecodeError(
                "ProjectionSnapshotQuery.getCommandReadModel:listThreadProposedPlans:query",
                "ProjectionSnapshotQuery.getCommandReadModel:listThreadProposedPlans:decodeRows",
              ),
            ),
          ),
          listThreadSessionRows(undefined).pipe(
            Effect.mapError(
              toPersistenceSqlOrDecodeError(
                "ProjectionSnapshotQuery.getCommandReadModel:listThreadSessions:query",
                "ProjectionSnapshotQuery.getCommandReadModel:listThreadSessions:decodeRows",
              ),
            ),
          ),
          listLatestTurnRows(undefined).pipe(
            Effect.mapError(
              toPersistenceSqlOrDecodeError(
                "ProjectionSnapshotQuery.getCommandReadModel:listLatestTurns:query",
                "ProjectionSnapshotQuery.getCommandReadModel:listLatestTurns:decodeRows",
              ),
            ),
          ),
          listProjectionStateRows(undefined).pipe(
            Effect.mapError(
              toPersistenceSqlOrDecodeError(
                "ProjectionSnapshotQuery.getCommandReadModel:listProjectionState:query",
                "ProjectionSnapshotQuery.getCommandReadModel:listProjectionState:decodeRows",
              ),
            ),
          ),
          listThreadPageRows(undefined).pipe(
            Effect.mapError(
              toPersistenceSqlOrDecodeError(
                "ProjectionSnapshotQuery.getCommandReadModel:listThreadPages:query",
                "ProjectionSnapshotQuery.getCommandReadModel:listThreadPages:decodeRows",
              ),
            ),
          ),
          listRunningWorkflowRunRows(undefined).pipe(
            Effect.mapError(
              toPersistenceSqlOrDecodeError(
                "ProjectionSnapshotQuery.getCommandReadModel:listThreadWorkflowRuns:query",
                "ProjectionSnapshotQuery.getCommandReadModel:listThreadWorkflowRuns:decodeRows",
              ),
            ),
          ),
          listCommandRequestRows(undefined).pipe(
            Effect.mapError(
              toPersistenceSqlOrDecodeError(
                "ProjectionSnapshotQuery.getCommandReadModel:listCommandRequests:query",
                "ProjectionSnapshotQuery.getCommandReadModel:listCommandRequests:decodeRows",
              ),
            ),
          ),
          listCommandRunRows(undefined).pipe(
            Effect.mapError(
              toPersistenceSqlOrDecodeError(
                "ProjectionSnapshotQuery.getCommandReadModel:listCommandRuns:query",
                "ProjectionSnapshotQuery.getCommandReadModel:listCommandRuns:decodeRows",
              ),
            ),
          ),
          listThreadActionReviewRows(undefined).pipe(
            Effect.mapError(
              toPersistenceSqlOrDecodeError(
                "ProjectionSnapshotQuery.getCommandReadModel:listThreadActionReviews:query",
                "ProjectionSnapshotQuery.getCommandReadModel:listThreadActionReviews:decodeRows",
              ),
            ),
          ),
          listThreadSubagentRows(true).pipe(
            Effect.mapError(
              toPersistenceSqlOrDecodeError(
                "ProjectionSnapshotQuery.getCommandReadModel:listLiveSubagents:query",
                "ProjectionSnapshotQuery.getCommandReadModel:listLiveSubagents:decodeRows",
              ),
            ),
          ),
        ]),
      )
      .pipe(
        Effect.flatMap(
          ([
            projectRows,
            { threadRows, questionsByThread },
            messageRows,
            proposedPlanRows,
            sessionRows,
            latestTurnRows,
            stateRows,
            pageRows,
            workflowRunRows,
            commandRequestRows,
            commandRunRows,
            threadActionReviewRows,
            liveSubagentRows,
          ]) =>
            Effect.sync(() =>
              assembleCommandReadModel({
                projectRows,
                threadRows,
                questionsByThread,
                messageRows,
                proposedPlanRows,
                sessionRows,
                latestTurnRows,
                stateRows,
                pageRows,
                workflowRunRows,
                commandRequestRows,
                commandRunRows,
                threadActionReviewRows,
                liveSubagentRows,
              }),
            ),
        ),
        Effect.mapError((error) => {
          if (isPersistenceError(error)) {
            return error;
          }
          return toPersistenceSqlError("ProjectionSnapshotQuery.getCommandReadModel:query")(error);
        }),
      );

  const getCommandReadModelShell: NonNullable<
    ProjectionSnapshotQueryShape["getCommandReadModelShell"]
  > = () =>
    sql
      .withTransaction(
        Effect.all([
          listProjectRows(undefined).pipe(
            Effect.mapError(
              toPersistenceSqlOrDecodeError(
                "ProjectionSnapshotQuery.getCommandReadModelShell:listProjects:query",
                "ProjectionSnapshotQuery.getCommandReadModelShell:listProjects:decodeRows",
              ),
            ),
          ),
          listThreadRows(undefined).pipe(
            Effect.mapError(
              toPersistenceSqlOrDecodeError(
                "ProjectionSnapshotQuery.getCommandReadModelShell:listThreads:query",
                "ProjectionSnapshotQuery.getCommandReadModelShell:listThreads:decodeRows",
              ),
            ),
            Effect.flatMap(withOpenQuestions),
          ),
          listThreadSessionRows(undefined).pipe(
            Effect.mapError(
              toPersistenceSqlOrDecodeError(
                "ProjectionSnapshotQuery.getCommandReadModelShell:listThreadSessions:query",
                "ProjectionSnapshotQuery.getCommandReadModelShell:listThreadSessions:decodeRows",
              ),
            ),
          ),
          listLatestTurnRows(undefined).pipe(
            Effect.mapError(
              toPersistenceSqlOrDecodeError(
                "ProjectionSnapshotQuery.getCommandReadModelShell:listLatestTurns:query",
                "ProjectionSnapshotQuery.getCommandReadModelShell:listLatestTurns:decodeRows",
              ),
            ),
          ),
          listProjectionStateRows(undefined).pipe(
            Effect.mapError(
              toPersistenceSqlOrDecodeError(
                "ProjectionSnapshotQuery.getCommandReadModelShell:listProjectionState:query",
                "ProjectionSnapshotQuery.getCommandReadModelShell:listProjectionState:decodeRows",
              ),
            ),
          ),
          listRunningWorkflowRunRows(undefined).pipe(
            Effect.mapError(
              toPersistenceSqlOrDecodeError(
                "ProjectionSnapshotQuery.getCommandReadModelShell:listThreadWorkflowRuns:query",
                "ProjectionSnapshotQuery.getCommandReadModelShell:listThreadWorkflowRuns:decodeRows",
              ),
            ),
          ),
          listThreadActionReviewRows(undefined).pipe(
            Effect.mapError(
              toPersistenceSqlOrDecodeError(
                "ProjectionSnapshotQuery.getCommandReadModelShell:listThreadActionReviews:query",
                "ProjectionSnapshotQuery.getCommandReadModelShell:listThreadActionReviews:decodeRows",
              ),
            ),
          ),
          listThreadSubagentRows(true).pipe(
            Effect.mapError(
              toPersistenceSqlOrDecodeError(
                "ProjectionSnapshotQuery.getCommandReadModelShell:listLiveSubagents:query",
                "ProjectionSnapshotQuery.getCommandReadModelShell:listLiveSubagents:decodeRows",
              ),
            ),
          ),
        ]),
      )
      .pipe(
        Effect.flatMap(
          ([
            projectRows,
            { threadRows, questionsByThread },
            sessionRows,
            latestTurnRows,
            stateRows,
            workflowRunRows,
            threadActionReviewRows,
            liveSubagentRows,
          ]) =>
            Effect.sync(() =>
              assembleCommandReadModel({
                projectRows,
                threadRows,
                questionsByThread,
                messageRows: [],
                proposedPlanRows: [],
                sessionRows,
                latestTurnRows,
                stateRows,
                pageRows: [],
                workflowRunRows,
                commandRequestRows: [],
                commandRunRows: [],
                threadActionReviewRows,
                liveSubagentRows,
              }),
            ),
        ),
        Effect.mapError((error) => {
          if (isPersistenceError(error)) {
            return error;
          }
          return toPersistenceSqlError("ProjectionSnapshotQuery.getCommandReadModelShell:query")(
            error,
          );
        }),
      );

  const getCommandThreadDetails: NonNullable<
    ProjectionSnapshotQueryShape["getCommandThreadDetails"]
  > = (threadIds) => {
    const uniqueIds = [...new Set(threadIds)];
    if (uniqueIds.length === 0) {
      return Effect.succeed(new Map<ThreadId, CommandThreadDetails>());
    }
    return sql
      .withTransaction(
        Effect.forEach(uniqueIds, (threadId) =>
          Effect.all([
            listCappedThreadMessageRowsByThread({ threadId }).pipe(
              Effect.mapError(
                toPersistenceSqlOrDecodeError(
                  "ProjectionSnapshotQuery.getCommandThreadDetails:listMessages:query",
                  "ProjectionSnapshotQuery.getCommandThreadDetails:listMessages:decodeRows",
                ),
              ),
            ),
            listThreadProposedPlanRowsByThread({ threadId }).pipe(
              Effect.mapError(
                toPersistenceSqlOrDecodeError(
                  "ProjectionSnapshotQuery.getCommandThreadDetails:listPlans:query",
                  "ProjectionSnapshotQuery.getCommandThreadDetails:listPlans:decodeRows",
                ),
              ),
            ),
            listThreadPageRowsByThread({ threadId }).pipe(
              Effect.mapError(
                toPersistenceSqlOrDecodeError(
                  "ProjectionSnapshotQuery.getCommandThreadDetails:listPages:query",
                  "ProjectionSnapshotQuery.getCommandThreadDetails:listPages:decodeRows",
                ),
              ),
            ),
            listCommandRequestRowsByThread({ threadId }).pipe(
              Effect.mapError(
                toPersistenceSqlOrDecodeError(
                  "ProjectionSnapshotQuery.getCommandThreadDetails:listCommandRequests:query",
                  "ProjectionSnapshotQuery.getCommandThreadDetails:listCommandRequests:decodeRows",
                ),
              ),
            ),
            listCommandRunRowsByThread({ threadId }).pipe(
              Effect.mapError(
                toPersistenceSqlOrDecodeError(
                  "ProjectionSnapshotQuery.getCommandThreadDetails:listCommandRuns:query",
                  "ProjectionSnapshotQuery.getCommandThreadDetails:listCommandRuns:decodeRows",
                ),
              ),
            ),
          ]).pipe(
            Effect.map(
              ([messageRows, proposedPlanRows, pageRows, commandRequestRows, commandRunRows]) =>
                [
                  threadId,
                  {
                    messages: messageRows.map(mapThreadMessageRow),
                    proposedPlans: proposedPlanRows.map(mapProposedPlanRow),
                    pages: pageRows.map(mapPageRow).slice(-MAX_THREAD_AGENT_PAGES),
                    commandRequests: commandRequestRows
                      .map((row) => row.json)
                      .slice(-MAX_THREAD_COMMAND_REQUESTS),
                    commandRuns: commandRunRows
                      .map((row) => row.json)
                      .slice(-MAX_THREAD_COMMAND_RUNS),
                  } satisfies CommandThreadDetails,
                ] as const,
            ),
          ),
        ),
      )
      .pipe(
        Effect.map((entries) => new Map<ThreadId, CommandThreadDetails>(entries)),
        Effect.mapError((error) => {
          if (isPersistenceError(error)) {
            return error;
          }
          return toPersistenceSqlError("ProjectionSnapshotQuery.getCommandThreadDetails:query")(
            error,
          );
        }),
      );
  };

  const findThreadIdsByMessageIds: NonNullable<
    ProjectionSnapshotQueryShape["findThreadIdsByMessageIds"]
  > = (messageIds, options) => {
    const uniqueIds = [...new Set(messageIds)];
    if (uniqueIds.length === 0) {
      return Effect.succeed([]);
    }
    return Effect.gen(function* () {
      const matched = new Set<ThreadId>();
      for (let offset = 0; offset < uniqueIds.length; offset += SQL_IN_CHUNK_SIZE) {
        const chunk = uniqueIds.slice(offset, offset + SQL_IN_CHUNK_SIZE);
        const rows =
          options?.excludeThreadId !== undefined
            ? yield* sql<{ readonly threadId: ThreadId }>`
                SELECT DISTINCT thread_id AS "threadId"
                FROM projection_thread_messages
                WHERE ${sql.in("message_id", chunk)}
                  AND thread_id <> ${options.excludeThreadId}
              `
            : yield* sql<{ readonly threadId: ThreadId }>`
                SELECT DISTINCT thread_id AS "threadId"
                FROM projection_thread_messages
                WHERE ${sql.in("message_id", chunk)}
              `;
        for (const row of rows) {
          matched.add(row.threadId);
        }
      }
      return [...matched];
    }).pipe(
      Effect.mapError(
        toPersistenceSqlError("ProjectionSnapshotQuery.findThreadIdsByMessageIds:query"),
      ),
    );
  };

  const findThreadIdsWithOpenPlansOrLiveCommandRuns: NonNullable<
    ProjectionSnapshotQueryShape["findThreadIdsWithOpenPlansOrLiveCommandRuns"]
  > = (threadIds) => {
    const uniqueIds = [...new Set(threadIds)];
    if (uniqueIds.length === 0) {
      return Effect.succeed([]);
    }
    return Effect.gen(function* () {
      const matched = new Set<ThreadId>();
      for (let offset = 0; offset < uniqueIds.length; offset += SQL_IN_CHUNK_SIZE) {
        const chunk = uniqueIds.slice(offset, offset + SQL_IN_CHUNK_SIZE);
        const rows = yield* sql<{ readonly threadId: ThreadId }>`
          SELECT DISTINCT thread_id AS "threadId"
          FROM projection_thread_proposed_plans
          WHERE ${sql.in("thread_id", chunk)}
            AND implemented_at IS NULL
            AND dismissed_at IS NULL
          UNION
          SELECT DISTINCT thread_id AS "threadId"
          FROM projection_thread_command_runs
          WHERE ${sql.in("thread_id", chunk)}
            AND COALESCE(json_extract(run_json, '$.status'), '') NOT IN (
              'submitted',
              'finished',
              'cancelled',
              'interrupted',
              'failed'
            )
        `;
        for (const row of rows) {
          matched.add(row.threadId);
        }
      }
      return [...matched];
    }).pipe(
      Effect.mapError(
        toPersistenceSqlError(
          "ProjectionSnapshotQuery.findThreadIdsWithOpenPlansOrLiveCommandRuns:query",
        ),
      ),
    );
  };

  const getMoveNeighborThreads: NonNullable<
    ProjectionSnapshotQueryShape["getMoveNeighborThreads"]
  > = (threadIds) => {
    const uniqueIds = [...new Set(threadIds)];
    if (uniqueIds.length === 0) {
      return Effect.succeed([]);
    }
    return sql
      .withTransaction(
        Effect.gen(function* () {
          const threadRows: Array<typeof ProjectionThreadDbRowSchema.Type> = [];
          const sessionRows: Array<Schema.Schema.Type<typeof ProjectionThreadSessionDbRowSchema>> =
            [];
          const latestTurnRows: Array<Schema.Schema.Type<typeof ProjectionLatestTurnDbRowSchema>> =
            [];
          const workflowRunRows: Array<typeof WorkflowRunDbRow.Type> = [];
          const openPlanRows: Array<
            Schema.Schema.Type<typeof ProjectionThreadProposedPlanDbRowSchema>
          > = [];
          const liveCommandRunRows: Array<typeof CommandRunJsonRow.Type> = [];
          const promptActivityRows: Array<
            Schema.Schema.Type<typeof ProjectionThreadActivityDbRowSchema>
          > = [];

          for (let offset = 0; offset < uniqueIds.length; offset += SQL_IN_CHUNK_SIZE) {
            const chunk = uniqueIds.slice(offset, offset + SQL_IN_CHUNK_SIZE);
            const [tRows, sRows, ltRows, wfRows, pRows, crRows, prRows] = yield* Effect.all([
              listThreadRowsByIds({ threadIds: chunk }).pipe(
                Effect.mapError(
                  toPersistenceSqlOrDecodeError(
                    "ProjectionSnapshotQuery.getMoveNeighborThreads:listThreads:query",
                    "ProjectionSnapshotQuery.getMoveNeighborThreads:listThreads:decodeRows",
                  ),
                ),
              ),
              listThreadSessionRowsByIds({ threadIds: chunk }).pipe(
                Effect.mapError(
                  toPersistenceSqlOrDecodeError(
                    "ProjectionSnapshotQuery.getMoveNeighborThreads:listSessions:query",
                    "ProjectionSnapshotQuery.getMoveNeighborThreads:listSessions:decodeRows",
                  ),
                ),
              ),
              listLatestTurnRowsByIds({ threadIds: chunk }).pipe(
                Effect.mapError(
                  toPersistenceSqlOrDecodeError(
                    "ProjectionSnapshotQuery.getMoveNeighborThreads:listLatestTurns:query",
                    "ProjectionSnapshotQuery.getMoveNeighborThreads:listLatestTurns:decodeRows",
                  ),
                ),
              ),
              listRunningWorkflowRunRowsByIds({ threadIds: chunk }).pipe(
                Effect.mapError(
                  toPersistenceSqlOrDecodeError(
                    "ProjectionSnapshotQuery.getMoveNeighborThreads:listWorkflows:query",
                    "ProjectionSnapshotQuery.getMoveNeighborThreads:listWorkflows:decodeRows",
                  ),
                ),
              ),
              listOpenProposedPlanRowsByIds({ threadIds: chunk }).pipe(
                Effect.mapError(
                  toPersistenceSqlOrDecodeError(
                    "ProjectionSnapshotQuery.getMoveNeighborThreads:listOpenPlans:query",
                    "ProjectionSnapshotQuery.getMoveNeighborThreads:listOpenPlans:decodeRows",
                  ),
                ),
              ),
              listLiveCommandRunRowsByIds({ threadIds: chunk }).pipe(
                Effect.mapError(
                  toPersistenceSqlOrDecodeError(
                    "ProjectionSnapshotQuery.getMoveNeighborThreads:listLiveCommandRuns:query",
                    "ProjectionSnapshotQuery.getMoveNeighborThreads:listLiveCommandRuns:decodeRows",
                  ),
                ),
              ),
              listPromptActivityRowsByThreadIds({ threadIds: chunk }).pipe(
                Effect.mapError(
                  toPersistenceSqlOrDecodeError(
                    "ProjectionSnapshotQuery.getMoveNeighborThreads:listPrompts:query",
                    "ProjectionSnapshotQuery.getMoveNeighborThreads:listPrompts:decodeRows",
                  ),
                ),
              ),
            ]);
            threadRows.push(...tRows);
            sessionRows.push(...sRows);
            latestTurnRows.push(...ltRows);
            workflowRunRows.push(...wfRows);
            openPlanRows.push(...pRows);
            liveCommandRunRows.push(...crRows);
            promptActivityRows.push(...prRows);
          }

          const rawPromptsByThread = rowsByThread(promptActivityRows, mapThreadActivityRow);
          const promptsByThread = new Map<ThreadId, OrchestrationThreadActivity[]>();
          for (const row of threadRows) {
            if (row.deletedAt !== null) {
              continue;
            }
            const raw = rawPromptsByThread.get(row.threadId);
            if (!raw || raw.length === 0) {
              continue;
            }
            const activities = raw.toSorted(compareTranscriptOrder);
            const openApprovals = collectOpenPendingRequests(activities, APPROVAL_ACTIVITY_KINDS);
            const openQuestions = collectOpenPendingRequests(activities, USER_INPUT_ACTIVITY_KINDS);
            const openById = new Map<string, OrchestrationThreadActivity>();
            for (const entry of [...openApprovals, ...openQuestions]) {
              openById.set(entry.activity.id, entry.activity);
            }
            if (openById.size > 0) {
              promptsByThread.set(
                row.threadId,
                [...openById.values()].sort(compareTranscriptOrder),
              );
            }
          }

          return assembleCommandReadModel({
            projectRows: [],
            threadRows,
            questionsByThread: promptsByThread,
            messageRows: [],
            proposedPlanRows: openPlanRows,
            sessionRows,
            latestTurnRows,
            stateRows: [],
            pageRows: [],
            workflowRunRows,
            commandRequestRows: [],
            commandRunRows: liveCommandRunRows,
            threadActionReviewRows: [],
            liveSubagentRows: [],
          }).threads;
        }),
      )
      .pipe(
        Effect.mapError((error) => {
          if (isPersistenceError(error)) {
            return error;
          }
          return toPersistenceSqlError("ProjectionSnapshotQuery.getMoveNeighborThreads:query")(
            error,
          );
        }),
      );
  };

  const getShellSnapshot: ProjectionSnapshotQueryShape["getShellSnapshot"] = (options) =>
    sql
      .withTransaction(
        Effect.all([
          listProjectRows(undefined).pipe(
            Effect.mapError(
              toPersistenceSqlOrDecodeError(
                "ProjectionSnapshotQuery.getShellSnapshot:listProjects:query",
                "ProjectionSnapshotQuery.getShellSnapshot:listProjects:decodeRows",
              ),
            ),
          ),
          listActiveThreadRows(undefined).pipe(
            Effect.mapError(
              toPersistenceSqlOrDecodeError(
                "ProjectionSnapshotQuery.getShellSnapshot:listThreads:query",
                "ProjectionSnapshotQuery.getShellSnapshot:listThreads:decodeRows",
              ),
            ),
          ),
          listActiveThreadSessionRows(undefined).pipe(
            Effect.mapError(
              toPersistenceSqlOrDecodeError(
                "ProjectionSnapshotQuery.getShellSnapshot:listThreadSessions:query",
                "ProjectionSnapshotQuery.getShellSnapshot:listThreadSessions:decodeRows",
              ),
            ),
          ),
          listActiveLatestTurnRows(undefined).pipe(
            Effect.mapError(
              toPersistenceSqlOrDecodeError(
                "ProjectionSnapshotQuery.getShellSnapshot:listLatestTurns:query",
                "ProjectionSnapshotQuery.getShellSnapshot:listLatestTurns:decodeRows",
              ),
            ),
          ),
          listProjectionStateRows(undefined).pipe(
            Effect.mapError(
              toPersistenceSqlOrDecodeError(
                "ProjectionSnapshotQuery.getShellSnapshot:listProjectionState:query",
                "ProjectionSnapshotQuery.getShellSnapshot:listProjectionState:decodeRows",
              ),
            ),
          ),
          listActiveThreadDiffStatRows(undefined).pipe(
            Effect.mapError(
              toPersistenceSqlOrDecodeError(
                "ProjectionSnapshotQuery.getShellSnapshot:listThreadDiffStats:query",
                "ProjectionSnapshotQuery.getShellSnapshot:listThreadDiffStats:decodeRows",
              ),
            ),
          ),
        ]),
      )
      .pipe(
        Effect.flatMap(
          ([projectRows, threadRows, sessionRows, latestTurnRows, stateRows, diffStatRows]) =>
            Effect.gen(function* () {
              let updatedAt: string | null = null;
              for (const row of projectRows) {
                updatedAt = maxIso(updatedAt, row.updatedAt);
              }
              for (const row of threadRows) {
                updatedAt = maxIso(updatedAt, row.updatedAt);
              }
              for (const row of sessionRows) {
                updatedAt = maxIso(updatedAt, row.updatedAt);
              }
              for (const row of latestTurnRows) {
                updatedAt = maxIso(updatedAt, row.requestedAt);
                if (row.startedAt !== null) {
                  updatedAt = maxIso(updatedAt, row.startedAt);
                }
                if (row.completedAt !== null) {
                  updatedAt = maxIso(updatedAt, row.completedAt);
                }
              }
              for (const row of stateRows) {
                updatedAt = maxIso(updatedAt, row.updatedAt);
              }

              const repositoryIdentities =
                options?.includeRepositoryIdentities === false
                  ? new Map<ProjectId, OrchestrationProject["repositoryIdentity"]>()
                  : yield* resolveRepositoryIdentitiesForProjects(projectRows);
              const latestTurnByThread = new Map(
                latestTurnRows.map((row) => [row.threadId, mapLatestTurn(row)] as const),
              );
              const sessionByThread = new Map(
                sessionRows.map((row) => [row.threadId, mapSessionRow(row)] as const),
              );
              const diffStatByThread = new Map(
                diffStatRows.map((row) => [row.threadId, row] as const),
              );

              const snapshot = {
                snapshotSequence: computeSnapshotSequence(stateRows),
                projects: projectRows
                  .filter((row) => row.deletedAt === null)
                  .map((row) =>
                    mapProjectShellRow(row, repositoryIdentities.get(row.projectId) ?? null),
                  ),
                threads: threadRows
                  .filter((row) => row.deletedAt === null)
                  .map((row) =>
                    mapThreadShellRow(row, {
                      latestTurn: latestTurnByThread.get(row.threadId) ?? null,
                      session: sessionByThread.get(row.threadId) ?? null,
                      diffStat: diffStatByThread.get(row.threadId),
                    }),
                  ),
                updatedAt: updatedAt ?? "1970-01-01T00:00:00.000Z",
              };

              return yield* decodeShellSnapshot(snapshot).pipe(
                Effect.mapError(
                  toPersistenceDecodeError(
                    "ProjectionSnapshotQuery.getShellSnapshot:decodeShellSnapshot",
                  ),
                ),
              );
            }),
        ),
        Effect.mapError((error) => {
          if (isPersistenceError(error)) {
            return error;
          }
          return toPersistenceSqlError("ProjectionSnapshotQuery.getShellSnapshot:query")(error);
        }),
      );

  const getArchivedShellSnapshot: ProjectionSnapshotQueryShape["getArchivedShellSnapshot"] = (
    options,
  ) =>
    sql
      .withTransaction(
        Effect.all([
          listProjectRows(undefined).pipe(
            Effect.mapError(
              toPersistenceSqlOrDecodeError(
                "ProjectionSnapshotQuery.getArchivedShellSnapshot:listProjects:query",
                "ProjectionSnapshotQuery.getArchivedShellSnapshot:listProjects:decodeRows",
              ),
            ),
          ),
          listArchivedThreadRows(undefined).pipe(
            Effect.mapError(
              toPersistenceSqlOrDecodeError(
                "ProjectionSnapshotQuery.getArchivedShellSnapshot:listThreads:query",
                "ProjectionSnapshotQuery.getArchivedShellSnapshot:listThreads:decodeRows",
              ),
            ),
          ),
          listArchivedThreadSessionRows(undefined).pipe(
            Effect.mapError(
              toPersistenceSqlOrDecodeError(
                "ProjectionSnapshotQuery.getArchivedShellSnapshot:listThreadSessions:query",
                "ProjectionSnapshotQuery.getArchivedShellSnapshot:listThreadSessions:decodeRows",
              ),
            ),
          ),
          listArchivedLatestTurnRows(undefined).pipe(
            Effect.mapError(
              toPersistenceSqlOrDecodeError(
                "ProjectionSnapshotQuery.getArchivedShellSnapshot:listLatestTurns:query",
                "ProjectionSnapshotQuery.getArchivedShellSnapshot:listLatestTurns:decodeRows",
              ),
            ),
          ),
          listProjectionStateRows(undefined).pipe(
            Effect.mapError(
              toPersistenceSqlOrDecodeError(
                "ProjectionSnapshotQuery.getArchivedShellSnapshot:listProjectionState:query",
                "ProjectionSnapshotQuery.getArchivedShellSnapshot:listProjectionState:decodeRows",
              ),
            ),
          ),
          listArchivedThreadDiffStatRows(undefined).pipe(
            Effect.mapError(
              toPersistenceSqlOrDecodeError(
                "ProjectionSnapshotQuery.getArchivedShellSnapshot:listThreadDiffStats:query",
                "ProjectionSnapshotQuery.getArchivedShellSnapshot:listThreadDiffStats:decodeRows",
              ),
            ),
          ),
        ]),
      )
      .pipe(
        Effect.flatMap(
          ([projectRows, threadRows, sessionRows, latestTurnRows, stateRows, diffStatRows]) =>
            Effect.gen(function* () {
              let updatedAt: string | null = null;
              for (const row of projectRows) {
                updatedAt = maxIso(updatedAt, row.updatedAt);
              }
              for (const row of threadRows) {
                updatedAt = maxIso(updatedAt, row.updatedAt);
              }
              for (const row of sessionRows) {
                updatedAt = maxIso(updatedAt, row.updatedAt);
              }
              for (const row of latestTurnRows) {
                updatedAt = maxIso(updatedAt, row.requestedAt);
                if (row.startedAt !== null) {
                  updatedAt = maxIso(updatedAt, row.startedAt);
                }
                if (row.completedAt !== null) {
                  updatedAt = maxIso(updatedAt, row.completedAt);
                }
              }
              for (const row of stateRows) {
                updatedAt = maxIso(updatedAt, row.updatedAt);
              }

              const activeProjectIds = new Set(threadRows.map((row) => row.projectId));
              const repositoryIdentities =
                options?.includeRepositoryIdentities === false
                  ? new Map<ProjectId, OrchestrationProject["repositoryIdentity"]>()
                  : yield* resolveRepositoryIdentitiesForProjects(
                      projectRows.filter((row) => activeProjectIds.has(row.projectId)),
                    );
              const latestTurnByThread = new Map(
                latestTurnRows.map((row) => [row.threadId, mapLatestTurn(row)] as const),
              );
              const sessionByThread = new Map(
                sessionRows.map((row) => [row.threadId, mapSessionRow(row)] as const),
              );
              const diffStatByThread = new Map(
                diffStatRows.map((row) => [row.threadId, row] as const),
              );

              const snapshot = {
                snapshotSequence: computeSnapshotSequence(stateRows),
                projects: projectRows
                  .filter((row) => row.deletedAt === null && activeProjectIds.has(row.projectId))
                  .map((row) =>
                    mapProjectShellRow(row, repositoryIdentities.get(row.projectId) ?? null),
                  ),
                threads: threadRows.map((row) =>
                  mapThreadShellRow(row, {
                    latestTurn: latestTurnByThread.get(row.threadId) ?? null,
                    session: sessionByThread.get(row.threadId) ?? null,
                    diffStat: diffStatByThread.get(row.threadId),
                  }),
                ),
                updatedAt: updatedAt ?? "1970-01-01T00:00:00.000Z",
              };

              return yield* decodeShellSnapshot(snapshot).pipe(
                Effect.mapError(
                  toPersistenceDecodeError(
                    "ProjectionSnapshotQuery.getArchivedShellSnapshot:decodeShellSnapshot",
                  ),
                ),
              );
            }),
        ),
        Effect.mapError((error) => {
          if (isPersistenceError(error)) {
            return error;
          }
          return toPersistenceSqlError("ProjectionSnapshotQuery.getArchivedShellSnapshot:query")(
            error,
          );
        }),
      );

  const getSnapshotSequence: ProjectionSnapshotQueryShape["getSnapshotSequence"] = () =>
    listProjectionStateRows(undefined).pipe(
      Effect.mapError(
        toPersistenceSqlOrDecodeError(
          "ProjectionSnapshotQuery.getSnapshotSequence:query",
          "ProjectionSnapshotQuery.getSnapshotSequence:decodeRows",
        ),
      ),
      Effect.map((stateRows) => ({
        snapshotSequence: computeSnapshotSequence(stateRows),
      })),
    );

  const getCounts: ProjectionSnapshotQueryShape["getCounts"] = () =>
    readProjectionCounts(undefined).pipe(
      Effect.mapError(
        toPersistenceSqlOrDecodeError(
          "ProjectionSnapshotQuery.getCounts:query",
          "ProjectionSnapshotQuery.getCounts:decodeRow",
        ),
      ),
      Effect.map((row): ProjectionSnapshotCounts => ({
        projectCount: row.projectCount,
        threadCount: row.threadCount,
        leadChatCount: row.leadChatCount,
        projectsWithBriefCount: row.projectsWithBriefCount,
        projectNoteCount: row.projectNoteCount,
        singleAgentThreadCount: row.singleAgentThreadCount,
        roomThreadCount: row.roomThreadCount,
        roomTwoAgentThreadCount: row.roomTwoAgentThreadCount,
        roomThreePlusAgentThreadCount: row.roomThreePlusAgentThreadCount,
      })),
    );

  const getActiveProjectByWorkspaceRoot: ProjectionSnapshotQueryShape["getActiveProjectByWorkspaceRoot"] =
    (workspaceRoot) =>
      getActiveProjectRowByWorkspaceRoot({ workspaceRoot }).pipe(
        Effect.mapError(
          toPersistenceSqlOrDecodeError(
            "ProjectionSnapshotQuery.getActiveProjectByWorkspaceRoot:query",
            "ProjectionSnapshotQuery.getActiveProjectByWorkspaceRoot:decodeRow",
          ),
        ),
        Effect.flatMap((option) =>
          Option.isNone(option)
            ? Effect.succeed(Option.none<OrchestrationProject>())
            : repositoryIdentityResolver.resolve(option.value.workspaceRoot).pipe(
                Effect.map((repositoryIdentity) =>
                  Option.some({
                    id: option.value.projectId,
                    kind: option.value.kind,
                    title: option.value.title,
                    workspaceRoot: option.value.workspaceRoot,
                    repositoryIdentity,
                    defaultModelSelection: option.value.defaultModelSelection,
                    scripts: option.value.scripts,
                    ...(option.value.phoneAlertsMuted ? { phoneAlertsMuted: true } : {}),
                    ...(option.value.worktreeVariables.length > 0
                      ? { worktreeVariables: option.value.worktreeVariables }
                      : {}),
                    ...((option.value.leadThreadId ?? null) !== null
                      ? { leadThreadId: option.value.leadThreadId }
                      : {}),
                    createdAt: option.value.createdAt,
                    updatedAt: option.value.updatedAt,
                    deletedAt: option.value.deletedAt,
                  } satisfies OrchestrationProject),
                ),
              ),
        ),
      );

  const isProjectPhoneAlertsMuted: ProjectionSnapshotQueryShape["isProjectPhoneAlertsMuted"] = (
    projectId,
  ) =>
    getActiveProjectRowById({ projectId }).pipe(
      Effect.mapError(
        toPersistenceSqlOrDecodeError(
          "ProjectionSnapshotQuery.isProjectPhoneAlertsMuted:query",
          "ProjectionSnapshotQuery.isProjectPhoneAlertsMuted:decodeRow",
        ),
      ),
      Effect.map((row) => Option.isSome(row) && row.value.phoneAlertsMuted),
    );

  const listProjectShells: ProjectionSnapshotQueryShape["listProjectShells"] = () =>
    Effect.gen(function* () {
      const rows = yield* listProjectRows(undefined).pipe(
        Effect.mapError(
          toPersistenceSqlOrDecodeError(
            "ProjectionSnapshotQuery.listProjectShells:query",
            "ProjectionSnapshotQuery.listProjectShells:decodeRows",
          ),
        ),
      );
      const identities = yield* resolveRepositoryIdentitiesForProjects(rows);
      return rows
        .filter((row) => row.deletedAt === null)
        .map((row) => mapProjectShellRow(row, identities.get(row.projectId) ?? null));
    });

  const getProjectShellById: ProjectionSnapshotQueryShape["getProjectShellById"] = (projectId) =>
    getActiveProjectRowById({ projectId }).pipe(
      Effect.mapError(
        toPersistenceSqlOrDecodeError(
          "ProjectionSnapshotQuery.getProjectShellById:query",
          "ProjectionSnapshotQuery.getProjectShellById:decodeRow",
        ),
      ),
      Effect.flatMap((option) =>
        Option.isNone(option)
          ? Effect.succeed(Option.none<OrchestrationProjectShell>())
          : repositoryIdentityResolver
              .resolve(option.value.workspaceRoot)
              .pipe(
                Effect.map((repositoryIdentity) =>
                  Option.some(mapProjectShellRow(option.value, repositoryIdentity)),
                ),
              ),
      ),
    );

  const getThreadCheckpointContext: ProjectionSnapshotQueryShape["getThreadCheckpointContext"] = (
    threadId,
  ) =>
    Effect.gen(function* () {
      const threadRow = yield* getThreadCheckpointContextThreadRow({ threadId }).pipe(
        Effect.mapError(
          toPersistenceSqlOrDecodeError(
            "ProjectionSnapshotQuery.getThreadCheckpointContext:getThread:query",
            "ProjectionSnapshotQuery.getThreadCheckpointContext:getThread:decodeRow",
          ),
        ),
      );
      if (Option.isNone(threadRow)) {
        return Option.none<ProjectionThreadCheckpointContext>();
      }

      const checkpointRows = yield* listCheckpointRowsByThread({ threadId }).pipe(
        Effect.mapError(
          toPersistenceSqlOrDecodeError(
            "ProjectionSnapshotQuery.getThreadCheckpointContext:listCheckpoints:query",
            "ProjectionSnapshotQuery.getThreadCheckpointContext:listCheckpoints:decodeRows",
          ),
        ),
      );

      return Option.some({
        threadId: threadRow.value.threadId,
        projectId: threadRow.value.projectId,
        workspaceRoot: threadRow.value.workspaceRoot,
        worktreePath: threadRow.value.worktreePath,
        checkpoints: checkpointRows.map(mapCheckpointRow),
      });
    });

  const getFullThreadDiffContext: NonNullable<
    ProjectionSnapshotQueryShape["getFullThreadDiffContext"]
  > = (threadId, toTurnCount) =>
    Effect.gen(function* () {
      const row = yield* getFullThreadDiffContextRow({
        threadId,
        checkpointTurnCount: toTurnCount,
      }).pipe(
        Effect.mapError(
          toPersistenceSqlOrDecodeError(
            "ProjectionSnapshotQuery.getFullThreadDiffContext:query",
            "ProjectionSnapshotQuery.getFullThreadDiffContext:decodeRow",
          ),
        ),
      );
      if (Option.isNone(row)) {
        return Option.none<ProjectionFullThreadDiffContext>();
      }

      return Option.some({
        threadId: row.value.threadId,
        projectId: row.value.projectId,
        workspaceRoot: row.value.workspaceRoot,
        worktreePath: row.value.worktreePath,
        latestCheckpointTurnCount: row.value.latestCheckpointTurnCount ?? 0,
        toCheckpointRef: row.value.toCheckpointRef,
        attributedFilePaths: row.value.attributedFilePaths,
      });
    });

  const listThreadDiffStatBaselines: ProjectionSnapshotQueryShape["listThreadDiffStatBaselines"] = (
    cwd,
  ) =>
    Effect.gen(function* () {
      const rows = yield* listThreadDiffStatBaselineRows(undefined);
      const observed = cwd === undefined ? undefined : normalizeFilesystemPathForComparison(cwd);
      // Use the same directory precedence and Windows path rules as the workspace UI.
      const matching = rows.filter((row) => {
        if (observed === undefined) return true;
        const threadCwd = resolveThreadWorkingCwd({
          projectCwd: row.workspaceRoot,
          worktreePath: row.worktreePath,
          effectiveCwd: row.effectiveCwd,
        });
        return normalizeFilesystemPathForComparison(threadCwd) === observed;
      });
      if (matching.length === 0) return [];

      // A commit mid-turn advances only through the last completed checkpoint.
      const counts = yield* listCompletedCheckpointCounts(matching.map((row) => row.threadId));
      const latest = new Map(
        counts.map((row) => [row.threadId, row.latestCompletedCheckpointTurnCount]),
      );
      return matching.map((row) => ({
        ...row,
        latestCompletedCheckpointTurnCount: latest.get(row.threadId) ?? null,
      }));
    }).pipe(
      // The checkout, current baseline and completed turns must share a snapshot.
      sql.withTransaction,
      Effect.mapError(
        toPersistenceSqlOrDecodeError(
          "ProjectionSnapshotQuery.listThreadDiffStatBaselines:query",
          "ProjectionSnapshotQuery.listThreadDiffStatBaselines:decodeRows",
        ),
      ),
    );

  const listThreadIdsWithOpenAgentRequests: ProjectionSnapshotQueryShape["listThreadIdsWithOpenAgentRequests"] =
    () =>
      listThreadAgentRequestRows(undefined).pipe(
        Effect.mapError(
          toPersistenceSqlOrDecodeError(
            "ProjectionSnapshotQuery.listThreadIdsWithOpenAgentRequests:query",
            "ProjectionSnapshotQuery.listThreadIdsWithOpenAgentRequests:decodeRows",
          ),
        ),
        Effect.map((rows) =>
          rows.filter((row) => row.agentRequests.open.length > 0).map((row) => row.threadId),
        ),
      );

  const listClaimedSettingsChanges: ProjectionSnapshotQueryShape["listClaimedSettingsChanges"] =
    () =>
      listClaimedSettingsChangeRows(undefined).pipe(
        Effect.mapError(
          toPersistenceSqlOrDecodeError(
            "ProjectionSnapshotQuery.listClaimedSettingsChanges:query",
            "ProjectionSnapshotQuery.listClaimedSettingsChanges:decodeRows",
          ),
        ),
        Effect.map((rows) =>
          rows.flatMap((row) =>
            row.settingsRequests
              .filter((request) => request.status === "claimed")
              .map((request) => ({ threadId: row.threadId, request })),
          ),
        ),
      );

  const listSecretRequests: ProjectionSnapshotQueryShape["listSecretRequests"] = () =>
    listSecretRequestRows(undefined).pipe(
      Effect.mapError(
        toPersistenceSqlOrDecodeError(
          "ProjectionSnapshotQuery.listSecretRequests:query",
          "ProjectionSnapshotQuery.listSecretRequests:decodeRows",
        ),
      ),
    );

  const listThreadTurnOverlapsSince: ProjectionSnapshotQueryShape["listThreadTurnOverlapsSince"] = (
    input,
  ) =>
    listThreadTurnOverlapRows(input).pipe(
      Effect.mapError(
        toPersistenceSqlOrDecodeError(
          "ProjectionSnapshotQuery.listThreadTurnOverlapsSince:query",
          "ProjectionSnapshotQuery.listThreadTurnOverlapsSince:decodeRows",
        ),
      ),
    );

  // The thread row's columns, as every thread query here reads them.
  const threadShellRowColumns = sql`
    thread_id AS "threadId",
    project_id AS "projectId",
    title,
    model_selection_json AS "modelSelection",
    runtime_mode AS "runtimeMode",
    interaction_mode AS "interactionMode",
    branch,
    worktree_path AS "worktreePath",
    effective_cwd AS "effectiveCwd",
    effective_cwd_source AS "effectiveCwdSource",
    goal AS "goal",
    check_backs AS "checkBacks",
    voice_active AS "voiceActive",
    diff_stat_baseline_turn_count AS "diffStatBaselineTurnCount",
    latest_turn_id AS "latestTurnId",
    created_at AS "createdAt",
    updated_at AS "updatedAt",
    archived_at AS "archivedAt",
    pinned_at AS "pinnedAt",
    pull_request_auto_fix AS "pullRequestAutoFix",
    pull_request_auto_merge AS "pullRequestAutoMerge",
    linked_pull_requests AS "linkedPullRequests",
    dismissed_pull_requests AS "dismissedPullRequests",
    queued_follow_ups AS "queuedFollowUps",
    participants AS "participants",
    side_turn AS "sideTurns",
    agent_role AS "agentRole",
    main_participant_id AS "mainParticipantId",
    room_context AS "roomContext",
    sent_models AS "sentModels",
    agent_requests AS "agentRequests",
    parent_thread_id AS "parentThreadId",
    parent_turn_id AS "parentTurnId",
    attached_to_parent AS "attachedToParent",
    stops_with_parent AS "stopsWithParent",
    placed_under_thread_id AS "placedUnderThreadId",
    child_order AS "childOrder",
    parent_attachment_epoch AS "parentAttachmentEpoch",
    handed_back_at AS "handedBackAt",
    handed_back_turn_id AS "handedBackTurnId",
    archived_with_parent_at AS "archivedWithParentAt",
    child_requests AS "childRequests",
    settings_requests AS "settingsRequests",
    ${pendingPeerMessageColumn},
    verification_status AS "verificationStatus",
    verification_paused AS "verificationPaused",
    secret_requests AS "secretRequests",
    remote_origin_json AS "remoteOrigin",
    scheduled_run_json AS "scheduledRun",
  scheduled_attention_json AS "scheduledAttention",
    worktree_origin_json AS "worktreeOrigin",
    outside_origin_json AS "outsideOrigin",
    outside_work_json AS "outsideWork",
    move_json AS "move",
    pending_move_json AS "pendingMove",
    moved_from_json AS "movedFrom",
    last_move_outcome_json AS "lastMoveOutcome",
    move_restore_owed_json AS "moveRestoreOwed",
    adopted_from_link_json AS "adoptedFromLink",
    history_seed_owed AS "historySeedOwed",
    history_seed_message_id AS "historySeedMessageId",
    native_session AS "nativeSession",
    done_override AS "doneOverride",
    done_override_at AS "doneOverrideAt",
    last_seen_at AS "lastSeenAt",
    latest_user_message_at AS "latestUserMessageAt",
    pending_approval_count AS "pendingApprovalCount",
    pending_user_input_count AS "pendingUserInputCount",
    blocking_user_input_count AS "blockingUserInputCount",
    has_actionable_proposed_plan AS "hasActionableProposedPlan",
    deleted_at AS "deletedAt"
  `;

  // Recovery checks and sweeps need only a few threads. Skip the sidebar and repository lookups.
  const shellFilters = {
    openChildRequests: sql`json_array_length(child_requests, '$.open') > 0`,
    queuedFollowUps: sql`json_array_length(queued_follow_ups) > 0`,
    goal: sql`goal IS NOT NULL`,
    // The watcher checks the switches on each link. Skip the common empty list here.
    pullRequestCandidates: sql`
      (pull_request_auto_fix > 0
        OR pull_request_auto_merge IS NOT NULL
        OR linked_pull_requests <> '[]')
      AND EXISTS (
        SELECT 1 FROM projection_projects p
        WHERE p.project_id = projection_threads.project_id AND p.deleted_at IS NULL
      )
    `,
  };

  const listThreadShells: ProjectionSnapshotQueryShape["listThreadShells"] = (input) =>
    Effect.gen(function* () {
      if (
        (input.projectIds !== undefined && input.projectIds.length === 0) ||
        (input.threadIds !== undefined && input.threadIds.length === 0)
      ) {
        return [];
      }
      const threadRows = yield* SqlSchema.findAll({
        Request: Schema.Void,
        Result: ProjectionThreadShellDbRowSchema,
        execute: () => sql`
          SELECT ${threadShellRowColumns}
          FROM projection_threads
          WHERE ${sql.and([
            sql`deleted_at IS NULL`,
            ...(input.includeArchived === true ? [] : [sql`archived_at IS NULL`]),
            ...(input.with !== undefined ? [shellFilters[input.with]] : []),
            ...(input.threadIds !== undefined ? [sql.in("thread_id", input.threadIds)] : []),
            ...(input.projectIds !== undefined ? [sql.in("project_id", input.projectIds)] : []),
            ...(input.parentThreadId !== undefined
              ? [sql`parent_thread_id = ${input.parentThreadId}`]
              : []),
            ...(input.outsideConnectionId !== undefined
              ? [
                  sql`json_extract(outside_origin_json, '$.connectionId') = ${input.outsideConnectionId}`,
                ]
              : []),
          ])}
          ORDER BY ${
            input.order === "snapshot"
              ? sql`project_id ASC, created_at ASC, thread_id ASC`
              : sql`updated_at DESC, thread_id ASC`
          }
        `,
      })(undefined);
      if (threadRows.length === 0) {
        return [];
      }
      const threadIds = threadRows.map((row) => row.threadId);
      const [sessionRows, latestTurnRows] = yield* Effect.all([
        SqlSchema.findAll({
          Request: Schema.Void,
          Result: ProjectionThreadSessionDbRowSchema,
          execute: () => sql`
            SELECT
              thread_id AS "threadId",
              status,
              provider_name AS "providerName",
              provider_instance_id AS "providerInstanceId",
              provider_session_id AS "providerSessionId",
              provider_thread_id AS "providerThreadId",
              runtime_mode AS "runtimeMode",
              checkout_cwd AS "checkoutCwd",
              participant_id AS "participantId",
              active_turn_id AS "activeTurnId",
              pending_background_task_count AS "pendingBackgroundTaskCount",
              awaited_background_task_count AS "awaitedBackgroundTaskCount",
              awaited_background_tasks AS "awaitedBackgroundTasks",
              left_running_tasks AS "leftRunningTasks",
              other_agents_left_running_tasks AS "otherAgentsLeftRunningTasks",
              startup,
              last_error AS "lastError",
              last_error_at AS "lastErrorAt",
              last_error_dismissed_at AS "lastErrorDismissedAt",
              last_error_usage_limit AS "lastErrorUsageLimit",
              continue_at_reset AS "continueAtReset",
              stop_requested_turn_id AS "stopRequestedTurnId",
          stop_requested_turn_id AS "stopRequestedTurnId",
              updated_at AS "updatedAt"
            FROM projection_thread_sessions
            WHERE ${sql.in("thread_id", threadIds)}
          `,
        })(undefined),
        SqlSchema.findAll({
          Request: Schema.Void,
          Result: ProjectionLatestTurnDbRowSchema,
          execute: () => sql`
            SELECT
              turns.thread_id AS "threadId",
              turns.turn_id AS "turnId",
              turns.state,
              turns.requested_at AS "requestedAt",
              turns.started_at AS "startedAt",
              turns.completed_at AS "completedAt",
              turns.assistant_message_id AS "assistantMessageId",
              turns.source_proposed_plan_thread_id AS "sourceProposedPlanThreadId",
              turns.source_proposed_plan_id AS "sourceProposedPlanId",
              turns.provider_initiated AS "providerInitiated"
            FROM projection_threads threads
            JOIN projection_turns turns
              ON turns.thread_id = threads.thread_id
              AND turns.turn_id = threads.latest_turn_id
            WHERE ${sql.in("threads.thread_id", threadIds)}
          `,
        })(undefined),
      ]);
      const sessionByThread = new Map(
        sessionRows.map((row) => [row.threadId, mapSessionRow(row)] as const),
      );
      const latestTurnByThread = new Map(
        latestTurnRows.map((row) => [row.threadId, mapLatestTurn(row)] as const),
      );
      return threadRows.map((row) =>
        mapThreadShellRow(row, {
          latestTurn: latestTurnByThread.get(row.threadId) ?? null,
          session: sessionByThread.get(row.threadId) ?? null,
          diffStat: undefined,
        }),
      );
    }).pipe(
      // The queued messages and the session that may be sending them must
      // come from the same snapshot.
      sql.withTransaction,
      Effect.mapError(
        toPersistenceSqlOrDecodeError(
          "ProjectionSnapshotQuery.listThreadShells:query",
          "ProjectionSnapshotQuery.listThreadShells:decodeRows",
        ),
      ),
    );

  const getActiveThreadIngestionRowById = SqlSchema.findOneOption({
    Request: ThreadIdLookupInput,
    Result: ProjectionThreadIngestionRowSchema,
    execute: ({ threadId }) =>
      sql`
        SELECT
          thread_id AS "threadId",
          side_turn AS "sideTurns"
        FROM projection_threads
        WHERE thread_id = ${threadId}
          AND deleted_at IS NULL
          AND archived_at IS NULL
        LIMIT 1
      `,
  });

  const getActiveThreadTurnStartGuardRowById = SqlSchema.findOneOption({
    Request: ThreadIdLookupInput,
    Result: ProjectionThreadTurnStartGuardRowSchema,
    execute: ({ threadId }) =>
      sql`
        SELECT
          thread_id AS "threadId",
          archived_at AS "archivedAt",
          deleted_at AS "deletedAt",
          parent_thread_id AS "parentThreadId",
          attached_to_parent AS "attachedToParent",
          parent_attachment_epoch AS "parentAttachmentEpoch",
          agent_requests AS "agentRequests",
          child_requests AS "childRequests",
          pending_move_json AS "pendingMove",
          move_json AS "move",
          queued_follow_ups AS "queuedFollowUps",
          goal AS "goal",
          scheduled_run_json AS "scheduledRun",
  scheduled_attention_json AS "scheduledAttention",
          remote_origin_json AS "remoteOrigin",
          outside_origin_json AS "outsideOrigin",
          outside_work_json AS "outsideWork"
        FROM projection_threads
        WHERE thread_id = ${threadId}
          AND deleted_at IS NULL
          AND archived_at IS NULL
        LIMIT 1
      `,
  });

  const listThreadMoveSummaryRows = SqlSchema.findAll({
    Request: Schema.Void,
    Result: ProjectionThreadMoveSummaryDbRowSchema,
    execute: () =>
      sql`
        SELECT
          thread_id AS "threadId",
          deleted_at AS "deletedAt",
          move_json AS "move"
        FROM projection_threads
        WHERE move_json IS NOT NULL
        ORDER BY created_at ASC, thread_id ASC
      `,
  });

  const getThreadWorkspacePathInUseRow = SqlSchema.findOneOption({
    Request: WorkspacePathLookupInput,
    Result: WorkspacePathInUseRowSchema,
    execute: ({ path }) =>
      sql`
        SELECT 1 AS "inUse"
        FROM projection_threads
        WHERE deleted_at IS NULL
          AND (worktree_path = ${path} OR effective_cwd = ${path})
        LIMIT 1
      `,
  });

  const listActiveThreadWorkspacePathRows = SqlSchema.findAll({
    Request: Schema.Void,
    Result: ActiveWorkspacePathRowSchema,
    execute: () =>
      sql`
        SELECT DISTINCT worktree_path AS "workspacePath"
        FROM projection_threads
        WHERE deleted_at IS NULL AND worktree_path IS NOT NULL
        UNION
        SELECT DISTINCT effective_cwd AS "workspacePath"
        FROM projection_threads
        WHERE deleted_at IS NULL AND effective_cwd IS NOT NULL
      `,
  });

  const getActiveThreadShellRowById = SqlSchema.findOneOption({
    Request: ThreadIdLookupInput,
    Result: ProjectionThreadShellDbRowSchema,
    execute: ({ threadId }) => sql`
      SELECT ${threadShellRowColumns} FROM projection_threads
      WHERE thread_id = ${threadId} AND deleted_at IS NULL AND archived_at IS NULL
    `,
  });

  const getThreadShellById: ProjectionSnapshotQueryShape["getThreadShellById"] = (
    threadId,
    options,
  ) =>
    Effect.gen(function* () {
      const [threadRow, latestTurnRow, sessionRow, diffStatRow] = yield* Effect.all([
        getActiveThreadShellRowById({ threadId }).pipe(
          Effect.mapError(
            toPersistenceSqlOrDecodeError(
              "ProjectionSnapshotQuery.getThreadShellById:getThread:query",
              "ProjectionSnapshotQuery.getThreadShellById:getThread:decodeRow",
            ),
          ),
        ),
        getLatestTurnRowByThread({ threadId }).pipe(
          Effect.mapError(
            toPersistenceSqlOrDecodeError(
              "ProjectionSnapshotQuery.getThreadShellById:getLatestTurn:query",
              "ProjectionSnapshotQuery.getThreadShellById:getLatestTurn:decodeRow",
            ),
          ),
        ),
        getThreadSessionRowByThread({ threadId }).pipe(
          Effect.mapError(
            toPersistenceSqlOrDecodeError(
              "ProjectionSnapshotQuery.getThreadShellById:getSession:query",
              "ProjectionSnapshotQuery.getThreadShellById:getSession:decodeRow",
            ),
          ),
        ),
        options?.includeDiffStat === false
          ? Effect.succeed(Option.none())
          : getThreadDiffStatRow({ threadId }).pipe(
              Effect.mapError(
                toPersistenceSqlOrDecodeError(
                  "ProjectionSnapshotQuery.getThreadShellById:getThreadDiffStat:query",
                  "ProjectionSnapshotQuery.getThreadShellById:getThreadDiffStat:decodeRow",
                ),
              ),
            ),
      ]);

      if (Option.isNone(threadRow)) {
        return Option.none<OrchestrationThreadShell>();
      }

      return Option.some(
        mapThreadShellRow(threadRow.value, {
          latestTurn: Option.isSome(latestTurnRow) ? mapLatestTurn(latestTurnRow.value) : null,
          session: Option.isSome(sessionRow) ? mapSessionRow(sessionRow.value) : null,
          diffStat: Option.getOrUndefined(diffStatRow),
        }),
      );
    });

  const getThreadIngestionContext: ProjectionSnapshotQueryShape["getThreadIngestionContext"] = (
    threadId,
  ) =>
    Effect.gen(function* () {
      const [threadRow, sessionRow] = yield* Effect.all(
        [
          getActiveThreadIngestionRowById({ threadId }).pipe(
            Effect.mapError(
              toPersistenceSqlOrDecodeError(
                "ProjectionSnapshotQuery.getThreadIngestionContext:getThread:query",
                "ProjectionSnapshotQuery.getThreadIngestionContext:getThread:decodeRow",
              ),
            ),
          ),
          getThreadSessionRowByThread({ threadId }).pipe(
            Effect.mapError(
              toPersistenceSqlOrDecodeError(
                "ProjectionSnapshotQuery.getThreadIngestionContext:getSession:query",
                "ProjectionSnapshotQuery.getThreadIngestionContext:getSession:decodeRow",
              ),
            ),
          ),
        ],
        { concurrency: "unbounded" },
      );
      if (Option.isNone(threadRow)) {
        return Option.none<ProjectionThreadIngestionContext>();
      }
      const sideTurns = threadRow.value.sideTurns ?? [];
      return Option.some<ProjectionThreadIngestionContext>({
        id: threadRow.value.threadId,
        session: Option.isSome(sessionRow) ? mapSessionRow(sessionRow.value) : null,
        sideTurn: sideTurns[0] ?? null,
        sideTurns,
      });
    });

  const getThreadTurnStartGuardById: NonNullable<
    ProjectionSnapshotQueryShape["getThreadTurnStartGuardById"]
  > = (threadId) =>
    getActiveThreadTurnStartGuardRowById({ threadId }).pipe(
      Effect.map(
        Option.map((row): ProjectionThreadTurnStartGuard => ({
          id: row.threadId,
          archivedAt: row.archivedAt,
          deletedAt: row.deletedAt,
          parentThreadId: row.parentThreadId ?? null,
          attachedToParent: (row.attachedToParent ?? 0) > 0,
          parentAttachmentEpoch: row.parentAttachmentEpoch ?? 0,
          agentRequests: row.agentRequests ?? EMPTY_AGENT_REQUEST_STATE,
          childRequests: row.childRequests ?? EMPTY_CHILD_REQUEST_STATE,
          ...(row.pendingMove ? { pendingMove: row.pendingMove } : {}),
          ...(row.move ? { move: row.move } : {}),
          queuedFollowUps: row.queuedFollowUps ?? [],
          goal: row.goal ?? null,
          ...(row.scheduledRun ? { scheduledRun: row.scheduledRun } : {}),
          ...(row.scheduledAttention ? { scheduledAttention: row.scheduledAttention } : {}),
          ...(row.remoteOrigin ? { remoteOrigin: row.remoteOrigin } : {}),
          ...(row.outsideOrigin ? { outsideOrigin: row.outsideOrigin } : {}),
          ...(row.outsideWork && row.outsideWork.length > 0
            ? { outsideWork: row.outsideWork }
            : {}),
        })),
      ),
      Effect.mapError(
        toPersistenceSqlOrDecodeError(
          "ProjectionSnapshotQuery.getThreadTurnStartGuardById:query",
          "ProjectionSnapshotQuery.getThreadTurnStartGuardById:decodeRow",
        ),
      ),
    );

  const listThreadsWithMove: ProjectionSnapshotQueryShape["listThreadsWithMove"] = () =>
    listThreadMoveSummaryRows(undefined).pipe(
      Effect.map((rows): ReadonlyArray<ProjectionThreadMoveSummary> =>
        rows.map((row) => ({
          threadId: row.threadId,
          deletedAt: row.deletedAt,
          move: row.move,
        })),
      ),
      Effect.mapError(
        toPersistenceSqlOrDecodeError(
          "ProjectionSnapshotQuery.listThreadsWithMove:query",
          "ProjectionSnapshotQuery.listThreadsWithMove:decodeRows",
        ),
      ),
    );

  const listThreadIdsNeedingStartupReconciliation: NonNullable<
    ProjectionSnapshotQueryShape["listThreadIdsNeedingStartupReconciliation"]
  > = () =>
    listThreadIdsNeedingStartupReconciliationRows(undefined).pipe(
      Effect.map((rows) => rows.map((row) => row.threadId)),
      Effect.mapError(
        toPersistenceSqlOrDecodeError(
          "ProjectionSnapshotQuery.listThreadIdsNeedingStartupReconciliation:query",
          "ProjectionSnapshotQuery.listThreadIdsNeedingStartupReconciliation:decodeRows",
        ),
      ),
    );

  const isThreadWorkspacePathInUse: ProjectionSnapshotQueryShape["isThreadWorkspacePathInUse"] = (
    path,
  ) =>
    getThreadWorkspacePathInUseRow({ path }).pipe(
      Effect.map(Option.isSome),
      Effect.mapError(
        toPersistenceSqlOrDecodeError(
          "ProjectionSnapshotQuery.isThreadWorkspacePathInUse:query",
          "ProjectionSnapshotQuery.isThreadWorkspacePathInUse:decodeRow",
        ),
      ),
    );

  const listActiveThreadWorkspacePaths: NonNullable<
    ProjectionSnapshotQueryShape["listActiveThreadWorkspacePaths"]
  > = () =>
    listActiveThreadWorkspacePathRows(undefined).pipe(
      Effect.map((rows) => rows.map((row) => row.workspacePath)),
      Effect.mapError(
        toPersistenceSqlOrDecodeError(
          "ProjectionSnapshotQuery.listActiveThreadWorkspacePaths:query",
          "ProjectionSnapshotQuery.listActiveThreadWorkspacePaths:decodeRows",
        ),
      ),
    );

  const getThreadMessage: ProjectionSnapshotQueryShape["getThreadMessage"] = (input) =>
    getThreadMessageRow(input).pipe(
      Effect.map(Option.map(mapThreadMessageRow)),
      Effect.mapError(
        toPersistenceSqlOrDecodeError(
          "ProjectionSnapshotQuery.getThreadMessage:query",
          "ProjectionSnapshotQuery.getThreadMessage:decodeRow",
        ),
      ),
    );

  const hasAssistantMessageForTurn: ProjectionSnapshotQueryShape["hasAssistantMessageForTurn"] = (
    input,
  ) =>
    getAssistantMessageIdForTurnRow(input).pipe(
      Effect.map(Option.isSome),
      Effect.mapError(
        toPersistenceSqlOrDecodeError(
          "ProjectionSnapshotQuery.hasAssistantMessageForTurn:query",
          "ProjectionSnapshotQuery.hasAssistantMessageForTurn:decodeRow",
        ),
      ),
    );

  const getLastAssistantMessageId: NonNullable<
    ProjectionSnapshotQueryShape["getLastAssistantMessageId"]
  > = (input) =>
    getLastAssistantMessageIdRow(input).pipe(
      Effect.map(Option.map((row) => row.messageId)),
      Effect.mapError(
        toPersistenceSqlOrDecodeError(
          "ProjectionSnapshotQuery.getLastAssistantMessageId:query",
          "ProjectionSnapshotQuery.getLastAssistantMessageId:decodeRow",
        ),
      ),
    );

  const lastTurnCheckpointRow = SqlSchema.findOneOption({
    Request: Schema.Struct({
      threadId: ThreadId,
      participantId: Schema.NullOr(ThreadParticipantId),
    }),
    Result: Schema.Struct({
      checkpointRef: Schema.NullOr(CheckpointRef),
      checkpointStatus: Schema.NullOr(Schema.String),
    }),
    // An agent's last turn: one a message to it started, or the one it last
    // wrote in. Its last reply is looked up once; per turn, a long chat takes
    // seconds.
    execute: ({ threadId, participantId }) => sql`
      SELECT
        turns.checkpoint_ref AS "checkpointRef",
        turns.checkpoint_status AS "checkpointStatus"
      FROM projection_turns AS turns
      LEFT JOIN projection_thread_messages AS asked
        ON asked.message_id = turns.pending_message_id
      WHERE turns.thread_id = ${threadId} AND turns.turn_id IS NOT NULL
        AND (
          (asked.message_id IS NOT NULL AND asked.participant_id IS ${participantId})
          OR turns.turn_id = (
            SELECT turn_id FROM projection_thread_messages
            WHERE thread_id = ${threadId} AND role = 'assistant' AND turn_id IS NOT NULL
              AND side_turn_id IS NULL AND participant_id IS ${participantId}
            ORDER BY event_sequence DESC, created_at DESC, message_id DESC
            LIMIT 1
          )
        )
      ORDER BY turns.requested_at DESC, turns.row_id DESC
      LIMIT 1
    `,
  });

  const getLastTurnCheckpoint: NonNullable<
    ProjectionSnapshotQueryShape["getLastTurnCheckpoint"]
  > = (input) =>
    lastTurnCheckpointRow(input).pipe(
      Effect.map(
        Option.flatMap((row) =>
          row.checkpointStatus === "ready" && row.checkpointRef !== null
            ? Option.some(row.checkpointRef)
            : Option.none(),
        ),
      ),
      Effect.mapError(
        toPersistenceSqlOrDecodeError(
          "ProjectionSnapshotQuery.getLastTurnCheckpoint:query",
          "ProjectionSnapshotQuery.getLastTurnCheckpoint:decodeRow",
        ),
      ),
    );

  const getTurnActivities: ProjectionSnapshotQueryShape["getTurnActivities"] = (input) =>
    listThreadActivityRowsByTurn(input).pipe(
      Effect.map((rows) => rows.map(mapThreadActivityRow)),
      Effect.mapError(
        toPersistenceSqlOrDecodeError(
          "ProjectionSnapshotQuery.getTurnActivities:query",
          "ProjectionSnapshotQuery.getTurnActivities:decodeRows",
        ),
      ),
    );

  type ThreadRow = Schema.Schema.Type<typeof ProjectionThreadDbRowSchema>;
  type ThreadMessageRow = Schema.Schema.Type<typeof ProjectionThreadMessageDbRowSchema>;
  type TurnHistory = {
    readonly messages: ReadonlyArray<ThreadMessageRow>;
    readonly checkpoints: ReadonlyArray<Schema.Schema.Type<typeof ProjectionCheckpointDbRowSchema>>;
  };

  /**
   * The history one turn's prompt needs, when it can be told from the thread's
   * own row. Undefined: read all of it. What the prompt is built from is in
   * ProviderCommandReactor's buildSendTurnRequestForThread.
   */
  const readTurnHistory = (
    row: ThreadRow,
    messageId: MessageId,
    participantId: ThreadParticipantId | null,
  ): Effect.Effect<TurnHistory | undefined, ProjectionRepositoryError> =>
    Effect.gen(function* () {
      const threadId = row.threadId;
      if (
        row.movedFrom ||
        row.remoteOrigin ||
        row.outsideOrigin ||
        row.historySeedOwed ||
        row.moveRestoreOwed ||
        (yield* needsTurnHistory(threadId, row.worktreePath !== null))
      ) {
        return undefined;
      }
      const message = yield* getThreadMessageRow({ threadId, messageId });
      if (Option.isNone(message)) return undefined;
      // Whose turn a continue or a scheduled run carries on is found by walking
      // back through the user's messages (continuesPersonTurn).
      const userMessages =
        Boolean(row.scheduledRun) || isAutomaticContinue(mapThreadMessageRow(message.value));
      const hasOtherAgents = (row.participants?.length ?? 0) > 0;
      if (!hasOtherAgents && !userMessages) {
        return { messages: [message.value], checkpoints: [] };
      }

      // A room agent's note covers what it missed since its cursor
      // (buildRoomCatchUp). Without a cursor, or for a reply, whose note is
      // matched against the steps of the turn it came from, that takes it all.
      const cursor = row.roomContext?.[roomAgentKey(participantId)];
      if (hasOtherAgents && (cursor === undefined || message.value.requestKind === "reply")) {
        return undefined;
      }
      const messages = yield* listTurnMessageRows({
        threadId,
        messageIds: [
          messageId,
          ...(cursor?.partialMessageIds ?? []),
          ...(cursor?.pendingMessageIds ?? []),
          ...(row.queuedFollowUps ?? []).map((queued) => queued.messageId),
          ...(row.agentRequests?.open ?? [])
            .filter((request) => request.status === "pending")
            .map((request) => request.requestMessageId),
        ],
        afterSequence: hasOtherAgents && cursor !== undefined ? cursor.throughSequence : null,
        userMessages,
      });
      if (!hasOtherAgents) return { messages, checkpoints: [] };
      // The note repeats the questions a failed hand-off left, from its steps.
      if (
        messages.some(
          (entry) =>
            entry.requestKind === "hand_off" &&
            entry.requestOutcome === "failed" &&
            (entry.fromAgent?.participantId ?? null) === participantId,
        )
      ) {
        return undefined;
      }
      const repliedTo = messages.flatMap((entry) =>
        entry.requestKind === "reply" && entry.requestId !== null ? [entry.requestId] : [],
      );
      const loaded = new Set(messages.map((entry) => entry.messageId));
      const requests =
        repliedTo.length === 0
          ? []
          : (yield* listRequestMessageRows({ threadId, requestIds: repliedTo })).filter(
              (entry) => !loaded.has(entry.messageId),
            );
      const answers = messages.flatMap((entry) =>
        entry.role === "assistant" ? [entry.messageId] : [],
      );
      return {
        messages:
          requests.length === 0
            ? messages
            : [...messages, ...requests].toSorted(
                (left, right) =>
                  (left.eventSequence ?? -1) - (right.eventSequence ?? -1) ||
                  left.createdAt.localeCompare(right.createdAt) ||
                  left.messageId.localeCompare(right.messageId),
              ),
        checkpoints:
          answers.length === 0
            ? []
            : yield* listCheckpointRowsByMessages({ threadId, messageIds: answers }),
      };
    }).pipe(
      Effect.mapError((error) =>
        isPersistenceError(error)
          ? error
          : toPersistenceSqlOrDecodeError(
              "ProjectionSnapshotQuery.readTurnHistory:query",
              "ProjectionSnapshotQuery.readTurnHistory:decodeRows",
            )(error),
      ),
    );

  type ThreadHistoryScope =
    | { readonly kind: "all" | "recent" | "none" }
    | {
        readonly kind: "turn";
        readonly messageId: MessageId;
        readonly participantId: ThreadParticipantId | null;
      };

  const readThread = (
    threadId: ThreadId,
    options: { readonly includeArchived?: boolean; readonly requireGoal?: boolean } | undefined,
    scope: ThreadHistoryScope,
  ): Effect.Effect<
    Option.Option<{ readonly thread: OrchestrationThread; readonly wholeHistory: boolean }>,
    ProjectionRepositoryError
  > =>
    Effect.gen(function* () {
      // Check eligibility before loading messages, activities and other history.
      const threadRow = yield* getActiveThreadRowById({
        threadId,
        ...(options?.includeArchived !== undefined
          ? { includeArchived: options.includeArchived }
          : {}),
        ...(options?.requireGoal !== undefined ? { requireGoal: options.requireGoal } : {}),
      }).pipe(
        Effect.mapError(
          toPersistenceSqlOrDecodeError(
            "ProjectionSnapshotQuery.getThreadDetailById:getThread:query",
            "ProjectionSnapshotQuery.getThreadDetailById:getThread:decodeRow",
          ),
        ),
      );
      if (Option.isNone(threadRow)) {
        return Option.none();
      }

      // Set when only part of the history is read, or none of it.
      const partial: TurnHistory | undefined =
        scope.kind === "none"
          ? { messages: [], checkpoints: [] }
          : scope.kind === "turn"
            ? yield* readTurnHistory(threadRow.value, scope.messageId, scope.participantId)
            : undefined;

      const historyOnly = <A, E>(read: Effect.Effect<ReadonlyArray<A>, E>) =>
        partial !== undefined ? Effect.succeed<ReadonlyArray<A>>([]) : read;
      const [
        messageRows,
        proposedPlanRows,
        activityRows,
        subagentRows,
        checkpointRows,
        latestTurnRow,
        sessionRow,
        pageRows,
        workflowRunRows,
        commandRequestRows,
        commandRunRows,
      ] = yield* Effect.all([
        (partial !== undefined
          ? Effect.succeed(partial.messages)
          : scope.kind === "recent"
            ? listCappedThreadMessageRowsByThread({ threadId })
            : listThreadMessageRowsByThread({ threadId })
        ).pipe(
          Effect.mapError(
            toPersistenceSqlOrDecodeError(
              "ProjectionSnapshotQuery.getThreadDetailById:listMessages:query",
              "ProjectionSnapshotQuery.getThreadDetailById:listMessages:decodeRows",
            ),
          ),
        ),
        listThreadProposedPlanRowsByThread({ threadId }).pipe(
          historyOnly,
          Effect.mapError(
            toPersistenceSqlOrDecodeError(
              "ProjectionSnapshotQuery.getThreadDetailById:listPlans:query",
              "ProjectionSnapshotQuery.getThreadDetailById:listPlans:decodeRows",
            ),
          ),
        ),
        listThreadActivityRowsByThread({
          threadId,
          latestTurnId: threadRow.value.latestTurnId,
        }).pipe(
          historyOnly,
          Effect.mapError(
            toPersistenceSqlOrDecodeError(
              "ProjectionSnapshotQuery.getThreadDetailById:listActivities:query",
              "ProjectionSnapshotQuery.getThreadDetailById:listActivities:decodeRows",
            ),
          ),
        ),
        listThreadSubagentRowsByThread({ threadId }).pipe(
          historyOnly,
          Effect.mapError(
            toPersistenceSqlOrDecodeError(
              "ProjectionSnapshotQuery.getThreadDetailById:listSubagents:query",
              "ProjectionSnapshotQuery.getThreadDetailById:listSubagents:decodeRows",
            ),
          ),
        ),
        (partial !== undefined
          ? Effect.succeed(partial.checkpoints)
          : listCheckpointRowsByThread({ threadId })
        ).pipe(
          Effect.mapError(
            toPersistenceSqlOrDecodeError(
              "ProjectionSnapshotQuery.getThreadDetailById:listCheckpoints:query",
              "ProjectionSnapshotQuery.getThreadDetailById:listCheckpoints:decodeRows",
            ),
          ),
        ),
        getLatestTurnRowByThread({ threadId }).pipe(
          Effect.mapError(
            toPersistenceSqlOrDecodeError(
              "ProjectionSnapshotQuery.getThreadDetailById:getLatestTurn:query",
              "ProjectionSnapshotQuery.getThreadDetailById:getLatestTurn:decodeRow",
            ),
          ),
        ),
        getThreadSessionRowByThread({ threadId }).pipe(
          Effect.mapError(
            toPersistenceSqlOrDecodeError(
              "ProjectionSnapshotQuery.getThreadDetailById:getSession:query",
              "ProjectionSnapshotQuery.getThreadDetailById:getSession:decodeRow",
            ),
          ),
        ),
        listThreadPageRowsByThread({ threadId }).pipe(
          historyOnly,
          Effect.mapError(
            toPersistenceSqlOrDecodeError(
              "ProjectionSnapshotQuery.getThreadDetailById:listPages:query",
              "ProjectionSnapshotQuery.getThreadDetailById:listPages:decodeRows",
            ),
          ),
        ),
        listThreadWorkflowRunRowsByThread({ threadId }).pipe(
          historyOnly,
          Effect.mapError(
            toPersistenceSqlOrDecodeError(
              "ProjectionSnapshotQuery.getThreadDetailById:listWorkflowRuns:query",
              "ProjectionSnapshotQuery.getThreadDetailById:listWorkflowRuns:decodeRows",
            ),
          ),
        ),
        listCommandRequestRowsByThread({ threadId }).pipe(
          historyOnly,
          Effect.mapError(
            toPersistenceSqlOrDecodeError(
              "ProjectionSnapshotQuery.getThreadDetailById:listCommandRequests:query",
              "ProjectionSnapshotQuery.getThreadDetailById:listCommandRequests:decodeRows",
            ),
          ),
        ),
        listCommandRunRowsByThread({ threadId }).pipe(
          historyOnly,
          Effect.mapError(
            toPersistenceSqlOrDecodeError(
              "ProjectionSnapshotQuery.getThreadDetailById:listCommandRuns:query",
              "ProjectionSnapshotQuery.getThreadDetailById:listCommandRuns:decodeRows",
            ),
          ),
        ),
      ]);

      const thread = {
        id: threadRow.value.threadId,
        projectId: threadRow.value.projectId,
        title: threadRow.value.title,
        modelSelection: threadRow.value.modelSelection,
        runtimeMode: threadRow.value.runtimeMode,
        interactionMode: threadRow.value.interactionMode,
        branch: threadRow.value.branch,
        worktreePath: threadRow.value.worktreePath,
        effectiveCwd: threadRow.value.effectiveCwd,
        ...projectEffectiveCwdSource(threadRow.value),
        goal: threadRow.value.goal,
        ...(threadRow.value.checkBacks ? { checkBacks: threadRow.value.checkBacks } : {}),
        voiceActive: (threadRow.value.voiceActive ?? 0) > 0,
        latestTurn: Option.isSome(latestTurnRow) ? mapLatestTurn(latestTurnRow.value) : null,
        createdAt: threadRow.value.createdAt,
        updatedAt: threadRow.value.updatedAt,
        archivedAt: threadRow.value.archivedAt,
        pinnedAt: threadRow.value.pinnedAt,
        pullRequestAutoFix: (threadRow.value.pullRequestAutoFix ?? 0) > 0,
        pullRequestAutoMerge: threadRow.value.pullRequestAutoMerge ?? null,
        linkedPullRequests: threadRow.value.linkedPullRequests ?? [],
        ...(threadRow.value.dismissedPullRequests &&
        threadRow.value.dismissedPullRequests.length > 0
          ? { dismissedPullRequests: threadRow.value.dismissedPullRequests }
          : {}),
        queuedFollowUps: threadRow.value.queuedFollowUps ?? [],
        participants: threadRow.value.participants ?? [],
        agentRequests: threadRow.value.agentRequests ?? EMPTY_AGENT_REQUEST_STATE,
        ...threadLineageFields(threadRow.value),
        ...liveSideTurnFields(threadRow.value.sideTurns),
        ...(threadRow.value.agentRole ? { agentRole: threadRow.value.agentRole } : {}),
        ...(threadRow.value.mainParticipantId
          ? { mainParticipantId: threadRow.value.mainParticipantId }
          : {}),
        ...(threadRow.value.roomContext && Object.keys(threadRow.value.roomContext).length > 0
          ? { roomContext: threadRow.value.roomContext }
          : {}),
        ...(threadRow.value.sentModels && Object.keys(threadRow.value.sentModels).length > 0
          ? { sentModels: threadRow.value.sentModels }
          : {}),
        doneOverride: mapThreadDoneOverride(threadRow.value),
        lastSeenAt: threadRow.value.lastSeenAt ?? null,
        deletedAt: null,
        messages: messageRows.map(mapThreadMessageRow),
        proposedPlans: proposedPlanRows.map(mapProposedPlanRow),
        pages: pageRows.map(mapPageRow),
        commandRequests: commandRequestRows
          .map((row) => row.json)
          .slice(-MAX_THREAD_COMMAND_REQUESTS),
        commandRuns: commandRunRows.map((row) => row.json).slice(-MAX_THREAD_COMMAND_RUNS),
        settingsRequests: threadRow.value.settingsRequests ?? [],
        ...(threadRow.value.peerMessages ? { peerMessages: threadRow.value.peerMessages } : {}),
        ...(threadRow.value.verification ? { verification: threadRow.value.verification } : {}),
        secretRequests: threadRow.value.secretRequests ?? [],
        // The whole window, superseded context-window readings included: it is
        // what the live feed holds, and the chat tells that older turns' steps
        // were cut from it being full (turnsWithCutSteps in the web app).
        activities: retainThreadActivities(
          activityRows.map(mapThreadActivityRow),
          MAX_THREAD_ACTIVITIES,
        ),
        subagents: subagentRows.map(mapThreadSubagentRow),
        workflowRuns: workflowRunsByThreadOf(workflowRunRows).get(threadId) ?? [],
        checkpoints: checkpointRows.map(mapCheckpointRow),
        session: Option.isSome(sessionRow) ? mapSessionRow(sessionRow.value) : null,
        diffStatBaselineTurnCount: threadRow.value.diffStatBaselineTurnCount ?? 0,
      };

      const decoded = yield* decodeThread(thread).pipe(
        Effect.mapError(
          toPersistenceDecodeError("ProjectionSnapshotQuery.getThreadDetailById:decodeThread"),
        ),
      );
      return Option.some({ thread: decoded, wholeHistory: partial === undefined });
    });

  const getThreadForTurnStart: NonNullable<
    ProjectionSnapshotQueryShape["getThreadForTurnStart"]
  > = (threadId, messageId, options) =>
    Effect.gen(function* () {
      const participantId = options?.participantId ?? null;
      const read = yield* readThread(
        threadId,
        undefined,
        options?.wholeHistory === true
          ? { kind: "all" }
          : { kind: "turn", messageId, participantId },
      );
      if (Option.isNone(read)) return Option.none();
      const { thread, wholeHistory } = read.value;
      const [others, messageCount] = yield* Effect.all([
        sql`SELECT 1 FROM projection_thread_messages
          WHERE thread_id = ${threadId} AND role = 'user' AND message_id <> ${messageId} LIMIT 1`.pipe(
          Effect.mapError(toPersistenceSqlError("ProjectionSnapshotQuery.hasOtherUserMessage")),
        ),
        countThreadMessages(threadId),
      ]);
      const sentFrom = thread.messages.find((message) => message.id === messageId)?.sentFrom;
      const previous =
        !wholeHistory &&
        sentFrom?.kind === "computer" &&
        sentFrom.place !== "elsewhere" &&
        others.length > 0
          ? yield* previousDevice(threadId, messageId, participantId)
          : undefined;
      return Option.some({
        thread,
        wholeHistory,
        first: others.length === 0,
        previous,
        messageCount,
      });
    });

  return {
    getProjectCatalog,
    getCommandReadModel,
    getCommandReadModelShell,
    getCommandThreadDetails,
    findThreadIdsByMessageIds,
    findThreadIdsWithOpenPlansOrLiveCommandRuns,
    getMoveNeighborThreads,
    getSnapshot,
    getShellSnapshot,
    listRunningWorkflowRuns,
    listStartupSessionSettlementState,
    listArchivedThreadsLiveState,
    getArchivedShellSnapshot,
    getSnapshotSequence,
    getCounts,
    getActiveProjectByWorkspaceRoot,
    listProjectShells,
    getProjectShellById,
    isProjectPhoneAlertsMuted,
    getThreadCheckpointContext,
    getFullThreadDiffContext,
    listThreadDiffStatBaselines,
    listThreadTurnOverlapsSince,
    listThreadIdsWithOpenAgentRequests,
    listClaimedSettingsChanges,
    listSecretRequests,
    listThreadShells,
    getThreadShellById,
    getThreadIngestionContext,
    getThreadTurnStartGuardById,
    listThreadsWithMove,
    listThreadIdsNeedingStartupReconciliation,
    isThreadWorkspacePathInUse,
    hasStartedWorktreeSetup: (threadId, worktreePath, scriptId, commandHash = null) =>
      sql`
      SELECT 1 FROM projection_thread_activities
      WHERE thread_id = ${threadId} AND kind = 'setup-script.started'
        AND json_extract(payload_json,'$.worktreePath') = ${worktreePath}
        AND json_extract(payload_json,'$.scriptId') = ${scriptId}
        AND (${commandHash} IS NULL
          OR coalesce(json_extract(payload_json,'$.commandHash'), ${commandHash}) = ${commandHash})
      LIMIT 1
    `.pipe(
        Effect.map((rows) => rows.length > 0),
        Effect.mapError(toPersistenceSqlError("ProjectionSnapshotQuery.hasStartedWorktreeSetup")),
      ),
    listActiveThreadWorkspacePaths,
    getThreadDetailById: (threadId, options) =>
      readThread(threadId, options, { kind: options?.messages ?? "all" }).pipe(
        Effect.map(Option.map((result) => result.thread)),
      ),
    getThreadStateById: (threadId, options) =>
      readThread(threadId, options, { kind: "none" }).pipe(
        Effect.map(Option.map((result) => result.thread)),
      ),
    listThreadSubagents: (threadId) =>
      listThreadSubagentRowsByThread({ threadId }).pipe(
        Effect.map((rows) => rows.map(mapThreadSubagentRow)),
        Effect.mapError(
          toPersistenceSqlOrDecodeError(
            "ProjectionSnapshotQuery.listThreadSubagents:query",
            "ProjectionSnapshotQuery.listThreadSubagents:decodeRows",
          ),
        ),
      ),
    getThreadForTurnStart,
    getTurnActivities,
    getThreadMessage,
    getLastTurnCheckpoint,
    getLastAssistantMessageId,
    hasAssistantMessageForTurn,
  } satisfies ProjectionSnapshotQueryShape;
});

/**
 * The queries on the main connection. Where the install has a read worker, a
 * thread's detail snapshot and the reads asked for with `offThread` run on its
 * connection while it can answer.
 */
export const OrchestrationProjectionSnapshotQueryLive = Layer.effect(
  ProjectionSnapshotQuery,
  Effect.gen(function* () {
    const main = yield* SqlClient.SqlClient;
    const onMain = yield* makeProjectionSnapshotQuery;
    // The cursor must name the same commit as every field, including on fallback.
    const snapshotOn = (
      sql: SqlClient.SqlClient,
      queries: typeof onMain,
      threadId: ThreadId,
      messages?: "recent",
    ) =>
      sql
        .withTransaction(readSequenceThenThread(queries, threadId, messages))
        .pipe(
          Effect.mapError((error) =>
            isPersistenceError(error)
              ? error
              : toPersistenceSqlError("ProjectionSnapshotQuery.getThreadDetailSnapshot")(error),
          ),
        );
    const snapshotOnMain = (threadId: ThreadId, messages?: "recent") =>
      snapshotOn(main, onMain, threadId, messages);
    const readWorker = yield* Effect.serviceOption(SqliteReadWorker);
    if (Option.isNone(readWorker)) return { ...onMain, getThreadDetailSnapshot: snapshotOnMain };
    const worker = readWorker.value;
    // The same queries over the worker's connection. Only the reads below use
    // them: the services a query takes besides `sql` still read on the main one.
    const onWorker = yield* makeProjectionSnapshotQuery.pipe(
      Effect.provideService(SqlClient.SqlClient, worker.sql),
    );

    /** The worker's answer, or none when it cannot give one and the main connection has to. */
    const askWorker = <A>(
      read: string,
      onWorkerRead: Effect.Effect<A, ProjectionRepositoryError>,
    ) =>
      Effect.gen(function* () {
        if (!(yield* worker.isUsable)) return Option.none<A>();
        return yield* onWorkerRead.pipe(
          Effect.map(Option.some),
          // A row that does not decode would not decode on the main connection either.
          Effect.catchTag("PersistenceSqlError", (error) =>
            Effect.logWarning("Off-thread read failed; reading on the main connection", {
              read,
              error,
            }).pipe(Effect.as(Option.none<A>())),
          ),
        );
      });

    /** A subscriber can catch up from its cursor. A reactor acts on the rows it reads. */
    const readSnapshot = (
      threadId: ThreadId,
      consumer: "subscriber" | "reactor",
      messages?: "recent",
    ) =>
      Effect.gen(function* () {
        // A one-off change such as marking an unread chat seen can race its
        // opening read. Give it one more chance to stay off the main thread.
        // A reactor needs the latest state and cannot catch up from a feed.
        const attempts = consumer === "subscriber" ? 2 : 1;
        for (let attempt = 0; attempt < attempts; attempt++) {
          const result = yield* askWorker(
            "getThreadDetailSnapshot",
            snapshotOn(worker.sql, onWorker, threadId, messages),
          );
          if (Option.isNone(result) || Option.isNone(result.value)) break;
          const snapshot = result.value;
          // subscribeThread buffers text, steps, workflow progress, file summaries, plans, pages and
          // suggested commands. A command's output is never part of a snapshot.
          // Keep the original cursor so it sends each delta exactly once. Check
          // the whole gap for changes the feed can miss, such as a rename or Stop.
          const filter =
            consumer === "subscriber"
              ? main`AND event_type NOT IN (
                  'thread.message-sent', 'thread.activity-appended',
                  'thread.workflow-run-recorded', 'thread.turn-diff-summary-updated',
                  'thread.proposed-plan-upserted', 'thread.page-published',
                  'thread.command-requested', 'thread.command-request-dismissed',
                  'thread.command-run-started', 'thread.command-run-updated',
                  'thread.command-run-output-recorded'
                )`
              : main``;
          const current = yield* main`
              SELECT 1 FROM projection_threads
              WHERE thread_id = ${threadId} AND deleted_at IS NULL AND archived_at IS NULL
                AND NOT EXISTS (
                  SELECT 1 FROM orchestration_events
                  WHERE aggregate_kind = 'thread' AND stream_id = ${threadId}
                    AND sequence > ${snapshot.value.snapshotSequence}
                    ${filter}
                )
            `.pipe(
            Effect.mapError(toPersistenceSqlError("ProjectionSnapshotQuery.validateSnapshot")),
          );
          if (current.length > 0) return snapshot;
        }
        return yield* snapshotOnMain(threadId, messages);
      });
    return {
      ...onMain,
      getThreadDetailSnapshot: (threadId) => readSnapshot(threadId, "subscriber"),
      getThreadDetailById: (threadId, options) =>
        options?.offThread && !options.includeArchived && !options.requireGoal
          ? readSnapshot(threadId, "reactor", options.messages).pipe(
              Effect.map(Option.map((snapshot) => snapshot.thread)),
            )
          : onMain.getThreadDetailById(threadId, options),
      getTurnActivities: (input, options) =>
        options?.offThread === true
          ? askWorker("getTurnActivities", onWorker.getTurnActivities(input)).pipe(
              Effect.flatMap(
                Option.match({
                  onNone: () => onMain.getTurnActivities(input),
                  onSome: (steps) => Effect.succeed(steps),
                }),
              ),
            )
          : onMain.getTurnActivities(input),
    } satisfies ProjectionSnapshotQueryShape;
  }),
).pipe(Layer.provide(ProjectionThreadActivityRepositoryLive));
