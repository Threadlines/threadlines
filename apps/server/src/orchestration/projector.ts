import { attentionAfterSession, attentionAfterEnd } from "@threadlines/shared/scheduledAttention";
import { liveSideTurns, withSideTurns } from "@threadlines/shared/sideTurns";
import { clearPendingSwitch } from "@threadlines/shared/usageLimits";
import { withRefusedMove } from "@threadlines/shared/usageBackupMove";
import { compareTranscriptOrder } from "@threadlines/shared/transcriptOrder";
import type {
  OrchestrationEvent,
  OrchestrationReadModel,
  OrchestrationSideTurnStatus,
  SideTurnId,
  ThreadId,
} from "@threadlines/contracts";
import {
  EMPTY_CHILD_REQUEST_STATE,
  OrchestrationCheckpointSummary,
  OrchestrationMessage,
  OrchestrationSession,
  OrchestrationThread,
} from "@threadlines/contracts";
import {
  MAX_THREAD_ACTIVITIES,
  MAX_THREAD_CHECKPOINTS,
  MAX_THREAD_MESSAGES,
  MAX_THREAD_PROPOSED_PLANS,
} from "@threadlines/shared/threadLimits";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { retainThreadActivities } from "@threadlines/shared/threadActivityRetention";
import { applyRoomAgentUpdate, recordTurnModel } from "@threadlines/shared/threadParticipants";
import { effectiveCwdOf } from "@threadlines/shared/threadCwd";
import { replaceAgentCheckBacks } from "@threadlines/shared/checkBacks";
import { applyPullRequestDismissed } from "@threadlines/shared/pullRequestDismissals";
import {
  applyLinkedPullRequestSwitches,
  applyPullRequestLinked,
} from "@threadlines/shared/linkedPullRequests";
import {
  agentRequestStateOn,
  withInviteChoice,
  withUnqueuedAgentMessage,
} from "@threadlines/shared/roomAgentRequests";
import { applyAgentPagePublication } from "@threadlines/shared/agentPages";
import {
  adoptedFromLinkAfterLift,
  movedFromAfter,
  nextThreadMoveState,
} from "@threadlines/shared/threadMoveProjection";
import { withQueuedFollowUp } from "@threadlines/shared/queuedFollowUps";
import { withoutPicture } from "@threadlines/shared/removedPictures";
import {
  applyCommandRequestDismissed,
  applyCommandRequested,
  applyCommandRunProgress,
  applyCommandRunStarted,
} from "@threadlines/shared/commandRuns";
import {
  type RecordedRevertCut,
  retainTurnItemsAfterRevert,
  revertMessages,
  revertOwesHistorySeed,
} from "@threadlines/shared/transcriptRevert";
import { childRequestStateOn } from "@threadlines/shared/childThreads";
import {
  applySettingsChangeEvent,
  type SettingsChangeEvent,
} from "@threadlines/shared/settingsChangeState";
import {
  applySecretRequestEvent,
  type SecretRequestEvent,
} from "@threadlines/shared/secretRequestState";
import { applyPeerMessageEvent, type PeerMessageEvent } from "@threadlines/shared/peerMessageState";
import {
  applyVerificationEvent,
  attentionAfterVerification,
  pruneVerificationRunsForRevert,
  type VerificationEvent,
} from "@threadlines/shared/threadVerification";
import { applyWorkflowRunPatch } from "@threadlines/shared/workflowRuns";

import { toProjectorDecodeError, type OrchestrationProjectorDecodeError } from "./Errors.ts";
import { clearOutsideWork, markOutsideWork } from "./outsideTurns.ts";
import {
  MessageSentPayloadSchema,
  ProjectCreatedPayload,
  ProjectDeletedPayload,
  ProjectMetaUpdatedPayload,
  ThreadActivityAppendedPayload,
  ThreadArchivedPayload,
  ThreadCreatedPayload,
  ThreadDeletedPayload,
  ThreadDoneOverrideSetPayload,
  ThreadInteractionModeSetPayload,
  ThreadMetaUpdatedPayload,
  ThreadPinnedPayload,
  ThreadPagePublishedPayload,
  ThreadCommandRequestedPayload,
  ThreadCommandRequestDismissedPayload,
  ThreadSettingsChangeRequestedPayload,
  ThreadSettingsChangeClaimedPayload,
  ThreadSettingsChangeSettledPayload,
  ThreadSettingsChangeDeviceReportedPayload,
  ThreadSettingsChangeNotesDeliveredPayload,
  ThreadPeerMessageProposedPayload,
  ThreadPeerMessageResolvedPayload,
  ThreadPeerMessageNotesDeliveredPayload,
  ThreadPeerMessageReceivedPayload,
  ThreadSecretRequestCreatedPayload,
  ThreadSecretRequestClaimedPayload,
  ThreadSecretRequestSettledPayload,
  ThreadSecretRequestRemovedPayload,
  ThreadSecretRequestNotesDeliveredPayload,
  ThreadErrorDismissedPayload,
  ThreadContinueAtResetSetPayload,
  ThreadContinueAtResetSkippedPayload,
  ThreadMessagePictureRemovedPayload,
  ThreadCommandRunStartedPayload,
  ThreadCommandRunUpdatedPayload,
  ThreadProposedPlanUpsertedPayload,
  ThreadRuntimeModeSetPayload,
  ThreadSeenSetPayload,
  ThreadUnarchivedPayload,
  ThreadUnpinnedPayload,
  ThreadPullRequestAutomationChangedPayload,
  ThreadPullRequestLinkedPayload,
  ThreadPullRequestDismissedPayload,
  ThreadParticipantAddedPayload,
  ThreadParticipantRemovedPayload,
  ThreadParticipantUpdatedPayload,
  ThreadRoomContextRecordedPayload,
  ThreadSentModelRecordedPayload,
  ThreadAgentRequestSubmittedPayload,
  ThreadAgentRequestUpdatedPayload,
  ThreadAgentRequestSettledPayload,
  ThreadAgentRequestsHeldPayload,
  ThreadAgentRequestsResetPayload,
  ThreadChildDeliveriesCancelledPayload,
  ThreadChildNotesDeliveredPayload,
  ThreadChildRequestSettledPayload,
  ThreadChildRequestSubmittedPayload,
  ThreadChildRequestUpdatedPayload,
  ThreadChildRequestsResetPayload,
  ThreadChildReportDroppedPayload,
  ThreadLeadPassRecordedPayload,
  ThreadSessionStopRequestedPayload,
  ThreadTurnInterruptRequestedPayload,
  ThreadHandedBackPayload,
  ThreadRemoteCancelQueuedPayload,
  ThreadRemoteCancelsDeliveredPayload,
  ThreadRemoteChildUpdatedPayload,
  ThreadHistorySeedDeliveredPayload,
  ThreadMoveRestoreSetPayload,
  ThreadParentAttachmentSetPayload,
  ThreadPlacedPayload,
  ThreadChildOrderSetPayload,
  ThreadSideTurnInterruptRequestedPayload,
  ThreadSideTurnRunningPayload,
  ThreadSideTurnSettledPayload,
  ThreadSideTurnStartedPayload,
  ThreadRevertedPayload,
  ThreadSessionSetPayload,
  ThreadRealtimeStateSetPayload,
  ThreadEffectiveCwdSetPayload,
  ThreadGoalStateSetPayload,
  ThreadCheckBacksSetPayload,
  ThreadFollowUpSubmittedPayload,
  ThreadTurnStartRequestedPayload,
  ThreadFollowUpAcceptedPayload,
  ThreadFollowUpQueuedPayload,
  ThreadFollowUpUnqueuedPayload,
  ThreadTurnDiffCompletedPayload,
  ThreadTurnCompletedPayload,
  ThreadOutsideWorkClearedPayload,
  ThreadUserInputResponseRequestedPayload,
  ThreadTurnDiffSummaryUpdatedPayload,
  ThreadDiffStatRebasedPayload,
  ThreadWorkflowRunRecordedPayload,
  ThreadVerificationRequestedPayload,
  ThreadVerificationStartedPayload,
  ThreadVerificationFinishedPayload,
  ThreadVerificationSkippedPayload,
  ThreadVerificationCancelledPayload,
  ThreadVerificationRetryFailedPayload,
  ThreadVerificationPauseSetPayload,
} from "./Schemas.ts";
import {
  projectSubagentActivity,
  retainSubagentsAfterRevert,
} from "@threadlines/shared/subagentProjection";

type ThreadPatch = Partial<Omit<OrchestrationThread, "id" | "projectId">>;

function checkpointStatusToLatestTurnState(status: "ready" | "missing" | "error") {
  if (status === "error") return "error" as const;
  if (status === "missing") return "interrupted" as const;
  return "completed" as const;
}

function turnDiffEventCompletesTurn(
  thread: Pick<OrchestrationThread, "session">,
  payload: { readonly turnId: string; readonly completesTurn?: boolean | undefined },
) {
  if (payload.completesTurn !== undefined) {
    return payload.completesTurn;
  }
  const activeTurnId = thread.session?.activeTurnId ?? null;
  return activeTurnId === null || activeTurnId !== payload.turnId;
}

/**
 * Moves the thread's side answer to a new status, but only the side answer
 * named: an event about one that is already over changes nothing.
 */
function updateSideTurnStatus(
  model: OrchestrationReadModel,
  threadId: ThreadId,
  sideTurnId: SideTurnId,
  next: (status: OrchestrationSideTurnStatus) => OrchestrationSideTurnStatus,
): OrchestrationReadModel {
  const thread = model.threads.find((entry) => entry.id === threadId);
  const sideTurns = thread === undefined ? [] : liveSideTurns(thread);
  if (!sideTurns.some((sideTurn) => sideTurn.sideTurnId === sideTurnId)) {
    return model;
  }
  return {
    ...model,
    threads: updateThread(
      model.threads,
      threadId,
      withSideTurns(
        sideTurns.map((sideTurn) =>
          sideTurn.sideTurnId === sideTurnId
            ? { ...sideTurn, status: next(sideTurn.status) }
            : sideTurn,
        ),
      ),
    ),
  };
}

/** Apply a change to one thread's child-thread request state. */
function updateChildRequests(
  base: OrchestrationReadModel,
  threadId: ThreadId,
  change: (state: OrchestrationThread["childRequests"]) => OrchestrationThread["childRequests"],
): OrchestrationReadModel {
  const thread = base.threads.find((entry) => entry.id === threadId);
  if (thread === undefined) {
    return base;
  }
  const next = change(thread.childRequests);
  return next === thread.childRequests
    ? base
    : { ...base, threads: updateThread(base.threads, threadId, { childRequests: next }) };
}

/** Folds one settings-change event into its thread's requests (shared reducer). */
function updateSettingsRequests(
  base: OrchestrationReadModel,
  event: SettingsChangeEvent,
): OrchestrationReadModel {
  const thread = base.threads.find((entry) => entry.id === event.payload.threadId);
  if (thread === undefined) {
    return base;
  }
  const requests = thread.settingsRequests ?? [];
  const next = applySettingsChangeEvent(requests, event);
  return next === requests
    ? base
    : {
        ...base,
        threads: updateThread(base.threads, event.payload.threadId, { settingsRequests: next }),
      };
}

function updatePeerMessages(
  base: OrchestrationReadModel,
  event: PeerMessageEvent,
): OrchestrationReadModel {
  const thread = base.threads.find((item) => item.id === event.payload.threadId);
  if (!thread) return base;
  const peerMessages = applyPeerMessageEvent(thread.peerMessages, event);
  return peerMessages === thread.peerMessages
    ? base
    : { ...base, threads: updateThread(base.threads, thread.id, { peerMessages }) };
}

