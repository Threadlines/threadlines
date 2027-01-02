import { attentionAfterSession, attentionAfterEnd } from "@threadlines/shared/scheduledAttention";
import { replaceAgentCheckBacks } from "@threadlines/shared/checkBacks";
import {
  applyLinkedPullRequestSwitches,
  applyPullRequestLinked,
} from "@threadlines/shared/linkedPullRequests";
import { applyPullRequestDismissed } from "@threadlines/shared/pullRequestDismissals";
import { compareTranscriptOrder } from "@threadlines/shared/transcriptOrder";
import { effectiveCwdOf } from "@threadlines/shared/threadCwd";
import { applyRoomAgentUpdate, recordTurnModel } from "@threadlines/shared/threadParticipants";
import {
  agentRequestStateOn,
  withInviteChoice,
  withUnqueuedAgentMessage,
} from "@threadlines/shared/roomAgentRequests";
import { applyAgentPagePublication } from "@threadlines/shared/agentPages";
import {
  retainTurnItemsAfterRevert,
  revertMessages,
  revertOwesHistorySeed,
} from "@threadlines/shared/transcriptRevert";
import { childRequestStateOn } from "@threadlines/shared/childThreads";
import { applySettingsChangeEvent } from "@threadlines/shared/settingsChangeState";
import { applyPeerMessageEvent } from "@threadlines/shared/peerMessageState";
import {
  applyVerificationEvent,
  attentionAfterVerification,
  pruneVerificationRunsForRevert,
} from "@threadlines/shared/threadVerification";
import { applySecretRequestEvent } from "@threadlines/shared/secretRequestState";
import {
  ApprovalRequestId,
  EMPTY_AGENT_REQUEST_STATE,
  EMPTY_CHILD_REQUEST_STATE,
  type ChatAttachment,
  type MessageId,
  type OrchestrationEvent,
  type OrchestrationSubagent,
  ThreadId,
  type TurnId,
} from "@threadlines/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import {
  countPendingUserInputs,
  isStalePendingRequestFailureDetail,
  USER_INPUT_ACTIVITY_KINDS,
} from "@threadlines/shared/pendingRequests";

import { toPersistenceSqlError, type ProjectionRepositoryError } from "../../persistence/Errors.ts";
import {
  adoptedFromLinkAfterLift,
  movedFromAfter,
  nextThreadMoveState,
} from "@threadlines/shared/threadMoveProjection";
import { withQueuedFollowUp } from "@threadlines/shared/queuedFollowUps";
import { hasPicture, withoutPicture } from "@threadlines/shared/removedPictures";
import { withRefusedMove } from "@threadlines/shared/usageBackupMove";
import { OrchestrationEventStore } from "../../persistence/Services/OrchestrationEventStore.ts";
import { ProjectionPendingApprovalRepository } from "../../persistence/Services/ProjectionPendingApprovals.ts";
import { ProjectionProjectRepository } from "../../persistence/Services/ProjectionProjects.ts";
import { ProjectionStateRepository } from "../../persistence/Services/ProjectionState.ts";
import { ProjectionThreadActivityRepository } from "../../persistence/Services/ProjectionThreadActivities.ts";
import { type ProjectionThreadActivity } from "../../persistence/Services/ProjectionThreadActivities.ts";
import {
  type ProjectionThreadMessage,
  ProjectionThreadMessageRepository,
} from "../../persistence/Services/ProjectionThreadMessages.ts";
import {
  type ProjectionThreadProposedPlan,
  ProjectionThreadProposedPlanRepository,
} from "../../persistence/Services/ProjectionThreadProposedPlans.ts";
import { ProjectionThreadSessionRepository } from "../../persistence/Services/ProjectionThreadSessions.ts";
import { ProjectionThreadSubagentRepository } from "../../persistence/Services/ProjectionThreadSubagents.ts";
import {
  type ProjectionTurn,
  ProjectionTurnRepository,
} from "../../persistence/Services/ProjectionTurns.ts";
import { ProjectionThreadRepository } from "../../persistence/Services/ProjectionThreads.ts";
import { ProjectionPendingApprovalRepositoryLive } from "../../persistence/Layers/ProjectionPendingApprovals.ts";
import { ProjectionProjectRepositoryLive } from "../../persistence/Layers/ProjectionProjects.ts";
import { ProjectionStateRepositoryLive } from "../../persistence/Layers/ProjectionState.ts";
import { ProjectionThreadActivityRepositoryLive } from "../../persistence/Layers/ProjectionThreadActivities.ts";
import { ProjectionThreadMessageRepositoryLive } from "../../persistence/Layers/ProjectionThreadMessages.ts";
import { ProjectionThreadProposedPlanRepositoryLive } from "../../persistence/Layers/ProjectionThreadProposedPlans.ts";
import { ProjectionThreadPageRepositoryLive } from "../../persistence/Layers/ProjectionThreadPages.ts";
import { ProjectionThreadCommandRepositoryLive } from "../../persistence/Layers/ProjectionThreadCommands.ts";
import { ProjectionThreadCommandRepository } from "../../persistence/Services/ProjectionThreadCommands.ts";
import {
  applyCommandRequestDismissed,
  applyCommandRequested,
  applyCommandRunProgress,
  applyCommandRunStarted,
} from "@threadlines/shared/commandRuns";
import {
  type ProjectionThreadPage,
  ProjectionThreadPageRepository,
} from "../../persistence/Services/ProjectionThreadPages.ts";
import { ProjectionThreadSessionRepositoryLive } from "../../persistence/Layers/ProjectionThreadSessions.ts";
import { ProjectionThreadSubagentRepositoryLive } from "../../persistence/Layers/ProjectionThreadSubagents.ts";
import { ProjectionThreadWorkflowRunRepositoryLive } from "../../persistence/Layers/ProjectionThreadWorkflowRuns.ts";
import { ProjectionThreadWorkflowRunRepository } from "../../persistence/Services/ProjectionThreadWorkflowRuns.ts";
import { ProjectionTurnRepositoryLive } from "../../persistence/Layers/ProjectionTurns.ts";
import { ProjectionThreadRepositoryLive } from "../../persistence/Layers/ProjectionThreads.ts";
import { ServerConfig } from "../../config.ts";
import {
  OrchestrationProjectionPipeline,
  type OrchestrationProjectionPipelineShape,
} from "../Services/ProjectionPipeline.ts";
import { activityMayAffectThreadShellSummary } from "../shellStreamCoalescing.ts";
import {
  threadClipReferences,
  attachmentRelativePath,
  parseAttachmentIdFromRelativePath,
  parseThreadSegmentFromAttachmentId,
  toSafeThreadAttachmentSegment,
} from "../../attachmentStore.ts";
import {
  activityMayAffectSubagents,
  keepKnownSubagentProviders,
  projectSubagentActivity,
} from "@threadlines/shared/subagentProjection";
import {
  applyWorkflowRunPatch,
  retainWorkflowRunsAfterRevert,
} from "@threadlines/shared/workflowRuns";
import { clearOutsideWork, markOutsideWork } from "../outsideTurns.ts";
import { hasActionableProposedPlan } from "../proposedPlans.ts";
import { carriedBackgroundTasks } from "../sessionBackgroundTasks.ts";

export const ORCHESTRATION_PROJECTOR_NAMES = {
  projects: "projection.projects",
  threads: "projection.threads",
  threadMessages: "projection.thread-messages",
  threadProposedPlans: "projection.thread-proposed-plans",
  threadActivities: "projection.thread-activities",
  threadSessions: "projection.thread-sessions",
  threadTurns: "projection.thread-turns",
  checkpoints: "projection.checkpoints",
  pendingApprovals: "projection.pending-approvals",
} as const;

/** The steps that open, answer or close a question to the user. */
const QUESTION_ACTIVITY_KINDS: ReadonlySet<string> = new Set(
  Object.values(USER_INPUT_ACTIVITY_KINDS),
);

type ProjectorName =
  (typeof ORCHESTRATION_PROJECTOR_NAMES)[keyof typeof ORCHESTRATION_PROJECTOR_NAMES];

interface ProjectorDefinition {
  readonly name: ProjectorName;
  readonly apply: (
    event: OrchestrationEvent,
    attachmentSideEffects: AttachmentSideEffects,
  ) => Effect.Effect<void, ProjectionRepositoryError>;
}

interface AttachmentSideEffects {
  readonly deletedThreadIds: Set<string>;
  readonly prunedThreadRelativePaths: Map<string, Set<string>>;
  readonly removedRelativePaths: Set<string>;
}

function hasAttachmentSideEffects(sideEffects: AttachmentSideEffects): boolean {
  return (
    sideEffects.deletedThreadIds.size > 0 ||
    sideEffects.prunedThreadRelativePaths.size > 0 ||
    sideEffects.removedRelativePaths.size > 0
  );
}

const materializeAttachmentsForProjection = Effect.fn("materializeAttachmentsForProjection")(
  (input: { readonly attachments: ReadonlyArray<ChatAttachment> }) =>
    Effect.succeed(input.attachments.length === 0 ? [] : input.attachments),
);

function extractActivityRequestId(payload: unknown): ApprovalRequestId | null {
  if (typeof payload !== "object" || payload === null) {
    return null;
  }
  const requestId = (payload as Record<string, unknown>).requestId;
  return typeof requestId === "string" ? ApprovalRequestId.make(requestId) : null;
}

function legacyTurnDiffEventCompletesTurn(input: {
  readonly explicitCompletesTurn?: boolean | undefined;
  readonly activeTurnId: string | null;
  readonly eventTurnId: string;
}): boolean {
  if (input.explicitCompletesTurn !== undefined) {
    return input.explicitCompletesTurn;
  }
  return input.activeTurnId === null || input.activeTurnId !== input.eventTurnId;
}

function assistantMessageEventCompletesTurn(input: {
  readonly streaming: boolean;
  readonly explicitCompletesTurn?: boolean | undefined;
  readonly activeTurnId: string | null;
  readonly eventTurnId: string;
}): boolean {
  if (input.streaming) {
    return false;
  }
  if (input.explicitCompletesTurn !== undefined) {
    return input.explicitCompletesTurn;
  }
  return input.activeTurnId === null || input.activeTurnId !== input.eventTurnId;
}

type RevertedPayload = Extract<OrchestrationEvent, { type: "thread.reverted" }>["payload"];

/**
 * Whether a turn survives the revert: its checkpoint is kept, or it left none
 * and came before the revert (it ran before the folder had Git).
 */
const revertKeepsTurn = (
  turn: ProjectionTurn,
  reverted: Pick<RevertedPayload, "turnCount" | "earlierTurnIds">,
): turn is ProjectionTurn & { readonly turnId: TurnId } =>
  turn.turnId !== null &&
  (turn.checkpointTurnCount !== null
    ? turn.checkpointTurnCount <= reverted.turnCount
    : (reverted.earlierTurnIds ?? []).includes(turn.turnId));

function revertProjectionMessages(
  messages: ReadonlyArray<ProjectionThreadMessage>,
  turns: ReadonlyArray<ProjectionTurn>,
  payload: RevertedPayload,
) {
  const retainedMessageIds = new Set<string>();
  const retainedTurnIds = new Set<string>();
  const keptTurns = turns.filter((turn) => revertKeepsTurn(turn, payload));
  for (const turn of keptTurns) {
    retainedTurnIds.add(turn.turnId);
    if (turn.pendingMessageId !== null) {
      retainedMessageIds.add(turn.pendingMessageId);
    }
    if (turn.assistantMessageId !== null) {
      retainedMessageIds.add(turn.assistantMessageId);
    }
  }
  return revertMessages({
    messages,
    idOf: (message) => message.messageId,
    retainedTurnIds,
    retainedMessageIds,
    turnCount: payload.turnCount,
    cut: payload,
  });
}

function retainProjectionActivitiesAfterRevert(
  activities: ReadonlyArray<ProjectionThreadActivity>,
  turns: ReadonlyArray<ProjectionTurn>,
  payload: RevertedPayload,
): ReadonlyArray<ProjectionThreadActivity> {
  const retainedTurnIds = new Set<string>(
    turns.filter((turn) => revertKeepsTurn(turn, payload)).map((turn) => turn.turnId),
  );
  return activities.filter(
    (activity) => activity.turnId === null || retainedTurnIds.has(activity.turnId),
  );
}

function retainProjectionProposedPlansAfterRevert(
  proposedPlans: ReadonlyArray<ProjectionThreadProposedPlan>,
  turns: ReadonlyArray<ProjectionTurn>,
  payload: RevertedPayload,
): ReadonlyArray<ProjectionThreadProposedPlan> {
  const retainedTurnIds = new Set<string>(
    turns.filter((turn) => revertKeepsTurn(turn, payload)).map((turn) => turn.turnId),
  );
  return proposedPlans.filter(
    (proposedPlan) => proposedPlan.turnId === null || retainedTurnIds.has(proposedPlan.turnId),
  );
}

function collectThreadAttachmentRelativePaths(
  threadId: string,
  messages: ReadonlyArray<
    Pick<ProjectionThreadMessage, "attachments"> & { readonly text?: string }
  >,
): Set<string> {
  const threadSegment = toSafeThreadAttachmentSegment(threadId);
  if (!threadSegment) {
    return new Set();
  }
  const relativePaths = new Set<string>();
  for (const message of messages) {
    for (const clip of threadClipReferences(threadId, message.text ?? ""))
      relativePaths.add(clip.name);
    for (const attachment of message.attachments ?? []) {
      const attachmentThreadSegment = parseThreadSegmentFromAttachmentId(attachment.id);
      if (!attachmentThreadSegment || attachmentThreadSegment !== threadSegment) {
        continue;
      }
      relativePaths.add(attachmentRelativePath(attachment));
    }
  }
  return relativePaths;
}