function updateVerification(
  base: OrchestrationReadModel,
  event: VerificationEvent,
): OrchestrationReadModel {
  const thread = base.threads.find((item) => item.id === event.payload.threadId);
  if (!thread) return base;
  const verification = applyVerificationEvent(thread.verification, event);
  return verification === thread.verification
    ? base
    : {
        ...base,
        threads: updateThread(base.threads, thread.id, {
          verification,
          scheduledAttention: attentionAfterVerification(thread.scheduledAttention, verification),
        }),
      };
}

/** Folds one secret-request event into its thread's requests (shared reducer). */
function updateSecretRequests(
  base: OrchestrationReadModel,
  event: SecretRequestEvent,
): OrchestrationReadModel {
  const thread = base.threads.find((entry) => entry.id === event.payload.threadId);
  if (thread === undefined) {
    return base;
  }
  const requests = thread.secretRequests ?? [];
  const next = applySecretRequestEvent(requests, event);
  return next === requests
    ? base
    : {
        ...base,
        threads: updateThread(base.threads, event.payload.threadId, { secretRequests: next }),
      };
}

/** Apply a change to one thread's room request state. */
function updateAgentRequests(
  base: OrchestrationReadModel,
  threadId: ThreadId,
  change: (state: OrchestrationThread["agentRequests"]) => OrchestrationThread["agentRequests"],
): OrchestrationReadModel {
  const thread = base.threads.find((entry) => entry.id === threadId);
  if (thread === undefined) {
    return base;
  }
  return {
    ...base,
    threads: updateThread(base.threads, threadId, {
      agentRequests: change(thread.agentRequests),
    }),
  };
}

function updateThread(
  threads: ReadonlyArray<OrchestrationThread>,
  threadId: ThreadId,
  patch: ThreadPatch,
): OrchestrationThread[] {
  const index = threads.findIndex((thread) => thread.id === threadId);
  if (index === -1) {
    return threads as OrchestrationThread[];
  }
  const existing = threads[index]!;
  const next = threads.slice();
  next[index] = { ...existing, ...patch };
  return next;
}

/**
 * A message's model stamps come from the write that created it: a later write
 * only fills them in when it has none. The SQL projection keeps the same rule.
 * Only a turn that holds none of a move to a backup changes one (withRefusedMove).
 */
function keptAgentModels(
  existing: Pick<OrchestrationMessage, "agentModels">,
  incoming: Pick<OrchestrationMessage, "agentModels">,
): Pick<OrchestrationMessage, "agentModels"> {
  const agentModels = existing.agentModels ?? incoming.agentModels;
  return agentModels !== undefined ? { agentModels } : {};
}

// Cache compiled Effect Schema decoders per schema object so hot-path
// streaming events do not recompile decoders on every call.
const compiledEventDecoders = new WeakMap<
  object,
  (value: unknown) => Effect.Effect<unknown, Schema.SchemaError>
>();

function decodeForEvent<A>(
  schema: Schema.Decoder<A, never>,
  value: unknown,
  eventType: OrchestrationEvent["type"],
  field: string,
): Effect.Effect<A, OrchestrationProjectorDecodeError> {
  let decode = compiledEventDecoders.get(schema);
  if (decode === undefined) {
    decode = Schema.decodeUnknownEffect(schema);
    compiledEventDecoders.set(schema, decode);
  }
  return (decode(value) as Effect.Effect<A, Schema.SchemaError>).pipe(
    Effect.mapError(toProjectorDecodeError(`${eventType}:${field}`)),
  );
}

function revertThreadMessages(
  messages: ReadonlyArray<OrchestrationMessage>,
  retainedTurnIds: ReadonlySet<string>,
  turnCount: number,
  cut: RecordedRevertCut,
) {
  return revertMessages({
    messages,
    idOf: (message) => message.id,
    retainedTurnIds,
    turnCount,
    cut,
  });
}

function retainThreadActivitiesAfterRevert(
  activities: ReadonlyArray<OrchestrationThread["activities"][number]>,
  retainedTurnIds: ReadonlySet<string>,
): ReadonlyArray<OrchestrationThread["activities"][number]> {
  return activities.filter(
    (activity) => activity.turnId === null || retainedTurnIds.has(activity.turnId),
  );
}

function retainThreadProposedPlansAfterRevert(
  proposedPlans: ReadonlyArray<OrchestrationThread["proposedPlans"][number]>,
  retainedTurnIds: ReadonlySet<string>,
): ReadonlyArray<OrchestrationThread["proposedPlans"][number]> {
  return proposedPlans.filter(
    (proposedPlan) => proposedPlan.turnId === null || retainedTurnIds.has(proposedPlan.turnId),
  );
}

function compareThreadActivities(
  left: OrchestrationThread["activities"][number],
  right: OrchestrationThread["activities"][number],
): number {
  if (left.eventSequence !== undefined || right.eventSequence !== undefined) {
    return compareTranscriptOrder(left, right);
  }
  if (left.sequence !== undefined && right.sequence !== undefined) {
    if (left.sequence !== right.sequence) {
      return left.sequence - right.sequence;
    }
  } else if (left.sequence !== undefined) {
    return 1;
  } else if (right.sequence !== undefined) {
    return -1;
  }

  return left.createdAt.localeCompare(right.createdAt) || left.id.localeCompare(right.id);
}

export function createEmptyReadModel(nowIso: string): OrchestrationReadModel {
  return {
    snapshotSequence: 0,
    projects: [],
    threads: [],
    updatedAt: nowIso,
  };
}

export function projectEvent(
  model: OrchestrationReadModel,
  event: OrchestrationEvent,
): Effect.Effect<OrchestrationReadModel, OrchestrationProjectorDecodeError> {
  const nextBase: OrchestrationReadModel = {
    ...model,
    snapshotSequence: event.sequence,
    updatedAt: event.occurredAt,
  };

  switch (event.type) {
    case "project.created":
      return decodeForEvent(ProjectCreatedPayload, event.payload, event.type, "payload").pipe(
        Effect.map((payload) => {
          const existing = nextBase.projects.find((entry) => entry.id === payload.projectId);
          const nextProject = {
            id: payload.projectId,
            kind: payload.kind,
            title: payload.title,
            workspaceRoot: payload.workspaceRoot,
            defaultModelSelection: payload.defaultModelSelection,
            scripts: payload.scripts,
            createdAt: payload.createdAt,
            updatedAt: payload.updatedAt,
            deletedAt: null,
          };

          return {
            ...nextBase,
            projects: existing
              ? nextBase.projects.map((entry) =>
                  entry.id === payload.projectId ? nextProject : entry,
                )
              : [...nextBase.projects, nextProject],
          };
        }),
      );

    case "project.meta-updated":
      return decodeForEvent(ProjectMetaUpdatedPayload, event.payload, event.type, "payload").pipe(
        Effect.map((payload) => ({
          ...nextBase,
          projects: nextBase.projects.map((project) =>
            project.id === payload.projectId
              ? {
                  ...project,
                  ...(payload.title !== undefined ? { title: payload.title } : {}),
                  ...(payload.workspaceRoot !== undefined
                    ? { workspaceRoot: payload.workspaceRoot }
                    : {}),
                  ...(payload.defaultModelSelection !== undefined
                    ? { defaultModelSelection: payload.defaultModelSelection }
                    : {}),
                  ...(payload.scripts !== undefined ? { scripts: payload.scripts } : {}),
                  ...(payload.phoneAlertsMuted !== undefined
                    ? { phoneAlertsMuted: payload.phoneAlertsMuted }
                    : {}),
                  ...(payload.worktreeVariables !== undefined
                    ? { worktreeVariables: payload.worktreeVariables }
                    : {}),
                  ...(payload.leadThreadId !== undefined
                    ? { leadThreadId: payload.leadThreadId }
                    : {}),
                  updatedAt: payload.updatedAt,
                }
              : project,
          ),
        })),
      );

    case "project.deleted":
      return decodeForEvent(ProjectDeletedPayload, event.payload, event.type, "payload").pipe(
        Effect.map((payload) => ({
          ...nextBase,
          projects: nextBase.projects.map((project) =>
            project.id === payload.projectId
              ? {
                  ...project,
                  deletedAt: payload.deletedAt,
                  updatedAt: payload.deletedAt,
                }
              : project,
          ),
        })),
      );

    case "thread.created":
      return Effect.gen(function* () {
        const payload = yield* decodeForEvent(
          ThreadCreatedPayload,
          event.payload,
          event.type,
          "payload",
        );
        const thread: OrchestrationThread = yield* decodeForEvent(
          OrchestrationThread,
          {
            id: payload.threadId,
            projectId: payload.projectId,
            title: payload.title,
            modelSelection: payload.modelSelection,
            runtimeMode: payload.runtimeMode,
            interactionMode: payload.interactionMode,
            branch: payload.branch,
            worktreePath: payload.worktreePath,
            parentThreadId: payload.parentThreadId ?? null,
            parentTurnId: payload.parentTurnId ?? null,
            attachedToParent: payload.attachedToParent ?? false,
            ...(payload.stopsWithParent === true ? { stopsWithParent: true as const } : {}),
            ...(payload.reportsTo !== undefined
              ? { childRequests: { ...EMPTY_CHILD_REQUEST_STATE, reportsTo: payload.reportsTo } }
              : {}),
            ...(payload.remoteOrigin !== undefined ? { remoteOrigin: payload.remoteOrigin } : {}),
            ...(payload.scheduledRun !== undefined ? { scheduledRun: payload.scheduledRun } : {}),
            ...(payload.worktreeOrigin !== undefined
              ? { worktreeOrigin: payload.worktreeOrigin }
              : {}),
            ...(payload.outsideOrigin !== undefined
              ? { outsideOrigin: payload.outsideOrigin }
              : {}),
            ...(payload.movedFrom !== undefined ? { movedFrom: payload.movedFrom } : {}),
            ...(payload.historySeedOwed === true ? { historySeedOwed: true } : {}),
            ...(payload.nativeSession !== undefined
              ? { nativeSession: payload.nativeSession }
              : {}),
            ...(payload.outsideWork !== undefined ? { outsideWork: payload.outsideWork } : {}),
            voiceActive: false,
            latestTurn: null,
            createdAt: payload.createdAt,
            updatedAt: payload.updatedAt,
            archivedAt: null,
            pinnedAt: null,
            pullRequestAutoFix: false,
            pullRequestAutoMerge: null,
            linkedPullRequests: [],
            participants: [],
            doneOverride: null,
            lastSeenAt: null,
            deletedAt: null,
            messages: [],
            activities: [],
            subagents: [],
            workflowRuns: [],
            checkpoints: [],
            session: null,
            queuedFollowUps: [],
          },
          event.type,
          "thread",
        );
        const existing = nextBase.threads.find((entry) => entry.id === thread.id);
        return {
          ...nextBase,
          threads: existing
            ? nextBase.threads.map((entry) => (entry.id === thread.id ? thread : entry))
            : [...nextBase.threads, thread],
        };
      });

    case "thread.deleted":
      return decodeForEvent(ThreadDeletedPayload, event.payload, event.type, "payload").pipe(
        Effect.map((payload) => ({
          ...nextBase,
          threads: updateThread(nextBase.threads, payload.threadId, {
            deletedAt: payload.deletedAt,
            updatedAt: payload.deletedAt,
          }),
        })),
      );

    case "thread.archived":
      return decodeForEvent(ThreadArchivedPayload, event.payload, event.type, "payload").pipe(
        Effect.map((payload) => ({
          ...nextBase,
          threads: updateThread(nextBase.threads, payload.threadId, {
            archivedAt: payload.archivedAt,
            archivedWithParentAt: payload.withParent === true ? payload.archivedAt : null,
            updatedAt: payload.updatedAt,
          }),
        })),
      );

    case "thread.unarchived":
      return decodeForEvent(ThreadUnarchivedPayload, event.payload, event.type, "payload").pipe(
        Effect.map((payload) => ({
          ...nextBase,
          threads: updateThread(nextBase.threads, payload.threadId, {
            archivedAt: null,
            archivedWithParentAt: null,
            updatedAt: payload.updatedAt,
          }),
        })),
      );

    case "thread.pinned":
      return decodeForEvent(ThreadPinnedPayload, event.payload, event.type, "payload").pipe(
        Effect.map((payload) => ({
          ...nextBase,
          threads: updateThread(nextBase.threads, payload.threadId, {
            pinnedAt: payload.pinnedAt,
            updatedAt: payload.updatedAt,
          }),
        })),
      );

    case "thread.unpinned":
      return decodeForEvent(ThreadUnpinnedPayload, event.payload, event.type, "payload").pipe(
        Effect.map((payload) => ({
          ...nextBase,
          threads: updateThread(nextBase.threads, payload.threadId, {
            pinnedAt: null,
            updatedAt: payload.updatedAt,
          }),
        })),
      );

    case "thread.pull-request-automation-changed":
      return decodeForEvent(
        ThreadPullRequestAutomationChangedPayload,
        event.payload,
        event.type,
        "payload",
      ).pipe(
        Effect.map((payload) => {
          const { autoFix, autoMerge, pullRequestNumber } = payload;
          // A numbered change is the switches of one pull request held by number.
          if (pullRequestNumber !== undefined) {
            const thread = nextBase.threads.find((entry) => entry.id === payload.threadId);
            if (thread === undefined) {
              return nextBase;
            }
            return {
              ...nextBase,
              threads: updateThread(nextBase.threads, payload.threadId, {
                linkedPullRequests: applyLinkedPullRequestSwitches(thread.linkedPullRequests, {
                  pullRequestNumber,
                  autoFix,
                  autoMerge,
                }),
                ...(payload.clearsMovedSwitches === true
                  ? { movedFrom: movedFromAfter(thread.movedFrom, { clearsSwitches: true }) }
                  : {}),
                updatedAt: payload.updatedAt,
              }),
            };
          }
          const thread = nextBase.threads.find((entry) => entry.id === payload.threadId);
          return {
            ...nextBase,
            threads: updateThread(nextBase.threads, payload.threadId, {
              ...(autoFix === undefined ? {} : { pullRequestAutoFix: autoFix }),
              ...(autoMerge === undefined ? {} : { pullRequestAutoMerge: autoMerge }),
              ...(payload.clearsMovedSwitches === true && thread !== undefined
                ? { movedFrom: movedFromAfter(thread.movedFrom, { clearsSwitches: true }) }
                : {}),
              updatedAt: payload.updatedAt,
            }),
          };
        }),
      );

    // Found in the conversation, not done to the thread, so it leaves
    // `updatedAt` where the agent's message put it. One taken on with a switch
    // comes with the switch's own event, which stamps it.
    case "thread.pull-request-linked":
      return decodeForEvent(
        ThreadPullRequestLinkedPayload,
        event.payload,
        event.type,
        "payload",
      ).pipe(
        Effect.map((payload) => {
          const thread = nextBase.threads.find((entry) => entry.id === payload.threadId);
          const linkedPullRequests =
            thread === undefined
              ? null
              : applyPullRequestLinked(thread.linkedPullRequests, payload);
          return linkedPullRequests === null
            ? nextBase
            : {
                ...nextBase,
                threads: updateThread(nextBase.threads, payload.threadId, { linkedPullRequests }),
              };
        }),
      );

    // Closing a row is not work on the thread, so `updatedAt` stays.
    case "thread.pull-request-dismissed":
      return decodeForEvent(
        ThreadPullRequestDismissedPayload,
        event.payload,
        event.type,
        "payload",
      ).pipe(
        Effect.map((payload) => {
          const thread = nextBase.threads.find((entry) => entry.id === payload.threadId);
          if (thread === undefined) {
            return nextBase;
          }
          const dismissedPullRequests = applyPullRequestDismissed(
            thread.dismissedPullRequests,
            payload,
          );
          return dismissedPullRequests === null
            ? nextBase
            : {
                ...nextBase,
                threads: updateThread(nextBase.threads, payload.threadId, {
                  dismissedPullRequests,
                }),
              };
        }),
      );

    case "thread.participant-added":
      return decodeForEvent(
        ThreadParticipantAddedPayload,
        event.payload,
        event.type,
        "payload",
      ).pipe(
        Effect.map((payload) => {
          const thread = nextBase.threads.find((entry) => entry.id === payload.threadId);
          if (
            thread === undefined ||
            thread.participants.some((entry) => entry.id === payload.participant.id)
          ) {
            return nextBase;
          }
          return {
            ...nextBase,
            threads: updateThread(nextBase.threads, payload.threadId, {
              participants: [...thread.participants, payload.participant],
              updatedAt: payload.updatedAt,
            }),
          };
        }),
      );

    case "thread.participant-updated":
      return decodeForEvent(
        ThreadParticipantUpdatedPayload,
        event.payload,
        event.type,
        "payload",
      ).pipe(
        Effect.map((payload) => {
          const thread = nextBase.threads.find((entry) => entry.id === payload.threadId);
          if (thread === undefined) {
            return nextBase;
          }
          const { participants, agentRole, mainParticipantId } = applyRoomAgentUpdate(
            thread,
            payload,
          );
          const { agentRole: _previous, mainParticipantId: _previousMain, ...rest } = thread;
          const next: OrchestrationThread = {
            ...rest,
            participants,
            ...(agentRole !== undefined ? { agentRole } : {}),
            ...(mainParticipantId !== undefined ? { mainParticipantId } : {}),
            updatedAt: payload.updatedAt,
          };
          return {
            ...nextBase,
            threads: nextBase.threads.map((entry) => (entry.id === thread.id ? next : entry)),
          };
        }),
      );

    case "thread.side-turn-started":
      return decodeForEvent(
        ThreadSideTurnStartedPayload,
        event.payload,
        event.type,
        "payload",
      ).pipe(
        Effect.map((payload) => {
          const thread = nextBase.threads.find((entry) => entry.id === payload.threadId);
          const sideTurns = thread === undefined ? [] : liveSideTurns(thread);
          // Seen twice (a replay), it is already live.
          if (sideTurns.some((entry) => entry.sideTurnId === payload.sideTurn.sideTurnId)) {
            return nextBase;
          }
          return {
            ...nextBase,
            threads: updateThread(nextBase.threads, payload.threadId, {
              ...withSideTurns([
                ...sideTurns,
                { ...payload.sideTurn, modelSelection: payload.modelSelection },
              ]),
              updatedAt: event.occurredAt,
            }),
          };
        }),
      );

    case "thread.side-turn-running":
      return decodeForEvent(
        ThreadSideTurnRunningPayload,
        event.payload,
        event.type,
        "payload",
      ).pipe(
        Effect.map((payload) =>
          updateSideTurnStatus(nextBase, payload.threadId, payload.sideTurnId, (status) =>
            status === "cancelling" ? "cancelling" : "running",
          ),
        ),
      );

    case "thread.side-turn-interrupt-requested":
      return decodeForEvent(
        ThreadSideTurnInterruptRequestedPayload,
        event.payload,
        event.type,
        "payload",
      ).pipe(
        Effect.map((payload) =>
          updateSideTurnStatus(nextBase, payload.threadId, payload.sideTurnId, () => "cancelling"),
        ),
      );

    case "thread.side-turn-settled":
      return decodeForEvent(
        ThreadSideTurnSettledPayload,
        event.payload,
        event.type,
        "payload",
      ).pipe(
        Effect.map((payload) => {
          const thread = nextBase.threads.find((entry) => entry.id === payload.threadId);
          const sideTurns = thread === undefined ? [] : liveSideTurns(thread);
          if (!sideTurns.some((entry) => entry.sideTurnId === payload.sideTurnId)) {
            return nextBase;
          }
          return {
            ...nextBase,
            threads: updateThread(nextBase.threads, payload.threadId, {
              ...withSideTurns(
                sideTurns.filter((entry) => entry.sideTurnId !== payload.sideTurnId),
              ),
              updatedAt: event.occurredAt,
            }),
          };
        }),
      );

    case "thread.room-context-recorded":
      return decodeForEvent(
        ThreadRoomContextRecordedPayload,
        event.payload,
        event.type,
        "payload",
      ).pipe(
        Effect.map((payload) => {
          const thread = nextBase.threads.find((entry) => entry.id === payload.threadId);
          if (thread === undefined) {
            return nextBase;
          }
          return {
            ...nextBase,
            threads: updateThread(nextBase.threads, payload.threadId, {
              roomContext: { ...(thread.roomContext ?? {}), [payload.agentKey]: payload.cursor },
            }),
          };
        }),
      );

    case "thread.sent-model-recorded":
      return decodeForEvent(
        ThreadSentModelRecordedPayload,
        event.payload,
        event.type,
        "payload",
      ).pipe(
        Effect.map((payload) => {
          const thread = nextBase.threads.find((entry) => entry.id === payload.threadId);
          if (thread === undefined) {
            return nextBase;
          }
          return {
            ...nextBase,
            threads: updateThread(nextBase.threads, payload.threadId, {
              sentModels: {
                ...(thread.sentModels ?? {}),
                [payload.agentKey]: payload.modelSelection,
              },
            }),
          };
        }),
      );

    case "thread.agent-request-submitted":
      return decodeForEvent(
        ThreadAgentRequestSubmittedPayload,
        event.payload,
        event.type,
        "payload",
      ).pipe(
        Effect.map((payload) =>
          updateAgentRequests(nextBase, payload.threadId, (state) =>
            agentRequestStateOn.submitted(state, payload.request),
          ),
        ),
      );

    case "thread.agent-request-updated":
      return decodeForEvent(
        ThreadAgentRequestUpdatedPayload,
        event.payload,
        event.type,
        "payload",
      ).pipe(
        Effect.map((payload) => {
          const next = updateAgentRequests(nextBase, payload.threadId, (state) =>
            agentRequestStateOn.updated(state, payload),
          );
          const inviteChoice = payload.inviteChoice;
          const thread = next.threads.find((entry) => entry.id === payload.threadId);
          if (inviteChoice === undefined || thread === undefined) {
            return next;
          }
          // The user's answer to an invite stays on its request message.
          return {
            ...next,
            threads: updateThread(next.threads, payload.threadId, {
              messages: thread.messages.map((message) => {
                if (message.id !== inviteChoice.requestMessageId) return message;
                const invite = withInviteChoice(message.invite, inviteChoice);
                return invite === undefined ? message : { ...message, invite };
              }),
            }),
          };
        }),
      );

    case "thread.agent-request-settled":
      return decodeForEvent(
        ThreadAgentRequestSettledPayload,
        event.payload,
        event.type,
        "payload",
      ).pipe(
        Effect.map((payload) => {
          const next = updateAgentRequests(nextBase, payload.threadId, (state) =>
            agentRequestStateOn.settled(state, payload.requestId, payload.outcome),
          );
          const thread = next.threads.find((entry) => entry.id === payload.threadId);
          if (thread === undefined) {
            return next;
          }
          // The outcome stays on the request's message after the request is gone.
          return {
            ...next,
            threads: updateThread(next.threads, payload.threadId, {
              messages: thread.messages.map((message) =>
                message.id === payload.requestMessageId
                  ? {
                      ...message,
                      requestOutcome: payload.outcome,
                      ...(payload.notSent ? { notSent: true as const } : {}),
                      ...(payload.error !== undefined ? { requestError: payload.error } : {}),
                    }
                  : message,
              ),
            }),
          };
        }),
      );

    case "thread.agent-requests-held":
      return decodeForEvent(
        ThreadAgentRequestsHeldPayload,
        event.payload,
        event.type,
        "payload",
      ).pipe(
        Effect.map((payload) =>
          updateAgentRequests(nextBase, payload.threadId, (state) =>
            agentRequestStateOn.held(state, payload.chainEpoch, {
              keepHold: payload.keepHold === true,
            }),
          ),
        ),
      );

    case "thread.agent-requests-reset":
      return decodeForEvent(
        ThreadAgentRequestsResetPayload,
        event.payload,
        event.type,
        "payload",
      ).pipe(
        Effect.map((payload) =>
          updateAgentRequests(nextBase, payload.threadId, agentRequestStateOn.reset),
        ),
      );

    case "thread.child-request-submitted":
      return decodeForEvent(
        ThreadChildRequestSubmittedPayload,
        event.payload,
        event.type,
        "payload",
      ).pipe(
        Effect.map((payload) =>
          updateChildRequests(nextBase, payload.threadId, (state) =>
            childRequestStateOn.submitted(state, payload.request),
          ),
        ),
      );

    case "thread.child-request-updated":
      return decodeForEvent(
        ThreadChildRequestUpdatedPayload,
        event.payload,
        event.type,
        "payload",
      ).pipe(
        Effect.map((payload) =>
          updateChildRequests(nextBase, payload.threadId, (state) =>
            childRequestStateOn.updated(state, payload),
          ),
        ),
      );

    case "thread.child-request-settled":
      return decodeForEvent(
        ThreadChildRequestSettledPayload,
        event.payload,
        event.type,
        "payload",
      ).pipe(
        Effect.map((payload) =>
          updateChildRequests(nextBase, payload.threadId, (state) =>
            childRequestStateOn.settled(state, payload.requestId, payload.note),
          ),
        ),
      );

    case "thread.child-notes-delivered":
      return decodeForEvent(
        ThreadChildNotesDeliveredPayload,
        event.payload,
        event.type,
        "payload",
      ).pipe(
        Effect.map((payload) =>
          updateChildRequests(nextBase, payload.threadId, (state) =>
            childRequestStateOn.notesDelivered(state, payload.requestIds),
          ),
        ),
      );

    case "thread.child-deliveries-cancelled":
      return decodeForEvent(
        ThreadChildDeliveriesCancelledPayload,
        event.payload,
        event.type,
        "payload",
      ).pipe(
        Effect.map((payload) =>
          updateChildRequests(nextBase, payload.threadId, (state) =>
            childRequestStateOn.deliveriesCancelled(state, payload.deliveryEpoch),
          ),
        ),
      );

    case "thread.child-requests-reset":
      return decodeForEvent(
        ThreadChildRequestsResetPayload,
        event.payload,
        event.type,
        "payload",
      ).pipe(
        Effect.map((payload) =>
          updateChildRequests(nextBase, payload.threadId, (state) =>
            childRequestStateOn.reset(state, payload),
          ),
        ),
      );

    case "thread.lead-pass-recorded":
      return decodeForEvent(
        ThreadLeadPassRecordedPayload,
        event.payload,
        event.type,
        "payload",
      ).pipe(
        Effect.map((payload) => {
          if (payload.peerFeedback) return updatePeerMessages(nextBase, { ...event, payload });
          const next = updateChildRequests(nextBase, payload.threadId, (state) =>
            childRequestStateOn.leadPass(state, payload),
          );
          // Refused right before it reached the agent: the message never ran.
          if (payload.kind !== "not-run") return next;
          const thread = next.threads.find((entry) => entry.id === payload.threadId);
          return thread === undefined
            ? next
            : {
                ...next,
                threads: updateThread(next.threads, payload.threadId, {
                  messages: thread.messages.map((message) =>
                    message.id === payload.messageId
                      ? { ...message, notSent: true as const }
                      : message,
                  ),
                }),
              };
        }),
      );

    case "thread.remote-child-updated":
      return decodeForEvent(
        ThreadRemoteChildUpdatedPayload,
        event.payload,
        event.type,
        "payload",
      ).pipe(
        Effect.map((payload) =>
          updateChildRequests(nextBase, payload.threadId, (state) =>
            childRequestStateOn.remoteChildUpdated(state, payload.child, payload.removed),
          ),
        ),
      );

    case "thread.remote-cancel-queued":
      return decodeForEvent(
        ThreadRemoteCancelQueuedPayload,
        event.payload,
        event.type,
        "payload",
      ).pipe(
        Effect.map((payload) =>
          updateChildRequests(nextBase, payload.threadId, (state) =>
            childRequestStateOn.remoteCancelQueued(state, payload.cancel),
          ),
        ),
      );

    case "thread.remote-cancels-delivered":
      return decodeForEvent(
        ThreadRemoteCancelsDeliveredPayload,
        event.payload,
        event.type,
        "payload",
      ).pipe(
        Effect.map((payload) =>
          updateChildRequests(nextBase, payload.threadId, (state) =>
            childRequestStateOn.remoteCancelsDelivered(state, payload.requestIds),
          ),
        ),
      );

    // Moving a thread to a linked computer: its queued move, its move and
    // its last outcome (@threadlines/shared/threadMoveProjection, shared with the SQLite
    // projection).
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
      const thread = nextBase.threads.find((entry) => entry.id === event.payload.threadId);
      if (thread === undefined) return Effect.succeed(nextBase);
      const state = {
        move: thread.move ?? null,
        pendingMove: thread.pendingMove ?? null,
        lastMoveOutcome: thread.lastMoveOutcome ?? null,
      };
      const next = nextThreadMoveState(state, event);
      if (next === state) return Effect.succeed(nextBase);
      return Effect.succeed({
        ...nextBase,
        threads: updateThread(nextBase.threads, thread.id, next),
      });
    }

    // What a move that didn't happen owes the thread back, or that it's paid.
    case "thread.move-restore-set":
      return decodeForEvent(ThreadMoveRestoreSetPayload, event.payload, event.type, "payload").pipe(
        Effect.map((payload) => ({
          ...nextBase,
          threads: updateThread(nextBase.threads, payload.threadId, {
            moveRestoreOwed: payload.moveRestoreOwed,
          }),
        })),
      );

    case "thread.history-seed-delivered":
      return decodeForEvent(
        ThreadHistorySeedDeliveredPayload,
        event.payload,
        event.type,
        "payload",
      ).pipe(
        Effect.map((payload) => {
          // A room agent's carried session proved itself: only its own record changes.
          if (payload.participantId !== undefined) {
            const thread = nextBase.threads.find((entry) => entry.id === payload.threadId);
            if (thread === undefined || payload.nativeSession === undefined) return nextBase;
            return {
              ...nextBase,
              threads: updateThread(nextBase.threads, payload.threadId, {
                participants: applyRoomAgentUpdate(thread, {
                  participantId: payload.participantId,
                  nativeSession: payload.nativeSession,
                }).participants,
              }),
            };
          }
          return {
            ...nextBase,
            threads: updateThread(nextBase.threads, payload.threadId, {
              historySeedOwed: false,
              historySeedMessageId: payload.messageId,
              ...(payload.nativeSession !== undefined
                ? { nativeSession: payload.nativeSession }
                : {}),
            }),
          };
        }),
      );

    // Neither moves `updatedAt`: a handed-back answer and a family change
    // are not work on the child.
    case "thread.handed-back":
      return decodeForEvent(ThreadHandedBackPayload, event.payload, event.type, "payload").pipe(
        Effect.map((payload) => {
          const owedReport = payload.owedReport;
          const withOwed =
            owedReport === undefined
              ? nextBase
              : updateChildRequests(nextBase, payload.threadId, (state) =>
                  childRequestStateOn.owedRemoved(state, owedReport),
                );
          return {
            ...withOwed,
            threads: updateThread(withOwed.threads, payload.threadId, {
              handedBackAt: payload.handedBackAt,
              handedBackTurnId: payload.turnId,
            }),
          };
        }),
      );

    case "thread.child-report-dropped":
      return decodeForEvent(
        ThreadChildReportDroppedPayload,
        event.payload,
        event.type,
        "payload",
      ).pipe(
        Effect.map((payload) =>
          updateChildRequests(nextBase, payload.threadId, (state) =>
            childRequestStateOn.owedRemoved(state, payload.owed),
          ),
        ),
      );

    // Where the user put a thread in the sidebar: neither is work on it, so
    // neither moves the thread's `updatedAt`.
    case "thread.placed":
      return decodeForEvent(ThreadPlacedPayload, event.payload, event.type, "payload").pipe(
        Effect.map((payload) => ({
          ...nextBase,
          threads: updateThread(nextBase.threads, payload.threadId, {
            placedUnderThreadId: payload.underThreadId,
          }),
        })),
      );

    case "thread.child-order-set":
      return decodeForEvent(ThreadChildOrderSetPayload, event.payload, event.type, "payload").pipe(
        Effect.map((payload) => ({
          ...nextBase,
          threads: updateThread(nextBase.threads, payload.threadId, {
            childOrder: payload.childOrder,
          }),
        })),
      );

    case "thread.parent-attachment-set":
      return decodeForEvent(
        ThreadParentAttachmentSetPayload,
        event.payload,
        event.type,
        "payload",
      ).pipe(
        Effect.map((payload) => {
          // A moved attachment epoch: nothing the thread owed is owed any more.
          const thread = nextBase.threads.find((entry) => entry.id === payload.threadId);
          const withOwed =
            thread !== undefined && thread.parentAttachmentEpoch !== payload.attachmentEpoch
              ? updateChildRequests(nextBase, payload.threadId, childRequestStateOn.owedCleared)
              : nextBase;
          return {
            ...withOwed,
            threads: updateThread(withOwed.threads, payload.threadId, {
              attachedToParent: payload.attached,
              ...(payload.attached ? { stopsWithParent: undefined } : {}),
              parentAttachmentEpoch: payload.attachmentEpoch,
              // Taken back by the thread that started it over a link, which
              // moved here (ThreadAdoptedFromLink): this computer's child now.
              ...(payload.adoptedBy !== undefined
                ? {
                    parentThreadId: payload.adoptedBy.parentThreadId,
                    parentTurnId: null,
                    remoteOrigin: null,
                    adoptedFromLink: payload.adoptedBy.fromLink,
                  }
                : {}),
            }),
          };
        }),
      );

    case "thread.participant-removed":
      return decodeForEvent(
        ThreadParticipantRemovedPayload,
        event.payload,
        event.type,
        "payload",
      ).pipe(
        Effect.map((payload) => {
          const thread = nextBase.threads.find((entry) => entry.id === payload.threadId);
          if (thread === undefined) {
            return nextBase;
          }
          const { mainParticipantId: _clearedMain, ...withoutMain } = thread;
          const clearedMain = thread.mainParticipantId === payload.participantId;
          const nextThread: OrchestrationThread = {
            ...(clearedMain ? withoutMain : thread),
            participants: thread.participants.map((entry) =>
              entry.id === payload.participantId && entry.leftAt === null
                ? { ...entry, leftAt: payload.updatedAt }
                : entry,
            ),
            updatedAt: payload.updatedAt,
          };
          return {
            ...nextBase,
            threads: nextBase.threads.map((entry) => (entry.id === thread.id ? nextThread : entry)),
          };
        }),
      );

    // A room agent's model follows the composer the same way the thread's own
    // agent's does, but it lives on the participant, not the thread.
    case "thread.turn-start-requested":
      return decodeForEvent(
        ThreadTurnStartRequestedPayload,
        event.payload,
        event.type,
        "payload",
      ).pipe(
        Effect.map((payload) => {
          const participantId = payload.participantId ?? null;
          const modelSelection = payload.modelSelection;
          const thread = nextBase.threads.find((entry) => entry.id === payload.threadId);
          if (thread === undefined) {
            return nextBase;
          }
          const participants =
            participantId === null || modelSelection === undefined
              ? thread.participants
              : thread.participants.map((entry) =>
                  entry.id === participantId ? { ...entry, modelSelection } : entry,
                );
          const updated = {
            ...nextBase,
            threads: updateThread(nextBase.threads, payload.threadId, {
              participants,
              // The user here took a thread that moved here over: its fence lifts.
              ...(payload.liftsMoveFence === true
                ? {
                    movedFrom: movedFromAfter(thread.movedFrom, { liftsFence: true }),
                    adoptedFromLink: adoptedFromLinkAfterLift(thread.adoptedFromLink),
                  }
                : {}),
              // What the turn is sent with, and its messages stamped with.
              sentModels: recordTurnModel(
                { ...thread, participants },
                participantId,
                modelSelection,
              ),
              // Outside text reaches this agent: its tools are limited until
              // it starts fresh (docs/design/assistants.md, step 3).
              ...(payload.fromOutside !== undefined
                ? {
                    outsideWork: markOutsideWork(
                      thread.outsideWork,
                      participantId,
                      payload.fromOutside,
                      payload.createdAt,
                    ),
                  }
                : {}),
            }),
          };
          // A turn that owes the parent a report: see OwedChildReport.
          const owes = payload.owesReport;
          return owes === undefined
            ? updated
            : updateChildRequests(updated, payload.threadId, (state) =>
                childRequestStateOn.owedAdded(state, {
                  messageId: payload.messageId,
                  ...owes,
                  createdAt: payload.createdAt,
                }),
              );
        }),
      );

    // An outside answer reaches the agent that asked: see turn-start-requested.
    case "thread.user-input-response-requested":
      return decodeForEvent(
        ThreadUserInputResponseRequestedPayload,
        event.payload,
        event.type,
        "payload",
      ).pipe(
        Effect.map((payload) => {
          const thread = nextBase.threads.find((entry) => entry.id === payload.threadId);
          if (thread === undefined || payload.fromOutside === undefined) {
            return nextBase;
          }
          return {
            ...nextBase,
            threads: updateThread(nextBase.threads, payload.threadId, {
              outsideWork: markOutsideWork(
                thread.outsideWork,
                payload.participantId ?? null,
                payload.fromOutside,
                payload.createdAt,
              ),
            }),
          };
        }),
      );

    case "thread.outside-work-cleared":
      return decodeForEvent(
        ThreadOutsideWorkClearedPayload,
        event.payload,
        event.type,
        "payload",
      ).pipe(
        Effect.map((payload) => {
          const thread = nextBase.threads.find((entry) => entry.id === payload.threadId);
          if (thread === undefined) {
            return nextBase;
          }
          return {
            ...nextBase,
            threads: updateThread(nextBase.threads, payload.threadId, {
              outsideWork: clearOutsideWork(thread.outsideWork, payload.participantId),
            }),
          };
        }),
      );

    // Neither lifecycle event touches `updatedAt`: filing or reading a thread
    // is not work on it, and the inbox weighs these stamps against activity.
    case "thread.done-override-set":
      return decodeForEvent(
        ThreadDoneOverrideSetPayload,
        event.payload,
        event.type,
        "payload",
      ).pipe(
        Effect.map((payload) => ({
          ...nextBase,
          threads: updateThread(nextBase.threads, payload.threadId, {
            doneOverride: { state: payload.state, at: payload.at },
          }),
        })),
      );

    case "thread.seen-set":
      return decodeForEvent(ThreadSeenSetPayload, event.payload, event.type, "payload").pipe(
        Effect.map((payload) => ({
          ...nextBase,
          threads: updateThread(nextBase.threads, payload.threadId, {
            lastSeenAt: payload.at,
          }),
        })),
      );

    case "thread.meta-updated":
      return decodeForEvent(ThreadMetaUpdatedPayload, event.payload, event.type, "payload").pipe(
        Effect.map((payload) => ({
          ...nextBase,
          threads: updateThread(nextBase.threads, payload.threadId, {
            ...(payload.title !== undefined ? { title: payload.title } : {}),
            ...(payload.modelSelection !== undefined
              ? { modelSelection: payload.modelSelection }
              : {}),
            ...(payload.branch !== undefined ? { branch: payload.branch } : {}),
            ...(payload.worktreePath !== undefined ? { worktreePath: payload.worktreePath } : {}),
            ...(payload.worktreeOrigin !== undefined
              ? { worktreeOrigin: payload.worktreeOrigin }
              : {}),
            ...(payload.nativeSession !== undefined
              ? { nativeSession: payload.nativeSession }
              : {}),
            updatedAt: payload.updatedAt,
          }),
        })),
      );

    case "thread.runtime-mode-set":
      return decodeForEvent(ThreadRuntimeModeSetPayload, event.payload, event.type, "payload").pipe(
        Effect.map((payload) => ({
          ...nextBase,
          threads: updateThread(nextBase.threads, payload.threadId, {
            runtimeMode: payload.runtimeMode,
            updatedAt: payload.updatedAt,
          }),
        })),
      );

    case "thread.interaction-mode-set":
      return decodeForEvent(
        ThreadInteractionModeSetPayload,
        event.payload,
        event.type,
        "payload",
      ).pipe(
        Effect.map((payload) => ({
          ...nextBase,
          threads: updateThread(nextBase.threads, payload.threadId, {
            interactionMode: payload.interactionMode,
            updatedAt: payload.updatedAt,
          }),
        })),
      );

    case "thread.message-sent":
      return Effect.gen(function* () {
        const payload = yield* decodeForEvent(
          MessageSentPayloadSchema,
          event.payload,
          event.type,
          "payload",
        );
        const thread = nextBase.threads.find((entry) => entry.id === payload.threadId);
        if (!thread) {
          return nextBase;
        }

        const message: OrchestrationMessage = yield* decodeForEvent(
          OrchestrationMessage,
          {
            id: payload.messageId,
            eventSequence: event.sequence,
            role: payload.role,
            text: payload.text,
            ...(payload.attachments !== undefined ? { attachments: payload.attachments } : {}),
            ...(payload.skills !== undefined ? { skills: payload.skills } : {}),
            ...(payload.participantId !== undefined
              ? { participantId: payload.participantId }
              : {}),
            ...(payload.sideTurnId !== undefined ? { sideTurnId: payload.sideTurnId } : {}),
            ...(payload.fromAgent !== undefined ? { fromAgent: payload.fromAgent } : {}),
            ...(payload.requestId !== undefined ? { requestId: payload.requestId } : {}),
            ...(payload.requestKind !== undefined ? { requestKind: payload.requestKind } : {}),
            ...(payload.reviewInput !== undefined ? { reviewInput: payload.reviewInput } : {}),
            ...(payload.invite !== undefined ? { invite: payload.invite } : {}),
            ...(payload.fromThread !== undefined ? { fromThread: payload.fromThread } : {}),
            ...(payload.fromOutside !== undefined ? { fromOutside: payload.fromOutside } : {}),
            ...(payload.imported === true ? { imported: true } : {}),
            ...(payload.agentModels !== undefined ? { agentModels: payload.agentModels } : {}),
            ...(payload.composer !== undefined ? { composer: payload.composer } : {}),
            ...(payload.pastedRanges !== undefined ? { pastedRanges: payload.pastedRanges } : {}),
            ...(payload.headline !== undefined ? { headline: payload.headline } : {}),
            ...(payload.sentFrom !== undefined ? { sentFrom: payload.sentFrom } : {}),
            ...(payload.trigger !== undefined ? { trigger: payload.trigger } : {}),
            ...(payload.notSent === true ? { notSent: true as const } : {}),
            ...(payload.requestOutcome !== undefined
              ? { requestOutcome: payload.requestOutcome }
              : {}),
            ...(payload.requestError !== undefined ? { requestError: payload.requestError } : {}),
            ...(payload.afterMove === true ? { afterMove: true as const } : {}),
            ...(payload.pullRequestWatch === true ? { pullRequestWatch: true as const } : {}),
            ...(payload.requestCeiling !== undefined
              ? { requestCeiling: payload.requestCeiling }
              : {}),
            ...(payload.passBlocked === true ? { passBlocked: true as const } : {}),
            turnId: payload.turnId,
            streaming: payload.streaming,
            createdAt: payload.createdAt,
            updatedAt: payload.updatedAt,
          },
          event.type,
          "message",
        );

        // Streaming deltas almost always update the tail message; search from
        // the end and copy once instead of scanning/mapping the whole history.
        let existingIndex = -1;
        for (let i = thread.messages.length - 1; i >= 0; i -= 1) {
          if (thread.messages[i]?.id === message.id) {
            existingIndex = i;
            break;
          }
        }
        let cappedMessages: OrchestrationMessage[];
        if (existingIndex !== -1) {
          const entry = thread.messages[existingIndex]!;
          const updatedMessage: OrchestrationMessage = {
            ...entry,
            text: message.streaming
              ? `${entry.text}${message.text}`
              : message.text.length > 0
                ? message.text
                : entry.text,
            streaming: message.streaming,
            updatedAt: message.updatedAt,
            turnId: message.turnId,
            ...(message.attachments !== undefined ? { attachments: message.attachments } : {}),
            ...(message.skills !== undefined ? { skills: message.skills } : {}),
            ...keptAgentModels(entry, message),
            // Who wrote it is settled by the write that names it first.
            ...(entry.composer === undefined && message.composer !== undefined
              ? { composer: message.composer }
              : {}),
            ...(entry.pastedRanges === undefined && message.pastedRanges !== undefined
              ? { pastedRanges: message.pastedRanges }
              : {}),
            ...(message.headline !== undefined ? { headline: message.headline } : {}),
            ...(entry.sentFrom === undefined && message.sentFrom !== undefined
              ? { sentFrom: message.sentFrom }
              : {}),
            ...(entry.trigger === undefined && message.trigger !== undefined
              ? { trigger: message.trigger }
              : {}),
            ...(entry.notSent === true || message.notSent === true
              ? { notSent: true as const }
              : {}),
            ...(entry.afterMove === true || message.afterMove === true
              ? { afterMove: true as const }
              : {}),
            ...(entry.pullRequestWatch === true || message.pullRequestWatch === true
              ? { pullRequestWatch: true as const }
              : {}),
            ...(entry.requestCeiling === undefined && message.requestCeiling !== undefined
              ? { requestCeiling: message.requestCeiling }
              : {}),
            ...(entry.passBlocked === true || message.passBlocked === true
              ? { passBlocked: true as const }
              : {}),
          };
          const start =
            thread.messages.length > MAX_THREAD_MESSAGES
              ? thread.messages.length - MAX_THREAD_MESSAGES
              : 0;
          cappedMessages = thread.messages.slice(start);
          if (existingIndex >= start) {
            cappedMessages[existingIndex - start] = updatedMessage;
          }
        } else if (thread.messages.length >= MAX_THREAD_MESSAGES) {
          cappedMessages = [
            ...thread.messages.slice(thread.messages.length - MAX_THREAD_MESSAGES + 1),
            message,
          ];
        } else {
          cappedMessages = [...thread.messages, message];
        }

        const madeOwn =
          payload.role === "user" &&
          (payload.composer !== undefined || payload.sentFrom !== undefined);
        return {
          ...nextBase,
          threads: updateThread(nextBase.threads, payload.threadId, {
            messages: cappedMessages,
            ...(payload.role === "user" ? { scheduledAttention: payload.scheduledAttention } : {}),
            ...(madeOwn ? { stopsWithParent: undefined } : {}),
            updatedAt: event.occurredAt,
          }),
        };
      });

    case "thread.follow-up-submitted":
      return decodeForEvent(
        ThreadFollowUpSubmittedPayload,
        event.payload,
        event.type,
        "payload",
      ).pipe(
        Effect.map((payload) => ({
          ...nextBase,
          threads: updateThread(nextBase.threads, payload.threadId, {
            ...(payload.composer !== undefined || payload.sentFrom !== undefined
              ? { stopsWithParent: undefined }
              : {}),
            scheduledAttention: undefined,
            updatedAt: payload.createdAt,
          }),
        })),
      );

    case "thread.follow-up-accepted":
      return Effect.gen(function* () {
        const payload = yield* decodeForEvent(
          ThreadFollowUpAcceptedPayload,
          event.payload,
          event.type,
          "payload",
        );
        const thread = nextBase.threads.find((entry) => entry.id === payload.threadId);
        if (!thread) {
          return nextBase;
        }

        const message: OrchestrationMessage = yield* decodeForEvent(
          OrchestrationMessage,
          {
            id: payload.messageId,
            eventSequence: event.sequence,
            role: payload.role,
            text: payload.text,
            ...(payload.attachments !== undefined ? { attachments: payload.attachments } : {}),
            ...(payload.skills !== undefined ? { skills: payload.skills } : {}),
            ...(payload.participantId !== undefined
              ? { participantId: payload.participantId }
              : {}),
            ...(payload.agentModels !== undefined ? { agentModels: payload.agentModels } : {}),
            ...(payload.composer !== undefined ? { composer: payload.composer } : {}),
            ...(payload.pastedRanges !== undefined ? { pastedRanges: payload.pastedRanges } : {}),
            ...(payload.sentFrom !== undefined ? { sentFrom: payload.sentFrom } : {}),
            ...(payload.fromOutside !== undefined ? { fromOutside: payload.fromOutside } : {}),
            turnId: payload.turnId,
            streaming: false,
            createdAt: payload.createdAt,
            updatedAt: payload.createdAt,
          },
          event.type,
          "message",
        );

        const existingMessage = thread.messages.find((entry) => entry.id === message.id);
        const messages = existingMessage
          ? thread.messages.map((entry) =>
              entry.id === message.id
                ? {
                    ...message,
                    eventSequence: entry.eventSequence,
                    ...keptAgentModels(entry, message),
                    // Where it was sent from is settled by the write that names it first.
                    ...(entry.sentFrom !== undefined ? { sentFrom: entry.sentFrom } : {}),
                  }
                : entry,
            )
          : [...thread.messages, message];

        return {
          ...nextBase,
          threads: updateThread(nextBase.threads, payload.threadId, {
            messages: messages.slice(-MAX_THREAD_MESSAGES),
            scheduledAttention: undefined,
            ...(payload.composer !== undefined || payload.sentFrom !== undefined
              ? { stopsWithParent: undefined }
              : {}),
            updatedAt: payload.createdAt,
          }),
        };
      });

    case "thread.follow-up-queued":
      return decodeForEvent(ThreadFollowUpQueuedPayload, event.payload, event.type, "payload").pipe(
        Effect.map((payload) => {
          const thread = nextBase.threads.find((entry) => entry.id === payload.threadId);
          if (!thread) {
            return nextBase;
          }
          return {
            ...nextBase,
            threads: updateThread(nextBase.threads, payload.threadId, {
              queuedFollowUps: withQueuedFollowUp(thread.queuedFollowUps ?? [], payload.followUp),
              ...(payload.followUp.composer !== undefined || payload.followUp.sentFrom !== undefined
                ? { stopsWithParent: undefined }
                : {}),
              updatedAt: payload.followUp.createdAt,
            }),
          };
        }),
      );

    case "thread.follow-up-unqueued":
      return decodeForEvent(
        ThreadFollowUpUnqueuedPayload,
        event.payload,
        event.type,
        "payload",
      ).pipe(
        Effect.map((payload) => {
          const thread = nextBase.threads.find((entry) => entry.id === payload.threadId);
          if (!thread) {
            return nextBase;
          }
          return {
            ...nextBase,
            threads: updateThread(nextBase.threads, payload.threadId, {
              queuedFollowUps: (thread.queuedFollowUps ?? []).filter(
                (queued) => queued.messageId !== payload.messageId,
              ),
              messages: thread.messages.map((message) =>
                withUnqueuedAgentMessage(message, payload),
              ),
            }),
          };
        }),
      );

    // Closing a notice is not work on the thread, so `updatedAt` stays.
    case "thread.error-dismissed":
      return decodeForEvent(ThreadErrorDismissedPayload, event.payload, event.type, "payload").pipe(
        Effect.map((payload) => {
          const session = nextBase.threads.find((entry) => entry.id === payload.threadId)?.session;
          return session == null ||
            session.lastError !== payload.lastError ||
            (session.lastErrorAt ?? null) !== payload.lastErrorAt
            ? nextBase
            : {
                ...nextBase,
                threads: updateThread(nextBase.threads, payload.threadId, {
                  session: { ...session, lastErrorDismissedAt: payload.dismissedAt },
                }),
              };
        }),
      );

    case "thread.message-picture-removed":
      return decodeForEvent(
        ThreadMessagePictureRemovedPayload,
        event.payload,
        event.type,
        "payload",
      ).pipe(
        Effect.map((payload) => {
          const thread = nextBase.threads.find((entry) => entry.id === payload.threadId);
          if (thread === undefined) return nextBase;
          return {
            ...nextBase,
            threads: updateThread(nextBase.threads, payload.threadId, {
              messages: thread.messages.map((message) =>
                message.id === payload.messageId
                  ? withoutPicture(message, payload.attachmentId)
                  : message,
              ),
            }),
          };
        }),
      );

    // A continue the user's own message overtook never reached the agent.
    case "thread.continue-at-reset-skipped":
      return decodeForEvent(
        ThreadContinueAtResetSkippedPayload,
        event.payload,
        event.type,
        "payload",
      ).pipe(
        Effect.map((payload) => {
          const thread = nextBase.threads.find((entry) => entry.id === payload.threadId);
          if (thread === undefined) return nextBase;
          return {
            ...nextBase,
            threads: updateThread(nextBase.threads, payload.threadId, {
              messages: thread.messages.map((message) =>
                message.id === payload.messageId ? { ...message, notSent: true as const } : message,
              ),
            }),
          };
        }),
      );

    // Waiting to continue is not work on the thread either.
    // Stop names the turn it is for: no usage limit brings that turn back
    // (OrchestrationSession.stopRequestedTurnId).
    case "thread.turn-interrupt-requested":
    case "thread.session-stop-requested":
      return decodeForEvent(
        event.type === "thread.turn-interrupt-requested"
          ? ThreadTurnInterruptRequestedPayload
          : ThreadSessionStopRequestedPayload,
        event.payload,
        event.type,
        "payload",
      ).pipe(
        Effect.map((payload) => {
          const session = nextBase.threads.find((entry) => entry.id === payload.threadId)?.session;
          if (session == null || payload.stopsTurnId === undefined) {
            return nextBase;
          }
          return {
            ...nextBase,
            threads: updateThread(nextBase.threads, payload.threadId, {
              session: { ...session, stopRequestedTurnId: payload.stopsTurnId },
            }),
          };
        }),
      );

    case "thread.continue-at-reset-set":
      return decodeForEvent(
        ThreadContinueAtResetSetPayload,
        event.payload,
        event.type,
        "payload",
      ).pipe(
        Effect.map((payload) => {
          const session = nextBase.threads.find((entry) => entry.id === payload.threadId)?.session;
          if (session == null || (session.lastErrorAt ?? null) !== payload.lastErrorAt) {
            return nextBase;
          }
          const { continueAtReset: _previous, ...rest } = clearPendingSwitch(session);
          return {
            ...nextBase,
            threads: updateThread(nextBase.threads, payload.threadId, {
              session:
                payload.continueAtReset === null
                  ? rest
                  : { ...rest, continueAtReset: payload.continueAtReset },
            }),
          };
        }),
      );

    case "thread.session-set":
      return Effect.gen(function* () {
        const payload = yield* decodeForEvent(
          ThreadSessionSetPayload,
          event.payload,
          event.type,
          "payload",
        );
        const thread = nextBase.threads.find((entry) => entry.id === payload.threadId);
        if (!thread) {
          return nextBase;
        }

        const decodedSession: OrchestrationSession = yield* decodeForEvent(
          OrchestrationSession,
          payload.session,
          event.type,
          "session",
        );
        // An update that does not name the slot holder keeps the current one,
        // and one that leaves out the startup phase keeps that.
        const session: OrchestrationSession = {
          ...decodedSession,
          ...(decodedSession.participantId === undefined
            ? { participantId: thread.session?.participantId ?? null }
            : {}),
          ...(decodedSession.startup === undefined && thread.session?.startup != null
            ? { startup: thread.session.startup }
            : {}),
        };

        const owedReport = payload.owedReport;
        const binds = payload.owedReportBinds;
        const withOwed = updateChildRequests(nextBase, payload.threadId, (state) => {
          const added =
            owedReport === undefined ? state : childRequestStateOn.owedAdded(state, owedReport);
          return binds === undefined
            ? added
            : childRequestStateOn.owedBound(added, binds.messageId, binds.turnId);
        });
        const { refusedMove, turnStartedBy: startedBy } = payload;
        const namedStart = startedBy !== undefined && "messageId" in startedBy ? startedBy : null;
        const providerStart = startedBy !== undefined && "provider" in startedBy;
        const clearProviderInitiated = (
          turn: NonNullable<OrchestrationThread["latestTurn"]>,
        ): NonNullable<OrchestrationThread["latestTurn"]> => {
          if (turn.providerInitiated !== true) {
            return turn;
          }
          const { providerInitiated: _cleared, ...rest } = turn;
          return rest;
        };
        const latestTurn: OrchestrationThread["latestTurn"] =
          session.status === "running" && session.activeTurnId !== null
            ? (() => {
                const sameTurn = thread.latestTurn?.turnId === session.activeTurnId;
                const namedMatches =
                  namedStart !== null &&
                  (namedStart.turnId === undefined || namedStart.turnId === session.activeTurnId);
                const nextProviderInitiated = namedMatches
                  ? false
                  : sameTurn
                    ? thread.latestTurn?.providerInitiated === true
                    : providerStart;
                return {
                  turnId: session.activeTurnId,
                  state: "running",
                  requestedAt: sameTurn ? thread.latestTurn!.requestedAt : session.updatedAt,
                  startedAt: sameTurn
                    ? (thread.latestTurn!.startedAt ?? session.updatedAt)
                    : session.updatedAt,
                  completedAt: null,
                  assistantMessageId: sameTurn ? thread.latestTurn!.assistantMessageId : null,
                  ...(nextProviderInitiated ? { providerInitiated: true as const } : {}),
                };
              })()
            : (() => {
                const baseTurn =
                  thread.latestTurn !== null &&
                  namedStart !== null &&
                  namedStart.turnId === thread.latestTurn.turnId
                    ? clearProviderInitiated(thread.latestTurn)
                    : thread.latestTurn;
                return (session.status === "interrupted" || session.status === "stopped") &&
                  baseTurn?.state === "running"
                  ? {
                      ...baseTurn,
                      state: "interrupted",
                      startedAt: baseTurn.startedAt ?? session.updatedAt,
                      completedAt: baseTurn.completedAt ?? session.updatedAt,
                    }
                  : baseTurn;
              })();
        return {
          ...withOwed,
          threads: updateThread(withOwed.threads, payload.threadId, {
            session,
            latestTurn,
            scheduledAttention: attentionAfterSession(thread.scheduledAttention, payload),
            ...(refusedMove !== undefined
              ? { messages: thread.messages.map((entry) => withRefusedMove(entry, refusedMove)) }
              : {}),
            updatedAt: event.occurredAt,
          }),
        };
      });

    case "thread.realtime-state-set":
      return Effect.gen(function* () {
        const payload = yield* decodeForEvent(
          ThreadRealtimeStateSetPayload,
          event.payload,
          event.type,
          "payload",
        );
        return {
          ...nextBase,
          threads: updateThread(nextBase.threads, payload.threadId, {
            voiceActive: payload.active,
            updatedAt: payload.updatedAt,
          }),
        };
      });

    case "thread.effective-cwd-set":
      return Effect.gen(function* () {
        const payload = yield* decodeForEvent(
          ThreadEffectiveCwdSetPayload,
          event.payload,
          event.type,
          "payload",
        );
        if (!nextBase.threads.some((entry) => entry.id === payload.threadId)) {
          return nextBase;
        }
        return {
          ...nextBase,
          threads: updateThread(nextBase.threads, payload.threadId, {
            ...effectiveCwdOf(payload),
            updatedAt: event.occurredAt,
          }),
        };
      });

    case "thread.check-backs-set":
      return Effect.gen(function* () {
        const payload = yield* decodeForEvent(
          ThreadCheckBacksSetPayload,
          event.payload,
          event.type,
          "payload",
        );
        const thread = nextBase.threads.find((entry) => entry.id === payload.threadId);
        if (!thread) {
          return nextBase;
        }
        return {
          ...nextBase,
          threads: updateThread(nextBase.threads, payload.threadId, {
            checkBacks: replaceAgentCheckBacks(thread.checkBacks ?? [], payload),
            updatedAt: event.occurredAt,
          }),
        };
      });

    case "thread.goal-state-set":
      return Effect.gen(function* () {
        const payload = yield* decodeForEvent(
          ThreadGoalStateSetPayload,
          event.payload,
          event.type,
          "payload",
        );
        if (!nextBase.threads.some((entry) => entry.id === payload.threadId)) {
          return nextBase;
        }
        return {
          ...nextBase,
          threads: updateThread(nextBase.threads, payload.threadId, {
            goal: payload.goal,
            updatedAt: event.occurredAt,
          }),
        };
      });

    case "thread.proposed-plan-upserted":
      return Effect.gen(function* () {
        const payload = yield* decodeForEvent(
          ThreadProposedPlanUpsertedPayload,
          event.payload,
          event.type,
          "payload",
        );
        const thread = nextBase.threads.find((entry) => entry.id === payload.threadId);
        if (!thread) {
          return nextBase;
        }

        const existingPlan = thread.proposedPlans.find(
          (entry) => entry.id === payload.proposedPlan.id,
        );
        const proposedPlans = [
          ...thread.proposedPlans.filter((entry) => entry.id !== payload.proposedPlan.id),
          {
            ...payload.proposedPlan,
            eventSequence: existingPlan ? existingPlan.eventSequence : event.sequence,
          },
        ]
          .toSorted(compareTranscriptOrder)
          .slice(-MAX_THREAD_PROPOSED_PLANS);

        return {
          ...nextBase,
          threads: updateThread(nextBase.threads, payload.threadId, {
            proposedPlans,
            updatedAt: event.occurredAt,
          }),
        };
      });

    case "thread.page-published":
      return decodeForEvent(ThreadPagePublishedPayload, event.payload, event.type, "payload").pipe(
        Effect.map((payload) => {
          const thread = nextBase.threads.find((entry) => entry.id === payload.threadId);
          if (!thread) {
            return nextBase;
          }
          return {
            ...nextBase,
            threads: updateThread(nextBase.threads, payload.threadId, {
              // No updatedAt bump: the SQL thread row keeps its own, and a page
              // is part of a turn whose messages already move the thread.
              pages: applyAgentPagePublication(thread.pages ?? [], payload.page, {
                sequence: event.sequence,
                occurredAt: event.occurredAt,
              }),
            }),
          };
        }),
      );

    // Agents' settings changes. No updatedAt bump: a card is not work on the thread.
    case "thread.settings-change-requested":
      return decodeForEvent(
        ThreadSettingsChangeRequestedPayload,
        event.payload,
        event.type,
        "payload",
      ).pipe(Effect.map((payload) => updateSettingsRequests(nextBase, { ...event, payload })));

    case "thread.settings-change-claimed":
      return decodeForEvent(
        ThreadSettingsChangeClaimedPayload,
        event.payload,
        event.type,
        "payload",
      ).pipe(Effect.map((payload) => updateSettingsRequests(nextBase, { ...event, payload })));

    case "thread.settings-change-settled":
      return decodeForEvent(
        ThreadSettingsChangeSettledPayload,
        event.payload,
        event.type,
        "payload",
      ).pipe(Effect.map((payload) => updateSettingsRequests(nextBase, { ...event, payload })));

    case "thread.settings-change-device-reported":
      return decodeForEvent(
        ThreadSettingsChangeDeviceReportedPayload,
        event.payload,
        event.type,
        "payload",
      ).pipe(Effect.map((payload) => updateSettingsRequests(nextBase, { ...event, payload })));

    case "thread.settings-change-notes-delivered":
      return decodeForEvent(
        ThreadSettingsChangeNotesDeliveredPayload,
        event.payload,
        event.type,
        "payload",
      ).pipe(Effect.map((payload) => updateSettingsRequests(nextBase, { ...event, payload })));

    case "thread.peer-message-proposed":
      return decodeForEvent(
        ThreadPeerMessageProposedPayload,
        event.payload,
        event.type,
        "payload",
      ).pipe(Effect.map((payload) => updatePeerMessages(nextBase, { ...event, payload })));

    case "thread.peer-message-resolved":
      return decodeForEvent(
        ThreadPeerMessageResolvedPayload,
        event.payload,
        event.type,
        "payload",
      ).pipe(Effect.map((payload) => updatePeerMessages(nextBase, { ...event, payload })));

    case "thread.peer-message-received":
      return decodeForEvent(
        ThreadPeerMessageReceivedPayload,
        event.payload,
        event.type,
        "payload",
      ).pipe(Effect.map((payload) => updatePeerMessages(nextBase, { ...event, payload })));

    case "thread.peer-message-notes-delivered":
      return decodeForEvent(
        ThreadPeerMessageNotesDeliveredPayload,
        event.payload,
        event.type,
        "payload",
      ).pipe(Effect.map((payload) => updatePeerMessages(nextBase, { ...event, payload })));

    case "thread.verification-requested":
      return decodeForEvent(
        ThreadVerificationRequestedPayload,
        event.payload,
        event.type,
        "payload",
      ).pipe(Effect.map((payload) => updateVerification(nextBase, { ...event, payload })));

    case "thread.verification-started":
      return decodeForEvent(
        ThreadVerificationStartedPayload,
        event.payload,
        event.type,
        "payload",
      ).pipe(Effect.map((payload) => updateVerification(nextBase, { ...event, payload })));

    case "thread.verification-finished":
      return decodeForEvent(
        ThreadVerificationFinishedPayload,
        event.payload,
        event.type,
        "payload",
      ).pipe(Effect.map((payload) => updateVerification(nextBase, { ...event, payload })));

    case "thread.verification-skipped":
      return decodeForEvent(
        ThreadVerificationSkippedPayload,
        event.payload,
        event.type,
        "payload",
      ).pipe(Effect.map((payload) => updateVerification(nextBase, { ...event, payload })));

    case "thread.verification-cancelled":
      return decodeForEvent(
        ThreadVerificationCancelledPayload,
        event.payload,
        event.type,
        "payload",
      ).pipe(Effect.map((payload) => updateVerification(nextBase, { ...event, payload })));

    case "thread.verification-retry-failed":
      return decodeForEvent(
        ThreadVerificationRetryFailedPayload,
        event.payload,
        event.type,
        "payload",
      ).pipe(Effect.map((payload) => updateVerification(nextBase, { ...event, payload })));

    case "thread.verification-pause-set":
      return decodeForEvent(
        ThreadVerificationPauseSetPayload,
        event.payload,
        event.type,
        "payload",
      ).pipe(Effect.map((payload) => updateVerification(nextBase, { ...event, payload })));

    // Agents' requests for keys. No updatedAt bump: a card is not work on the thread.
    case "thread.secret-request-created":
      return decodeForEvent(
        ThreadSecretRequestCreatedPayload,
        event.payload,
        event.type,
        "payload",
      ).pipe(Effect.map((payload) => updateSecretRequests(nextBase, { ...event, payload })));

    case "thread.secret-request-claimed":
      return decodeForEvent(
        ThreadSecretRequestClaimedPayload,
        event.payload,
        event.type,
        "payload",
      ).pipe(Effect.map((payload) => updateSecretRequests(nextBase, { ...event, payload })));

    case "thread.secret-request-settled":
      return decodeForEvent(
        ThreadSecretRequestSettledPayload,
        event.payload,
        event.type,
        "payload",
      ).pipe(Effect.map((payload) => updateSecretRequests(nextBase, { ...event, payload })));

    case "thread.secret-request-removed":
      return decodeForEvent(
        ThreadSecretRequestRemovedPayload,
        event.payload,
        event.type,
        "payload",
      ).pipe(Effect.map((payload) => updateSecretRequests(nextBase, { ...event, payload })));

    case "thread.secret-request-notes-delivered":
      return decodeForEvent(
        ThreadSecretRequestNotesDeliveredPayload,
        event.payload,
        event.type,
        "payload",
      ).pipe(Effect.map((payload) => updateSecretRequests(nextBase, { ...event, payload })));

    // Suggested commands. Like pages, no updatedAt bump: they belong to a turn
    // whose messages already move the thread.
    case "thread.command-requested":
      return decodeForEvent(
        ThreadCommandRequestedPayload,
        event.payload,
        event.type,
        "payload",
      ).pipe(
        Effect.map((payload) => {
          const thread = nextBase.threads.find((entry) => entry.id === payload.threadId);
          if (!thread) return nextBase;
          return {
            ...nextBase,
            threads: updateThread(nextBase.threads, payload.threadId, {
              commandRequests: applyCommandRequested(
                thread.commandRequests ?? [],
                payload.request,
                {
                  sequence: event.sequence,
                  occurredAt: event.occurredAt,
                },
              ),
            }),
          };
        }),
      );

    case "thread.command-request-dismissed":
      return decodeForEvent(
        ThreadCommandRequestDismissedPayload,
        event.payload,
        event.type,
        "payload",
      ).pipe(
        Effect.map((payload) => {
          const thread = nextBase.threads.find((entry) => entry.id === payload.threadId);
          if (!thread) return nextBase;
          return {
            ...nextBase,
            threads: updateThread(nextBase.threads, payload.threadId, {
              commandRequests: applyCommandRequestDismissed(
                thread.commandRequests ?? [],
                payload,
                event.occurredAt,
              ),
            }),
          };
        }),
      );

    case "thread.command-run-started":
      return decodeForEvent(
        ThreadCommandRunStartedPayload,
        event.payload,
        event.type,
        "payload",
      ).pipe(
        Effect.map((payload) => {
          const thread = nextBase.threads.find((entry) => entry.id === payload.threadId);
          if (!thread) return nextBase;
          return {
            ...nextBase,
            threads: updateThread(nextBase.threads, payload.threadId, {
              commandRuns: applyCommandRunStarted(thread.commandRuns ?? [], payload.run, {
                sequence: event.sequence,
                occurredAt: event.occurredAt,
              }),
            }),
          };
        }),
      );

    case "thread.command-run-updated":
      return decodeForEvent(
        ThreadCommandRunUpdatedPayload,
        event.payload,
        event.type,
        "payload",
      ).pipe(
        Effect.map((payload) => {
          const thread = nextBase.threads.find((entry) => entry.id === payload.threadId);
          if (!thread) return nextBase;
          return {
            ...nextBase,
            threads: updateThread(nextBase.threads, payload.threadId, {
              commandRuns: applyCommandRunProgress(
                thread.commandRuns ?? [],
                payload.progress,
                event.occurredAt,
              ),
            }),
          };
        }),
      );

    case "thread.turn-diff-completed":
      return Effect.gen(function* () {
        const payload = yield* decodeForEvent(
          ThreadTurnDiffCompletedPayload,
          event.payload,
          event.type,
          "payload",
        );
        const thread = nextBase.threads.find((entry) => entry.id === payload.threadId);
        if (!thread) {
          return nextBase;
        }

        const checkpoint = yield* decodeForEvent(
          OrchestrationCheckpointSummary,
          {
            turnId: payload.turnId,
            checkpointTurnCount: payload.checkpointTurnCount,
            checkpointRef: payload.checkpointRef,
            status: payload.status,
            files: payload.files,
            ...(payload.threadDiffStat !== undefined
              ? { threadDiffStat: payload.threadDiffStat }
              : {}),
            assistantMessageId: payload.assistantMessageId,
            completedAt: payload.completedAt,
          },
          event.type,
          "checkpoint",
        );

        // Do not let a placeholder (status "missing") overwrite a checkpoint
        // that has already been captured with a real git ref (status "ready").
        // ProviderRuntimeIngestion may fire multiple turn.diff.updated events
        // per turn; without this guard later placeholders would clobber the
        // real capture dispatched by CheckpointReactor.
        const existing = thread.checkpoints.find((entry) => entry.turnId === checkpoint.turnId);
        if (existing && existing.status !== "missing" && checkpoint.status === "missing") {
          return nextBase;
        }

        const checkpoints = [
          ...thread.checkpoints.filter((entry) => entry.turnId !== checkpoint.turnId),
          checkpoint,
        ]
          .toSorted((left, right) => left.checkpointTurnCount - right.checkpointTurnCount)
          .slice(-MAX_THREAD_CHECKPOINTS);
        const completesTurn = turnDiffEventCompletesTurn(thread, payload);
        const latestTurn = completesTurn
          ? {
              turnId: payload.turnId,
              state: checkpointStatusToLatestTurnState(payload.status),
              requestedAt:
                thread.latestTurn?.turnId === payload.turnId
                  ? thread.latestTurn.requestedAt
                  : payload.completedAt,
              startedAt:
                thread.latestTurn?.turnId === payload.turnId
                  ? (thread.latestTurn.startedAt ?? payload.completedAt)
                  : payload.completedAt,
              completedAt: payload.completedAt,
              assistantMessageId: payload.assistantMessageId,
              ...(thread.latestTurn?.turnId === payload.turnId &&
              thread.latestTurn.providerInitiated === true
                ? { providerInitiated: true as const }
                : {}),
            }
          : thread.latestTurn;

        return {
          ...nextBase,
          threads: updateThread(nextBase.threads, payload.threadId, {
            checkpoints,
            latestTurn,
            ...(completesTurn
              ? { scheduledAttention: attentionAfterEnd(thread.scheduledAttention, payload) }
              : {}),
            updatedAt: event.occurredAt,
          }),
        };
      });

    case "thread.turn-completed":
      return decodeForEvent(ThreadTurnCompletedPayload, event.payload, event.type, "payload").pipe(
        Effect.map((payload) => {
          const thread = nextBase.threads.find((entry) => entry.id === payload.threadId);
          // Only the turn still running settles: a late event for an older
          // turn, or one a checkpoint already ended, changes nothing.
          if (
            !thread?.latestTurn ||
            thread.latestTurn.turnId !== payload.turnId ||
            thread.latestTurn.state !== "running"
          ) {
            return nextBase;
          }
          return {
            ...nextBase,
            threads: updateThread(nextBase.threads, payload.threadId, {
              scheduledAttention: attentionAfterEnd(thread.scheduledAttention, payload),
              latestTurn: {
                ...thread.latestTurn,
                state: payload.state,
                completedAt: payload.completedAt,
              },
            }),
          };
        }),
      );

    case "thread.turn-diff-summary-updated":
      return Effect.gen(function* () {
        const payload = yield* decodeForEvent(
          ThreadTurnDiffSummaryUpdatedPayload,
          event.payload,
          event.type,
          "payload",
        );
        const thread = nextBase.threads.find((entry) => entry.id === payload.threadId);
        if (!thread) {
          return nextBase;
        }

        // Only refresh a checkpoint that already exists for this turn; the
        // placeholder/complete flow owns creation, turn counts, and status.
        const existing = thread.checkpoints.find((entry) => entry.turnId === payload.turnId);
        if (!existing) {
          return nextBase;
        }

        const checkpoints = thread.checkpoints.map((entry) =>
          entry.turnId === payload.turnId ? { ...entry, files: payload.files } : entry,
        );

        // Deliberately no updatedAt bump: summary refreshes stream many times
        // per turn and must not churn thread ordering or lifecycle state.
        return {
          ...nextBase,
          threads: updateThread(nextBase.threads, payload.threadId, {
            checkpoints,
          }),
        };
      });

    case "thread.diffstat-rebased":
      return decodeForEvent(
        ThreadDiffStatRebasedPayload,
        event.payload,
        event.type,
        "payload",
      ).pipe(
        Effect.map((payload) => {
          const thread = nextBase.threads.find((entry) => entry.id === payload.threadId);
          if (!thread) {
            return nextBase;
          }
          return {
            ...nextBase,
            threads: updateThread(nextBase.threads, payload.threadId, {
              // Clamped rather than assigned: the decider rejects backwards
              // baselines, so replaying an out-of-order event must not undo a
              // later rebase either.
              diffStatBaselineTurnCount: Math.max(
                thread.diffStatBaselineTurnCount,
                payload.baselineTurnCount,
              ),
              updatedAt: payload.occurredAt,
            }),
          };
        }),
      );

    case "thread.reverted":
      return decodeForEvent(ThreadRevertedPayload, event.payload, event.type, "payload").pipe(
        Effect.map((payload) => {
          const thread = nextBase.threads.find((entry) => entry.id === payload.threadId);
          if (!thread) {
            return nextBase;
          }

          const checkpoints = thread.checkpoints
            .filter((entry) => entry.checkpointTurnCount <= payload.turnCount)
            .toSorted((left, right) => left.checkpointTurnCount - right.checkpointTurnCount)
            .slice(-MAX_THREAD_CHECKPOINTS);
          const retainedTurnIds = new Set([
            ...checkpoints.map((checkpoint) => checkpoint.turnId),
            ...(payload.earlierTurnIds ?? []),
          ]);
          const reverted = revertThreadMessages(
            thread.messages,
            retainedTurnIds,
            payload.turnCount,
            payload,
          );
          const messages = reverted.messages.slice(-MAX_THREAD_MESSAGES);
          // Pages go with the messages of the turns that showed them, and so
          // do suggested commands and the runs started from them.
          const pages = retainTurnItemsAfterRevert(thread.pages ?? [], reverted);
          const commandRequests = retainTurnItemsAfterRevert(
            thread.commandRequests ?? [],
            reverted,
          );
          const commandRuns = retainTurnItemsAfterRevert(thread.commandRuns ?? [], reverted);
          const proposedPlans = retainThreadProposedPlansAfterRevert(
            thread.proposedPlans,
            retainedTurnIds,
          ).slice(-MAX_THREAD_PROPOSED_PLANS);
          const activities = retainThreadActivitiesAfterRevert(thread.activities, retainedTurnIds);
          const subagents = retainSubagentsAfterRevert(thread.subagents ?? [], retainedTurnIds);
          const verification = pruneVerificationRunsForRevert(thread.verification, retainedTurnIds);

          const latestCheckpoint = checkpoints.at(-1) ?? null;
          const latestTurn =
            latestCheckpoint === null
              ? null
              : {
                  turnId: latestCheckpoint.turnId,
                  state: checkpointStatusToLatestTurnState(latestCheckpoint.status),
                  requestedAt: latestCheckpoint.completedAt,
                  startedAt: latestCheckpoint.completedAt,
                  completedAt: latestCheckpoint.completedAt,
                  assistantMessageId: latestCheckpoint.assistantMessageId,
                };

          return {
            ...nextBase,
            threads: updateThread(nextBase.threads, payload.threadId, {
              checkpoints,
              messages,
              proposedPlans,
              pages,
              commandRequests,
              commandRuns,
              activities,
              subagents,
              ...(verification !== undefined ? { verification } : {}),
              latestTurn,
              scheduledAttention:
                latestTurn && latestTurn.turnId === thread.scheduledAttention?.turnId
                  ? thread.scheduledAttention
                  : undefined,
              // The send that gave a moved thread's agent the conversation
              // is undone: it is owed again.
              ...(revertOwesHistorySeed({
                movedHere: (thread.movedFrom ?? null) !== null,
                historySeedOwed: thread.historySeedOwed === true,
                seedMessageRemoved:
                  thread.historySeedMessageId === undefined
                    ? null
                    : thread.messages.some(
                        (message) => message.id === thread.historySeedMessageId,
                      ) &&
                      !reverted.messages.some(
                        (message) => message.id === thread.historySeedMessageId,
                      ),
                turnCount: payload.turnCount,
              })
                ? { historySeedOwed: true, historySeedMessageId: undefined }
                : {}),
              updatedAt: event.occurredAt,
            }),
          };
        }),
      );

    case "thread.workflow-run-recorded":
      return decodeForEvent(
        ThreadWorkflowRunRecordedPayload,
        event.payload,
        event.type,
        "payload",
      ).pipe(
        Effect.map((payload) => {
          const thread = nextBase.threads.find((entry) => entry.id === payload.threadId);
          if (!thread) {
            return nextBase;
          }
          return {
            ...nextBase,
            threads: updateThread(nextBase.threads, payload.threadId, {
              // This model keeps live runs only, for the decider (Stop, and
              // revert waits for them): a run leaves it when it ends. Finished
              // runs are history, read from the SQL projection.
              workflowRuns: applyWorkflowRunPatch(
                thread.workflowRuns ?? [],
                payload.patch,
                event.occurredAt,
                event.sequence,
              ).filter((run) => run.status === "running"),
            }),
          };
        }),
      );

    case "thread.activity-appended":
      return decodeForEvent(
        ThreadActivityAppendedPayload,
        event.payload,
        event.type,
        "payload",
      ).pipe(
        Effect.map((payload) => {
          const thread = nextBase.threads.find((entry) => entry.id === payload.threadId);
          if (!thread) {
            return nextBase;
          }

          let existingIndex = -1;
          for (let i = thread.activities.length - 1; i >= 0; i -= 1) {
            if (thread.activities[i]?.id === payload.activity.id) {
              existingIndex = i;
              break;
            }
          }
          const nextActivity = {
            ...payload.activity,
            eventSequence:
              existingIndex !== -1
                ? thread.activities[existingIndex]!.eventSequence
                : event.sequence,
          };
          const lastActivity = thread.activities.at(-1);
          const nextList =
            existingIndex === -1 &&
            (lastActivity === undefined || compareThreadActivities(lastActivity, nextActivity) <= 0)
              ? [...thread.activities, nextActivity]
              : [
                  ...thread.activities.filter((entry) => entry.id !== payload.activity.id),
                  nextActivity,
                ].toSorted(compareThreadActivities);
          const activities = retainThreadActivities(nextList, MAX_THREAD_ACTIVITIES);
          const subagents = projectSubagentActivity(thread.subagents ?? [], {
            ...payload.activity,
            eventSequence: event.sequence,
          });

          return {
            ...nextBase,
            threads: updateThread(nextBase.threads, payload.threadId, {
              activities,
              subagents,
              updatedAt: event.occurredAt,
            }),
          };
        }),
      );

    default:
      return Effect.succeed(nextBase);
  }
}