const runAttachmentSideEffects = Effect.fn("runAttachmentSideEffects")(function* (
  sideEffects: AttachmentSideEffects,
) {
  const serverConfig = yield* Effect.service(ServerConfig);
  const fileSystem = yield* Effect.service(FileSystem.FileSystem);
  const path = yield* Effect.service(Path.Path);

  const attachmentsRootDir = serverConfig.attachmentsDir;
  const readAttachmentRootEntries = fileSystem
    .readDirectory(attachmentsRootDir, { recursive: false })
    .pipe(Effect.catch(() => Effect.succeed([] as Array<string>)));

  const removeDeletedThreadAttachmentEntry = Effect.fn("removeDeletedThreadAttachmentEntry")(
    function* (threadSegment: string, entry: string) {
      const normalizedEntry = entry.replace(/^[/\\]+/, "").replace(/\\/g, "/");
      if (normalizedEntry.length === 0 || normalizedEntry.includes("/")) {
        return;
      }
      const attachmentId = parseAttachmentIdFromRelativePath(normalizedEntry);
      if (!attachmentId) {
        return;
      }
      const attachmentThreadSegment = parseThreadSegmentFromAttachmentId(attachmentId);
      if (!attachmentThreadSegment || attachmentThreadSegment !== threadSegment) {
        return;
      }
      yield* fileSystem.remove(path.join(attachmentsRootDir, normalizedEntry), {
        force: true,
      });
    },
  );

  const deleteThreadAttachments = Effect.fn("deleteThreadAttachments")(function* (
    threadId: string,
  ) {
    const threadSegment = toSafeThreadAttachmentSegment(threadId);
    if (!threadSegment) {
      yield* Effect.logWarning("skipping attachment cleanup for unsafe thread id", {
        threadId,
      });
      return;
    }

    const entries = yield* readAttachmentRootEntries;
    yield* Effect.forEach(
      entries,
      (entry) => removeDeletedThreadAttachmentEntry(threadSegment, entry),
      {
        concurrency: 1,
      },
    );
  });

  const pruneThreadAttachmentEntry = Effect.fn("pruneThreadAttachmentEntry")(function* (
    threadSegment: string,
    keptThreadRelativePaths: Set<string>,
    entry: string,
  ) {
    const relativePath = entry.replace(/^[/\\]+/, "").replace(/\\/g, "/");
    if (relativePath.length === 0 || relativePath.includes("/")) {
      return;
    }
    const attachmentId = parseAttachmentIdFromRelativePath(relativePath);
    if (!attachmentId) {
      return;
    }
    const attachmentThreadSegment = parseThreadSegmentFromAttachmentId(attachmentId);
    if (!attachmentThreadSegment || attachmentThreadSegment !== threadSegment) {
      return;
    }

    const absolutePath = path.join(attachmentsRootDir, relativePath);
    const fileInfo = yield* fileSystem
      .stat(absolutePath)
      .pipe(Effect.catch(() => Effect.succeed(null)));
    if (!fileInfo || fileInfo.type !== "File") {
      return;
    }

    if (!keptThreadRelativePaths.has(relativePath)) {
      yield* fileSystem.remove(absolutePath, { force: true });
    }
  });

  const pruneThreadAttachments = Effect.fn("pruneThreadAttachments")(function* (
    threadId: string,
    keptThreadRelativePaths: Set<string>,
  ) {
    if (sideEffects.deletedThreadIds.has(threadId)) {
      return;
    }

    const threadSegment = toSafeThreadAttachmentSegment(threadId);
    if (!threadSegment) {
      yield* Effect.logWarning("skipping attachment prune for unsafe thread id", { threadId });
      return;
    }

    const entries = yield* readAttachmentRootEntries;
    yield* Effect.forEach(
      entries,
      (entry) => pruneThreadAttachmentEntry(threadSegment, keptThreadRelativePaths, entry),
      { concurrency: 1 },
    );
  });

  yield* Effect.forEach(sideEffects.deletedThreadIds, deleteThreadAttachments, {
    concurrency: 1,
  });

  yield* Effect.forEach(
    sideEffects.removedRelativePaths,
    (relativePath) =>
      fileSystem.remove(path.join(attachmentsRootDir, relativePath), { force: true }),
    { concurrency: 1, discard: true },
  );

  yield* Effect.forEach(
    sideEffects.prunedThreadRelativePaths.entries(),
    ([threadId, keptThreadRelativePaths]) =>
      pruneThreadAttachments(threadId, keptThreadRelativePaths),
    { concurrency: 1 },
  );
});

const makeOrchestrationProjectionPipeline = Effect.fn("makeOrchestrationProjectionPipeline")(
  function* () {
    const sql = yield* SqlClient.SqlClient;
    const eventStore = yield* OrchestrationEventStore;
    const projectionStateRepository = yield* ProjectionStateRepository;
    const projectionProjectRepository = yield* ProjectionProjectRepository;
    const projectionThreadRepository = yield* ProjectionThreadRepository;
    const projectionThreadMessageRepository = yield* ProjectionThreadMessageRepository;
    const projectionThreadProposedPlanRepository = yield* ProjectionThreadProposedPlanRepository;
    const projectionThreadPageRepository = yield* ProjectionThreadPageRepository;
    const projectionThreadCommandRepository = yield* ProjectionThreadCommandRepository;
    const projectionThreadActivityRepository = yield* ProjectionThreadActivityRepository;
    const projectionThreadSessionRepository = yield* ProjectionThreadSessionRepository;
    const projectionThreadSubagentRepository = yield* ProjectionThreadSubagentRepository;
    const projectionThreadWorkflowRunRepository = yield* ProjectionThreadWorkflowRunRepository;
    const projectionTurnRepository = yield* ProjectionTurnRepository;
    const projectionPendingApprovalRepository = yield* ProjectionPendingApprovalRepository;

    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const serverConfig = yield* ServerConfig;

    const applyProjectsProjection: ProjectorDefinition["apply"] = Effect.fn(
      "applyProjectsProjection",
    )(function* (event, _attachmentSideEffects) {
      switch (event.type) {
        case "project.created":
          yield* projectionProjectRepository.upsert({
            projectId: event.payload.projectId,
            kind: event.payload.kind,
            title: event.payload.title,
            workspaceRoot: event.payload.workspaceRoot,
            defaultModelSelection: event.payload.defaultModelSelection,
            scripts: event.payload.scripts,
            createdAt: event.payload.createdAt,
            updatedAt: event.payload.updatedAt,
            deletedAt: null,
          });
          return;

        case "project.meta-updated": {
          const existingRow = yield* projectionProjectRepository.getById({
            projectId: event.payload.projectId,
          });
          if (Option.isNone(existingRow)) {
            return;
          }
          yield* projectionProjectRepository.upsert({
            ...existingRow.value,
            ...(event.payload.title !== undefined ? { title: event.payload.title } : {}),
            ...(event.payload.workspaceRoot !== undefined
              ? { workspaceRoot: event.payload.workspaceRoot }
              : {}),
            ...(event.payload.defaultModelSelection !== undefined
              ? { defaultModelSelection: event.payload.defaultModelSelection }
              : {}),
            ...(event.payload.scripts !== undefined ? { scripts: event.payload.scripts } : {}),
            ...(event.payload.phoneAlertsMuted !== undefined
              ? { phoneAlertsMuted: event.payload.phoneAlertsMuted }
              : {}),
            ...(event.payload.worktreeVariables !== undefined
              ? { worktreeVariables: event.payload.worktreeVariables }
              : {}),
            ...(event.payload.leadThreadId !== undefined
              ? { leadThreadId: event.payload.leadThreadId }
              : {}),
            updatedAt: event.payload.updatedAt,
          });
          return;
        }

        case "project.deleted": {
          const existingRow = yield* projectionProjectRepository.getById({
            projectId: event.payload.projectId,
          });
          if (Option.isNone(existingRow)) {
            return;
          }
          yield* projectionProjectRepository.upsert({
            ...existingRow.value,
            deletedAt: event.payload.deletedAt,
            updatedAt: event.payload.deletedAt,
          });
          return;
        }

        default:
          return;
      }
    });

    /** Counts a thread's open questions from every question and answer in it. */
    const countQuestions = Effect.fn("countQuestions")(function* (threadId: ThreadId) {
      const promptActivities = yield* projectionThreadActivityRepository.listPromptsByThreadId({
        threadId,
      });
      // Provider timestamps can arrive out of order; count in transcript order.
      return countPendingUserInputs(
        [...promptActivities].toSorted(
          (left, right) =>
            compareTranscriptOrder(left, right) || left.activityId.localeCompare(right.activityId),
        ),
      );
    });

    const refreshThreadShellSummary = Effect.fn("refreshThreadShellSummary")(function* (
      threadId: ThreadId,
      options?: { readonly questionsChanged?: boolean },
    ) {
      const existingRow = yield* projectionThreadRepository.getById({
        threadId,
      });
      if (Option.isNone(existingRow)) {
        return;
      }

      // This runs inside the projection transaction on every sent message and
      // session change, so it reads only the rows the summary depends on,
      // never the thread's whole history.
      const [latestUserMessageAt, proposedPlans, pendingApprovals] = yield* Effect.all([
        projectionThreadMessageRepository.getLatestUserWrittenAt({ threadId }),
        projectionThreadProposedPlanRepository.listByThreadId({ threadId }),
        projectionPendingApprovalRepository.listByThreadId({ threadId }),
      ]);

      const pendingApprovalCount = pendingApprovals.filter(
        (approval) => approval.status === "pending",
      ).length;
      // A long chat holds hundreds of answered questions, spread over the whole
      // file. The row says how many are open, so they are read only when that
      // may change, or while one is: a wrong count can't leave the chat waiting.
      const recount =
        options?.questionsChanged === true || existingRow.value.pendingUserInputCount > 0;
      const userInputCounts = recount ? yield* countQuestions(threadId) : {};
      const actionablePlan = hasActionableProposedPlan({
        latestTurnId: existingRow.value.latestTurnId,
        proposedPlans,
        idOf: (plan) => plan.planId,
      });

      yield* projectionThreadRepository.upsert({
        ...existingRow.value,
        latestUserMessageAt,
        pendingApprovalCount,
        ...userInputCounts,
        hasActionableProposedPlan: actionablePlan ? 1 : 0,
      });
    });

    const applyThreadsProjection: ProjectorDefinition["apply"] = Effect.fn(
      "applyThreadsProjection",
    )(function* (event, attachmentSideEffects) {
      switch (event.type) {
        case "thread.created":
          yield* projectionThreadRepository.upsert({
            threadId: event.payload.threadId,
            projectId: event.payload.projectId,
            title: event.payload.title,
            modelSelection: event.payload.modelSelection,
            runtimeMode: event.payload.runtimeMode,
            interactionMode: event.payload.interactionMode,
            branch: event.payload.branch,
            worktreePath: event.payload.worktreePath,
            parentThreadId: event.payload.parentThreadId ?? null,
            parentTurnId: event.payload.parentTurnId ?? null,
            attachedToParent: event.payload.attachedToParent === true ? 1 : 0,
            stopsWithParent: event.payload.stopsWithParent === true ? 1 : null,
            ...(event.payload.reportsTo !== undefined
              ? {
                  childRequests: {
                    ...EMPTY_CHILD_REQUEST_STATE,
                    reportsTo: event.payload.reportsTo,
                  },
                }
              : {}),
            remoteOrigin: event.payload.remoteOrigin ?? null,
            scheduledRun: event.payload.scheduledRun ?? null,
            worktreeOrigin: event.payload.worktreeOrigin ?? null,
            outsideOrigin: event.payload.outsideOrigin ?? null,
            move: null,
            pendingMove: null,
            lastMoveOutcome: null,
            movedFrom: event.payload.movedFrom ?? null,
            historySeedOwed: event.payload.historySeedOwed === true ? 1 : 0,
            nativeSession: event.payload.nativeSession ?? null,
            ...(event.payload.outsideWork !== undefined
              ? { outsideWork: event.payload.outsideWork }
              : {}),
            effectiveCwd: null,
            effectiveCwdSource: null,
            goal: null,
            voiceActive: 0,
            diffStatBaselineTurnCount: 0,
            latestTurnId: null,
            createdAt: event.payload.createdAt,
            updatedAt: event.payload.updatedAt,
            archivedAt: null,
            pinnedAt: null,
            pullRequestAutoFix: 0,
            pullRequestAutoMerge: null,
            linkedPullRequests: [],
            queuedFollowUps: [],
            participants: [],
            doneOverride: null,
            doneOverrideAt: null,
            lastSeenAt: null,
            latestUserMessageAt: null,
            pendingApprovalCount: 0,
            pendingUserInputCount: 0,
            blockingUserInputCount: 0,
            hasActionableProposedPlan: 0,
            deletedAt: null,
          });
          return;

        case "thread.archived": {
          const existingRow = yield* projectionThreadRepository.getById({
            threadId: event.payload.threadId,
          });
          if (Option.isNone(existingRow)) {
            return;
          }
          yield* projectionThreadRepository.upsert({
            ...existingRow.value,
            archivedAt: event.payload.archivedAt,
            archivedWithParentAt:
              event.payload.withParent === true ? event.payload.archivedAt : null,
            updatedAt: event.payload.updatedAt,
          });
          return;
        }

        case "thread.unarchived": {
          const existingRow = yield* projectionThreadRepository.getById({
            threadId: event.payload.threadId,
          });
          if (Option.isNone(existingRow)) {
            return;
          }
          yield* projectionThreadRepository.upsert({
            ...existingRow.value,
            archivedAt: null,
            archivedWithParentAt: null,
            updatedAt: event.payload.updatedAt,
          });
          return;
        }

        // Moving a thread to a linked computer: the row keeps its queued
        // move, its move and its last outcome, by the same rule as the
        // in-memory projector (@threadlines/shared/threadMoveProjection).
        case "thread.move-queued":
        case "thread.move-mode-set":
        case "thread.move-quiescing":
        case "thread.move-queue-status-set":
        case "thread.move-queue-ended":
        case "thread.move-started":
        case "thread.move-progressed":
        case "thread.move-cancel-requested":
        case "thread.move-aborted":
        case "thread.moved-away": {
          const existingRow = yield* projectionThreadRepository.getById({
            threadId: event.payload.threadId,
          });
          if (Option.isNone(existingRow)) return;
          const state = {
            move: existingRow.value.move ?? null,
            pendingMove: existingRow.value.pendingMove ?? null,
            lastMoveOutcome: existingRow.value.lastMoveOutcome ?? null,
          };
          const next = nextThreadMoveState(state, event);
          if (next === state) return;
          yield* projectionThreadRepository.upsert({ ...existingRow.value, ...next });
          return;
        }

        case "thread.move-restore-set": {
          const existingRow = yield* projectionThreadRepository.getById({
            threadId: event.payload.threadId,
          });
          if (Option.isNone(existingRow)) return;
          yield* projectionThreadRepository.upsert({
            ...existingRow.value,
            moveRestoreOwed: event.payload.moveRestoreOwed,
          });
          return;
        }

        case "thread.history-seed-delivered": {
          const existingRow = yield* projectionThreadRepository.getById({
            threadId: event.payload.threadId,
          });
          if (Option.isNone(existingRow)) return;
          // A room agent's carried session proved itself: only its own record changes.
          if (event.payload.participantId !== undefined) {
            if (event.payload.nativeSession === undefined) return;
            yield* projectionThreadRepository.upsert({
              ...existingRow.value,
              participants: applyRoomAgentUpdate(
                { participants: existingRow.value.participants ?? [] },
                {
                  participantId: event.payload.participantId,
                  nativeSession: event.payload.nativeSession,
                },
              ).participants,
            });
            return;
          }
          yield* projectionThreadRepository.upsert({
            ...existingRow.value,
            historySeedOwed: 0,
            historySeedMessageId: event.payload.messageId ?? null,
            ...(event.payload.nativeSession !== undefined
              ? { nativeSession: event.payload.nativeSession }
              : {}),
          });
          return;
        }

        case "thread.pinned": {
          const existingRow = yield* projectionThreadRepository.getById({
            threadId: event.payload.threadId,
          });
          if (Option.isNone(existingRow)) {
            return;
          }
          yield* projectionThreadRepository.upsert({
            ...existingRow.value,
            pinnedAt: event.payload.pinnedAt,
            updatedAt: event.payload.updatedAt,
          });
          return;
        }

        case "thread.unpinned": {
          const existingRow = yield* projectionThreadRepository.getById({
            threadId: event.payload.threadId,
          });
          if (Option.isNone(existingRow)) {
            return;
          }
          yield* projectionThreadRepository.upsert({
            ...existingRow.value,
            pinnedAt: null,
            updatedAt: event.payload.updatedAt,
          });
          return;
        }

        case "thread.pull-request-automation-changed": {
          const existingRow = yield* projectionThreadRepository.getById({
            threadId: event.payload.threadId,
          });
          if (Option.isNone(existingRow)) {
            return;
          }
          const { autoFix, autoMerge, pullRequestNumber } = event.payload;
          // A numbered change is the switches of one pull request held by number.
          if (pullRequestNumber !== undefined) {
            yield* projectionThreadRepository.upsert({
              ...existingRow.value,
              linkedPullRequests: applyLinkedPullRequestSwitches(
                existingRow.value.linkedPullRequests,
                { pullRequestNumber, autoFix, autoMerge },
              ),
              ...(event.payload.clearsMovedSwitches === true
                ? {
                    movedFrom: movedFromAfter(existingRow.value.movedFrom, {
                      clearsSwitches: true,
                    }),
                  }
                : {}),
              updatedAt: event.payload.updatedAt,
            });
            return;
          }
          yield* projectionThreadRepository.upsert({
            ...existingRow.value,
            ...(autoFix === undefined ? {} : { pullRequestAutoFix: autoFix ? 1 : 0 }),
            ...(autoMerge === undefined ? {} : { pullRequestAutoMerge: autoMerge }),
            ...(event.payload.clearsMovedSwitches === true
              ? {
                  movedFrom: movedFromAfter(existingRow.value.movedFrom, { clearsSwitches: true }),
                }
              : {}),
            updatedAt: event.payload.updatedAt,
          });
          return;
        }

        case "thread.participant-added": {
          const existingRow = yield* projectionThreadRepository.getById({
            threadId: event.payload.threadId,
          });
          if (Option.isNone(existingRow)) {
            return;
          }
          const participants = existingRow.value.participants ?? [];
          if (participants.some((entry) => entry.id === event.payload.participant.id)) {
            return;
          }
          yield* projectionThreadRepository.upsert({
            ...existingRow.value,
            participants: [...participants, event.payload.participant],
            updatedAt: event.payload.updatedAt,
          });
          return;
        }

        case "thread.participant-updated": {
          const existingRow = yield* projectionThreadRepository.getById({
            threadId: event.payload.threadId,
          });
          if (Option.isNone(existingRow)) {
            return;
          }
          const { participants, agentRole, mainParticipantId } = applyRoomAgentUpdate(
            {
              participants: existingRow.value.participants ?? [],
              agentRole: existingRow.value.agentRole ?? undefined,
              mainParticipantId: existingRow.value.mainParticipantId ?? undefined,
            },
            event.payload,
          );
          yield* projectionThreadRepository.upsert({
            ...existingRow.value,
            participants,
            agentRole: agentRole ?? null,
            mainParticipantId: mainParticipantId ?? null,
            updatedAt: event.payload.updatedAt,
          });
          return;
        }

        case "thread.side-turn-started":
        case "thread.side-turn-running":
        case "thread.side-turn-interrupt-requested":
        case "thread.side-turn-settled": {
          const existingRow = yield* projectionThreadRepository.getById({
            threadId: event.payload.threadId,
          });
          if (Option.isNone(existingRow)) {
            return;
          }
          // The same steps as the in-memory projector (projector.ts): started
          // appends, running and interrupt update by id, settled removes by
          // id. An event about an answer that is not live changes nothing.
          const current = existingRow.value.sideTurns ?? [];
          const nextSideTurns =
            event.type === "thread.side-turn-started"
              ? current.some((entry) => entry.sideTurnId === event.payload.sideTurn.sideTurnId)
                ? current
                : [
                    ...current,
                    { ...event.payload.sideTurn, modelSelection: event.payload.modelSelection },
                  ]
              : !current.some((entry) => entry.sideTurnId === event.payload.sideTurnId)
                ? current
                : event.type === "thread.side-turn-settled"
                  ? current.filter((entry) => entry.sideTurnId !== event.payload.sideTurnId)
                  : current.map((entry) =>
                      entry.sideTurnId !== event.payload.sideTurnId
                        ? entry
                        : {
                            ...entry,
                            status:
                              event.type === "thread.side-turn-interrupt-requested" ||
                              entry.status === "cancelling"
                                ? ("cancelling" as const)
                                : ("running" as const),
                          },
                    );
          if (nextSideTurns === current) {
            return;
          }
          yield* projectionThreadRepository.upsert({
            ...existingRow.value,
            sideTurns: nextSideTurns,
            updatedAt: event.occurredAt,
          });
          return;
        }

        case "thread.agent-request-submitted":
        case "thread.agent-request-updated":
        case "thread.agent-request-settled":
        case "thread.agent-requests-held":
        case "thread.agent-requests-reset": {
          const existingRow = yield* projectionThreadRepository.getById({
            threadId: event.payload.threadId,
          });
          if (Option.isNone(existingRow)) {
            return;
          }
          const state = existingRow.value.agentRequests ?? EMPTY_AGENT_REQUEST_STATE;
          const agentRequests =
            event.type === "thread.agent-request-submitted"
              ? agentRequestStateOn.submitted(state, event.payload.request)
              : event.type === "thread.agent-request-updated"
                ? agentRequestStateOn.updated(state, event.payload)
                : event.type === "thread.agent-request-settled"
                  ? agentRequestStateOn.settled(
                      state,
                      event.payload.requestId,
                      event.payload.outcome,
                    )
                  : event.type === "thread.agent-requests-held"
                    ? agentRequestStateOn.held(state, event.payload.chainEpoch, {
                        keepHold: event.payload.keepHold === true,
                      })
                    : agentRequestStateOn.reset(state);
          yield* projectionThreadRepository.upsert({ ...existingRow.value, agentRequests });
          return;
        }

        case "thread.child-request-submitted":
        case "thread.child-request-updated":
        case "thread.child-request-settled":
        case "thread.child-notes-delivered":
        case "thread.child-deliveries-cancelled":
        case "thread.child-requests-reset":
        case "thread.child-report-dropped":
        case "thread.lead-pass-recorded":
        case "thread.remote-child-updated":
        case "thread.remote-cancel-queued":
        case "thread.remote-cancels-delivered": {
          const existingRow = yield* projectionThreadRepository.getById({
            threadId: event.payload.threadId,
          });
          if (Option.isNone(existingRow)) {
            return;
          }
          const state = existingRow.value.childRequests ?? EMPTY_CHILD_REQUEST_STATE;
          if (event.type === "thread.lead-pass-recorded" && event.payload.peerFeedback) {
            const peerMessages = applyPeerMessageEvent(existingRow.value.peerMessages, event);
            yield* projectionThreadRepository.upsert({ ...existingRow.value, peerMessages });
            return;
          }
          const childRequests =
            event.type === "thread.child-request-submitted"
              ? childRequestStateOn.submitted(state, event.payload.request)
              : event.type === "thread.child-request-updated"
                ? childRequestStateOn.updated(state, event.payload)
                : event.type === "thread.child-request-settled"
                  ? childRequestStateOn.settled(state, event.payload.requestId, event.payload.note)
                  : event.type === "thread.child-notes-delivered"
                    ? childRequestStateOn.notesDelivered(state, event.payload.requestIds)
                    : event.type === "thread.child-deliveries-cancelled"
                      ? childRequestStateOn.deliveriesCancelled(state, event.payload.deliveryEpoch)
                      : event.type === "thread.remote-child-updated"
                        ? childRequestStateOn.remoteChildUpdated(
                            state,
                            event.payload.child,
                            event.payload.removed,
                          )
                        : event.type === "thread.remote-cancel-queued"
                          ? childRequestStateOn.remoteCancelQueued(state, event.payload.cancel)
                          : event.type === "thread.remote-cancels-delivered"
                            ? childRequestStateOn.remoteCancelsDelivered(
                                state,
                                event.payload.requestIds,
                              )
                            : event.type === "thread.lead-pass-recorded"
                              ? childRequestStateOn.leadPass(state, event.payload)
                              : event.type === "thread.child-report-dropped"
                                ? childRequestStateOn.owedRemoved(state, event.payload.owed)
                                : childRequestStateOn.reset(state, event.payload);
          if (childRequests !== state) {
            yield* projectionThreadRepository.upsert({ ...existingRow.value, childRequests });
          }
          return;
        }

        case "thread.settings-change-requested":
        case "thread.settings-change-claimed":
        case "thread.settings-change-settled":
        case "thread.settings-change-device-reported":
        case "thread.settings-change-notes-delivered": {
          const existingRow = yield* projectionThreadRepository.getById({
            threadId: event.payload.threadId,
          });
          if (Option.isNone(existingRow)) {
            return;
          }
          const requests = existingRow.value.settingsRequests ?? [];
          const settingsRequests = applySettingsChangeEvent(requests, event);
          if (settingsRequests !== requests) {
            yield* projectionThreadRepository.upsert({ ...existingRow.value, settingsRequests });
          }
          return;
        }

        case "thread.peer-message-proposed":
        case "thread.peer-message-resolved":
        case "thread.peer-message-notes-delivered":
        case "thread.peer-message-received": {
          const row = yield* projectionThreadRepository.getById({
            threadId: event.payload.threadId,
          });
          if (Option.isSome(row)) {
            const peerMessages = applyPeerMessageEvent(row.value.peerMessages, event);
            if (peerMessages !== row.value.peerMessages) {
              yield* projectionThreadRepository.upsert({ ...row.value, peerMessages });
            }
          }
          return;
        }

        case "thread.verification-requested":
        case "thread.verification-started":
        case "thread.verification-finished":
        case "thread.verification-skipped":
        case "thread.verification-cancelled":
        case "thread.verification-retry-failed":
        case "thread.verification-pause-set": {
          const row = yield* projectionThreadRepository.getById({
            threadId: event.payload.threadId,
          });
          if (Option.isSome(row)) {
            const verification = applyVerificationEvent(row.value.verification, event);
            if (verification !== row.value.verification) {
              yield* projectionThreadRepository.upsert({
                ...row.value,
                verification,
                scheduledAttention:
                  attentionAfterVerification(row.value.scheduledAttention, verification) ?? null,
              });
            }
          }
          return;
        }

        case "thread.secret-request-created":
        case "thread.secret-request-claimed":
        case "thread.secret-request-settled":
        case "thread.secret-request-removed":
        case "thread.secret-request-notes-delivered": {
          const existingRow = yield* projectionThreadRepository.getById({
            threadId: event.payload.threadId,
          });
          if (Option.isNone(existingRow)) {
            return;
          }
          const requests = existingRow.value.secretRequests ?? [];
          const secretRequests = applySecretRequestEvent(requests, event);
          if (secretRequests !== requests) {
            yield* projectionThreadRepository.upsert({ ...existingRow.value, secretRequests });
          }
          return;
        }

        // Neither moves `updatedAt`: where the user put it is not work on it.
        case "thread.placed":
        case "thread.child-order-set": {
          const existingRow = yield* projectionThreadRepository.getById({
            threadId: event.payload.threadId,
          });
          if (Option.isNone(existingRow)) {
            return;
          }
          yield* projectionThreadRepository.upsert({
            ...existingRow.value,
            ...(event.type === "thread.placed"
              ? { placedUnderThreadId: event.payload.underThreadId }
              : { childOrder: event.payload.childOrder }),
          });
          return;
        }

        // Neither moves `updatedAt`: not work on the child.
        case "thread.handed-back":
        case "thread.parent-attachment-set": {
          const existingRow = yield* projectionThreadRepository.getById({
            threadId: event.payload.threadId,
          });
          if (Option.isNone(existingRow)) {
            return;
          }
          yield* projectionThreadRepository.upsert(
            event.type === "thread.handed-back"
              ? {
                  ...existingRow.value,
                  handedBackAt: event.payload.handedBackAt,
                  handedBackTurnId: event.payload.turnId,
                  // See the in-memory projector: the report it owed went up.
                  ...(event.payload.owedReport !== undefined
                    ? {
                        childRequests: childRequestStateOn.owedRemoved(
                          existingRow.value.childRequests ?? EMPTY_CHILD_REQUEST_STATE,
                          event.payload.owedReport,
                        ),
                      }
                    : {}),
                }
              : {
                  ...existingRow.value,
                  // See the in-memory projector: a moved epoch ends what it owed.
                  ...(existingRow.value.parentAttachmentEpoch !== event.payload.attachmentEpoch &&
                  existingRow.value.childRequests != null
                    ? {
                        childRequests: childRequestStateOn.owedCleared(
                          existingRow.value.childRequests,
                        ),
                      }
                    : {}),
                  attachedToParent: event.payload.attached ? 1 : 0,
                  ...(event.payload.attached ? { stopsWithParent: null } : {}),
                  parentAttachmentEpoch: event.payload.attachmentEpoch,
                  // See the in-memory projector: taken back over its link.
                  ...(event.payload.adoptedBy !== undefined
                    ? {
                        parentThreadId: event.payload.adoptedBy.parentThreadId,
                        parentTurnId: null,
                        remoteOrigin: null,
                        adoptedFromLink: event.payload.adoptedBy.fromLink,
                      }
                    : {}),
                },
          );
          return;
        }

        case "thread.room-context-recorded": {
          const existingRow = yield* projectionThreadRepository.getById({
            threadId: event.payload.threadId,
          });
          if (Option.isNone(existingRow)) {
            return;
          }
          yield* projectionThreadRepository.upsert({
            ...existingRow.value,
            roomContext: {
              ...existingRow.value.roomContext,
              [event.payload.agentKey]: event.payload.cursor,
            },
          });
          return;
        }

        case "thread.sent-model-recorded": {
          const existingRow = yield* projectionThreadRepository.getById({
            threadId: event.payload.threadId,
          });
          if (Option.isNone(existingRow)) {
            return;
          }
          yield* projectionThreadRepository.upsert({
            ...existingRow.value,
            sentModels: {
              ...existingRow.value.sentModels,
              [event.payload.agentKey]: event.payload.modelSelection,
            },
          });
          return;
        }

        case "thread.participant-removed": {
          const existingRow = yield* projectionThreadRepository.getById({
            threadId: event.payload.threadId,
          });
          if (Option.isNone(existingRow)) {
            return;
          }
          yield* projectionThreadRepository.upsert({
            ...existingRow.value,
            participants: (existingRow.value.participants ?? []).map((entry) =>
              entry.id === event.payload.participantId && entry.leftAt === null
                ? { ...entry, leftAt: event.payload.updatedAt }
                : entry,
            ),
            ...(existingRow.value.mainParticipantId === event.payload.participantId
              ? { mainParticipantId: null }
              : {}),
            updatedAt: event.payload.updatedAt,
          });
          return;
        }

        // A room agent's model follows the composer, like the thread's own
        // agent's, but it is kept on the participant.
        // Every turn request also records the model the turn is sent with.
        case "thread.turn-start-requested": {
          const participantId = event.payload.participantId ?? null;
          const modelSelection = event.payload.modelSelection;
          const existingRow = yield* projectionThreadRepository.getById({
            threadId: event.payload.threadId,
          });
          if (Option.isNone(existingRow)) {
            return;
          }
          const existingParticipants = existingRow.value.participants ?? [];
          const participants =
            participantId === null || modelSelection === undefined
              ? existingParticipants
              : existingParticipants.map((entry) =>
                  entry.id === participantId ? { ...entry, modelSelection } : entry,
                );
          yield* projectionThreadRepository.upsert({
            ...existingRow.value,
            participants,
            // See the in-memory projector: the user here took it over.
            ...(event.payload.liftsMoveFence === true
              ? {
                  movedFrom: movedFromAfter(existingRow.value.movedFrom, { liftsFence: true }),
                  adoptedFromLink: adoptedFromLinkAfterLift(existingRow.value.adoptedFromLink),
                }
              : {}),
            sentModels: recordTurnModel(
              { ...existingRow.value, participants },
              participantId,
              modelSelection,
            ),
            // See the in-memory projector: outside text marks this agent.
            ...(event.payload.fromOutside !== undefined
              ? {
                  outsideWork: markOutsideWork(
                    existingRow.value.outsideWork ?? undefined,
                    participantId,
                    event.payload.fromOutside,
                    event.payload.createdAt,
                  ),
                }
              : {}),
            // See the in-memory projector: a turn that owes its parent a report.
            ...(event.payload.owesReport !== undefined
              ? {
                  childRequests: childRequestStateOn.owedAdded(
                    existingRow.value.childRequests ?? EMPTY_CHILD_REQUEST_STATE,
                    {
                      messageId: event.payload.messageId,
                      ...event.payload.owesReport,
                      createdAt: event.payload.createdAt,
                    },
                  ),
                }
              : {}),
          });
          return;
        }

        case "thread.outside-work-cleared": {
          const existingRow = yield* projectionThreadRepository.getById({
            threadId: event.payload.threadId,
          });
          if (Option.isNone(existingRow)) {
            return;
          }
          yield* projectionThreadRepository.upsert({
            ...existingRow.value,
            outsideWork: clearOutsideWork(
              existingRow.value.outsideWork ?? undefined,
              event.payload.participantId,
            ),
          });
          return;
        }

        // Found in the conversation rather than done to the thread, so it
        // leaves `updatedAt` where the agent's message put it. One taken on
        // with a switch comes with the switch's own event, which stamps it.
        case "thread.pull-request-linked": {
          const existingRow = yield* projectionThreadRepository.getById({
            threadId: event.payload.threadId,
          });
          if (Option.isNone(existingRow)) {
            return;
          }
          const linkedPullRequests = applyPullRequestLinked(
            existingRow.value.linkedPullRequests,
            event.payload,
          );
          if (linkedPullRequests === null) {
            return;
          }
          yield* projectionThreadRepository.upsert({ ...existingRow.value, linkedPullRequests });
          return;
        }

        // Closing a row is not work on the thread, so `updatedAt` stays.
        case "thread.pull-request-dismissed": {
          const existingRow = yield* projectionThreadRepository.getById({
            threadId: event.payload.threadId,
          });
          if (Option.isNone(existingRow)) {
            return;
          }
          const dismissedPullRequests = applyPullRequestDismissed(
            existingRow.value.dismissedPullRequests,
            event.payload,
          );
          if (dismissedPullRequests === null) {
            return;
          }
          yield* projectionThreadRepository.upsert({
            ...existingRow.value,
            dismissedPullRequests,
          });
          return;
        }

        // Inbox filing and read state deliberately leave `updatedAt` alone --
        // the client weighs both stamps against the thread's real activity.
        case "thread.done-override-set": {
          const existingRow = yield* projectionThreadRepository.getById({
            threadId: event.payload.threadId,
          });
          if (Option.isNone(existingRow)) {
            return;
          }
          yield* projectionThreadRepository.upsert({
            ...existingRow.value,
            doneOverride: event.payload.state,
            doneOverrideAt: event.payload.at,
          });
          return;
        }

        case "thread.seen-set": {
          const existingRow = yield* projectionThreadRepository.getById({
            threadId: event.payload.threadId,
          });
          if (Option.isNone(existingRow)) {
            return;
          }
          yield* projectionThreadRepository.upsert({
            ...existingRow.value,
            lastSeenAt: event.payload.at,
          });
          return;
        }

        case "thread.meta-updated": {
          const existingRow = yield* projectionThreadRepository.getById({
            threadId: event.payload.threadId,
          });
          if (Option.isNone(existingRow)) {
            return;
          }
          yield* projectionThreadRepository.upsert({
            ...existingRow.value,
            ...(event.payload.title !== undefined ? { title: event.payload.title } : {}),
            ...(event.payload.modelSelection !== undefined
              ? { modelSelection: event.payload.modelSelection }
              : {}),
            ...(event.payload.branch !== undefined ? { branch: event.payload.branch } : {}),
            ...(event.payload.worktreePath !== undefined
              ? { worktreePath: event.payload.worktreePath }
              : {}),
            ...(event.payload.worktreeOrigin !== undefined
              ? { worktreeOrigin: event.payload.worktreeOrigin }
              : {}),
            ...(event.payload.nativeSession !== undefined
              ? { nativeSession: event.payload.nativeSession }
              : {}),
            updatedAt: event.payload.updatedAt,
          });
          return;
        }

        case "thread.runtime-mode-set": {
          const existingRow = yield* projectionThreadRepository.getById({
            threadId: event.payload.threadId,
          });
          if (Option.isNone(existingRow)) {
            return;
          }
          yield* projectionThreadRepository.upsert({
            ...existingRow.value,
            runtimeMode: event.payload.runtimeMode,
            updatedAt: event.payload.updatedAt,
          });
          return;
        }

        case "thread.interaction-mode-set": {
          const existingRow = yield* projectionThreadRepository.getById({
            threadId: event.payload.threadId,
          });
          if (Option.isNone(existingRow)) {
            return;
          }
          yield* projectionThreadRepository.upsert({
            ...existingRow.value,
            interactionMode: event.payload.interactionMode,
            updatedAt: event.payload.updatedAt,
          });
          return;
        }

        case "thread.effective-cwd-set": {
          const existingRow = yield* projectionThreadRepository.getById({
            threadId: event.payload.threadId,
          });
          if (Option.isNone(existingRow)) {
            return;
          }
          yield* projectionThreadRepository.upsert({
            ...existingRow.value,
            ...effectiveCwdOf(event.payload),
            updatedAt: event.payload.updatedAt,
          });
          return;
        }

        case "thread.check-backs-set": {
          const existingRow = yield* projectionThreadRepository.getById({
            threadId: event.payload.threadId,
          });
          if (Option.isNone(existingRow)) {
            return;
          }
          yield* projectionThreadRepository.upsert({
            ...existingRow.value,
            checkBacks: replaceAgentCheckBacks(existingRow.value.checkBacks ?? [], event.payload),
            updatedAt: event.payload.updatedAt,
          });
          return;
        }

        case "thread.goal-state-set": {
          const existingRow = yield* projectionThreadRepository.getById({
            threadId: event.payload.threadId,
          });
          if (Option.isNone(existingRow)) {
            return;
          }
          yield* projectionThreadRepository.upsert({
            ...existingRow.value,
            goal: event.payload.goal,
            updatedAt: event.payload.updatedAt,
          });
          return;
        }

        case "thread.realtime-state-set": {
          const existingRow = yield* projectionThreadRepository.getById({
            threadId: event.payload.threadId,
          });
          if (Option.isNone(existingRow)) {
            return;
          }
          yield* projectionThreadRepository.upsert({
            ...existingRow.value,
            voiceActive: event.payload.active ? 1 : 0,
            updatedAt: event.occurredAt,
          });
          return;
        }

        case "thread.deleted": {
          attachmentSideEffects.deletedThreadIds.add(event.payload.threadId);
          const existingRow = yield* projectionThreadRepository.getById({
            threadId: event.payload.threadId,
          });
          if (Option.isNone(existingRow)) {
            return;
          }
          yield* projectionThreadRepository.upsert({
            ...existingRow.value,
            deletedAt: event.payload.deletedAt,
            updatedAt: event.payload.deletedAt,
          });
          return;
        }

        case "thread.follow-up-queued": {
          const existingRow = yield* projectionThreadRepository.getById({
            threadId: event.payload.threadId,
          });
          if (Option.isNone(existingRow)) {
            return;
          }
          const { followUp } = event.payload;
          const madeOwn = followUp.composer !== undefined || followUp.sentFrom !== undefined;
          yield* projectionThreadRepository.upsert({
            ...existingRow.value,
            queuedFollowUps: withQueuedFollowUp(existingRow.value.queuedFollowUps ?? [], followUp),
            ...(madeOwn ? { stopsWithParent: null } : {}),
            updatedAt: event.occurredAt,
          });
          return;
        }

        case "thread.follow-up-unqueued": {
          const existingRow = yield* projectionThreadRepository.getById({
            threadId: event.payload.threadId,
          });
          if (Option.isNone(existingRow)) {
            return;
          }
          yield* projectionThreadRepository.upsert({
            ...existingRow.value,
            queuedFollowUps: (existingRow.value.queuedFollowUps ?? []).filter(
              (queued) => queued.messageId !== event.payload.messageId,
            ),
          });
          return;
        }

        case "thread.message-sent":
        case "thread.follow-up-submitted":
        case "thread.follow-up-accepted":
        case "thread.proposed-plan-upserted":
        case "thread.approval-response-requested":
        case "thread.user-input-response-requested": {
          // An agent's reply never changes stopsWithParent, outsideWork, or the
          // shell summary counts (user message, plans, prompts, approvals), and
          // arrives many times a second while streaming.
          if (event.type === "thread.message-sent" && event.payload.role === "assistant") {
            yield* projectionThreadRepository.touchUpdatedAt({
              threadId: event.payload.threadId,
              updatedAt: event.occurredAt,
            });
            return;
          }
          const existingRow = yield* projectionThreadRepository.getById({
            threadId: event.payload.threadId,
          });
          if (Option.isNone(existingRow)) {
            return;
          }
          const madeOwn =
            (event.type === "thread.message-sent" &&
              event.payload.role === "user" &&
              (event.payload.composer !== undefined || event.payload.sentFrom !== undefined)) ||
            ((event.type === "thread.follow-up-submitted" ||
              event.type === "thread.follow-up-accepted") &&
              (event.payload.composer !== undefined || event.payload.sentFrom !== undefined));
          yield* projectionThreadRepository.upsert({
            ...existingRow.value,
            ...(madeOwn ? { stopsWithParent: null } : {}),
            ...(event.type === "thread.follow-up-submitted" ||
            event.type === "thread.follow-up-accepted"
              ? { scheduledAttention: null }
              : {}),
            ...(event.type === "thread.message-sent" && event.payload.role === "user"
              ? { scheduledAttention: event.payload.scheduledAttention ?? null }
              : {}),
            updatedAt: event.occurredAt,
            // An outside answer marks the agent that asked (see the projector).
            ...(event.type === "thread.user-input-response-requested" &&
            event.payload.fromOutside !== undefined
              ? {
                  outsideWork: markOutsideWork(
                    existingRow.value.outsideWork ?? undefined,
                    event.payload.participantId ?? null,
                    event.payload.fromOutside,
                    event.payload.createdAt,
                  ),
                }
              : {}),
          });
          yield* refreshThreadShellSummary(event.payload.threadId);
          return;
        }

        case "thread.activity-appended": {
          const touched = yield* projectionThreadRepository.touchUpdatedAt({
            threadId: event.payload.threadId,
            updatedAt: event.occurredAt,
          });
          if (!touched) {
            return;
          }
          if (activityMayAffectThreadShellSummary(event.payload.activity)) {
            yield* refreshThreadShellSummary(event.payload.threadId, {
              questionsChanged: QUESTION_ACTIVITY_KINDS.has(event.payload.activity.kind),
            });
          }
          return;
        }

        case "thread.session-set": {
          const existingRow = yield* projectionThreadRepository.getById({
            threadId: event.payload.threadId,
          });
          if (Option.isNone(existingRow)) {
            return;
          }
          const nextLatestTurnId =
            event.payload.session.status === "running"
              ? event.payload.session.activeTurnId
              : event.payload.session.status === "interrupted"
                ? existingRow.value.latestTurnId
                : (event.payload.session.activeTurnId ?? existingRow.value.latestTurnId);
          yield* projectionThreadRepository.upsert({
            ...existingRow.value,
            latestTurnId: nextLatestTurnId,
            scheduledAttention:
              attentionAfterSession(existingRow.value.scheduledAttention, event.payload) ?? null,
            // See the in-memory projector: a provider-started turn's report,
            // and the turn claiming its message's report.
            ...(event.payload.owedReport !== undefined ||
            event.payload.owedReportBinds !== undefined
              ? {
                  childRequests: ((state) => {
                    const owedReport = event.payload.owedReport;
                    const binds = event.payload.owedReportBinds;
                    const added =
                      owedReport === undefined
                        ? state
                        : childRequestStateOn.owedAdded(state, owedReport);
                    return binds === undefined
                      ? added
                      : childRequestStateOn.owedBound(added, binds.messageId, binds.turnId);
                  })(existingRow.value.childRequests ?? EMPTY_CHILD_REQUEST_STATE),
                }
              : {}),
            updatedAt: event.occurredAt,
          });
          yield* refreshThreadShellSummary(event.payload.threadId);
          return;
        }

        case "thread.turn-diff-completed": {
          const existingRow = yield* projectionThreadRepository.getById({
            threadId: event.payload.threadId,
          });
          if (Option.isNone(existingRow)) {
            return;
          }
          const existingSession = yield* projectionThreadSessionRepository.getByThreadId({
            threadId: event.payload.threadId,
          });
          const completesTurn = legacyTurnDiffEventCompletesTurn({
            explicitCompletesTurn: event.payload.completesTurn,
            activeTurnId: Option.isSome(existingSession)
              ? existingSession.value.activeTurnId
              : null,
            eventTurnId: event.payload.turnId,
          });
          if (!completesTurn) {
            yield* refreshThreadShellSummary(event.payload.threadId);
            return;
          }
          yield* projectionThreadRepository.upsert({
            ...existingRow.value,
            latestTurnId: event.payload.turnId,
            scheduledAttention:
              attentionAfterEnd(existingRow.value.scheduledAttention, event.payload) ?? null,
            updatedAt: event.occurredAt,
          });
          yield* refreshThreadShellSummary(event.payload.threadId);
          return;
        }

        case "thread.turn-completed": {
          // The turns projector settled the row; the shell carries it out. No
          // updatedAt bump: the turn's own messages already dated its work,
          // and a late or repeated end must not move it.
          const existingRow = yield* projectionThreadRepository.getById({
            threadId: event.payload.threadId,
          });
          if (
            Option.isNone(existingRow) ||
            existingRow.value.latestTurnId !== event.payload.turnId
          ) {
            return;
          }
          if (existingRow.value.scheduledAttention) {
            yield* projectionThreadRepository.upsert({
              ...existingRow.value,
              scheduledAttention:
                attentionAfterEnd(existingRow.value.scheduledAttention, event.payload) ?? null,
            });
          }
          yield* refreshThreadShellSummary(event.payload.threadId);
          return;
        }

        case "thread.diffstat-rebased": {
          const existingRow = yield* projectionThreadRepository.getById({
            threadId: event.payload.threadId,
          });
          if (Option.isNone(existingRow)) {
            return;
          }
          // The decider only emits this event when the baseline moves forward,
          // but replay order is the projector's problem alone -- clamp so a
          // re-applied event can never walk the rollup backwards.
          yield* projectionThreadRepository.upsert({
            ...existingRow.value,
            diffStatBaselineTurnCount: Math.max(
              existingRow.value.diffStatBaselineTurnCount ?? 0,
              event.payload.baselineTurnCount,
            ),
            updatedAt: event.payload.occurredAt,
          });
          return;
        }

        case "thread.reverted": {
          const existingRow = yield* projectionThreadRepository.getById({
            threadId: event.payload.threadId,
          });
          if (Option.isNone(existingRow)) {
            return;
          }

          const retainedTurns = yield* projectionTurnRepository.listByThreadId({
            threadId: event.payload.threadId,
          });
          let latestTurnId: ProjectionTurn["turnId"] = null;
          let latestCheckpointTurnCount = -1;
          for (let index = 0; index < retainedTurns.length; index += 1) {
            const turn = retainedTurns[index];
            if (
              !turn ||
              turn.turnId === null ||
              turn.checkpointTurnCount === null ||
              turn.checkpointTurnCount > event.payload.turnCount
            ) {
              continue;
            }
            if (turn.checkpointTurnCount > latestCheckpointTurnCount) {
              latestCheckpointTurnCount = turn.checkpointTurnCount;
              latestTurnId = turn.turnId;
            }
          }

          // The send that gave a moved thread's agent the conversation is
          // undone (its message is gone by now): it is owed again.
          const seedMessageId = existingRow.value.historySeedMessageId ?? null;
          const owesSeed = revertOwesHistorySeed({
            movedHere: (existingRow.value.movedFrom ?? null) !== null,
            historySeedOwed: (existingRow.value.historySeedOwed ?? 0) > 0,
            seedMessageRemoved:
              seedMessageId === null
                ? null
                : Option.isNone(
                    yield* projectionThreadMessageRepository.getByMessageId({
                      messageId: seedMessageId,
                    }),
                  ),
            turnCount: event.payload.turnCount,
          });
          const retainedTurnIds = new Set(
            retainedTurns
              .filter((turn) => revertKeepsTurn(turn, event.payload))
              .map((turn) => turn.turnId),
          );
          const verification = pruneVerificationRunsForRevert(
            existingRow.value.verification,
            retainedTurnIds,
          );
          yield* projectionThreadRepository.upsert({
            ...existingRow.value,
            latestTurnId,
            scheduledAttention:
              latestTurnId && latestTurnId === existingRow.value.scheduledAttention?.turnId
                ? existingRow.value.scheduledAttention
                : null,
            ...(verification !== undefined ? { verification } : {}),
            ...(owesSeed ? { historySeedOwed: 1, historySeedMessageId: null } : {}),
            updatedAt: event.occurredAt,
          });
          // A revert can take away a question or its answer.
          yield* refreshThreadShellSummary(event.payload.threadId, { questionsChanged: true });
          return;
        }

        default:
          return;
      }
    });

    const applyThreadMessagesProjection: ProjectorDefinition["apply"] = Effect.fn(
      "applyThreadMessagesProjection",
    )(function* (event, attachmentSideEffects) {
      switch (event.type) {
        // An agent's message taken back before it was sent stays, marked.
        case "thread.follow-up-unqueued": {
          if (event.payload.reason !== "cancelled") {
            return;
          }
          const message = yield* projectionThreadMessageRepository.getByMessageId({
            messageId: event.payload.messageId,
          });
          if (Option.isSome(message)) {
            const marked = withUnqueuedAgentMessage(
              { ...message.value, id: message.value.messageId },
              event.payload,
            );
            if (
              marked.requestOutcome !== message.value.requestOutcome ||
              marked.notSent !== message.value.notSent
            ) {
              yield* projectionThreadMessageRepository.upsert({
                ...message.value,
                requestOutcome: marked.requestOutcome,
                ...(marked.notSent === true ? { notSent: true as const } : {}),
              });
            }
          }
          return;
        }

        // It can name a turn that holds none of a move to a backup (see RefusedMove).
        case "thread.session-set": {
          const { refusedMove } = event.payload;
          if (refusedMove === undefined) {
            return;
          }
          const message = yield* projectionThreadMessageRepository.getByMessageId({
            messageId: refusedMove.messageId,
          });
          if (Option.isSome(message)) {
            const { messageId: id, agentModels: saved } = message.value;
            const { agentModels } = withRefusedMove({ id, agentModels: saved }, refusedMove);
            if (agentModels !== undefined && agentModels !== saved) {
              yield* projectionThreadMessageRepository.replaceAgentModels({
                messageId: id,
                agentModels,
              });
            }
          }
          return;
        }

        // A lead chat's pass refused right before it reached the agent.
        case "thread.lead-pass-recorded": {
          if (event.payload.kind !== "not-run") {
            return;
          }
          const message = yield* projectionThreadMessageRepository.getByMessageId({
            messageId: event.payload.messageId,
          });
          if (Option.isSome(message) && message.value.notSent !== true) {
            yield* projectionThreadMessageRepository.upsert({ ...message.value, notSent: true });
          }
          return;
        }

        case "thread.message-picture-removed": {
          const { threadId, messageId, attachmentId } = event.payload;
          const messages = yield* projectionThreadMessageRepository.listByThreadId({ threadId });
          const message = messages.find((row) => row.messageId === messageId);
          if (message === undefined || !hasPicture(message, attachmentId)) {
            return;
          }
          yield* projectionThreadMessageRepository.upsert(withoutPicture(message, attachmentId));
          const threadRow = yield* projectionThreadRepository.getById({ threadId });
          const stillNamed = collectThreadAttachmentRelativePaths(threadId, [
            ...messages.filter((row) => row !== message),
            ...(Option.isSome(threadRow) ? (threadRow.value.queuedFollowUps ?? []) : []),
          ]);
          const removed = collectThreadAttachmentRelativePaths(threadId, [
            { attachments: message.attachments!.filter(({ id }) => id === attachmentId) },
          ]);
          for (const relativePath of removed) {
            if (!stillNamed.has(relativePath)) {
              attachmentSideEffects.removedRelativePaths.add(relativePath);
            }
          }
          return;
        }

        // A continue the user's own message overtook never reached the agent.
        case "thread.continue-at-reset-skipped": {
          const message = yield* projectionThreadMessageRepository.getByMessageId({
            messageId: event.payload.messageId,
          });
          if (Option.isSome(message) && message.value.notSent !== true) {
            yield* projectionThreadMessageRepository.upsert({ ...message.value, notSent: true });
          }
          return;
        }

        // The user's answer to an invite stays on its request message.
        case "thread.agent-request-updated": {
          const inviteChoice = event.payload.inviteChoice;
          if (inviteChoice === undefined) {
            return;
          }
          const message = yield* projectionThreadMessageRepository.getByMessageId({
            messageId: inviteChoice.requestMessageId,
          });
          if (Option.isSome(message)) {
            const invite = withInviteChoice(message.value.invite, inviteChoice);
            if (invite !== undefined) {
              yield* projectionThreadMessageRepository.upsert({ ...message.value, invite });
            }
          }
          return;
        }

        // A room request's outcome stays on its message after the request is gone.
        case "thread.agent-request-settled": {
          const message = yield* projectionThreadMessageRepository.getByMessageId({
            messageId: event.payload.requestMessageId,
          });
          if (Option.isSome(message)) {
            yield* projectionThreadMessageRepository.upsert({
              ...message.value,
              requestOutcome: event.payload.outcome,
              ...(event.payload.notSent ? { notSent: true as const } : {}),
              ...(event.payload.error !== undefined ? { requestError: event.payload.error } : {}),
            });
          }
          return;
        }

        case "thread.message-sent": {
          // A streaming reply's words are added to the stored text where it
          // lies, never read back: a long reply would otherwise be copied out
          // and back in full every time a few words arrive.
          const streamedOnly = event.payload.streaming;
          const existingMessage = streamedOnly
            ? Option.none()
            : yield* projectionThreadMessageRepository.getByMessageId({
                messageId: event.payload.messageId,
              });
          const previousMessage = Option.getOrUndefined(existingMessage);
          const nextText = Option.match(existingMessage, {
            onNone: () => event.payload.text,
            onSome: (message) => {
              if (event.payload.text.length === 0) {
                return message.text;
              }
              return event.payload.text;
            },
          });
          const nextAttachments =
            event.payload.attachments !== undefined
              ? yield* materializeAttachmentsForProjection({
                  attachments: event.payload.attachments,
                })
              : previousMessage?.attachments;
          const nextSkills = event.payload.skills ?? previousMessage?.skills;
          const write = streamedOnly
            ? projectionThreadMessageRepository.appendStreamedText
            : projectionThreadMessageRepository.upsert;
          yield* write({
            messageId: event.payload.messageId,
            eventSequence: previousMessage?.eventSequence ?? event.sequence,
            threadId: event.payload.threadId,
            turnId: event.payload.turnId,
            role: event.payload.role,
            text: nextText,
            ...(nextAttachments !== undefined ? { attachments: [...nextAttachments] } : {}),
            ...(nextSkills !== undefined ? { skills: [...nextSkills] } : {}),
            ...(event.payload.participantId !== undefined
              ? { participantId: event.payload.participantId }
              : {}),
            ...(event.payload.sideTurnId !== undefined
              ? { sideTurnId: event.payload.sideTurnId }
              : {}),
            ...(event.payload.fromAgent !== undefined
              ? { fromAgent: event.payload.fromAgent }
              : {}),
            ...(event.payload.requestId !== undefined
              ? { requestId: event.payload.requestId }
              : {}),
            ...(event.payload.requestKind !== undefined
              ? { requestKind: event.payload.requestKind }
              : {}),
            ...(event.payload.reviewInput !== undefined
              ? { reviewInput: event.payload.reviewInput }
              : {}),
            ...(event.payload.invite !== undefined ? { invite: event.payload.invite } : {}),
            ...(event.payload.fromThread !== undefined
              ? { fromThread: event.payload.fromThread }
              : {}),
            ...(event.payload.fromOutside !== undefined
              ? { fromOutside: event.payload.fromOutside }
              : {}),
            ...(event.payload.imported === true ? { imported: true as const } : {}),
            ...(event.payload.agentModels !== undefined
              ? { agentModels: event.payload.agentModels }
              : {}),
            ...(event.payload.composer !== undefined ? { composer: event.payload.composer } : {}),
            ...(event.payload.pastedRanges !== undefined
              ? { pastedRanges: event.payload.pastedRanges }
              : {}),
            ...(event.payload.headline !== undefined ? { headline: event.payload.headline } : {}),
            ...(event.payload.sentFrom !== undefined ? { sentFrom: event.payload.sentFrom } : {}),
            ...(event.payload.trigger !== undefined ? { trigger: event.payload.trigger } : {}),
            ...(event.payload.notSent === true ? { notSent: true as const } : {}),
            ...(event.payload.requestOutcome !== undefined
              ? { requestOutcome: event.payload.requestOutcome }
              : {}),
            ...(event.payload.requestError !== undefined
              ? { requestError: event.payload.requestError }
              : {}),
            ...(event.payload.afterMove === true ? { afterMove: true as const } : {}),
            ...(event.payload.pullRequestWatch === true ? { pullRequestWatch: true as const } : {}),
            ...(event.payload.requestCeiling !== undefined
              ? { requestCeiling: event.payload.requestCeiling }
              : {}),
            ...(event.payload.passBlocked === true ? { passBlocked: true as const } : {}),
            isStreaming: event.payload.streaming,
            createdAt: previousMessage?.createdAt ?? event.payload.createdAt,
            updatedAt: event.payload.updatedAt,
          });
          return;
        }

        case "thread.follow-up-accepted": {
          const existingMessage = yield* projectionThreadMessageRepository.getByMessageId({
            messageId: event.payload.messageId,
          });
          const previousMessage = Option.getOrUndefined(existingMessage);
          const nextAttachments =
            event.payload.attachments !== undefined
              ? yield* materializeAttachmentsForProjection({
                  attachments: event.payload.attachments,
                })
              : previousMessage?.attachments;
          const nextSkills = event.payload.skills ?? previousMessage?.skills;
          yield* projectionThreadMessageRepository.upsert({
            messageId: event.payload.messageId,
            eventSequence: previousMessage?.eventSequence ?? event.sequence,
            threadId: event.payload.threadId,
            turnId: event.payload.turnId,
            role: event.payload.role,
            text: event.payload.text,
            ...(nextAttachments !== undefined ? { attachments: [...nextAttachments] } : {}),
            ...(nextSkills !== undefined ? { skills: [...nextSkills] } : {}),
            ...(event.payload.participantId !== undefined
              ? { participantId: event.payload.participantId }
              : {}),
            ...(event.payload.agentModels !== undefined
              ? { agentModels: event.payload.agentModels }
              : {}),
            ...(event.payload.composer !== undefined ? { composer: event.payload.composer } : {}),
            ...(event.payload.pastedRanges !== undefined
              ? { pastedRanges: event.payload.pastedRanges }
              : {}),
            ...(event.payload.sentFrom !== undefined ? { sentFrom: event.payload.sentFrom } : {}),
            ...(event.payload.fromOutside !== undefined
              ? { fromOutside: event.payload.fromOutside }
              : {}),
            isStreaming: false,
            createdAt: previousMessage?.createdAt ?? event.payload.createdAt,
            updatedAt: event.payload.createdAt,
          });
          return;
        }

        case "thread.page-published": {
          const existingPages = yield* projectionThreadPageRepository.listByThreadId({
            threadId: event.payload.threadId,
          });
          const next = applyAgentPagePublication(existingPages, event.payload.page, {
            sequence: event.sequence,
            occurredAt: event.occurredAt,
          });
          const published = next.find(
            (page) =>
              page.pageId === event.payload.page.pageId &&
              page.turnId === event.payload.page.turnId &&
              page.versionId === event.payload.page.versionId,
          );
          if (published === undefined) {
            return;
          }
          const kept = new Set(next.map((page) => `${page.pageId}\u0000${page.turnId}`));
          if (existingPages.some((page) => !kept.has(`${page.pageId}\u0000${page.turnId}`))) {
            // Past the thread's page cap the oldest go, as in the read model;
            // their files go with the rows (PageFileSweep).
            yield* projectionThreadPageRepository.deleteByThreadId({
              threadId: event.payload.threadId,
            });
            yield* Effect.forEach(
              next,
              (page) =>
                projectionThreadPageRepository.upsert({
                  ...page,
                  threadId: event.payload.threadId,
                } satisfies ProjectionThreadPage),
              { concurrency: 1 },
            ).pipe(Effect.asVoid);
            return;
          }
          yield* projectionThreadPageRepository.upsert({
            ...published,
            threadId: event.payload.threadId,
          } satisfies ProjectionThreadPage);
          return;
        }

        // Suggested commands live with the transcript too (see the revert below).
        case "thread.command-requested": {
          const threadId = event.payload.threadId;
          const existing = yield* projectionThreadCommandRepository.listRequests({ threadId });
          const next = applyCommandRequested(existing, event.payload.request, {
            sequence: event.sequence,
            occurredAt: event.occurredAt,
          });
          const nextIds = new Set(next.map((request) => request.requestId));
          yield* projectionThreadCommandRepository.deleteRequests({
            threadId,
            requestIds: existing
              .filter((request) => !nextIds.has(request.requestId))
              .map((request) => request.requestId),
          });
          const added = next.find(
            (request) => request.requestId === event.payload.request.requestId,
          );
          if (added !== undefined) {
            yield* projectionThreadCommandRepository.upsertRequest({ threadId, request: added });
          }
          return;
        }

        case "thread.command-request-dismissed": {
          const threadId = event.payload.threadId;
          const existing = yield* projectionThreadCommandRepository.listRequests({ threadId });
          const changed = applyCommandRequestDismissed(
            existing,
            event.payload,
            event.occurredAt,
          ).find((request) => request.requestId === event.payload.requestId);
          if (changed !== undefined) {
            yield* projectionThreadCommandRepository.upsertRequest({ threadId, request: changed });
          }
          return;
        }

        case "thread.command-run-started": {
          const threadId = event.payload.threadId;
          const existing = yield* projectionThreadCommandRepository.listRuns({ threadId });
          const next = applyCommandRunStarted(existing, event.payload.run, {
            sequence: event.sequence,
            occurredAt: event.occurredAt,
          });
          const nextIds = new Set(next.map((run) => run.runId));
          yield* projectionThreadCommandRepository.deleteRuns({
            threadId,
            runIds: existing.filter((run) => !nextIds.has(run.runId)).map((run) => run.runId),
          });
          const added = next.find((run) => run.runId === event.payload.run.runId);
          if (added !== undefined) {
            yield* projectionThreadCommandRepository.upsertRun({ threadId, run: added });
          }
          return;
        }

        case "thread.command-run-updated": {
          const threadId = event.payload.threadId;
          const existing = yield* projectionThreadCommandRepository.listRuns({ threadId });
          const changed = applyCommandRunProgress(
            existing,
            event.payload.progress,
            event.occurredAt,
          ).find((run) => run.runId === event.payload.progress.runId);
          if (changed !== undefined) {
            yield* projectionThreadCommandRepository.upsertRun({ threadId, run: changed });
          }
          return;
        }

        case "thread.command-run-output-recorded": {
          yield* projectionThreadCommandRepository.setRunOutput({
            threadId: event.payload.threadId,
            runId: event.payload.runId,
            output: event.payload.output,
          });
          return;
        }

        case "thread.reverted": {
          const existingRows = yield* projectionThreadMessageRepository.listByThreadId({
            threadId: event.payload.threadId,
          });
          if (existingRows.length === 0) {
            return;
          }

          const existingTurns = yield* projectionTurnRepository.listByThreadId({
            threadId: event.payload.threadId,
          });
          const reverted = revertProjectionMessages(existingRows, existingTurns, event.payload);
          const keptRows = reverted.messages;
          if (keptRows.length === existingRows.length) {
            return;
          }

          // Pages go with the messages of the turns that showed them. Pruned
          // here rather than in a projector of their own: which messages stay
          // is only known from the messages before this revert, so the two
          // must move together, replays included.
          const existingPages = yield* projectionThreadPageRepository.listByThreadId({
            threadId: event.payload.threadId,
          });
          const keptPages = retainTurnItemsAfterRevert(existingPages, reverted);
          if (keptPages.length !== existingPages.length) {
            yield* projectionThreadPageRepository.deleteByThreadId({
              threadId: event.payload.threadId,
            });
            yield* Effect.forEach(keptPages, projectionThreadPageRepository.upsert, {
              concurrency: 1,
            }).pipe(Effect.asVoid);
          }
          // Suggested commands and their runs go the same way as pages.
          const existingRequests = yield* projectionThreadCommandRepository.listRequests({
            threadId: event.payload.threadId,
          });
          const keptRequestIds = new Set(
            retainTurnItemsAfterRevert(existingRequests, reverted).map(
              (request) => request.requestId,
            ),
          );
          yield* projectionThreadCommandRepository.deleteRequests({
            threadId: event.payload.threadId,
            requestIds: existingRequests
              .filter((request) => !keptRequestIds.has(request.requestId))
              .map((request) => request.requestId),
          });
          const existingRuns = yield* projectionThreadCommandRepository.listRuns({
            threadId: event.payload.threadId,
          });
          const keptRunIds = new Set(
            retainTurnItemsAfterRevert(existingRuns, reverted).map((run) => run.runId),
          );
          yield* projectionThreadCommandRepository.deleteRuns({
            threadId: event.payload.threadId,
            runIds: existingRuns
              .filter((run) => !keptRunIds.has(run.runId))
              .map((run) => run.runId),
          });

          yield* projectionThreadMessageRepository.deleteByThreadId({
            threadId: event.payload.threadId,
          });
          yield* Effect.forEach(keptRows, projectionThreadMessageRepository.upsert, {
            concurrency: 1,
          }).pipe(Effect.asVoid);
          // Messages still waiting in the queue own attachments too, and
          // their turn has not started yet.
          const threadRow = yield* projectionThreadRepository.getById({
            threadId: event.payload.threadId,
          });
          const queuedFollowUps = Option.isSome(threadRow)
            ? (threadRow.value.queuedFollowUps ?? [])
            : [];
          attachmentSideEffects.prunedThreadRelativePaths.set(
            event.payload.threadId,
            collectThreadAttachmentRelativePaths(event.payload.threadId, [
              ...keptRows,
              ...queuedFollowUps,
            ]),
          );
          return;
        }

        default:
          return;
      }
    });

    const applyThreadProposedPlansProjection: ProjectorDefinition["apply"] = Effect.fn(
      "applyThreadProposedPlansProjection",
    )(function* (event, _attachmentSideEffects) {
      switch (event.type) {
        case "thread.proposed-plan-upserted":
          yield* projectionThreadProposedPlanRepository.upsert({
            planId: event.payload.proposedPlan.id,
            eventSequence: event.sequence,
            threadId: event.payload.threadId,
            turnId: event.payload.proposedPlan.turnId,
            planMarkdown: event.payload.proposedPlan.planMarkdown,
            implementedAt: event.payload.proposedPlan.implementedAt,
            implementationThreadId: event.payload.proposedPlan.implementationThreadId,
            dismissedAt: event.payload.proposedPlan.dismissedAt,
            createdAt: event.payload.proposedPlan.createdAt,
            updatedAt: event.payload.proposedPlan.updatedAt,
          });
          return;

        case "thread.reverted": {
          const existingRows = yield* projectionThreadProposedPlanRepository.listByThreadId({
            threadId: event.payload.threadId,
          });
          if (existingRows.length === 0) {
            return;
          }

          const existingTurns = yield* projectionTurnRepository.listByThreadId({
            threadId: event.payload.threadId,
          });
          const keptRows = retainProjectionProposedPlansAfterRevert(
            existingRows,
            existingTurns,
            event.payload,
          );
          if (keptRows.length === existingRows.length) {
            return;
          }

          yield* projectionThreadProposedPlanRepository.deleteByThreadId({
            threadId: event.payload.threadId,
          });
          yield* Effect.forEach(keptRows, projectionThreadProposedPlanRepository.upsert, {
            concurrency: 1,
          }).pipe(Effect.asVoid);
          return;
        }

        default:
          return;
      }
    });

    const applyThreadActivitiesProjection: ProjectorDefinition["apply"] = Effect.fn(
      "applyThreadActivitiesProjection",
    )(function* (event, _attachmentSideEffects) {
      switch (event.type) {
        case "thread.activity-appended": {
          yield* projectionThreadActivityRepository.upsert({
            activityId: event.payload.activity.id,
            eventSequence: event.sequence,
            threadId: event.payload.threadId,
            turnId: event.payload.activity.turnId,
            ...(event.payload.activity.sideTurnId !== undefined
              ? { sideTurnId: event.payload.activity.sideTurnId }
              : {}),
            ...(event.payload.activity.participantId !== undefined
              ? { participantId: event.payload.activity.participantId }
              : {}),
            tone: event.payload.activity.tone,
            kind: event.payload.activity.kind,
            summary: event.payload.activity.summary,
            payload: event.payload.activity.payload,
            ...(event.payload.activity.sequence !== undefined
              ? { sequence: event.payload.activity.sequence }
              : {}),
            createdAt: event.payload.activity.createdAt,
          });
          if (activityMayAffectSubagents(event.payload.activity)) {
            const existingSubagents = yield* projectionThreadSubagentRepository.listByThreadId({
              threadId: event.payload.threadId,
            });
            const nextSubagents = projectSubagentActivity(existingSubagents, {
              ...event.payload.activity,
              eventSequence: event.sequence,
            });
            if (nextSubagents !== existingSubagents) {
              yield* projectionThreadSubagentRepository.replaceByThreadId(
                event.payload.threadId,
                nextSubagents,
              );
            }
          }
          return;
        }

        // Workflow runs sit beside the subagent roster: never capped, folded
        // here so this projector's one cursor covers both.
        case "thread.workflow-run-recorded": {
          // Only the run the update is for: a thread's history of finished
          // runs never rides along on a live one's progress.
          const existingRun = yield* projectionThreadWorkflowRunRepository.getByTaskId({
            threadId: event.payload.threadId,
            taskId: event.payload.patch.taskId,
          });
          const nextRuns = applyWorkflowRunPatch(
            Option.toArray(existingRun),
            event.payload.patch,
            event.occurredAt,
            event.sequence,
          );
          const run = nextRuns.find((entry) => entry.taskId === event.payload.patch.taskId);
          if (run !== undefined) {
            yield* projectionThreadWorkflowRunRepository.upsert(event.payload.threadId, run);
          }
          return;
        }

        case "thread.reverted": {
          const existingTurns = yield* projectionTurnRepository.listByThreadId({
            threadId: event.payload.threadId,
          });
          const existingRuns = yield* projectionThreadWorkflowRunRepository.listByThreadId({
            threadId: event.payload.threadId,
          });
          if (existingRuns.length > 0) {
            const removedTurnIds = new Set(
              existingTurns.flatMap((turn) =>
                turn.turnId !== null &&
                turn.checkpointTurnCount !== null &&
                turn.checkpointTurnCount > event.payload.turnCount
                  ? [turn.turnId]
                  : [],
              ),
            );
            const keptRuns = retainWorkflowRunsAfterRevert(existingRuns, removedTurnIds);
            if (keptRuns !== existingRuns) {
              yield* projectionThreadWorkflowRunRepository.replaceByThreadId(
                event.payload.threadId,
                keptRuns,
              );
            }
          }
          const existingRows = yield* projectionThreadActivityRepository.listByThreadId({
            threadId: event.payload.threadId,
          });
          if (existingRows.length === 0) {
            return;
          }
          const keptRows = retainProjectionActivitiesAfterRevert(
            existingRows,
            existingTurns,
            event.payload,
          );
          if (keptRows.length === existingRows.length) {
            return;
          }
          yield* projectionThreadActivityRepository.deleteByThreadId({
            threadId: event.payload.threadId,
          });
          yield* Effect.forEach(keptRows, projectionThreadActivityRepository.upsert, {
            concurrency: 1,
          }).pipe(Effect.asVoid);
          const rebuiltSubagents = keptRows.reduce<ReadonlyArray<OrchestrationSubagent>>(
            (subagents, row) =>
              projectSubagentActivity(subagents, {
                id: row.activityId,
                tone: row.tone,
                kind: row.kind,
                summary: row.summary,
                payload: row.payload,
                turnId: row.turnId,
                ...(row.sequence !== undefined ? { sequence: row.sequence } : {}),
                ...(row.eventSequence !== undefined ? { eventSequence: row.eventSequence } : {}),
                createdAt: row.createdAt,
              }),
            [],
          );
          const knownSubagents = yield* projectionThreadSubagentRepository.listByThreadId({
            threadId: event.payload.threadId,
          });
          yield* projectionThreadSubagentRepository.replaceByThreadId(
            event.payload.threadId,
            keepKnownSubagentProviders(rebuiltSubagents, knownSubagents),
          );
          return;
        }

        default:
          return;
      }
    });

    const applyThreadSessionsProjection: ProjectorDefinition["apply"] = Effect.fn(
      "applyThreadSessionsProjection",
    )(function* (event, _attachmentSideEffects) {
      if (event.type === "thread.error-dismissed") {
        yield* projectionThreadSessionRepository.dismissError(event.payload);
        return;
      }
      if (event.type === "thread.continue-at-reset-set") {
        yield* projectionThreadSessionRepository.setContinueAtReset(event.payload);
        return;
      }
      // Stop names the turn it is for: no usage limit brings that turn back.
      if (
        (event.type === "thread.turn-interrupt-requested" ||
          event.type === "thread.session-stop-requested") &&
        event.payload.stopsTurnId !== undefined
      ) {
        yield* projectionThreadSessionRepository.setStopRequested({
          threadId: event.payload.threadId,
          turnId: event.payload.stopsTurnId,
        });
        return;
      }
      if (event.type !== "thread.session-set") {
        return;
      }
      yield* projectionThreadSessionRepository.upsert({
        threadId: event.payload.threadId,
        status: event.payload.session.status,
        providerName: event.payload.session.providerName,
        providerInstanceId: event.payload.session.providerInstanceId ?? null,
        providerSessionId: event.payload.session.providerSessionId ?? null,
        providerThreadId: event.payload.session.providerThreadId ?? null,
        runtimeMode: event.payload.session.runtimeMode,
        checkoutCwd: event.payload.session.checkoutCwd ?? null,
        // Absent keeps the stored slot holder; see OrchestrationSession.
        ...(event.payload.session.participantId !== undefined
          ? { participantId: event.payload.session.participantId }
          : {}),
        activeTurnId: event.payload.session.activeTurnId,
        ...carriedBackgroundTasks(event.payload.session),
        otherAgentsLeftRunningTasks: event.payload.session.otherAgentsLeftRunningTasks ?? [],
        // Absent keeps the stored startup phase; see OrchestrationSession.
        ...(event.payload.session.startup !== undefined
          ? { startup: event.payload.session.startup }
          : {}),
        lastError: event.payload.session.lastError,
        lastErrorAt: event.payload.session.lastErrorAt ?? null,
        lastErrorDismissedAt: event.payload.session.lastErrorDismissedAt ?? null,
        lastErrorUsageLimit: event.payload.session.lastErrorUsageLimit ?? null,
        continueAtReset: event.payload.session.continueAtReset ?? null,
        stopRequestedTurnId: event.payload.session.stopRequestedTurnId ?? null,
        updatedAt: event.payload.session.updatedAt,
      });
    });

    // Avoid repeating `projection_turns` SELECTs on every 100 ms streaming
    // assistant delta once `(threadId, turnId, messageId)` is already linked.
    const LINKED_STREAMING_TURNS_MAX = 1_024;
    const linkedStreamingTurnMessages = new Set<string>();
    const clearLinkedStreamingTurnsForThread = (threadId: string) => {
      const prefix = `${threadId}\0`;
      for (const key of linkedStreamingTurnMessages) {
        if (key.startsWith(prefix)) {
          linkedStreamingTurnMessages.delete(key);
        }
      }
    };

    const applyThreadTurnsProjection: ProjectorDefinition["apply"] = Effect.fn(
      "applyThreadTurnsProjection",
    )(function* (event, _attachmentSideEffects) {
      // A start whose message went back on the queue, or was marked not run,
      // is gone: its row must never bind to a later turn.
      const startTakenBack =
        event.type === "thread.continue-at-reset-skipped"
          ? { threadId: event.payload.threadId, messageId: event.payload.messageId }
          : event.type === "thread.lead-pass-recorded" && event.payload.kind === "not-run"
            ? { threadId: event.payload.threadId, messageId: event.payload.messageId }
            : event.type === "thread.follow-up-queued" && event.payload.followUp.putBack === true
              ? { threadId: event.payload.threadId, messageId: event.payload.followUp.messageId }
              : null;
      if (startTakenBack !== null) {
        const { threadId } = startTakenBack;
        const pending = yield* projectionTurnRepository.getPendingTurnStartByThreadId({ threadId });
        if (Option.isSome(pending) && pending.value.messageId === startTakenBack.messageId) {
          yield* projectionTurnRepository.deletePendingTurnStartByThreadId({ threadId });
        }
        return;
      }
      switch (event.type) {
        case "thread.turn-start-requested": {
          clearLinkedStreamingTurnsForThread(event.payload.threadId);
          yield* projectionTurnRepository.replacePendingTurnStart({
            threadId: event.payload.threadId,
            messageId: event.payload.messageId,
            sourceProposedPlanThreadId: event.payload.sourceProposedPlan?.threadId ?? null,
            sourceProposedPlanId: event.payload.sourceProposedPlan?.planId ?? null,
            requestedAt: event.payload.createdAt,
          });
          return;
        }

        case "thread.session-set": {
          const startedBy = event.payload.turnStartedBy;
          const namedStart = startedBy !== undefined && "messageId" in startedBy ? startedBy : null;
          const bindNamedTurn = (targetTurnId: TurnId, messageId: MessageId) =>
            Effect.gen(function* () {
              const targetTurn = yield* projectionTurnRepository.getByTurnId({
                threadId: event.payload.threadId,
                turnId: targetTurnId,
              });
              const pending = Option.filter(
                yield* projectionTurnRepository.getPendingTurnStartByThreadId({
                  threadId: event.payload.threadId,
                }),
                (entry) => entry.messageId === messageId,
              );
              if (Option.isSome(targetTurn)) {
                if (
                  targetTurn.value.pendingMessageId === null ||
                  targetTurn.value.providerInitiated === true
                ) {
                  yield* projectionTurnRepository.upsertByTurnId({
                    ...targetTurn.value,
                    pendingMessageId: targetTurn.value.pendingMessageId ?? messageId,
                    providerInitiated: false,
                    sourceProposedPlanThreadId:
                      targetTurn.value.sourceProposedPlanThreadId ??
                      (Option.isSome(pending) ? pending.value.sourceProposedPlanThreadId : null),
                    sourceProposedPlanId:
                      targetTurn.value.sourceProposedPlanId ??
                      (Option.isSome(pending) ? pending.value.sourceProposedPlanId : null),
                  });
                }
              } else {
                const status = event.payload.session.status;
                const fallbackState =
                  status === "error"
                    ? "error"
                    : status === "stopped" || status === "interrupted"
                      ? "interrupted"
                      : "completed";
                yield* projectionTurnRepository.upsertByTurnId({
                  turnId: targetTurnId,
                  threadId: event.payload.threadId,
                  pendingMessageId: messageId,
                  sourceProposedPlanThreadId: Option.isSome(pending)
                    ? pending.value.sourceProposedPlanThreadId
                    : null,
                  sourceProposedPlanId: Option.isSome(pending)
                    ? pending.value.sourceProposedPlanId
                    : null,
                  assistantMessageId: null,
                  state: fallbackState,
                  requestedAt: Option.isSome(pending)
                    ? pending.value.requestedAt
                    : event.occurredAt,
                  startedAt: Option.isSome(pending) ? pending.value.requestedAt : event.occurredAt,
                  completedAt: event.occurredAt,
                  checkpointTurnCount: null,
                  checkpointRef: null,
                  checkpointStatus: null,
                  checkpointFiles: [],
                  checkpointThreadDiffStat: null,
                  checkpointCompletedAt: null,
                });
              }
              if (Option.isSome(pending)) {
                yield* projectionTurnRepository.deletePendingTurnStartByThreadId({
                  threadId: event.payload.threadId,
                });
              }
            });

          const turnId = event.payload.session.activeTurnId;
          if (turnId === null || event.payload.session.status !== "running") {
            // A terminal session cannot still own a running turn. Treat an
            // explicit stop the same as an interrupt so stale provider state
            // cannot leave the thread permanently blocked after the runtime
            // is gone. Ready sessions remain untouched because they can be a
            // transient signal while provider events are still being ingested.
            if (
              event.payload.session.status === "interrupted" ||
              event.payload.session.status === "stopped"
            ) {
              const threadRow = yield* projectionThreadRepository.getById({
                threadId: event.payload.threadId,
              });
              const latestTurnId = Option.isSome(threadRow) ? threadRow.value.latestTurnId : null;
              if (latestTurnId !== null) {
                const existingTurn = yield* projectionTurnRepository.getByTurnId({
                  threadId: event.payload.threadId,
                  turnId: latestTurnId,
                });
                if (Option.isSome(existingTurn) && existingTurn.value.state === "running") {
                  yield* projectionTurnRepository.upsertByTurnId({
                    ...existingTurn.value,
                    state: "interrupted",
                    startedAt: existingTurn.value.startedAt ?? event.payload.session.updatedAt,
                    requestedAt: existingTurn.value.requestedAt ?? event.payload.session.updatedAt,
                    completedAt: existingTurn.value.completedAt ?? event.payload.session.updatedAt,
                  });
                }
              }
            }
            if (namedStart !== null && namedStart.turnId !== undefined) {
              yield* bindNamedTurn(namedStart.turnId, namedStart.messageId);
            }
            return;
          }

          // When `turnStartedBy` names a different turn than the currently running
          // one (e.g. a fast turn already ended and a check-back or newer turn is
          // now running), bind only the named turn and leave the active turn alone.
          if (
            namedStart !== null &&
            namedStart.turnId !== undefined &&
            namedStart.turnId !== turnId
          ) {
            yield* bindNamedTurn(namedStart.turnId, namedStart.messageId);
            return;
          }

          const existingTurn = yield* projectionTurnRepository.getByTurnId({
            threadId: event.payload.threadId,
            turnId,
          });
          // The pending message becomes this turn's only when the writer that
          // marked it running named it. A turn the provider started (a
          // check-back, a background agent finishing) leaves the message
          // waiting for its own turn, and an update that names nothing (a
          // task count, a repeat) changes nothing.
          const pendingTurnStart = Option.filter(
            yield* projectionTurnRepository.getPendingTurnStartByThreadId({
              threadId: event.payload.threadId,
            }),
            (pending) =>
              startedBy !== undefined &&
              "messageId" in startedBy &&
              startedBy.messageId === pending.messageId,
          );
          const namedMatchesActiveTurn =
            namedStart !== null &&
            (namedStart.turnId === undefined || namedStart.turnId === turnId);
          const providerStart = startedBy !== undefined && "provider" in startedBy;
          if (Option.isSome(existingTurn)) {
            const nextState =
              existingTurn.value.state === "completed" ||
              existingTurn.value.state === "error" ||
              existingTurn.value.state === "interrupted"
                ? existingTurn.value.state
                : "running";
            yield* projectionTurnRepository.upsertByTurnId({
              ...existingTurn.value,
              state: nextState,
              pendingMessageId:
                existingTurn.value.pendingMessageId ??
                (Option.isSome(pendingTurnStart)
                  ? pendingTurnStart.value.messageId
                  : namedMatchesActiveTurn
                    ? namedStart.messageId
                    : null),
              providerInitiated: namedMatchesActiveTurn
                ? false
                : existingTurn.value.providerInitiated === true,
              sourceProposedPlanThreadId:
                existingTurn.value.sourceProposedPlanThreadId ??
                (Option.isSome(pendingTurnStart)
                  ? pendingTurnStart.value.sourceProposedPlanThreadId
                  : null),
              sourceProposedPlanId:
                existingTurn.value.sourceProposedPlanId ??
                (Option.isSome(pendingTurnStart)
                  ? pendingTurnStart.value.sourceProposedPlanId
                  : null),
              startedAt:
                existingTurn.value.startedAt ??
                (Option.isSome(pendingTurnStart)
                  ? pendingTurnStart.value.requestedAt
                  : event.occurredAt),
              requestedAt:
                existingTurn.value.requestedAt ??
                (Option.isSome(pendingTurnStart)
                  ? pendingTurnStart.value.requestedAt
                  : event.occurredAt),
            });
          } else {
            yield* projectionTurnRepository.upsertByTurnId({
              turnId,
              threadId: event.payload.threadId,
              pendingMessageId: Option.isSome(pendingTurnStart)
                ? pendingTurnStart.value.messageId
                : namedMatchesActiveTurn
                  ? namedStart.messageId
                  : null,
              ...(providerStart ? { providerInitiated: true } : {}),
              sourceProposedPlanThreadId: Option.isSome(pendingTurnStart)
                ? pendingTurnStart.value.sourceProposedPlanThreadId
                : null,
              sourceProposedPlanId: Option.isSome(pendingTurnStart)
                ? pendingTurnStart.value.sourceProposedPlanId
                : null,
              assistantMessageId: null,
              state: "running",
              requestedAt: Option.isSome(pendingTurnStart)
                ? pendingTurnStart.value.requestedAt
                : event.occurredAt,
              startedAt: Option.isSome(pendingTurnStart)
                ? pendingTurnStart.value.requestedAt
                : event.occurredAt,
              completedAt: null,
              checkpointTurnCount: null,
              checkpointRef: null,
              checkpointStatus: null,
              checkpointFiles: [],
              checkpointThreadDiffStat: null,
              checkpointCompletedAt: null,
            });
          }

          if (Option.isSome(pendingTurnStart)) {
            yield* projectionTurnRepository.deletePendingTurnStartByThreadId({
              threadId: event.payload.threadId,
            });
          }
          return;
        }

        case "thread.message-sent": {
          if (event.payload.turnId === null || event.payload.role !== "assistant") {
            return;
          }
          const streamingLinkKey = `${event.payload.threadId}\0${event.payload.turnId}\0${event.payload.messageId}`;
          if (event.payload.streaming && linkedStreamingTurnMessages.has(streamingLinkKey)) {
            return;
          }
          if (!event.payload.streaming) {
            linkedStreamingTurnMessages.delete(streamingLinkKey);
          }
          let completesTurn = false;
          if (!event.payload.streaming) {
            const existingSession = yield* projectionThreadSessionRepository.getByThreadId({
              threadId: event.payload.threadId,
            });
            completesTurn = assistantMessageEventCompletesTurn({
              streaming: event.payload.streaming,
              explicitCompletesTurn: event.payload.completesTurn,
              activeTurnId: Option.isSome(existingSession)
                ? existingSession.value.activeTurnId
                : null,
              eventTurnId: event.payload.turnId,
            });
          }
          const existingTurn = yield* projectionTurnRepository.getByTurnId({
            threadId: event.payload.threadId,
            turnId: event.payload.turnId,
          });
          if (Option.isSome(existingTurn)) {
            const nextState = !completesTurn
              ? existingTurn.value.state
              : existingTurn.value.state === "interrupted"
                ? "interrupted"
                : existingTurn.value.state === "error"
                  ? "error"
                  : "completed";
            const nextCompletedAt = !completesTurn
              ? existingTurn.value.completedAt
              : (existingTurn.value.completedAt ?? event.payload.updatedAt);
            const nextStartedAt = existingTurn.value.startedAt ?? event.payload.createdAt;
            const nextRequestedAt = existingTurn.value.requestedAt ?? event.payload.createdAt;
            if (
              existingTurn.value.assistantMessageId === event.payload.messageId &&
              existingTurn.value.state === nextState &&
              existingTurn.value.completedAt === nextCompletedAt &&
              existingTurn.value.startedAt === nextStartedAt &&
              existingTurn.value.requestedAt === nextRequestedAt
            ) {
              if (event.payload.streaming) {
                if (linkedStreamingTurnMessages.size >= LINKED_STREAMING_TURNS_MAX) {
                  linkedStreamingTurnMessages.clear();
                }
                linkedStreamingTurnMessages.add(streamingLinkKey);
              }
              return;
            }
            yield* projectionTurnRepository.upsertByTurnId({
              ...existingTurn.value,
              assistantMessageId: event.payload.messageId,
              state: nextState,
              completedAt: nextCompletedAt,
              startedAt: nextStartedAt,
              requestedAt: nextRequestedAt,
            });
            if (event.payload.streaming) {
              if (linkedStreamingTurnMessages.size >= LINKED_STREAMING_TURNS_MAX) {
                linkedStreamingTurnMessages.clear();
              }
              linkedStreamingTurnMessages.add(streamingLinkKey);
            }
            return;
          }
          yield* projectionTurnRepository.upsertByTurnId({
            turnId: event.payload.turnId,
            threadId: event.payload.threadId,
            pendingMessageId: null,
            sourceProposedPlanThreadId: null,
            sourceProposedPlanId: null,
            assistantMessageId: event.payload.messageId,
            state: completesTurn ? "completed" : "running",
            requestedAt: event.payload.createdAt,
            startedAt: event.payload.createdAt,
            completedAt: completesTurn ? event.payload.updatedAt : null,
            checkpointTurnCount: null,
            checkpointRef: null,
            checkpointStatus: null,
            checkpointFiles: [],
            checkpointThreadDiffStat: null,
            checkpointCompletedAt: null,
          });
          if (event.payload.streaming) {
            if (linkedStreamingTurnMessages.size >= LINKED_STREAMING_TURNS_MAX) {
              linkedStreamingTurnMessages.clear();
            }
            linkedStreamingTurnMessages.add(streamingLinkKey);
          }
          return;
        }

        case "thread.turn-interrupt-requested": {
          if (event.payload.turnId === undefined) {
            return;
          }
          const existingTurn = yield* projectionTurnRepository.getByTurnId({
            threadId: event.payload.threadId,
            turnId: event.payload.turnId,
          });
          if (Option.isSome(existingTurn)) {
            // A late interrupt request must not rewrite a turn that already settled.
            if (existingTurn.value.state !== "running") {
              return;
            }
            yield* projectionTurnRepository.upsertByTurnId({
              ...existingTurn.value,
              state: "interrupted",
              completedAt: existingTurn.value.completedAt ?? event.payload.createdAt,
              startedAt: existingTurn.value.startedAt ?? event.payload.createdAt,
              requestedAt: existingTurn.value.requestedAt ?? event.payload.createdAt,
            });
            return;
          }
          yield* projectionTurnRepository.upsertByTurnId({
            turnId: event.payload.turnId,
            threadId: event.payload.threadId,
            pendingMessageId: null,
            sourceProposedPlanThreadId: null,
            sourceProposedPlanId: null,
            assistantMessageId: null,
            state: "interrupted",
            requestedAt: event.payload.createdAt,
            startedAt: event.payload.createdAt,
            completedAt: event.payload.createdAt,
            checkpointTurnCount: null,
            checkpointRef: null,
            checkpointStatus: null,
            checkpointFiles: [],
            checkpointThreadDiffStat: null,
            checkpointCompletedAt: null,
          });
          return;
        }

        case "thread.turn-diff-completed": {
          const existingTurn = yield* projectionTurnRepository.getByTurnId({
            threadId: event.payload.threadId,
            turnId: event.payload.turnId,
          });
          const existingSession = yield* projectionThreadSessionRepository.getByThreadId({
            threadId: event.payload.threadId,
          });
          const completesTurn = legacyTurnDiffEventCompletesTurn({
            explicitCompletesTurn: event.payload.completesTurn,
            activeTurnId: Option.isSome(existingSession)
              ? existingSession.value.activeTurnId
              : null,
            eventTurnId: event.payload.turnId,
          });
          // Same guard as the in-memory projector and the web store: a late
          // provider placeholder (status "missing") must not overwrite a real
          // capture, or a reload would disagree with the live views.
          if (
            event.payload.status === "missing" &&
            Option.isSome(existingTurn) &&
            existingTurn.value.checkpointStatus !== null &&
            existingTurn.value.checkpointStatus !== "missing"
          ) {
            return;
          }
          const nextState = completesTurn
            ? event.payload.status === "error"
              ? "error"
              : "completed"
            : Option.isSome(existingTurn)
              ? existingTurn.value.state
              : "running";
          yield* projectionTurnRepository.clearCheckpointTurnConflict({
            threadId: event.payload.threadId,
            turnId: event.payload.turnId,
            checkpointTurnCount: event.payload.checkpointTurnCount,
          });

          if (Option.isSome(existingTurn)) {
            yield* projectionTurnRepository.upsertByTurnId({
              ...existingTurn.value,
              assistantMessageId: event.payload.assistantMessageId,
              state: nextState,
              checkpointTurnCount: event.payload.checkpointTurnCount,
              checkpointRef: event.payload.checkpointRef,
              checkpointStatus: event.payload.status,
              checkpointFiles: event.payload.files,
              // Belongs to this capture: a recapture without a measurement
              // must not keep an older one alive.
              checkpointThreadDiffStat: event.payload.threadDiffStat ?? null,
              checkpointCompletedAt: event.payload.completedAt,
              startedAt: existingTurn.value.startedAt ?? event.payload.completedAt,
              requestedAt: existingTurn.value.requestedAt ?? event.payload.completedAt,
              completedAt: completesTurn
                ? event.payload.completedAt
                : existingTurn.value.completedAt,
            });
            return;
          }
          yield* projectionTurnRepository.upsertByTurnId({
            turnId: event.payload.turnId,
            threadId: event.payload.threadId,
            pendingMessageId: null,
            sourceProposedPlanThreadId: null,
            sourceProposedPlanId: null,
            assistantMessageId: event.payload.assistantMessageId,
            state: nextState,
            requestedAt: event.payload.completedAt,
            startedAt: event.payload.completedAt,
            completedAt: completesTurn ? event.payload.completedAt : null,
            checkpointTurnCount: event.payload.checkpointTurnCount,
            checkpointRef: event.payload.checkpointRef,
            checkpointStatus: event.payload.status,
            checkpointFiles: event.payload.files,
            checkpointThreadDiffStat: event.payload.threadDiffStat ?? null,
            checkpointCompletedAt: event.payload.completedAt,
          });
          return;
        }

        case "thread.turn-completed": {
          // Settles only a turn still running: one a checkpoint already ended
          // keeps that ending. An end that got here before its turn did
          // records the turn as ended, the way an early checkpoint does, so
          // the turn's late start cannot reopen it.
          const existingTurn = yield* projectionTurnRepository.getByTurnId({
            threadId: event.payload.threadId,
            turnId: event.payload.turnId,
          });
          if (Option.isNone(existingTurn)) {
            yield* projectionTurnRepository.upsertByTurnId({
              turnId: event.payload.turnId,
              threadId: event.payload.threadId,
              pendingMessageId: null,
              sourceProposedPlanThreadId: null,
              sourceProposedPlanId: null,
              assistantMessageId: null,
              state: event.payload.state,
              requestedAt: event.payload.completedAt,
              startedAt: event.payload.completedAt,
              completedAt: event.payload.completedAt,
              checkpointTurnCount: null,
              checkpointRef: null,
              checkpointStatus: null,
              checkpointFiles: [],
              checkpointThreadDiffStat: null,
              checkpointCompletedAt: null,
            });
            return;
          }
          if (existingTurn.value.state !== "running") {
            return;
          }
          yield* projectionTurnRepository.upsertByTurnId({
            ...existingTurn.value,
            state: event.payload.state,
            startedAt: existingTurn.value.startedAt ?? event.payload.completedAt,
            requestedAt: existingTurn.value.requestedAt ?? event.payload.completedAt,
            completedAt: existingTurn.value.completedAt ?? event.payload.completedAt,
          });
          return;
        }

        case "thread.turn-diff-summary-updated": {
          const existingTurn = yield* projectionTurnRepository.getByTurnId({
            threadId: event.payload.threadId,
            turnId: event.payload.turnId,
          });
          // Only refresh a turn that already carries a checkpoint; creation,
          // turn counts, and status belong to thread.turn-diff-completed.
          if (Option.isNone(existingTurn) || existingTurn.value.checkpointTurnCount === null) {
            return;
          }
          yield* projectionTurnRepository.upsertByTurnId({
            ...existingTurn.value,
            checkpointFiles: event.payload.files,
          });
          return;
        }

        case "thread.reverted": {
          clearLinkedStreamingTurnsForThread(event.payload.threadId);
          const existingTurns = yield* projectionTurnRepository.listByThreadId({
            threadId: event.payload.threadId,
          });
          const keptTurns = existingTurns.filter((turn) => revertKeepsTurn(turn, event.payload));
          yield* projectionTurnRepository.deleteByThreadId({
            threadId: event.payload.threadId,
          });
          yield* Effect.forEach(
            keptTurns,
            (turn) => projectionTurnRepository.upsertByTurnId({ ...turn, turnId: turn.turnId }),
            { concurrency: 1 },
          ).pipe(Effect.asVoid);
          return;
        }

        case "thread.deleted": {
          clearLinkedStreamingTurnsForThread(event.payload.threadId);
          return;
        }

        default:
          return;
      }
    });

    const applyCheckpointsProjection: ProjectorDefinition["apply"] = () => Effect.void;

    const applyPendingApprovalsProjection: ProjectorDefinition["apply"] = Effect.fn(
      "applyPendingApprovalsProjection",
    )(function* (event, _attachmentSideEffects) {
      switch (event.type) {
        case "thread.activity-appended": {
          const requestId =
            extractActivityRequestId(event.payload.activity.payload) ??
            event.metadata.requestId ??
            null;
          if (requestId === null) {
            return;
          }
          const existingRow = yield* projectionPendingApprovalRepository.getByRequestId({
            requestId,
          });
          if (event.payload.activity.kind === "approval.resolved") {
            const resolvedDecisionRaw =
              typeof event.payload.activity.payload === "object" &&
              event.payload.activity.payload !== null &&
              "decision" in event.payload.activity.payload
                ? (event.payload.activity.payload as { decision?: unknown }).decision
                : null;
            const resolvedDecision =
              resolvedDecisionRaw === "accept" ||
              resolvedDecisionRaw === "acceptForSession" ||
              resolvedDecisionRaw === "decline" ||
              resolvedDecisionRaw === "cancel"
                ? resolvedDecisionRaw
                : null;
            yield* projectionPendingApprovalRepository.upsert({
              requestId,
              threadId: Option.isSome(existingRow)
                ? existingRow.value.threadId
                : event.payload.threadId,
              turnId: Option.isSome(existingRow)
                ? existingRow.value.turnId
                : event.payload.activity.turnId,
              status: "resolved",
              decision: resolvedDecision,
              createdAt: Option.isSome(existingRow)
                ? existingRow.value.createdAt
                : event.payload.activity.createdAt,
              resolvedAt: event.payload.activity.createdAt,
            });
            return;
          }
          if (event.payload.activity.kind === "provider.approval.respond.failed") {
            const payload =
              typeof event.payload.activity.payload === "object" &&
              event.payload.activity.payload !== null
                ? (event.payload.activity.payload as Record<string, unknown>)
                : null;
            const detail = typeof payload?.detail === "string" ? payload.detail : null;
            if (isStalePendingRequestFailureDetail(detail)) {
              if (Option.isNone(existingRow)) {
                return;
              }
              if (existingRow.value.status === "resolved") {
                return;
              }
              yield* projectionPendingApprovalRepository.upsert({
                requestId,
                threadId: existingRow.value.threadId,
                turnId: existingRow.value.turnId,
                status: "resolved",
                decision: null,
                createdAt: existingRow.value.createdAt,
                resolvedAt: event.payload.activity.createdAt,
              });
              return;
            }
            return;
          }
          // Only approval-requested activities should create pending-approval
          // rows.  Other activity kinds that happen to carry a requestId
          // (e.g. user-input.requested / user-input.resolved) must not
          // pollute this projection — they have their own accounting via
          // countPendingUserInputs.
          if (event.payload.activity.kind !== "approval.requested") {
            return;
          }
          if (Option.isSome(existingRow) && existingRow.value.status === "resolved") {
            return;
          }
          yield* projectionPendingApprovalRepository.upsert({
            requestId,
            threadId: event.payload.threadId,
            turnId: event.payload.activity.turnId,
            status: "pending",
            decision: null,
            createdAt: Option.isSome(existingRow)
              ? existingRow.value.createdAt
              : event.payload.activity.createdAt,
            resolvedAt: null,
          });
          return;
        }

        case "thread.approval-response-requested": {
          const existingRow = yield* projectionPendingApprovalRepository.getByRequestId({
            requestId: event.payload.requestId,
          });
          yield* projectionPendingApprovalRepository.upsert({
            requestId: event.payload.requestId,
            threadId: Option.isSome(existingRow)
              ? existingRow.value.threadId
              : event.payload.threadId,
            turnId: Option.isSome(existingRow) ? existingRow.value.turnId : null,
            status: "resolved",
            decision: event.payload.decision,
            createdAt: Option.isSome(existingRow)
              ? existingRow.value.createdAt
              : event.payload.createdAt,
            resolvedAt: event.payload.createdAt,
          });
          return;
        }

        default:
          return;
      }
    });

    const projectors: ReadonlyArray<ProjectorDefinition> = [
      {
        name: ORCHESTRATION_PROJECTOR_NAMES.projects,
        apply: applyProjectsProjection,
      },
      {
        name: ORCHESTRATION_PROJECTOR_NAMES.threadMessages,
        apply: applyThreadMessagesProjection,
      },
      {
        name: ORCHESTRATION_PROJECTOR_NAMES.threadProposedPlans,
        apply: applyThreadProposedPlansProjection,
      },
      {
        name: ORCHESTRATION_PROJECTOR_NAMES.threadActivities,
        apply: applyThreadActivitiesProjection,
      },
      {
        name: ORCHESTRATION_PROJECTOR_NAMES.threadSessions,
        apply: applyThreadSessionsProjection,
      },
      {
        name: ORCHESTRATION_PROJECTOR_NAMES.threadTurns,
        apply: applyThreadTurnsProjection,
      },
      {
        name: ORCHESTRATION_PROJECTOR_NAMES.checkpoints,
        apply: applyCheckpointsProjection,
      },
      {
        name: ORCHESTRATION_PROJECTOR_NAMES.pendingApprovals,
        apply: applyPendingApprovalsProjection,
      },
      {
        name: ORCHESTRATION_PROJECTOR_NAMES.threads,
        apply: applyThreadsProjection,
      },
    ];

    const makeAttachmentSideEffects = (): AttachmentSideEffects => ({
      deletedThreadIds: new Set<string>(),
      prunedThreadRelativePaths: new Map<string, Set<string>>(),
      removedRelativePaths: new Set<string>(),
    });

    const flushAttachmentSideEffects = (
      attachmentSideEffects: AttachmentSideEffects,
      logContext: Record<string, unknown>,
    ) =>
      hasAttachmentSideEffects(attachmentSideEffects)
        ? runAttachmentSideEffects(attachmentSideEffects).pipe(
            Effect.catch((cause) =>
              Effect.logWarning("failed to apply projected attachment side-effects", {
                ...logContext,
                cause,
              }),
            ),
          )
        : Effect.void;

    // Bootstrap-only path: replays a single lagging projector from its own
    // cursor, so it checkpoints that projector alone.
    const runProjectorForEvent = Effect.fn("runProjectorForEvent")(function* (
      projector: ProjectorDefinition,
      event: OrchestrationEvent,
    ) {
      const attachmentSideEffects = makeAttachmentSideEffects();

      yield* sql.withTransaction(
        projector.apply(event, attachmentSideEffects).pipe(
          Effect.flatMap(() =>
            projectionStateRepository.upsert({
              projector: projector.name,
              lastAppliedSequence: event.sequence,
              updatedAt: event.occurredAt,
            }),
          ),
        ),
      );

      yield* flushAttachmentSideEffects(attachmentSideEffects, {
        projector: projector.name,
        sequence: event.sequence,
        eventType: event.type,
      });
    });

    // Live path: applies every projector to the event inside one transaction
    // (a single savepoint when the engine already holds the command
    // transaction) and advances all cursors with one batched upsert instead
    // of one write per projector.
    const applyAllProjectorsForEvent = Effect.fn("applyAllProjectorsForEvent")(function* (
      event: OrchestrationEvent,
    ) {
      const attachmentSideEffects = makeAttachmentSideEffects();

      yield* sql.withTransaction(
        Effect.forEach(projectors, (projector) => projector.apply(event, attachmentSideEffects), {
          concurrency: 1,
          discard: true,
        }).pipe(
          Effect.flatMap(() =>
            projectionStateRepository.upsertMany(
              projectors.map((projector) => ({
                projector: projector.name,
                lastAppliedSequence: event.sequence,
                updatedAt: event.occurredAt,
              })),
            ),
          ),
        ),
      );

      yield* flushAttachmentSideEffects(attachmentSideEffects, {
        sequence: event.sequence,
        eventType: event.type,
      });
    });

    const bootstrapProjector = (projector: ProjectorDefinition) =>
      projectionStateRepository
        .getByProjector({
          projector: projector.name,
        })
        .pipe(
          Effect.flatMap((stateRow) =>
            Stream.runForEach(
              eventStore.readFromSequence(
                Option.isSome(stateRow) ? stateRow.value.lastAppliedSequence : 0,
              ),
              (event) => runProjectorForEvent(projector, event),
            ),
          ),
        );

    const projectEvent: OrchestrationProjectionPipelineShape["projectEvent"] = (event) =>
      applyAllProjectorsForEvent(event).pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
        Effect.provideService(ServerConfig, serverConfig),
        Effect.asVoid,
        Effect.catchTag("SqlError", (sqlError) =>
          Effect.fail(toPersistenceSqlError("ProjectionPipeline.projectEvent:query")(sqlError)),
        ),
      );

    const bootstrap: OrchestrationProjectionPipelineShape["bootstrap"] = Effect.forEach(
      projectors,
      bootstrapProjector,
      { concurrency: 1 },
    ).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
      Effect.provideService(ServerConfig, serverConfig),
      Effect.asVoid,
      Effect.tap(() =>
        Effect.logDebug("orchestration projection pipeline bootstrapped").pipe(
          Effect.annotateLogs({ projectors: projectors.length }),
        ),
      ),
      Effect.catchTag("SqlError", (sqlError) =>
        Effect.fail(toPersistenceSqlError("ProjectionPipeline.bootstrap:query")(sqlError)),
      ),
    );

    return {
      bootstrap,
      projectEvent,
    } satisfies OrchestrationProjectionPipelineShape;
  },
);

export const OrchestrationProjectionPipelineLive = Layer.effect(
  OrchestrationProjectionPipeline,
  makeOrchestrationProjectionPipeline(),
).pipe(
  Layer.provideMerge(ProjectionProjectRepositoryLive),
  Layer.provideMerge(ProjectionThreadRepositoryLive),
  Layer.provideMerge(ProjectionThreadMessageRepositoryLive),
  Layer.provideMerge(ProjectionThreadProposedPlanRepositoryLive),
  Layer.provideMerge(ProjectionThreadPageRepositoryLive),
  Layer.provideMerge(ProjectionThreadCommandRepositoryLive),
  Layer.provideMerge(ProjectionThreadActivityRepositoryLive),
  Layer.provideMerge(ProjectionThreadSessionRepositoryLive),
  Layer.provideMerge(ProjectionThreadSubagentRepositoryLive),
  Layer.provideMerge(ProjectionThreadWorkflowRunRepositoryLive),
  Layer.provideMerge(ProjectionTurnRepositoryLive),
  Layer.provideMerge(ProjectionPendingApprovalRepositoryLive),
  Layer.provideMerge(ProjectionStateRepositoryLive),
);
