import {
  DEFAULT_PROJECT_KIND,
  EMPTY_AGENT_REQUEST_STATE,
  EventId,
  LEAD_PASS_NOT_RUN_ACTIVITY_KIND,
  MessageId,
  type ModelSelection,
  type OrchestrationCommand,
  type OrchestrationContinueAtReset,
  type OrchestrationEvent,
  type OrchestrationMessage,
  type OrchestrationReadModel,
  type OrchestrationQueuedFollowUp,
  type OrchestrationRoomAgentTask,
  type OrchestrationSession,
  type OrchestrationSessionUsageLimit,
  type OrchestrationThread,
  type OutsideTurnOrigin,
  type OwedReportKey,
  type RestartedTurn,
  SIDE_ANSWER_OUTCOME_ACTIVITY_KIND,
  type SideTurnId,
  type SourceProposedPlanReference,
  TurnId,
  type ThreadId,
  type ThreadParticipantId,
  type VerificationRunId,
  PROVIDER_SEND_TURN_MAX_INPUT_CHARS,
  PROVIDER_SEND_TURN_MAX_SKILLS,
} from "@threadlines/contracts";
import { saferRuntimeMode } from "@threadlines/shared/runtimeMode";
import { threadLastActivityAt } from "@threadlines/shared/threadFiling";
import { sameProviderOptionSelections } from "@threadlines/shared/model";
import { sharesUsageHistory } from "@threadlines/shared/usageAccountSelection";
import {
  isSteerableThreadMessage,
  isUserQueuedFollowUp,
  mayRaiseAccessWhenSent,
  queuedUserMessagesFor,
} from "@threadlines/shared/queuedFollowUps";
import { isEmptiedMessage } from "@threadlines/shared/removedPictures";
import { pictureRemovalRefusal } from "./pictureRemoval.ts";
import {
  APPROVAL_ACTIVITY_KINDS,
  collectOpenPendingRequests,
  countPendingUserInputs,
} from "@threadlines/shared/pendingRequests";
import { resolveThreadWorkingCwd } from "@threadlines/shared/threadCwd";
import {
  canonicalHostFromUrl,
  parseChangeRequestUrl,
  pullRequestIdentityKey,
} from "@threadlines/shared/sourceControl";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { areFilesystemPathsEqual } from "@threadlines/shared/path";
import {
  isAnsweringOnTheSide,
  liveSideTurn,
  reviewToolFailure,
  sideAnswerBlocksTurn,
  sideTurnStartRefusal,
} from "@threadlines/shared/sideTurns";
import {
  activeParticipants,
  findActiveParticipantByHandle,
  isRoomThread,
  isValidParticipantId,
  resolveMainParticipantId,
  roomAgentKey,
  sessionSlotParticipantId,
} from "@threadlines/shared/threadParticipants";
import {
  assistantMessageModel,
  currentAgentModel,
  automaticSwitchSource,
  messageAgentModels,
  picksFastMode,
  sentAgentModel,
  turnFastModeOff,
} from "./messageAgentModels.ts";

import { isStaleAgentPagePublication, threadHasTurn } from "@threadlines/shared/agentPages";
import {
  commandRunAwaitsAutoSend,
  commandRunIdOfOutputMessage,
} from "@threadlines/shared/commandRuns";
import { secretRequestIdOfAnswerMessage } from "@threadlines/shared/secretRequests";
import { compareTranscriptOrder } from "@threadlines/shared/transcriptOrder";
import { isTurnAside } from "@threadlines/shared/transcriptRevert";
import {
  clearPendingSwitch,
  CONTINUE_AT_RESET_MESSAGE,
  continueAtResetTimeMs,
  usageContinuation,
  waitsForUsage,
} from "@threadlines/shared/usageLimits";
import {
  attachedDescendantsOf,
  effectiveRequestCeiling,
  isAttachedChild,
  isOwedReport,
  narrowerModeCeiling,
  passCeilingRefusal,
  requestCeilingRefusal,
  stopReachOf,
} from "@threadlines/shared/childThreads";
import { isChatReadAnswerMessage } from "@threadlines/shared/chatReads";
import { leadSetRefusal } from "@threadlines/shared/projectLead";
import {
  keepCleanupScript,
  restoreClearedChecks,
  verifyProjectScripts,
} from "@threadlines/shared/projectScripts";
import {
  activeVerificationRun,
  visibleFailedCheckId,
  everyCheckPassed,
  isVerificationLive,
  pendingVerificationRetryRun,
  undecidedTestsRun,
  verificationRunForRetryMessage,
} from "@threadlines/shared/threadVerification";
import { canStartWatchTurn } from "./pullRequestWatchGuard.ts";
import { isAgentOrigin, isUserWrittenMessage } from "@threadlines/shared/roomAgentRequests";

import { OrchestrationCommandInvariantError } from "./Errors.ts";
import { nextEventIdSync } from "../eventIds.ts";
import {
  checkGoalStart,
  isRoomAccountSwitch,
  keepsPickedAccount,
  type LastAttempt,
  nextUsageAccount,
  pickBehindBackup,
  preparingHandoff,
  returnWaiting,
  routeHandoffRetry,
  routePickedRetry,
  routeUsageSelection,
  routeUsageSend,
  standingHandoff,
  turnBeforeBackup,
  type UnsentHandoff,
  unsentHandoff,
  UsageRouting,
  waitingPick,
} from "./usageRouting.ts";
import {
  type AgentRequestDecision,
  cancelAgentRequestsForLeaving,
  decideAgentChainStop,
  decideAgentInviteRespond,
  decideAgentRequestDetach,
  decideAgentRequestQueue,
  decideAgentRequestSettle,
  decideAgentRequestSubmit,
  hasOpenAgentRequests,
  resetAgentRequestsForUser,
  settleAgentRequestForSideTurn,
  startQueuedInvite,
} from "./agentRequestDecisions.ts";
import {
  findProjectById,
  isProjectLeadThread,
  listThreadsByProjectId,
  requireNonNegativeInteger,
  requireProject,
  requireProjectAbsent,
  requireThread,
  requireThreadArchived,
  requireThreadAbsent,
  requireThreadNotArchived,
  requireThreadNotPinned,
  requireThreadPinned,
  requireWorkspaceProject,
} from "./commandInvariants.ts";
import {
  type ChildEventBase,
  type ChildThreadDecision,
  agentWrapRefusal,
  attachedChildrenOf,
  personWrote,
  childArchivePlan,
  childDeletionEvents,
  childReportMessageId,
  childRevertRefusal,
  childrenArchivedWith,
  decideChildDeliveriesStop,
  decideChildNotesDelivered,
  decideRemoteCancelsDelivered,
  decideRemoteChildDoneOverride,
  decideRemoteChildUpdate,
  decideRemoteHandedBackRecord,
  decideRemoteRequestQueue,
  remoteCancelEvents,
  remoteChildrenStopEvents,
  decideChildRequestSettle,
  decideChildRequestUpdate,
  decideChildRespond,
  decideChildSend,
  decideLeadPass,
  decideChildStart,
  decideChildrenStop,
  decideParentAttachmentSet,
  isChildBeingSetUp,
  isOpenParentRequest,
  isStaleReport,
  settleParentRequestsForUnqueued,
  stoppedTurnHandedBack,
  threadIsStillGoing,
  withinModeCeiling,
} from "./childThreadDecisions.ts";
import {
  continuedTurnMessage,
  decideChildReportSettle,
  owedReportStamps,
  settleWaitingAnswer,
  turnStartOwesReport,
} from "./childReports.ts";
import {
  failedTurnMessage,
  heldRequestEnded,
  isHeldByContinueAtReset,
} from "./childThreadDelivery.ts";
import { decideSteeredRequest, planSteeredRequest } from "./steeredRequests.ts";
import { NOT_THE_LINKS_THREAD, stillLinksThread, turnLiftsMoveFence } from "./linkFence.ts";
import { decideThreadActionReview, expireThreadActionReview } from "./threadActionDecisions.ts";
import { projectEvent } from "./projector.ts";
import { checkoutSelectedEvents, leavesLentWorktree, movesCheckout } from "./threadCheckout.ts";
import { decideChildOrderSet, decideThreadPlace } from "./threadPlacementDecisions.ts";
import { canReplaceThreadTitle } from "./threadTitle.ts";
import { familyWorkStopped } from "./threadMoveCarry.ts";
import {
  decideHistorySeedDelivered,
  decideNativeSessionFallBack,
  decideMoveAbort,
  decideMoveCancel,
  decideMoveComplete,
  decideMoveProgress,
  decideMoveQueue,
  decideMoveQueueEnd,
  decideMoveQueueStatus,
  decideMoveQuiesce,
  decideMoveSetMode,
  decideMoveStart,
  decideMoveUnqueue,
  decideMovedGoalResume,
  decideMoveRestore,
  decideThreadImport,
  threadMoveGuardRefusal,
} from "./threadMoveDecisions.ts";
import {
  carriedBackgroundTasks,
  otherAgentsTasksFor,
  returningAgentTasks,
  sameAwaitedBackgroundTasks,
  withOtherAgentsTasks,
  hasBackgroundWork,
  NO_BACKGROUND_TASKS,
} from "./sessionBackgroundTasks.ts";
import {
  choiceRequestRefusal,
  isQuestionAnswerMessageId,
  messageQuestionClosures,
  type MessageQuestionClosure,
  unansweredResponseRefusal,
} from "./userInput.ts";
import {
  carriedGoalWaitMark,
  goalWaitOf,
  goalWaitStep,
  type GoalWaitMark,
  turnAboutToStart,
} from "@threadlines/shared/goalWaitPause";
import {
  isAutomaticContinue,
  startingTurnId,
  latestTurnStartFor,
  newestTurnStart,
  restartContinueMessage,
  restartContinueVerdict,
  restartedMessage,
  restartedTaskMessage,
  triggerHere,
  turnStartingMessage,
  userAskedForTurn,
} from "./continueTurns.ts";
import { turnMessageOrigin } from "./turnOrigin.ts";
import {
  SETTINGS_CHANGE_CANCELLED,
  type SettingsChangeDecision,
  cancelWaitingSettingsChanges,
  decideSettingsChangeClaim,
  decideSettingsChangeDeviceReport,
  decideSettingsChangeNotesDelivered,
  decideSettingsChangeRequest,
  decideSettingsChangeSettle,
} from "./settingsChangeDecisions.ts";
import {
  decidePeerMessageCommand,
  peerDeliveryFailure,
  peerTurnDeliveryEvents,
  queuedPeerEligible,
} from "./peerMessageDecisions.ts";
import {
  expirePeerMessages,
  expirePeerMessagesForRemovedThreads,
  expirePeerMessagesOnFailedTurn,
  expirePeerMessagesOnSessionChange,
} from "./peerMessageExpiry.ts";
import {
  SECRET_REQUEST_CANCELLED,
  type SecretRequestDecision,
  cancelWaitingSecretRequests,
  decideSecretRequest,
  decideSecretRequestClaim,
  decideSecretRequestNotesDelivered,
  decideSecretRequestRemove,
  decideSecretRequestSettle,
} from "./secretRequestDecisions.ts";
import {
  outsideAnswerDecision,
  outsideQueueRefusal,
  outsideWorkOf,
  outsideStopRefusal,
  outsideTurnRefusal,
  type OutsideTurnRefusal,
} from "./outsideTurns.ts";

const nowIso = Effect.map(DateTime.now, DateTime.formatIso);

function normalizeWorktreePath(worktreePath: string | null, workspaceRoot: string): string | null {
  return worktreePath !== null && areFilesystemPathsEqual(worktreePath, workspaceRoot)
    ? null
    : worktreePath;
}

function withEventBase(
  input: Pick<OrchestrationCommand, "commandId"> & {
    readonly aggregateKind: OrchestrationEvent["aggregateKind"];
    readonly aggregateId: OrchestrationEvent["aggregateId"];
    readonly occurredAt: string;
    readonly metadata?: OrchestrationEvent["metadata"];
  },
): Omit<OrchestrationEvent, "sequence" | "type" | "payload"> {
  return {
    eventId: nextEventIdSync(),
    aggregateKind: input.aggregateKind,
    aggregateId: input.aggregateId,
    occurredAt: input.occurredAt,
    commandId: input.commandId,
    causationEventId: null,
    correlationId: input.commandId,
    metadata: input.metadata ?? {},
  };
}

type PlannedOrchestrationEvent = Omit<OrchestrationEvent, "sequence">;

/**
 * The number a change request address names in its pathname (`…/pull/42` on
 * GitHub, `…/-/merge_requests/42` on GitLab, `…/pull-requests/42` on Bitbucket
 * Cloud, `…/_git/repo/pullrequest/42` on Azure DevOps, or `…/pulls/42` on
 * Gitea/Forgejo, self-hosted included); null for any other address.
 */
function pullRequestUrlNumber(url: string): number | null {
  const trimmed = url.trim();
  let pathname: string;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      return null;
    }
    pathname = parsed.pathname;
  } catch {
    return null;
  }
  // Check provider-specific multi-segment routes before `/pull/` and `/pulls/`
  // so nested GitLab groups containing a `pull` segment (for example
  // `/team/tools/pull/2026/-/merge_requests/42`) still resolve to `42`.
  const digits =
    /^\/(?:[^/]+\/)+(?:-\/)?merge_requests\/(\d+)(?:\/.*)?$/iu.exec(pathname)?.[1] ??
    /^\/(?:[^/]+\/){0,2}_git\/[^/]+\/pullrequest\/(\d+)(?:\/.*)?$/iu.exec(pathname)?.[1] ??
    /^\/[^/]+\/[^/]+\/pull-requests\/(\d+)(?:\/.*)?$/iu.exec(pathname)?.[1] ??
    /^\/[^/]+\/[^/]+\/pull\/(\d+)(?:\/.*)?$/iu.exec(pathname)?.[1] ??
    /^\/[^/]+\/[^/]+\/pulls\/(\d+)(?:\/.*)?$/iu.exec(pathname)?.[1];
  if (digits === undefined) {
    return null;
  }
  const number = Number(digits);
  return Number.isSafeInteger(number) && number > 0 ? number : null;
}

function samePullRequestUrl(left: string, right: string): boolean {
  const normalize = (value: string) => value.trim().replace(/\/+$/u, "").toLowerCase();
  if (normalize(left) === normalize(right)) {
    return true;
  }
  const parseWithOwnHost = (value: string) => {
    const host = canonicalHostFromUrl(value);
    return parseChangeRequestUrl(
      value,
      host !== null ? { allowedHosts: new Set([host]) } : undefined,
    );
  };
  const leftParsed = parseWithOwnHost(left);
  const rightParsed = parseWithOwnHost(right);
  if (leftParsed === null || rightParsed === null || leftParsed.provider !== rightParsed.provider) {
    return false;
  }
  const leftKey = pullRequestIdentityKey({
    url: left,
    host: leftParsed.host,
    repository: leftParsed.repository,
    number: leftParsed.number,
  });
  const rightKey = pullRequestIdentityKey({
    url: right,
    host: rightParsed.host,
    repository: rightParsed.repository,
    number: rightParsed.number,
  });
  return leftKey !== null && leftKey === rightKey;
}

/**
 * A side answer's output is only taken while that answer is open. Once it
 * settles it is final: a late flush or step from its runtime is refused, never
 * written over the answer.
 */
function requireSideTurnOpen(
  thread: Pick<OrchestrationThread, "id" | "sideTurn" | "sideTurns">,
  command: { readonly type: string; readonly sideTurnId?: SideTurnId | undefined },
) {
  if (command.sideTurnId === undefined || liveSideTurn(thread, command.sideTurnId) !== undefined) {
    return Effect.void;
  }
  return Effect.fail(
    new OrchestrationCommandInvariantError({
      commandType: command.type,
      detail: `Side answer '${command.sideTurnId}' on thread '${thread.id}' is over.`,
    }),
  );
}

/** Whether a message is not recorded yet. Recent ones sit at the end. */
function isNewMessage(thread: Pick<OrchestrationThread, "messages">, messageId: MessageId) {
  return thread.messages.findLast((message) => message.id === messageId) === undefined;
}

/**
 * An assistant message's model stamp, on the write that creates it only: its
 * later deltas leave it alone, so they stay small.
 */
function assistantMessageStamp(
  thread: Pick<
    OrchestrationThread,
    "messages" | "modelSelection" | "participants" | "sentModels" | "sideTurn" | "sideTurns"
  >,
  messageId: MessageId,
  author: ThreadParticipantId | null,
  sideTurnId: SideTurnId | undefined,
) {
  return isNewMessage(thread, messageId)
    ? {
        agentModels: messageAgentModels(thread, [
          {
            participantId: author,
            modelSelection: assistantMessageModel(thread, author, sideTurnId),
          },
        ]),
      }
    : {};
}

/** One event, after any extra ones it brings; a lone event stays a lone event. */
function withLeadingEvents(
  leading: ReadonlyArray<PlannedOrchestrationEvent>,
  event: PlannedOrchestrationEvent,
): DecideOrchestrationCommandResult {
  return leading.length > 0 ? [...leading, event] : event;
}

/** Plan an agent-request decision's events, or refuse the command with its reason. */
function planAgentRequestDecision(commandType: string, decision: AgentRequestDecision) {
  return "refusal" in decision
    ? Effect.fail(new OrchestrationCommandInvariantError({ commandType, detail: decision.refusal }))
    : Effect.succeed(decision);
}

/** Plan a child-thread decision's events, or refuse the command with its reason. */
function planChildThreadDecision(commandType: string, decision: ChildThreadDecision) {
  return "refusal" in decision
    ? Effect.fail(new OrchestrationCommandInvariantError({ commandType, detail: decision.refusal }))
    : Effect.succeed(decision);
}

/** Plan a settings-change decision's events, or refuse the command with its reason. */
function planSettingsChangeDecision(commandType: string, decision: SettingsChangeDecision) {
  return "refusal" in decision
    ? Effect.fail(new OrchestrationCommandInvariantError({ commandType, detail: decision.refusal }))
    : Effect.succeed(decision);
}

/** Plan a secret-request decision's events, or refuse the command with its reason. */
function planSecretRequestDecision(commandType: string, decision: SecretRequestDecision) {
  return "refusal" in decision
    ? Effect.fail(new OrchestrationCommandInvariantError({ commandType, detail: decision.refusal }))
    : Effect.succeed(decision);
}

/** Event fields for any thread's aggregate, from one command: a family decision touches two. */
function childEventBase(
  command: Pick<OrchestrationCommand, "commandId">,
  occurredAt: string,
): ChildEventBase {
  return (threadId) =>
    withEventBase({
      aggregateKind: "thread",
      aggregateId: threadId,
      occurredAt,
      commandId: command.commandId,
    });
}

/**
 * The user wrote: a lead chat's pass no longer blocks starting threads. A
 * turn Threadlines started for the user (`keepsPassBlock`: a continue, a
 * restart) keeps that block.
 */
function resetChildRequestsForUser(
  thread: OrchestrationThread,
  base: () => Omit<OrchestrationEvent, "sequence" | "type" | "payload">,
  createdAt: string,
  options?: { readonly keepsPassBlock?: boolean },
): ReadonlyArray<PlannedOrchestrationEvent> {
  if (thread.childRequests.passCeiling === undefined || options?.keepsPassBlock === true) {
    return [];
  }
  return [
    {
      ...base(),
      type: "thread.child-requests-reset",
      payload: { threadId: thread.id, createdAt },
    },
  ];
}

/**
 * The access limit a stored or incoming message carries into `thread`
 * (docs/design/agent-autonomy-no-limits.md, "Access"): its recorded
 * `requestCeiling`, or, for a parent's request queued or started before the
 * ceiling existed, the parent's access now (on this computer) or the narrower
 * of the link's launch access and this thread's access (over a link).
 */
function storedRequestCeiling(
  readModel: OrchestrationReadModel,
  thread: OrchestrationThread,
  message: {
    readonly requestCeiling?: OrchestrationMessage["requestCeiling"];
    readonly fromThread?: OrchestrationMessage["fromThread"];
    readonly imported?: OrchestrationMessage["imported"];
  },
): OrchestrationMessage["requestCeiling"] {
  if (message.requestCeiling !== undefined) {
    return message.requestCeiling;
  }
  const origin = message.fromThread;
  if (origin?.kind !== "request" || origin.ceiling !== undefined) {
    return undefined;
  }
  // One a move brought limits this thread only while its sender is still the
  // parent; from any other thread it is history.
  if (message.imported === true) {
    const parentId =
      origin.environmentId === undefined
        ? thread.parentThreadId
        : thread.remoteOrigin?.environmentId === origin.environmentId
          ? thread.remoteOrigin.threadId
          : null;
    if (parentId !== origin.threadId) return undefined;
  }
  if (origin.environmentId === undefined) {
    const parent = readModel.threads.find((entry) => entry.id === origin.threadId);
    return parent === undefined ? undefined : effectiveRequestCeiling(parent);
  }
  return narrowerModeCeiling(thread.remoteOrigin?.launchedAccess, {
    runtimeMode: thread.runtimeMode,
    interactionMode: thread.interactionMode,
  });
}

/**
 * The access limit and pass block a continue inherits from the turn it
 * continues (docs/design/agent-autonomy-no-limits.md, "Access"): every
 * continue (usage limit reset, restart, account switch) keeps the ceiling of
 * the message that started that turn.
 */
function continuedMessageAccess(
  readModel: OrchestrationReadModel,
  thread: OrchestrationThread,
  participantId: ThreadParticipantId | null,
  excludeMessageId: MessageId,
  originMessageId?: MessageId | null,
): {
  readonly requestCeiling: OrchestrationMessage["requestCeiling"];
  readonly passBlocked: true | undefined;
} {
  const origin =
    originMessageId !== undefined && originMessageId !== null
      ? (thread.messages.find((entry) => entry.id === originMessageId) ??
        continuedTurnMessage(thread, participantId, excludeMessageId))
      : continuedTurnMessage(thread, participantId, excludeMessageId);
  // A parent's message steered into the turn (steeredRequests.ts) limits what
  // goes on from it too, through every continue: the agent still acts on it.
  const originIndex = origin === undefined ? -1 : thread.messages.indexOf(origin);
  const requestCeiling = thread.messages
    .filter(
      (message, index) =>
        (message.participantId ?? null) === participantId &&
        (message.fromThread?.kind === "request" && message.turnId !== null
          ? index > originIndex || message.turnId === thread.latestTurn?.turnId
          : index > originIndex && triggerHere(message) !== undefined),
    )
    .reduce(
      (narrowest, message) => {
        const ceiling = storedRequestCeiling(readModel, thread, message);
        return ceiling === undefined ? narrowest : narrowerModeCeiling(narrowest, ceiling);
      },
      origin === undefined
        ? undefined
        : (origin.requestCeiling ??
            origin.fromThread?.ceiling ??
            storedRequestCeiling(readModel, thread, origin)),
    );
  return {
    requestCeiling,
    passBlocked: origin?.passBlocked === true ? (true as const) : undefined,
  };
}

/**
 * A pass whose ceiling is under the thread's access when its turn would
 * start: it never runs and its message
 * is `notSent`, one line in the thread, and a note for the lead's next turn
 * when it is still there. `from` is where it was refused: taken off the
 * queue (the unqueue marks it), or after the queue let it go, right before
 * it reached the agent (`thread.message.not-run`).
 */
function passCeilingCancelEvents(
  readModel: OrchestrationReadModel,
  thread: OrchestrationThread,
  queued: {
    readonly messageId: MessageId;
    readonly fromThread?: OrchestrationMessage["fromThread"];
  },
  refusal: string,
  base: () => Omit<OrchestrationEvent, "sequence" | "type" | "payload">,
  createdAt: string,
  from: "queue" | "start" = "queue",
  /** Why, in the lead's note: the access went up (default), or the user stopped it. */
  reason: "ceiling" | "stopped" = "ceiling",
): PlannedOrchestrationEvent[] {
  const origin = queued.fromThread;
  const lead =
    origin === undefined
      ? undefined
      : readModel.threads.find((entry) => entry.id === origin.threadId);
  return [
    from === "queue"
      ? {
          ...base(),
          type: "thread.follow-up-unqueued",
          payload: {
            threadId: thread.id,
            messageId: queued.messageId,
            reason: "cancelled",
            createdAt,
          },
        }
      : {
          ...base(),
          type: "thread.lead-pass-recorded",
          payload: {
            threadId: thread.id,
            kind: "not-run",
            messageId: queued.messageId,
            targetThreadId: thread.id,
            createdAt,
          },
        },
    {
      ...base(),
      type: "thread.activity-appended",
      payload: {
        threadId: thread.id,
        activity: {
          id: EventId.make(crypto.randomUUID()),
          tone: "info",
          kind: LEAD_PASS_NOT_RUN_ACTIVITY_KIND,
          summary: refusal,
          payload: { messageId: queued.messageId },
          turnId: null,
          createdAt,
        },
      },
    },
    ...(origin?.peer
      ? peerDeliveryFailure(
          readModel,
          thread,
          queued,
          reason === "stopped" ? "cancelled" : reason,
          (threadId) => ({ ...base(), aggregateId: threadId }),
          createdAt,
        )
      : lead === undefined || lead.deletedAt !== null || origin === undefined
        ? []
        : [
            {
              ...base(),
              aggregateId: lead.id,
              type: "thread.lead-pass-recorded" as const,
              payload: {
                threadId: lead.id,
                kind: "refused" as const,
                messageId: queued.messageId,
                targetThreadId: thread.id,
                note: {
                  requestId: origin.requestId,
                  recipient: { participantId: origin.passedBy ?? null },
                  text:
                    reason === "stopped"
                      ? `The message you passed to "${thread.title}" (thread ${thread.id}) did not run: the user stopped that thread before it started. Tell the user, who can send it there.`
                      : `The message you passed to "${thread.title}" (thread ${thread.id}) did not run: that thread has more access than this lead chat now. Tell the user, who can send it there.`,
                  createdAt,
                },
                createdAt,
              },
            },
          ]),
  ];
}

/** The goal with `mark` (or none), as `thread.goal-state-set`. */
function goalWithWaitMark(
  thread: OrchestrationThread,
  mark: GoalWaitMark | null,
  command: Pick<OrchestrationCommand, "commandId"> & {
    readonly threadId: ThreadId;
    readonly createdAt: string;
  },
): PlannedOrchestrationEvent[] {
  const goal = thread.goal ?? null;
  if (goal === null || (goal.waitPause ?? null) === mark) return [];
  const { waitPause: _mark, ...unmarked } = goal;
  return [
    {
      ...withEventBase({
        aggregateKind: "thread",
        aggregateId: command.threadId,
        occurredAt: command.createdAt,
        commandId: command.commandId,
        metadata: {},
      }),
      type: "thread.goal-state-set",
      payload: {
        threadId: command.threadId,
        goal: mark === null ? unmarked : { ...unmarked, waitPause: mark },
        updatedAt: command.createdAt,
      },
    },
  ];
}

/**
 * The user paused, resumed, edited, cleared or stopped the goal: if it is
 * paused for a wait, or the thread waits now, it is the user's for this wait,
 * and nothing automatic undoes their choice.
 * A scheduled-task card isn't on the thread; a goal waiting only on one and
 * not yet paused is the one case this can't see.
 */
function goalTakenByUser(
  thread: OrchestrationThread,
  command: Pick<OrchestrationCommand, "commandId"> & {
    readonly threadId: ThreadId;
    readonly createdAt: string;
  },
): PlannedOrchestrationEvent[] {
  if ((thread.goal ?? null) === null) return [];
  const waits = thread.goal?.waitPause !== undefined || goalWaitOf(thread, false) !== null;
  return waits ? goalWithWaitMark(thread, "user", command) : [];
}

/**
 * Marks an outside agent's message that never reached the agent `notSent`:
 * the event every client already reads as
 * "never reached the agent" (`thread.continue-at-reset-skipped`, named for
 * its first use). The failure or note beside it says why.
 */
function outsideNotSentEvent(
  base: Omit<OrchestrationEvent, "sequence" | "type" | "payload">,
  threadId: ThreadId,
  messageId: MessageId,
  createdAt: string,
): PlannedOrchestrationEvent {
  return {
    ...base,
    type: "thread.continue-at-reset-skipped",
    payload: { threadId, messageId, skippedAt: createdAt },
  };
}

type DecideOrchestrationCommandResult =
  | PlannedOrchestrationEvent
  | ReadonlyArray<PlannedOrchestrationEvent>;

const decideCommandSequence = Effect.fn("decideCommandSequence")(function* ({
  commands,
  readModel,
  drained,
}: {
  readonly commands: ReadonlyArray<OrchestrationCommand>;
  readonly readModel: OrchestrationReadModel;
  /** See decideOrchestrationCommand's `drained`. */
  readonly drained?: OrchestrationQueuedFollowUp | undefined;
}): Effect.fn.Return<ReadonlyArray<PlannedOrchestrationEvent>, OrchestrationCommandInvariantError> {
  let nextReadModel = readModel;
  let nextSequence = readModel.snapshotSequence;
  const plannedEvents: PlannedOrchestrationEvent[] = [];

  for (const nextCommand of commands) {
    const decided = yield* decideOrchestrationCommand({
      command: nextCommand,
      readModel: nextReadModel,
      ...(drained !== undefined ? { drained } : {}),
    });
    const nextEvents = Array.isArray(decided) ? decided : [decided];
    for (const nextEvent of nextEvents) {
      plannedEvents.push(nextEvent);
      nextSequence += 1;
      nextReadModel = yield* projectEvent(nextReadModel, {
        ...nextEvent,
        sequence: nextSequence,
      }).pipe(Effect.orDie);
    }
  }

  return plannedEvents;
});

/**
 * Child threads on Stop (or a session stop) in `thread`: what it was owed by
 * its own children will not come back, and a parent's requests still queued
 * here (taken back by the chain stop) can never be answered.
 */
function childStopEvents(
  readModel: OrchestrationReadModel,
  thread: OrchestrationThread,
  command: Pick<OrchestrationCommand, "commandId">,
  createdAt: string,
): ReadonlyArray<PlannedOrchestrationEvent> {
  const baseFor = childEventBase(command, createdAt);
  return [
    ...decideChildDeliveriesStop(readModel, thread, baseFor, createdAt, "stopped"),
    ...(thread.queuedFollowUps ?? []).flatMap((queued) =>
      peerDeliveryFailure(readModel, thread, queued, "cancelled", baseFor, createdAt),
    ),
    ...settleParentRequestsForUnqueued(
      readModel,
      thread,
      (thread.queuedFollowUps ?? [])
        .filter((queued) => queued.fromThread?.kind === "request")
        .map((queued) => queued.messageId),
      baseFor,
      createdAt,
    ),
  ];
}

/**
 * Whether a turn and the message that started it are still the last thing
 * in the thread: its latest turn (it may still be finishing), no other turn
 * running or starting, nothing queued behind it, and no message written to
 * the thread after it. The messages are the source of truth for work
 * accepted but not begun: a turn start the decider accepted leaves the
 * latest turn and the session as they were until the provider takes it, but
 * its message is already in the thread, after the run's.
 */
function isQuietAfterTurn(
  thread: OrchestrationThread,
  run: { readonly turnId: TurnId; readonly messageId: MessageId },
): boolean {
  const session = thread.session;
  const activeTurnId = session?.activeTurnId ?? null;
  const lastUserMessage = thread.messages.findLast((message) => message.role === "user");
  return (
    thread.latestTurn?.turnId === run.turnId &&
    (activeTurnId === null || activeTurnId === run.turnId) &&
    session?.status !== "starting" &&
    (thread.queuedFollowUps ?? []).length === 0 &&
    lastUserMessage?.id === run.messageId
  );
}

/**
 * A first send or goal that sets its thread up (a `bootstrap`) runs through
 * ThreadBootstrap, which hands the decider the work without it, inside
 * `thread.start`. One that reaches the decider still carrying it skipped the
 * setup: taken as is, its work would run in the project folder, so it is
 * refused instead.
 */
function refuseSkippedSetup(
  command: Extract<
    OrchestrationCommand,
    { readonly type: "thread.turn.start" | "thread.goal.set" }
  >,
): Effect.Effect<void, OrchestrationCommandInvariantError> {
  return command.bootstrap === undefined
    ? Effect.void
    : Effect.fail(
        new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "Setting up a new thread needs the app's connection; this route can't do it.",
        }),
      );
}

/** Clear a prepared backup on recovery. Only the original click can save it. */
function settleRoomSwitch(
  thread: OrchestrationThread,
  command: Extract<OrchestrationCommand, { type: "thread.session.set" }>,
  movedOn: boolean,
): PlannedOrchestrationEvent[] {
  const { roomSwitchFrom, turnStartedBy: start } = command;
  const session = thread.session;
  if (!session || !start || !("messageId" in start) || !start.turnId) return [];
  if (!thread.participants.some((entry) => entry.pendingUsageSwitch)) return [];
  const message = thread.messages.find((entry) => entry.id === start.messageId);
  const id = message?.participantId;
  if (id == null) return [];
  const agent = activeParticipants(thread).find((entry) => entry.id === id);
  if (!agent?.pendingUsageSwitch) return [];
  const handedOver = session.participantId !== id;
  if (handedOver) {
    // Another agent can take the slot after a fast finish. Its binding
    // says nothing about this delivery. Only confirm the original agent's latest request.
    if (!movedOn || latestTurnStartFor(thread, id)?.id !== start.messageId) return [];
  } else if (
    movedOn &&
    (thread.latestTurn?.turnId !== start.turnId ||
      session.activeTurnId != null ||
      session.status === "starting")
  ) {
    return [];
  }
  const returned = !handedOver && session.providerInstanceId === agent.modelSelection.instanceId;
  if (!returned) {
    const backup = message?.agentModels?.[id]?.modelSelection;
    if (
      !backup ||
      triggerHere(message) !== "accountSwitch" ||
      agent.modelSelection.instanceId !== roomSwitchFrom ||
      agent.modelSelection.model !== backup.model ||
      backup.instanceId !== agent.pendingUsageSwitch ||
      (!handedOver && session.providerInstanceId !== backup.instanceId)
    )
      return [];
  }
  return [
    {
      ...childEventBase(command, command.createdAt)(thread.id),
      type: "thread.participant-updated",
      payload: {
        threadId: thread.id,
        participantId: id,
        pendingUsageSwitch: null,
        ...(!returned
          ? { modelSelection: { ...agent.modelSelection, instanceId: agent.pendingUsageSwitch } }
          : {}),
        updatedAt: command.createdAt,
      },
    },
  ];
}

/**
 * Checks whether a runtime-originated `thread.session.set` still belongs to
 * the thread's current session slot. Rejects stale lifecycle events after a
 * provider handoff, during an in-flight launch of another provider, or after a
 * room handover.
 */
function runtimeSessionUpdateMatchesSlot(
  current: OrchestrationSession | null,
  incoming: OrchestrationSession,
): boolean {
  if (current === null) {
    return true;
  }
  if (
    incoming.participantId !== undefined &&
    (current.participantId ?? null) !== (incoming.participantId ?? null)
  ) {
    return false;
  }
  const launchingInstanceId =
    current.startup?.phase === "launching" ? current.startup.providerInstanceId : undefined;
  if (
    launchingInstanceId !== undefined &&
    incoming.providerInstanceId !== undefined &&
    launchingInstanceId !== incoming.providerInstanceId
  ) {
    return false;
  }
  if (current.providerName === null) {
    return true;
  }
  if (current.providerInstanceId !== undefined && incoming.providerInstanceId !== undefined) {
    return current.providerInstanceId === incoming.providerInstanceId;
  }
  if (current.providerInstanceId !== undefined && incoming.providerInstanceId === undefined) {
    return incoming.providerName === current.providerName;
  }
  return true;
}

/**
 * Stamps which failure a session update holds (`lastErrorAt`) and whether the
 * user closed its notice (`lastErrorDismissedAt`). A different error is a new
 * failure, and so are the same words when the session lands in `error` from
 * another status (the next attempt failing the same way) or when the writer
 * stamps `lastErrorAt` itself (a turn that fails to start leaves the session
 * `ready`). Anything else carries both, so a closed notice stays closed while
 * the session stops, restarts or starts the next attempt. The writer's
 * `lastErrorDismissedAt` is ignored: only `thread.error.dismiss` closes.
 *
 * The failure's usage limit (`usageLimit`, named by the writer that records
 * it) is carried the same way. The wait to continue after it goes as soon as
 * a turn starts; only the decider arms it (`withArmedContinueAtReset`,
 * `thread.continue-at-reset.*`), so a writer's copy is ignored too.
 *
 * The turn the user asked to stop (`stopRequestedTurnId`, set by the Stop
 * events) is kept until another turn starts, whatever the writer sent.
 */
function withLastErrorState(
  next: OrchestrationSession,
  prior: OrchestrationSession | null | undefined,
  at: string,
  usageLimit?: OrchestrationSessionUsageLimit,
  /** The message still on its way to its agent, for an update of that same start. */
  starting?: MessageId,
): OrchestrationSession {
  const stopped = carriedStopRequest(next, prior, starting);
  const withStop = (session: OrchestrationSession): OrchestrationSession =>
    stopped === null ? session : { ...session, stopRequestedTurnId: stopped };
  return withStop(withLastErrorStamps(next, prior, at, usageLimit));
}

/**
 * The stopped turn a session update keeps: until another turn starts (the
 * session starts for it, or runs another turn than the one stopped). One
 * stopped on its way stays so while its agent gets ready, and then under the
 * name its turn gets.
 */
function carriedStopRequest(
  next: OrchestrationSession,
  prior: OrchestrationSession | null | undefined,
  starting?: MessageId,
) {
  const stopped = prior?.stopRequestedTurnId ?? null;
  if (stopped === null) return null;
  if (starting !== undefined && stopped === startingTurnId(starting)) {
    return next.activeTurnId ?? stopped;
  }
  if (next.status === "starting") return null;
  return next.activeTurnId !== null && next.activeTurnId !== stopped ? null : stopped;
}

function withLastErrorStamps(
  next: OrchestrationSession,
  prior: OrchestrationSession | null | undefined,
  at: string,
  usageLimit?: OrchestrationSessionUsageLimit,
): OrchestrationSession {
  const {
    lastErrorAt: sentAt,
    lastErrorDismissedAt: _sentDismissedAt,
    lastErrorUsageLimit: _sentUsageLimit,
    continueAtReset: _sentContinueAtReset,
    stopRequestedTurnId: _sentStopRequestedTurnId,
    ...session
  } = next;
  if (next.lastError === null) {
    return session;
  }
  const priorAt = prior?.lastErrorAt ?? null;
  const restamped = sentAt != null && sentAt !== priorAt;
  if (
    prior == null ||
    next.lastError !== prior.lastError ||
    (next.status === "error" && prior.status !== "error") ||
    restamped
  ) {
    return {
      ...session,
      lastErrorAt: restamped ? sentAt : at,
      ...(usageLimit !== undefined ? { lastErrorUsageLimit: usageLimit } : {}),
    };
  }
  const movedOn = next.status === "starting" || next.status === "running";
  // A repeated reading cannot grant, cancel or rearm a pending switch. It
  // belongs to this exact failure until a turn starts or the wait is cleared.
  const previous = prior.lastErrorUsageLimit;
  const carriedUsageLimit =
    !movedOn && (previous?.pendingSwitch || previous?.switchAfterWork || previous?.retryInstanceId)
      ? previous
      : (usageLimit ??
        (previous
          ? {
              window: previous.window,
              resetsAt: previous.resetsAt,
              ...(previous.free ? { free: previous.free } : {}),
            }
          : null));
  const carriedContinue = movedOn ? null : (prior.continueAtReset ?? null);
  return {
    ...session,
    ...(priorAt !== null ? { lastErrorAt: priorAt } : {}),
    ...(prior.lastErrorDismissedAt != null
      ? { lastErrorDismissedAt: prior.lastErrorDismissedAt }
      : {}),
    ...(carriedUsageLimit !== null ? { lastErrorUsageLimit: carriedUsageLimit } : {}),
    ...(carriedContinue !== null ? { continueAtReset: carriedContinue } : {}),
  };
}

/** The wait for a limit that resets at `resetsAt`, never due before `notBefore`. */
function continueAtResetFor(resetsAt: string, notBefore?: string): OrchestrationContinueAtReset {
  const dueMs = continueAtResetTimeMs(Date.parse(resetsAt));
  const floorMs = notBefore === undefined ? dueMs : Math.max(dueMs, Date.parse(notBefore));
  return { resetsAt, at: new Date(floorMs).toISOString() };
}

/** A writer's usage limit, with a reset time that is already past dropped. */
function usageLimitAsOf(
  usageLimit: OrchestrationSessionUsageLimit,
  at: string,
): OrchestrationSessionUsageLimit {
  // Provider observations describe the limit. Only this decider arms a switch.
  const { window, resetsAt, free } = usageLimit;
  return {
    window,
    resetsAt: resetsAt !== null && Date.parse(resetsAt) > Date.parse(at) ? resetsAt : null,
    ...(free ? { free } : {}),
  };
}

/**
 * A turn start the user sent from the composer, as opposed to one Threadlines
 * or another agent sent, or one a queued message is sending now.
 */
function isUserTurnStart(
  command: Extract<OrchestrationCommand, { readonly type: "thread.turn.start" }>,
  thread: OrchestrationThread,
): boolean {
  return (
    command.trigger === undefined &&
    command.pullRequestWatchId === undefined &&
    command.fromThread === undefined &&
    command.fromOutside === undefined &&
    command.bootstrap === undefined &&
    command.sourceProposedPlan === undefined &&
    !(thread.queuedFollowUps ?? []).some((queued) => queued.messageId === command.message.messageId)
  );
}

/**
 * The message still on its way to `agentId`: the session's latest start,
 * while its turn starts or has just begun. Undefined when there is none, or
 * the message is addressed to another agent.
 */
function messageStillStarting(
  thread: OrchestrationThread,
  agentId: ThreadParticipantId | null,
): OrchestrationMessage | undefined {
  const session = thread.session;
  if (
    session === null ||
    (session.status !== "starting" && session.status !== "running") ||
    sessionSlotParticipantId(session) !== agentId
  ) {
    return undefined;
  }
  // A request from another thread is written when it joins the queue: it started nothing yet.
  const queued = new Set((thread.queuedFollowUps ?? []).map((entry) => entry.messageId));
  const started = turnStartingMessage(
    { ...thread, messages: thread.messages.filter((message) => !queued.has(message.id)) },
    session,
  );
  return started?.notSent === true ? undefined : started;
}

/** The continue message (a usage limit reset's or a restart's) still on its way to `agentId`. */
function continueStillStarting(
  thread: OrchestrationThread,
  agentId: ThreadParticipantId | null,
): MessageId | null {
  const started = messageStillStarting(thread, agentId);
  return started !== undefined && isAutomaticContinue(started) ? started.id : null;
}

function originalAgentStamp(thread: OrchestrationThread, messageId: MessageId | undefined) {
  if (messageId === undefined) return undefined;
  const message = thread.messages.findLast((entry) => entry.id === messageId);
  return message?.agentModels?.[roomAgentKey(null)];
}

/** The limit notice changes only the account. Leave other handoffs to the client's save. */
const manualLimitDecision = Effect.fn("manualLimitDecision")(function* (
  thread: OrchestrationThread,
  pick: ModelSelection,
  from: ModelSelection["instanceId"] | undefined,
) {
  const { session, modelSelection } = thread;
  // Older clients don't identify the notice. Don't suppress a Retry or handoff's save.
  const keep = from !== undefined ? { save: undefined } : undefined;
  if (
    !session?.lastErrorUsageLimit ||
    session.participantId != null ||
    session.lastErrorDismissedAt ||
    session.status === "starting" ||
    session.status === "running" ||
    (from !== undefined && from !== modelSelection.instanceId) ||
    pick.instanceId === modelSelection.instanceId ||
    pick.model !== modelSelection.model ||
    !sameProviderOptionSelections(pick.options, modelSelection.options)
  ) {
    return keep;
  }

  // An instance id alone says nothing about the provider or its history.
  const snapshot = yield* yield* UsageRouting;
  if (!snapshot || "blocked" in snapshot) return undefined;
  // Stop can leave the session on a backup while the notice offers the original account's peers.
  const bound = from ?? session.providerInstanceId ?? modelSelection.instanceId;
  const source = snapshot.providers.find((provider) => provider.instanceId === bound);
  const target = snapshot.providers.find((provider) => provider.instanceId === pick.instanceId);
  return bound === modelSelection.instanceId && sharesUsageHistory(source, target)
    ? { save: pick }
    : keep;
});

/** Even a solo thread needs Stop to invalidate a switch that is still being prepared. */
function preparingAccountSwitch(thread: OrchestrationThread): boolean {
  const session = thread.session;
  if (
    !session ||
    (session.status !== "starting" && session.status !== "ready") ||
    session.activeTurnId !== null
  )
    return false;
  const message = turnStartingMessage(thread, session);
  if (message === undefined) return false;
  const trigger = triggerHere(message);
  return (
    (trigger === "accountSwitch" || trigger === "serverRestart") &&
    message.notSent !== true &&
    message.agentModels?.primary?.automaticSwitchFrom !== undefined
  );
}

/** The wait for the failure `lastErrorAt` names, while the thread's agent is idle. */
function continueAtResetWaiting(
  thread: OrchestrationThread,
  lastErrorAt: string,
): ReturnType<typeof usageContinuation> {
  const session = thread.session;
  if (
    session === null ||
    (session.lastErrorAt ?? null) !== lastErrorAt ||
    session.status === "starting" ||
    session.status === "running"
  ) {
    return null;
  }
  return usageContinuation(session);
}

/**
 * The background work that held a switch back is over: the switch is due, and
 * its dispatch checks the accounts again. A notice the user closed, or a reset
 * that came first, drops the switch. A wait for the reset stays.
 */
function withReleasedSwitch(
  session: OrchestrationSession,
  { switchAfterWork: _held, ...limit }: OrchestrationSessionUsageLimit,
  at: string,
): OrchestrationSession {
  const resetPassed = Date.parse(limit.resetsAt ?? at) <= Date.parse(at);
  if (session.lastErrorDismissedAt != null || resetPassed) {
    return { ...session, lastErrorUsageLimit: limit };
  }
  const { continueAtReset, ...rest } = session;
  return {
    ...rest,
    lastErrorUsageLimit: { ...limit, pendingSwitch: continueAtReset ? "orReset" : "only" },
  };
}

/**
 * Arms "Continue at reset" when a usage limit with a known reset first lands
 * on a failure: always when the stopped turn was itself a continue (the user
 * asked this thread to keep going), and with the setting on when the user
 * asked for it (typed it, answered a question card, moved it to another
 * account, or it is a turn a restart cut off that Threadlines continued).
 * With the setting on, also a turn answering its parent's request on this
 * computer, whose request then waits for the continue, and a report turn in
 * a thread no parent waits on. A turn a scheduled run (also one a restart
 * continued), a linked computer, an outside agent or a room agent started
 * waits for the user: continuing it would not finish the run or answer the
 * request.
 * Never for a turn the user asked to stop.
 *
 * An account with room is tried first (`accountSwitch`): at once, or after the
 * thread's background work, which a switch would end. Meanwhile the thread
 * waits for the reset if it may, in case that work outlasts it.
 */
function withArmedContinueAtReset(
  readModel: OrchestrationReadModel,
  thread: OrchestrationThread,
  session: OrchestrationSession,
  prior: OrchestrationSession | null,
  settingOn: boolean,
  accountSwitch: "now" | "afterWork" | null,
  at: string,
): OrchestrationSession {
  const limit = session.lastErrorUsageLimit;
  if (!limit?.resetsAt) return session;
  const { resetsAt } = limit;
  // The user asked to move this thread: that wins over an automatic retry here.
  if ((thread.pendingMove ?? null) !== null) return session;
  // The user stopped this turn: a limit landing after Stop never brings it back.
  if ((session.stopRequestedTurnId ?? null) !== null) return session;
  if (session.status === "starting" || session.status === "running") return session;
  if (limit.switchAfterWork) {
    return hasBackgroundWork(session, "any") ? session : withReleasedSwitch(session, limit, at);
  }
  if (waitsForUsage(session)) return session;
  // Decided once per failure: a limit this failure already had was decided then.
  if (
    prior != null &&
    prior.lastErrorUsageLimit != null &&
    (prior.lastErrorAt ?? null) === (session.lastErrorAt ?? null)
  ) {
    return session;
  }
  const startedBy = turnStartingMessage(thread, session);
  if (startedBy === undefined) return session;
  // Restarting an interrupted continuation preserves its reset choice.
  const original =
    triggerHere(startedBy) === "serverRestart"
      ? thread.messages.findLast(
          (message) =>
            message.role === "user" &&
            !isTurnAside(message) &&
            (message.participantId ?? null) === (startedBy.participantId ?? null) &&
            triggerHere(message) !== "serverRestart",
        )
      : startedBy;
  const originalTrigger = original && triggerHere(original);
  const continuing =
    originalTrigger === "usageLimitReset" ||
    (originalTrigger === "accountSwitch" &&
      original?.agentModels?.primary?.resetAfterSwitch !== undefined);
  // Implement and a card's answer come from a user's device but have no composer stamp.
  // Nothing marks a scheduled run's message, and a restart continues no other without a mark.
  const pickedUp = restartedMessage(thread, startedBy);
  const continuesRun =
    pickedUp !== undefined &&
    pickedUp !== startedBy &&
    triggerHere(pickedUp) === undefined &&
    turnMessageOrigin({ message: pickedUp }) === "automatic";
  const fromUser =
    !continuing &&
    !continuesRun &&
    (userAskedForTurn(startedBy) || startedBy.sentFrom !== undefined);
  // Read past messages still queued: an agent's is written when it queues.
  const ran = failedTurnMessage({ ...thread, session }) ?? startedBy;
  const forAnotherThread =
    !continuing &&
    triggerHere(ran) === undefined &&
    (answersHeldableRequest(readModel, thread, session, ran) ||
      reportsToTopLevel(thread, session, ran));
  const mayWait = settingOn || continuing;
  const switching: OrchestrationSession = {
    ...session,
    lastErrorUsageLimit: { ...limit, pendingSwitch: mayWait ? "orReset" : "only" },
  };
  // Without a wait to hold it, a parent's request fails now, so nothing continues it later.
  const maySwitch =
    accountSwitch === "now" ||
    (accountSwitch !== null &&
      (mayWait || heldRequestsOf(readModel, { ...thread, session: switching }) === null));
  if (!continuing && !((settingOn || maySwitch) && (fromUser || forAnotherThread))) return session;
  if (accountSwitch === "now") return switching;
  return {
    ...session,
    ...(maySwitch ? { lastErrorUsageLimit: { ...limit, switchAfterWork: true as const } } : {}),
    ...(mayWait ? { continueAtReset: continueAtResetFor(resetsAt) } : {}),
  };
}

/**
 * The turn answers its parent's request on this computer, still `running`:
 * the request can wait for the continue. Not a lead chat's pass (nothing is
 * owed for one), a linked computer's request, a room agent's turn, or a
 * child stopped on a Codex goal the limit paused (its continue sends no
 * message to answer with).
 */
function answersHeldableRequest(
  readModel: OrchestrationReadModel,
  thread: OrchestrationThread,
  session: OrchestrationSession,
  startedBy: OrchestrationMessage,
): boolean {
  const origin = startedBy.fromThread;
  if (
    origin === undefined ||
    origin.kind !== "request" ||
    origin.environmentId !== undefined ||
    origin.ceiling !== undefined ||
    !isAttachedChild(thread) ||
    thread.parentThreadId !== origin.threadId ||
    (thread.remoteOrigin ?? null) !== null ||
    sessionSlotParticipantId(session) !== null ||
    thread.goal?.status === "usageLimited"
  ) {
    return false;
  }
  const parent = readModel.threads.find((entry) => entry.id === origin.threadId);
  return (
    parent?.childRequests.open.some(
      (request) =>
        request.requestId === origin.requestId &&
        request.childThreadId === thread.id &&
        request.remote === undefined &&
        request.status === "running" &&
        request.childMessageId === startedBy.id,
    ) === true
  );
}

/**
 * A report from one of its threads: its turn continues by itself at the
 * reset, in a thread with a parent too, whose own report of that turn went
 * up when it failed (docs/design/agent-autonomy-no-limits.md, rule 13).
 */
function reportsToTopLevel(
  thread: OrchestrationThread,
  session: OrchestrationSession,
  startedBy: OrchestrationMessage,
): boolean {
  return (
    startedBy.fromThread?.kind === "report" &&
    // One a move brought started no turn here.
    startedBy.imported !== true &&
    (thread.remoteOrigin ?? null) === null &&
    sessionSlotParticipantId(session) === null
  );
}

/**
 * Whether a thread already has the user's work in it: a user message, or a
 * turn running or about to. A thread made without a message (the goal flow's,
 * or one an older build left half-made) can still take a first send's start.
 */
function hasThreadStarted(thread: OrchestrationThread): boolean {
  const session = thread.session;
  return (
    thread.messages.some((message) => message.role === "user") ||
    (session !== null &&
      (session.status === "running" ||
        session.status === "starting" ||
        (session.activeTurnId ?? null) !== null))
  );
}

/** Record the closures together with the message or removal that ends those questions. */
function closeMessageQuestions(
  thread: OrchestrationThread,
  input: MessageQuestionClosure & {
    readonly commandId: OrchestrationCommand["commandId"];
    readonly createdAt: string;
  },
): ReadonlyArray<PlannedOrchestrationEvent> {
  return messageQuestionClosures({ thread, ...input }).map(({ requestId, activity }) => ({
    ...withEventBase({
      aggregateKind: "thread",
      aggregateId: thread.id,
      occurredAt: input.createdAt,
      commandId: input.commandId,
      metadata: { requestId },
    }),
    type: "thread.activity-appended" as const,
    payload: { threadId: thread.id, activity },
  }));
}

/**
 * A steer the user sent with Fast Mode off turns it off in the running turn, so the chat keeps it
 * off too. A turn the user doesn't start, like another agent's report, would bring it back and
 * spend usage credits. The rest of the pick waits for a normal send.
 */
function keepFastModeOff(
  thread: OrchestrationThread,
  participantId: ThreadParticipantId | null,
  steeredWith: ModelSelection | undefined,
  base: () => ReturnType<typeof withEventBase>,
  createdAt: string,
): PlannedOrchestrationEvent[] {
  if (steeredWith === undefined || picksFastMode(steeredWith)) return [];
  const threadId = thread.id;
  const agentKey = roomAgentKey(participantId);
  const saved = turnFastModeOff(currentAgentModel(thread, participantId));
  const sent = turnFastModeOff(thread.sentModels?.[agentKey]);
  return [
    ...(saved === undefined
      ? []
      : [
          participantId === null
            ? {
                ...base(),
                type: "thread.meta-updated" as const,
                payload: { threadId, modelSelection: saved, updatedAt: createdAt },
              }
            : {
                ...base(),
                type: "thread.participant-updated" as const,
                payload: { threadId, participantId, modelSelection: saved, updatedAt: createdAt },
              },
        ]),
    ...(sent === undefined
      ? []
      : [
          {
            ...base(),
            type: "thread.sent-model-recorded" as const,
            payload: { threadId, agentKey, modelSelection: sent, createdAt },
          },
        ]),
  ];
}

/**
 * A message for the agent at work: steers into its turn when it can, else waits
 * in the queue for its agent, like a message the user typed while it worked.
 */
function decideFollowUpSubmit(
  targetThread: OrchestrationThread,
  command: Extract<OrchestrationCommand, { readonly type: "thread.follow-up.submit" }>,
  options?: { readonly overtakes?: MessageId },
): Effect.Effect<DecideOrchestrationCommandResult, OrchestrationCommandInvariantError> {
  return Effect.gen(function* () {
    if (command.fromOutside !== undefined) {
      return yield* decideOutsideFollowUpQueue(targetThread, command, command.fromOutside);
    }
    // In a room only the agent at work can be steered; a message for any
    // other agent waits for its turn in the queue.
    const addressedAgentId =
      command.participantId !== undefined
        ? command.participantId
        : sessionSlotParticipantId(targetThread.session);
    // Neither a scheduled check nor permission to read chats means the
    // person wrote again. Both leave the family's Stop hold in place.
    const lifted = (base: () => ReturnType<typeof withEventBase>) =>
      command.scheduledTaskId !== undefined || isChatReadAnswerMessage(command.message.messageId)
        ? []
        : [
            ...resetAgentRequestsForUser(targetThread, base, command.createdAt),
            ...resetChildRequestsForUser(targetThread, base, command.createdAt, {
              keepsPassBlock: !personWrote(command),
            }),
          ];
    // A steer that missed its turn, queued again, was written before any
    // question asked since: it closed the older ones when the user sent it.
    const closedQuestions =
      command.composer !== undefined && command.requeued !== true
        ? closeMessageQuestions(targetThread, {
            commandId: command.commandId,
            agentId: addressedAgentId,
            messageId: command.message.messageId,
            createdAt: command.createdAt,
          })
        : [];
    const canSteer =
      (command.delivery ?? "steer") === "steer" &&
      targetThread.session?.status === "running" &&
      targetThread.session.activeTurnId === command.turnId &&
      addressedAgentId === sessionSlotParticipantId(targetThread.session);
    if (!canSteer) {
      // Queued on purpose, or a steer that arrived after its turn ended (or
      // while another turn runs): hold it for the next turn instead of
      // refusing it, so the message is never lost to the race.
      const alreadyQueued = (targetThread.queuedFollowUps ?? []).some(
        (queued) => queued.messageId === command.message.messageId,
      );
      if (
        alreadyQueued ||
        targetThread.messages.some((message) => message.id === command.message.messageId)
      ) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: `Message '${command.message.messageId}' was already sent on thread '${command.threadId}'.`,
        });
      }
      const userBase = () =>
        withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        });
      const ownPick = command.automaticSwitchFromModel ?? pickBehindBackup(targetThread, command);
      return withLeadingEvents([...lifted(userBase), ...closedQuestions], {
        ...userBase(),
        type: "thread.follow-up-queued",
        payload: {
          threadId: command.threadId,
          followUp: {
            messageId: command.message.messageId,
            text: command.message.text,
            attachments: command.message.attachments,
            ...(command.message.skills !== undefined ? { skills: command.message.skills } : {}),
            ...(command.modelSelection !== undefined
              ? { modelSelection: command.modelSelection }
              : {}),
            ...(ownPick !== undefined ? { automaticSwitchFromModel: ownPick } : {}),
            ...(addressedAgentId !== null ? { participantId: addressedAgentId } : {}),
            ...(command.composer !== undefined ? { composer: command.composer } : {}),
            ...(command.pastedRanges !== undefined ? { pastedRanges: command.pastedRanges } : {}),
            ...(command.sentFrom !== undefined ? { sentFrom: command.sentFrom } : {}),
            ...(command.mayRaiseAccess === false ? { mayRaiseAccess: false as const } : {}),
            ...(command.scheduledTaskId !== undefined
              ? { scheduledTaskId: command.scheduledTaskId }
              : {}),
            ...(options?.overtakes !== undefined ? { overtakes: options.overtakes } : {}),
            runtimeMode: command.runtimeMode ?? targetThread.runtimeMode,
            interactionMode: command.interactionMode ?? targetThread.interactionMode,
            createdAt: command.createdAt,
          },
        },
      });
    }
    const steerBase = () =>
      withEventBase({
        aggregateKind: "thread",
        aggregateId: command.threadId,
        occurredAt: command.createdAt,
        commandId: command.commandId,
      });
    return withLeadingEvents(
      [
        ...lifted(steerBase),
        ...closedQuestions,
        ...keepFastModeOff(
          targetThread,
          addressedAgentId,
          command.modelSelection,
          steerBase,
          command.createdAt,
        ),
      ],
      {
        ...steerBase(),
        type: "thread.follow-up-submitted",
        payload: {
          threadId: command.threadId,
          turnId: command.turnId,
          messageId: command.message.messageId,
          role: "user",
          text: command.message.text,
          attachments: command.message.attachments,
          ...(command.message.skills !== undefined ? { skills: command.message.skills } : {}),
          // If it misses this turn, it becomes the next one under this pick and these modes.
          ...(command.modelSelection !== undefined
            ? { modelSelection: command.modelSelection }
            : {}),
          ...(command.runtimeMode !== undefined ? { runtimeMode: command.runtimeMode } : {}),
          ...(command.interactionMode !== undefined
            ? { interactionMode: command.interactionMode }
            : {}),
          // Steering goes to the agent at work.
          ...(addressedAgentId !== null ? { participantId: addressedAgentId } : {}),
          ...(command.composer !== undefined ? { composer: command.composer } : {}),
          ...(command.pastedRanges !== undefined ? { pastedRanges: command.pastedRanges } : {}),
          ...(command.sentFrom !== undefined ? { sentFrom: command.sentFrom } : {}),
          ...(command.mayRaiseAccess === false ? { mayRaiseAccess: false as const } : {}),
          createdAt: command.createdAt,
        },
      },
    );
  });
}

/**
 * An outside agent's message for a thread at work:
 * always queued for the thread's own agent, never steered,
 * one per connection per thread, and only where it could send now but for
 * the running turn. It isn't the user writing, so nothing of theirs moves.
 */
function decideOutsideFollowUpQueue(
  targetThread: OrchestrationThread,
  command: Extract<OrchestrationCommand, { readonly type: "thread.follow-up.submit" }>,
  origin: OutsideTurnOrigin,
): Effect.Effect<DecideOrchestrationCommandResult, OrchestrationCommandInvariantError> {
  return Effect.gen(function* () {
    const refused = (refusal: OutsideTurnRefusal) =>
      new OrchestrationCommandInvariantError({
        commandType: command.type,
        detail: refusal.detail,
        ...(refusal.refusal !== undefined ? { refusal: refusal.refusal } : {}),
      });
    const refusal = outsideQueueRefusal(targetThread, origin);
    if (refusal !== null) return yield* refused(refusal);
    if (
      targetThread.messages.some((message) => message.id === command.message.messageId) ||
      (targetThread.queuedFollowUps ?? []).some(
        (queued) => queued.messageId === command.message.messageId,
      )
    ) {
      return yield* new OrchestrationCommandInvariantError({
        commandType: command.type,
        detail: `Message '${command.message.messageId}' was already sent on thread '${command.threadId}'.`,
      });
    }
    return {
      ...withEventBase({
        aggregateKind: "thread",
        aggregateId: command.threadId,
        occurredAt: command.createdAt,
        commandId: command.commandId,
      }),
      type: "thread.follow-up-queued",
      payload: {
        threadId: command.threadId,
        followUp: {
          messageId: command.message.messageId,
          text: command.message.text,
          attachments: [],
          fromOutside: { connectionId: origin.connectionId, name: origin.name },
          runtimeMode: targetThread.runtimeMode,
          interactionMode: targetThread.interactionMode,
          createdAt: command.createdAt,
        },
      },
    };
  });
}

/** Cancel only checks already waiting at Stop so their slots are free and a restart cannot send them. */
function cancelScheduledChecksOnStop(
  thread: OrchestrationThread,
  base: () => Omit<OrchestrationEvent, "sequence" | "type" | "payload">,
  createdAt: string,
): ReadonlyArray<PlannedOrchestrationEvent> {
  return (thread.queuedFollowUps ?? [])
    .filter((entry) => entry.scheduledTaskId !== undefined)
    .map((entry): PlannedOrchestrationEvent => ({
      ...base(),
      type: "thread.follow-up-unqueued",
      payload: { threadId: thread.id, messageId: entry.messageId, reason: "cancelled", createdAt },
    }));
}

/**
 * Stop: command output that would have gone to an agent by itself is held, so
 * a command finishing later never wakes up work the user stopped. The user
 * can still send it by hand.
 */
function holdCommandOutputOnStop(
  thread: OrchestrationThread,
  base: () => Omit<OrchestrationEvent, "sequence" | "type" | "payload">,
  createdAt: string,
): ReadonlyArray<PlannedOrchestrationEvent> {
  return (thread.commandRuns ?? []).filter(commandRunAwaitsAutoSend).map((run) => ({
    ...base(),
    type: "thread.command-run-updated" as const,
    payload: {
      threadId: thread.id,
      progress: { runId: run.runId, autoSend: false, heldReason: "stopped" as const },
      createdAt,
    },
  }));
}

/**
 * Stop: every agent in the thread that set itself a check-back has it
 * cancelled, so a stopped agent never wakes itself up later. Nothing drops a
 * schedule from a live runtime, so each such agent's runtime stops, with any
 * background work it left running (the user asked to stop). Jobs saved to the
 * project count too: they would fire in that runtime, and they come back
 * from disk the next time the agent runs.
 */
function endCheckBacksOnStop(
  thread: OrchestrationThread,
  base: () => Omit<OrchestrationEvent, "sequence" | "type" | "payload">,
  createdAt: string,
): ReadonlyArray<PlannedOrchestrationEvent> {
  const agents = new Set(
    (thread.checkBacks ?? [])
      .filter((checkBack) => checkBack.dormant !== true)
      .map((checkBack) => checkBack.participantId),
  );
  return [...agents].map((participantId) => ({
    ...base(),
    type: "thread.check-back-cancel-requested" as const,
    payload: { threadId: thread.id, participantId, stopBackgroundWork: true, createdAt },
  }));
}

/**
 * Clears the lead pointer of every project that names one of `threadIds`.
 * Reads the raw pointer, so a stale one is cleaned up too.
 */
function leadClearEvents(
  readModel: OrchestrationReadModel,
  threadIds: ReadonlyArray<ThreadId>,
  commandId: OrchestrationCommand["commandId"],
  occurredAt: string,
): PlannedOrchestrationEvent[] {
  return readModel.projects
    .filter(
      (project) =>
        project.deletedAt === null &&
        project.leadThreadId !== undefined &&
        project.leadThreadId !== null &&
        threadIds.includes(project.leadThreadId),
    )
    .map((project) => ({
      ...withEventBase({
        aggregateKind: "project",
        aggregateId: project.id,
        occurredAt,
        commandId,
      }),
      type: "project.meta-updated" as const,
      payload: { projectId: project.id, leadThreadId: null, updatedAt: occurredAt },
    }));
}

/** The parent's requests a child's wait to continue holds open (`isHeldByContinueAtReset`). */
function heldRequestsOf(
  readModel: OrchestrationReadModel,
  child: OrchestrationThread,
): {
  readonly parent: OrchestrationThread;
  readonly held: OrchestrationThread["childRequests"]["open"];
} | null {
  if (!isAttachedChild(child) || child.parentThreadId === null) return null;
  const parent = readModel.threads.find((entry) => entry.id === child.parentThreadId);
  if (parent === undefined) return null;
  const held = parent.childRequests.open.filter(
    (request) =>
      request.childThreadId === child.id &&
      request.remote === undefined &&
      isHeldByContinueAtReset(child, request),
  );
  return held.length === 0 ? null : { parent, held };
}

/**
 * The parent's requests a child's turn, cut off by a restart, was answering:
 * the one the request recorded, or, before a turn is recorded, the one its
 * message started. None while the parent's own move holds its family's work.
 */
function requestsRestartCutOff(
  readModel: OrchestrationReadModel,
  child: OrchestrationThread,
  cut: RestartedTurn,
): {
  readonly parent: OrchestrationThread;
  readonly held: OrchestrationThread["childRequests"]["open"];
} | null {
  if (
    !isAttachedChild(child) ||
    child.parentThreadId === null ||
    (child.remoteOrigin ?? null) !== null
  ) {
    return null;
  }
  const parent = readModel.threads.find((entry) => entry.id === child.parentThreadId);
  if (parent === undefined || familyWorkStopped(parent)) return null;
  const held = parent.childRequests.open.filter(
    (request) =>
      request.childThreadId === child.id &&
      request.remote === undefined &&
      request.status === "running" &&
      (request.answeringTurnId !== undefined
        ? request.answeringTurnId === cut.turnId
        : cut.messageId !== null && request.childMessageId === cut.messageId),
  );
  return held.length === 0 ? null : { parent, held };
}

/**
 * The parent's `awaiting_background` requests held by a child's verification
 * retry chain: matching the failed verification run's `turnId` so a
 * `verificationRetry` turn rebinds them instead of settling them early.
 */
function verificationHeldRequestsOf(
  readModel: OrchestrationReadModel,
  child: OrchestrationThread,
  retryMessageId: MessageId,
): {
  readonly parent: OrchestrationThread;
  readonly held: OrchestrationThread["childRequests"]["open"];
  readonly failedTurnId: TurnId;
} | null {
  const retryRun = verificationRunForRetryMessage(child.verification, retryMessageId);
  const failedTurnId = retryRun?.willRetry === true ? (retryRun.turnId ?? null) : null;
  if (failedTurnId === null || !isAttachedChild(child) || child.parentThreadId === null) {
    return null;
  }
  const parent = readModel.threads.find((entry) => entry.id === child.parentThreadId);
  if (parent === undefined) return null;
  const held = parent.childRequests.open.filter(
    (request) =>
      request.childThreadId === child.id &&
      request.remote === undefined &&
      request.status === "awaiting_background" &&
      request.candidateTurnId === failedTurnId,
  );
  return held.length === 0 ? null : { parent, held, failedTurnId };
}

/** The run whose test edits the user still has to keep or undo. */
const requireUndecidedTestEdits = (input: {
  readonly thread: OrchestrationThread;
  readonly command: OrchestrationCommand;
  readonly runId: VerificationRunId;
}) => {
  const run = undecidedTestsRun(input.thread.verification, input.runId);
  return run !== undefined
    ? Effect.succeed(run)
    : Effect.fail(
        new OrchestrationCommandInvariantError({
          commandType: input.command.type,
          detail:
            "You already kept or undid these test changes, or a newer check replaced this one.",
        }),
      );
};

function verificationCancelEvents(
  thread: OrchestrationThread,
  base: () => Omit<OrchestrationEvent, "sequence" | "type" | "payload">,
  createdAt: string,
  reason: "cancelled" | "server_restart" = "cancelled",
): ReadonlyArray<PlannedOrchestrationEvent> {
  if (!isVerificationLive(thread.verification)) return [];
  const targetRunId =
    activeVerificationRun(thread.verification)?.runId ??
    pendingVerificationRetryRun(thread.verification)?.runId ??
    null;
  return [
    {
      ...base(),
      type: "thread.verification-cancelled",
      payload: {
        threadId: thread.id,
        runId: targetRunId,
        reason,
        cancelledAt: createdAt,
      },
    },
  ];
}

/**
 * A child's wait to continue after a usage limit ends without its continue
 * (Stop, the switch turned off, the user or another message starting a turn,
 * a new failure): the request it held settles in the same decision.
 */
const decideHeldRequestsEnd = Effect.fn("decideHeldRequestsEnd")(function* (input: {
  readonly readModel: OrchestrationReadModel;
  readonly child: OrchestrationThread;
  readonly outcome: "failed" | "stopped";
  readonly why: string;
  readonly createdAt: string;
}) {
  const found = heldRequestsOf(input.readModel, input.child);
  if (found === null) return [] as ReadonlyArray<PlannedOrchestrationEvent>;
  return yield* decideCommandSequence({
    readModel: input.readModel,
    commands: found.held.map((request): OrchestrationCommand => ({
      ...heldRequestEnded(input.child, request, input.outcome, input.why),
      threadId: found.parent.id,
      createdAt: input.createdAt,
    })),
  });
});

/**
 * Stop ends the wait and settles the request it held in the same decision.
 * An accepted move also cancels a pending switch before the thread freezes.
 */
const decideWaitEndOnStop = Effect.fn("decideWaitEndOnStop")(function* (
  readModel: OrchestrationReadModel,
  thread: OrchestrationThread,
  commandId: OrchestrationCommand["commandId"],
  createdAt: string,
  why = "the user stopped it",
) {
  const session = thread.session;
  const lastErrorAt = session?.lastErrorAt ?? null;
  const waiting = waitsForUsage(session);
  if ((!waiting && !session?.lastErrorUsageLimit?.switchAfterWork) || lastErrorAt === null) {
    return [] as ReadonlyArray<PlannedOrchestrationEvent>;
  }
  const settled = waiting
    ? yield* decideHeldRequestsEnd({
        readModel,
        child: thread,
        outcome: "stopped",
        why,
        createdAt,
      })
    : [];
  return [
    {
      ...withEventBase({
        aggregateKind: "thread",
        aggregateId: thread.id,
        occurredAt: createdAt,
        commandId,
      }),
      type: "thread.continue-at-reset-set" as const,
      payload: { threadId: thread.id, lastErrorAt, continueAtReset: null, updatedAt: createdAt },
    },
    ...settled,
  ];
});

/** Requeues waiting messages for other accounts. The one being sent is still queued, and goes. */
function redirectWaiting(
  thread: OrchestrationThread,
  redirected: readonly OrchestrationQueuedFollowUp[],
  base: () => ReturnType<typeof withEventBase>,
  sending?: MessageId,
): PlannedOrchestrationEvent[] {
  return redirected
    .filter((queued) => queued.messageId !== sending)
    .map((followUp) => ({
      ...base(),
      type: "thread.follow-up-queued" as const,
      payload: { threadId: thread.id, redirected: true as const, followUp },
    }));
}

/** Gives the chat back the pick an automatic switch left, with the messages waiting for `backup`. */
function returnToPick(
  thread: OrchestrationThread,
  pick: ModelSelection,
  backup: ModelSelection | undefined,
  base: () => ReturnType<typeof withEventBase>,
  createdAt: string,
  sending?: MessageId,
): PlannedOrchestrationEvent[] {
  return [
    // A message waiting for a cancelled backup would still take the chat there.
    ...redirectWaiting(thread, returnWaiting(thread, backup?.instanceId), base, sending),
    {
      ...base(),
      type: "thread.sent-model-recorded",
      payload: { threadId: thread.id, agentKey: "primary", modelSelection: pick, createdAt },
    },
    {
      ...base(),
      type: "thread.meta-updated",
      payload: { threadId: thread.id, modelSelection: pick, updatedAt: createdAt },
    },
  ];
}

/** Ends the start of a switch whose message will not be sent, which nothing else would settle. */
function endPreparedStart(
  threadId: ThreadId,
  session: OrchestrationSession,
  base: () => ReturnType<typeof withEventBase>,
  createdAt: string,
): PlannedOrchestrationEvent[] {
  return [
    { ...base(), type: "thread.session-stop-requested", payload: { threadId, createdAt } },
    {
      ...base(),
      type: "thread.session-set",
      payload: {
        threadId,
        session: {
          ...clearPendingSwitch(session),
          status: "ready",
          activeTurnId: null,
          continueAtReset: null,
          updatedAt: createdAt,
        },
      },
    },
  ];
}

/** Calls off a move to a backup. A message the user wrote stays theirs to retry. */
function undoHandoff(
  thread: OrchestrationThread,
  { message, leaves, backup }: UnsentHandoff,
  base: () => ReturnType<typeof withEventBase>,
  createdAt: string,
): PlannedOrchestrationEvent[] {
  const returned = returnToPick(thread, leaves, backup, base, createdAt);
  if (!thread.session || !isAutomaticContinue(message)) return returned;
  return [
    {
      ...base(),
      type: "thread.continue-at-reset-skipped",
      payload: { threadId: thread.id, messageId: message.id, skippedAt: createdAt },
    },
    ...returned,
    ...endPreparedStart(thread.id, thread.session, base, createdAt),
  ];
}

/** The pick the chat has once `move` ends. An account picked since the move, as for a goal, stays. */
const pickAfterMove = (thread: OrchestrationThread, move: UnsentHandoff): ModelSelection =>
  thread.modelSelection.instanceId === move.backup.instanceId ? move.leaves : thread.modelSelection;

/** Ends a move the backup hasn't taken, for work that can't go on with it. */
function endUntakenMove(
  thread: OrchestrationThread,
  base: () => ReturnType<typeof withEventBase>,
  createdAt: string,
  sending?: MessageId,
): PlannedOrchestrationEvent[] {
  const move = standingHandoff(thread);
  if (!move) return [];
  const pick = pickAfterMove(thread, move);
  return returnToPick(thread, pick, move.backup, base, createdAt, sending);
}

/** Ends an unfinished move before an agent joins, since rooms don't move to backups. */
const endMoveForRoom = Effect.fn("endMoveForRoom")(function* (
  thread: OrchestrationThread,
  command: { readonly type: string; readonly createdAt: string },
  base: () => ReturnType<typeof withEventBase>,
): Effect.fn.Return<PlannedOrchestrationEvent[], OrchestrationCommandInvariantError> {
  const move = standingHandoff(thread);
  // Its message is on the way there, and only Stop can take that back.
  if (move && !move.wentElsewhere && thread.session?.status === "starting") {
    return yield* new OrchestrationCommandInvariantError({
      commandType: command.type,
      detail:
        "This thread is moving to a backup. Wait for it to start, or press Stop, before adding an agent.",
    });
  }
  return endUntakenMove(thread, base, command.createdAt);
});

const planMoveWithSwitchCancellation = Effect.fn("planMoveWithSwitchCancellation")(function* (
  readModel: OrchestrationReadModel,
  thread: OrchestrationThread,
  command: Extract<
    OrchestrationCommand,
    { type: "thread.move.queue" | "thread.move.start" | "thread.move.set-mode" }
  >,
  decision: ChildThreadDecision,
) {
  const events = yield* planChildThreadDecision(command.type, decision);
  if (events.length === 0) return events;
  const stopsWork =
    command.type === "thread.move.set-mode" ||
    command.type === "thread.move.start" ||
    command.mode === "stop-now";
  const handoff = stopsWork ? preparingHandoff(thread) : undefined;
  const preparing = stopsWork && (handoff !== undefined || preparingAccountSwitch(thread));
  const limit = thread.session?.lastErrorUsageLimit;
  if (!limit?.pendingSwitch && !limit?.switchAfterWork && !preparing) return events;
  const base = () =>
    withEventBase({
      aggregateKind: "thread",
      aggregateId: thread.id,
      occurredAt: command.createdAt,
      commandId: command.commandId,
    });
  const prepCancel: PlannedOrchestrationEvent[] = [];
  if (preparing && thread.session) {
    const startMsg = turnStartingMessage(thread, thread.session);
    prepCancel.push(
      ...decideAgentChainStop(thread, base, command.createdAt, {
        holdsFamily: true,
        keepHold: true,
      }),
    );
    if (handoff) {
      prepCancel.push(...undoHandoff(thread, handoff, base, command.createdAt));
    } else if (startMsg && startMsg.notSent !== true) {
      prepCancel.push({
        ...base(),
        type: "thread.continue-at-reset-skipped",
        payload: {
          threadId: thread.id,
          messageId: startMsg.id,
          skippedAt: command.createdAt,
        },
      });
    }
  }
  const lastErrorAt = thread.session?.lastErrorAt ?? null;
  if (limit?.switchAfterWork && lastErrorAt !== null) {
    // Only the switch ends here: a move leaves a wait for the reset as it was.
    prepCancel.push({
      ...base(),
      type: "thread.continue-at-reset-set",
      payload: {
        threadId: thread.id,
        lastErrorAt,
        continueAtReset: thread.session?.continueAtReset ?? null,
        updatedAt: command.createdAt,
      },
    });
  }
  const ended = limit?.pendingSwitch
    ? yield* decideWaitEndOnStop(
        readModel,
        thread,
        command.commandId,
        command.createdAt,
        "the thread was moving to another computer.",
      )
    : preparing
      ? yield* decideHeldRequestsEnd({
          readModel,
          child: thread,
          outcome: "failed",
          why: "the thread was moving to another computer.",
          createdAt: command.createdAt,
        })
      : [];
  return [...prepCancel, ...ended, ...events];
});

/** Why a stop meant for one turn is refused: the thread is at another one. */
export const STOP_TURN_MOVED_ON = "The turn it meant to stop isn't the one running now.";

/** The turn a Stop is for: the one running now, if any. */
export function turnBeingStopped(thread: OrchestrationThread): TurnId | undefined {
  return (
    thread.session?.activeTurnId ??
    (thread.latestTurn?.state === "running" ? thread.latestTurn.turnId : undefined) ??
    undefined
  );
}

/**
 * The turn a Stop is recorded for (OrchestrationSession.stopRequestedTurnId).
 * A continue or a scheduled run still on its way has none yet and is named by
 * its message, so a restart right after can't bring it back.
 */
function turnToKeepStopped(thread: OrchestrationThread): TurnId | undefined {
  const starting =
    thread.session !== null && thread.session.activeTurnId === null
      ? messageStillStarting(thread, sessionSlotParticipantId(thread.session))
      : undefined;
  // Nothing marks a scheduled run's message.
  return starting !== undefined &&
    (isAutomaticContinue(starting) || turnMessageOrigin({ message: starting }) === "automatic")
    ? startingTurnId(starting.id)
    : turnBeingStopped(thread);
}

/**
 * The persisted user message that `thread.turn.retry` or `thread.turn.resend`
 * targets. Shared with `OrchestrationEngine` so retry recovery can look up the
 * message's original `thread.turn-start-requested` event.
 */
export function findRetryTargetMessage(
  thread: OrchestrationThread,
  command: Extract<OrchestrationCommand, { type: "thread.turn.retry" | "thread.turn.resend" }>,
): OrchestrationMessage | undefined {
  const queuedIds = new Set((thread.queuedFollowUps ?? []).map((queued) => queued.messageId));
  const turnMessages = thread.messages.filter(
    (message) =>
      !isTurnAside(message) && message.requestOutcome !== "cancelled" && !queuedIds.has(message.id),
  );
  return command.type === "thread.turn.resend"
    ? turnMessages.find((message) => message.role === "user" && message.id === command.messageId)
    : turnMessages.findLast((message) => message.role === "user");
}

/**
 * What the user added while the turn being retried ran and its agent never got
 * to: no words of that turn begin after it. The retry sends it along, or it
 * would sit in the chat unanswered with no way to send it again. A retry that
 * fails too sends the same again: Retry repeats everything its turn was given.
 */
function unansweredFollowUps(
  thread: OrchestrationThread,
  retried: OrchestrationMessage,
  participantId: ThreadParticipantId | null,
): ReadonlyArray<OrchestrationMessage> {
  const messages = thread.messages.toSorted(compareTranscriptOrder);
  const since = messages.slice(messages.findIndex((message) => message.id === retried.id) + 1);
  // What no longer fits in one message stays where it is, in the chat.
  let room = PROVIDER_SEND_TURN_MAX_INPUT_CHARS - retried.text.length;
  return since.filter(
    (message, index) =>
      message.role === "user" &&
      message.turnId !== null &&
      message.sideTurnId === undefined &&
      message.requestKind === undefined &&
      isUserQueuedFollowUp({ ...message, messageId: message.id }) &&
      message.imported !== true &&
      message.notSent !== true &&
      (message.participantId ?? null) === participantId &&
      !isEmptiedMessage(message) &&
      !since
        .slice(index + 1)
        .some((later) => later.role === "assistant" && later.turnId === message.turnId) &&
      (room -= message.text.length + 2) >= 0,
  );
}

export const decideOrchestrationCommand = Effect.fn("decideOrchestrationCommand")(function* ({
  command: submitted,
  readModel,
  drained,
  retrySourceProposedPlan,
  lastAttempt,
}: {
  readonly command: OrchestrationCommand;
  readonly readModel: OrchestrationReadModel;
  /**
   * Internal: the queued message a `thread.follow-up.send-queued` is sending,
   * for the turn it decides in turn (threadMoveGuardRefusal lets a room's
   * hand-off or reply through while a move waits).
   */
  readonly drained?: OrchestrationQueuedFollowUp | undefined;
  /**
   * Internal: original `sourceProposedPlan` recovered from the event log for
   * the message being retried or resent.
   */
  readonly retrySourceProposedPlan?: SourceProposedPlanReference | undefined;
  /** Internal: how the message being retried or resent was last sent, from the event log. */
  readonly lastAttempt?: LastAttempt | undefined;
}): Effect.fn.Return<DecideOrchestrationCommandResult, OrchestrationCommandInvariantError> {
  // Route here so the first message of a draft and an attached child's
  // first request go through the same gate as a later composer send.
  const target =
    submitted.type === "thread.turn.start"
      ? readModel.threads.find((thread) => thread.id === submitted.threadId)
      : undefined;
  // Only a real follow-up may bypass routing here. A new direct start from
  // a second client must not slip through just because the slot is occupied.
  const overtaken =
    submitted.type === "thread.turn.start" &&
    target &&
    // A provider pick must pass routing, never steer the account still working.
    !submitted.handoffFrom &&
    isUserTurnStart(submitted, target)
      ? continueStillStarting(target, submitted.participantId ?? null)
      : null;
  const usageRoute =
    submitted.type === "thread.turn.start" && target && overtaken === null
      ? yield* routeUsageSend(target, submitted, drained !== undefined)
      : undefined;
  const command =
    submitted.type === "thread.turn.start" && usageRoute
      ? { ...submitted, modelSelection: usageRoute.modelSelection }
      : submitted;
  // A thread moving or moved to another computer is frozen here.
  const frozenRefusal = threadMoveGuardRefusal(readModel, command, drained);
  if (frozenRefusal !== null) {
    return yield* new OrchestrationCommandInvariantError({
      commandType: command.type,
      detail: frozenRefusal,
    });
  }
  switch (command.type) {
    case "project.create": {
      yield* requireProjectAbsent({
        readModel,
        command,
        projectId: command.projectId,
      });

      return {
        ...withEventBase({
          aggregateKind: "project",
          aggregateId: command.projectId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        }),
        type: "project.created",
        payload: {
          projectId: command.projectId,
          kind: command.kind ?? DEFAULT_PROJECT_KIND,
          title: command.title,
          workspaceRoot: command.workspaceRoot,
          defaultModelSelection: command.defaultModelSelection ?? null,
          scripts: [],
          createdAt: command.createdAt,
          updatedAt: command.createdAt,
        },
      };
    }

    case "project.general-chats.relocate": {
      const project = yield* requireProject({
        readModel,
        command,
        projectId: command.projectId,
      });
      if (project.kind !== "general-chat") {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: `Project '${command.projectId}' is not the General Chats project.`,
        });
      }
      const occurredAt = yield* nowIso;
      return {
        ...withEventBase({
          aggregateKind: "project",
          aggregateId: command.projectId,
          occurredAt,
          commandId: command.commandId,
        }),
        type: "project.meta-updated",
        payload: {
          projectId: command.projectId,
          workspaceRoot: command.workspaceRoot,
          updatedAt: occurredAt,
        },
      };
    }

    case "project.meta.update": {
      const project = yield* requireWorkspaceProject({
        readModel,
        command,
        projectId: command.projectId,
      });
      const occurredAt = yield* nowIso;
      return {
        ...withEventBase({
          aggregateKind: "project",
          aggregateId: command.projectId,
          occurredAt,
          commandId: command.commandId,
        }),
        type: "project.meta-updated",
        payload: {
          projectId: command.projectId,
          ...(command.title !== undefined ? { title: command.title } : {}),
          ...(command.workspaceRoot !== undefined ? { workspaceRoot: command.workspaceRoot } : {}),
          ...(command.defaultModelSelection !== undefined
            ? { defaultModelSelection: command.defaultModelSelection }
            : {}),
          ...(command.scripts !== undefined
            ? {
                scripts: keepCleanupScript(
                  project.scripts,
                  restoreClearedChecks(project.scripts, command.scripts),
                ),
              }
            : {}),
          ...(command.phoneAlertsMuted !== undefined
            ? { phoneAlertsMuted: command.phoneAlertsMuted }
            : {}),
          ...(command.worktreeVariables !== undefined
            ? { worktreeVariables: command.worktreeVariables }
            : {}),
          updatedAt: occurredAt,
        },
      };
    }

    case "project.lead.set": {
      const project = yield* requireWorkspaceProject({
        readModel,
        command,
        projectId: command.projectId,
      });
      if (command.threadId !== null) {
        const thread = yield* requireThread({
          readModel,
          command,
          threadId: command.threadId,
        });
        const refusal = leadSetRefusal(project, thread);
        if (refusal !== null) {
          return yield* new OrchestrationCommandInvariantError({
            commandType: command.type,
            detail: refusal,
          });
        }
      }
      // One pointer: naming a new lead replaces the old one in this event.
      const occurredAt = yield* nowIso;
      const leadEvent: PlannedOrchestrationEvent = {
        ...withEventBase({
          aggregateKind: "project",
          aggregateId: command.projectId,
          occurredAt,
          commandId: command.commandId,
        }),
        type: "project.meta-updated",
        payload: {
          projectId: command.projectId,
          leadThreadId: command.threadId,
          updatedAt: occurredAt,
        },
      };
      const lead = readModel.threads.find((thread) => thread.id === command.threadId);
      if (lead === undefined || (lead.placedUnderThreadId ?? null) === null) return leadEvent;
      // A lead stands at the top of the list, so it leaves the thread it was under.
      return [
        leadEvent,
        {
          ...withEventBase({
            aggregateKind: "thread",
            aggregateId: lead.id,
            occurredAt,
            commandId: command.commandId,
          }),
          type: "thread.placed",
          payload: { threadId: lead.id, underThreadId: null, at: occurredAt },
        },
      ];
    }

    case "project.delete": {
      yield* requireWorkspaceProject({
        readModel,
        command,
        projectId: command.projectId,
      });
      const activeThreads = listThreadsByProjectId(readModel, command.projectId).filter(
        (thread) => thread.deletedAt === null,
      );
      if (activeThreads.length > 0 && command.force !== true) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: `Project '${command.projectId}' is not empty and cannot be deleted without force=true.`,
        });
      }
      if (activeThreads.length > 0) {
        return yield* decideCommandSequence({
          readModel,
          commands: [
            ...activeThreads.map(
              (thread): Extract<OrchestrationCommand, { type: "thread.delete" }> => ({
                type: "thread.delete",
                commandId: command.commandId,
                threadId: thread.id,
              }),
            ),
            {
              type: "project.delete",
              commandId: command.commandId,
              projectId: command.projectId,
            },
          ],
        });
      }

      const occurredAt = yield* nowIso;
      return {
        ...withEventBase({
          aggregateKind: "project",
          aggregateId: command.projectId,
          occurredAt,
          commandId: command.commandId,
        }),
        type: "project.deleted" as const,
        payload: {
          projectId: command.projectId,
          deletedAt: occurredAt,
        },
      };
    }

    case "thread.create": {
      const project = yield* requireProject({
        readModel,
        command,
        projectId: command.projectId,
      });
      if (project.kind === "general-chat" && (command.branch || command.worktreePath)) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "General Chat threads do not support branches or worktrees.",
        });
      }
      yield* requireThreadAbsent({
        readModel,
        command,
        threadId: command.threadId,
      });
      // A thread started by another thread's agent: its parent must be a live
      // thread of the same project, and not itself a child (one level deep).
      const parentThreadId = command.parentThreadId;
      if (parentThreadId !== undefined) {
        const parent = readModel.threads.find(
          (entry) => entry.id === parentThreadId && entry.deletedAt === null,
        );
        const lineageRefusal =
          parentThreadId === command.threadId
            ? "A thread cannot start itself."
            : parent === undefined
              ? `Thread '${parentThreadId}' does not exist.`
              : parent.projectId !== command.projectId
                ? "A thread can only start threads in its own project."
                : isAttachedChild(parent)
                  ? "A thread started by another thread cannot start threads itself."
                  : !withinModeCeiling(command, parent)
                    ? "A thread cannot be started with more access than the thread starting it."
                    : null;
        if (lineageRefusal !== null) {
          return yield* new OrchestrationCommandInvariantError({
            commandType: command.type,
            detail: lineageRefusal,
          });
        }
      }
      // A thread another computer's agent started here has no family here.
      if (command.remoteOrigin !== undefined && parentThreadId !== undefined) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "A thread is started either by a thread here or by one on a linked computer.",
        });
      }
      // Nor does a scheduled task's run: the scheduler starts it on its own.
      if (
        command.scheduledRun !== undefined &&
        (parentThreadId !== undefined || command.remoteOrigin !== undefined)
      ) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "A scheduled run's thread is started by its schedule alone.",
        });
      }
      // Nor does one an outside agent starts: it has no other origin.
      if (
        command.outsideOrigin !== undefined &&
        (parentThreadId !== undefined ||
          command.remoteOrigin !== undefined ||
          command.scheduledRun !== undefined)
      ) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "A thread an outside agent starts has no other origin.",
        });
      }
      // A worktree the thread does not own (ThreadWorktreeOrigin) is a
      // worktree, never the project folder; another thread's is lent only to
      // a thread an agent started here.
      const createdWorktreePath = normalizeWorktreePath(
        command.worktreePath,
        project.workspaceRoot,
      );
      if (command.worktreeOrigin !== undefined && createdWorktreePath === null) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "A thread is a guest only in a worktree, never in the project folder.",
        });
      }
      if (command.worktreeOrigin?.kind === "thread" && parentThreadId === undefined) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "Only a thread another thread started can work in that thread's worktree.",
        });
      }
      // A thread set up as a room before its first message starts with its
      // agents: all of them are checked before any is recorded.
      const startingAgents = command.participants ?? [];
      const seenIds = new Set<string>();
      const seenHandles = new Set<string>();
      for (const agent of startingAgents) {
        const refuse = (detail: string) =>
          new OrchestrationCommandInvariantError({ commandType: command.type, detail });
        if (!isValidParticipantId(agent.id)) {
          return yield* refuse(`Agent id '${agent.id}' must be a UUID.`);
        }
        if (seenIds.has(agent.id)) {
          return yield* refuse(`Agent '${agent.id}' is listed twice.`);
        }
        const handleKey = agent.handle.trim().toLowerCase();
        if (seenHandles.has(handleKey)) {
          return yield* refuse(`Two agents are called ${agent.handle}.`);
        }
        seenIds.add(agent.id);
        seenHandles.add(handleKey);
      }
      const threadBase = () =>
        withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        });
      // Child threads: the agent whose request starts it, kept for good, so
      // its later reports go to that agent however long the parent's history
      // grows (docs/design/agent-autonomy-no-limits.md, rule 8).
      const reportsTo =
        parentThreadId !== undefined && command.attachedToParent === true
          ? readModel.threads
              .find((entry) => entry.id === parentThreadId)
              ?.childRequests.open.find(
                (request) => request.kind === "start" && request.childThreadId === command.threadId,
              )?.from
          : undefined;
      const createdEvent: PlannedOrchestrationEvent = {
        ...threadBase(),
        type: "thread.created",
        payload: {
          threadId: command.threadId,
          projectId: command.projectId,
          title: command.title,
          modelSelection: command.modelSelection,
          runtimeMode: command.runtimeMode,
          interactionMode: command.interactionMode,
          branch: command.branch,
          worktreePath: createdWorktreePath,
          ...(parentThreadId !== undefined
            ? {
                parentThreadId,
                ...(command.parentTurnId !== undefined
                  ? { parentTurnId: command.parentTurnId }
                  : {}),
                attachedToParent: command.attachedToParent === true,
                ...(command.stopsWithParent === true && command.attachedToParent !== true
                  ? { stopsWithParent: true as const }
                  : {}),
                ...(reportsTo !== undefined ? { reportsTo } : {}),
              }
            : {}),
          ...(command.remoteOrigin !== undefined ? { remoteOrigin: command.remoteOrigin } : {}),
          ...(command.scheduledRun !== undefined ? { scheduledRun: command.scheduledRun } : {}),
          ...(command.worktreeOrigin !== undefined
            ? { worktreeOrigin: command.worktreeOrigin }
            : {}),
          ...(command.outsideOrigin !== undefined ? { outsideOrigin: command.outsideOrigin } : {}),
          createdAt: command.createdAt,
          updatedAt: command.createdAt,
        },
      };
      if (startingAgents.length === 0 && command.agentRole === undefined) {
        return createdEvent;
      }
      const ownAgentNamedEvents: Array<PlannedOrchestrationEvent> =
        command.agentRole === undefined
          ? []
          : [
              {
                ...threadBase(),
                type: "thread.participant-updated",
                payload: {
                  threadId: command.threadId,
                  participantId: null,
                  role: command.agentRole,
                  updatedAt: command.createdAt,
                },
              },
            ];
      const agentAddedEvents = startingAgents.map((agent): PlannedOrchestrationEvent => ({
        ...threadBase(),
        type: "thread.participant-added",
        payload: {
          threadId: command.threadId,
          participant: {
            id: agent.id,
            handle: agent.handle,
            ...(agent.role !== undefined ? { role: agent.role } : {}),
            modelSelection: agent.modelSelection,
            joinedAt: command.createdAt,
            leftAt: null,
          },
          updatedAt: command.createdAt,
        },
      }));
      return [createdEvent, ...ownAgentNamedEvents, ...agentAddedEvents];
    }

    case "thread.fork": {
      const project = yield* requireProject({
        readModel,
        command,
        projectId: command.projectId,
      });
      yield* requireThreadAbsent({
        readModel,
        command,
        threadId: command.threadId,
      });
      const sourceThread = yield* requireThread({
        readModel,
        command,
        threadId: command.sourceThreadId,
      });
      if (sourceThread.projectId !== command.projectId) {
        // "Continue in project" forks a General Chat into a workspace
        // project; any other cross-project fork remains invalid.
        const sourceProject = findProjectById(readModel, sourceThread.projectId);
        if (sourceProject?.kind !== "general-chat") {
          return yield* new OrchestrationCommandInvariantError({
            commandType: command.type,
            detail: `Source thread '${command.sourceThreadId}' belongs to a different project.`,
          });
        }
      }
      if (!sourceThread.messages.some((message) => message.id === command.sourceMessageId)) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: `Source message '${command.sourceMessageId}' does not exist on thread '${command.sourceThreadId}'.`,
        });
      }

      const forkRoute = yield* routeUsageSelection(command, command.modelSelection, command.type);
      const forkWorktreePath = normalizeWorktreePath(command.worktreePath, project.workspaceRoot);
      // A fork that stays in a worktree its source was lent is a guest there too.
      const forkWorktreeOrigin =
        forkWorktreePath !== null && !movesCheckout(sourceThread, forkWorktreePath)
          ? (sourceThread.worktreeOrigin ?? null)
          : null;
      const createdEvent: Omit<OrchestrationEvent, "sequence"> = {
        ...withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        }),
        type: "thread.created",
        payload: {
          threadId: command.threadId,
          projectId: command.projectId,
          title: command.title,
          modelSelection: command.modelSelection,
          runtimeMode: command.runtimeMode,
          interactionMode: command.interactionMode,
          branch: command.branch,
          worktreePath: forkWorktreePath,
          ...(forkWorktreeOrigin !== null ? { worktreeOrigin: forkWorktreeOrigin } : {}),
          createdAt: command.createdAt,
          updatedAt: command.createdAt,
        },
      };
      const forkActivityEvent: Omit<OrchestrationEvent, "sequence"> = {
        ...withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        }),
        causationEventId: createdEvent.eventId,
        type: "thread.activity-appended",
        payload: {
          threadId: command.threadId,
          activity: {
            id: crypto.randomUUID() as OrchestrationEvent["eventId"],
            tone: "info",
            kind: "thread.fork.context",
            summary: "Fork context carried over",
            payload: command.forkContext,
            turnId: null,
            createdAt: command.createdAt,
          },
        },
      };
      const userMessageEvent: Omit<OrchestrationEvent, "sequence"> = {
        ...withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        }),
        causationEventId: forkActivityEvent.eventId,
        type: "thread.message-sent",
        payload: {
          threadId: command.threadId,
          messageId: command.message.messageId,
          ...(forkRoute
            ? {
                agentModels: messageAgentModels(sourceThread, [
                  { participantId: null, modelSelection: command.modelSelection },
                ]),
              }
            : {}),
          role: "user",
          text: command.message.text,
          attachments: command.message.attachments ?? [],
          ...(command.message.skills !== undefined ? { skills: command.message.skills } : {}),
          ...(command.composer !== undefined ? { composer: command.composer } : {}),
          ...(command.pastedRanges !== undefined ? { pastedRanges: command.pastedRanges } : {}),
          ...(command.sentFrom !== undefined ? { sentFrom: command.sentFrom } : {}),
          turnId: null,
          streaming: false,
          createdAt: command.createdAt,
          updatedAt: command.createdAt,
        },
      };
      const startingSessionEvent: Omit<OrchestrationEvent, "sequence"> = {
        ...withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        }),
        causationEventId: userMessageEvent.eventId,
        type: "thread.session-set",
        payload: {
          threadId: command.threadId,
          session: {
            threadId: command.threadId,
            status: "starting",
            providerName: null,
            providerInstanceId: command.modelSelection.instanceId,
            providerSessionId: null,
            providerThreadId: null,
            runtimeMode: command.runtimeMode,
            activeTurnId: null,
            lastError: null,
            updatedAt: command.createdAt,
          },
        },
      };
      const turnStartRequestedEvent: Omit<OrchestrationEvent, "sequence"> = {
        ...withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        }),
        causationEventId: userMessageEvent.eventId,
        type: "thread.turn-start-requested",
        payload: {
          threadId: command.threadId,
          messageId: command.message.messageId,
          modelSelection: command.modelSelection,
          ...(forkRoute?.binding ? { usageBinding: forkRoute.binding } : {}),
          titleSeed: command.title,
          runtimeMode: command.runtimeMode,
          interactionMode: command.interactionMode,
          providerContext: command.providerContext,
          providerAttachments: command.providerAttachments,
          ...(command.message.skills !== undefined ? { skills: command.message.skills } : {}),
          // A new thread starts at the first Stop count; it can become a room
          // while this turn is prepared.
          chainEpoch: EMPTY_AGENT_REQUEST_STATE.chainEpoch,
          createdAt: command.createdAt,
        },
      };

      return [
        createdEvent,
        forkActivityEvent,
        userMessageEvent,
        startingSessionEvent,
        turnStartRequestedEvent,
      ];
    }

    case "thread.delete": {
      const thread = yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      if (
        command.expectedArchivedAt !== undefined &&
        thread.archivedAt !== command.expectedArchivedAt
      ) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "Thread is no longer archived at the expected timestamp.",
          refusal: "archive_changed",
        });
      }
      const occurredAt = yield* nowIso;
      const deletedEvent: PlannedOrchestrationEvent = {
        ...withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt,
          commandId: command.commandId,
        }),
        type: "thread.deleted",
        payload: {
          threadId: command.threadId,
          deletedAt: occurredAt,
        },
      };
      // Child threads: its family is separated (or deleted with it), and a
      // child's parent stops waiting on it. `alsoDelete` names the exact
      // threads the dialog confirmed (docs/design/agent-autonomy-no-limits.md):
      // only attached, unarchived descendants in that list are deleted; any
      // other attached thread under it is separated and kept.
      const withChildren = command.withChildren === true;
      const alsoDeleteTargets =
        command.alsoDelete === undefined
          ? undefined
          : attachedDescendantsOf(readModel.threads, thread.id)
              .map((entry) => entry.thread)
              .filter(
                (child) => child.archivedAt === null && command.alsoDelete!.includes(child.id),
              );
      const deletedChildIdSet =
        alsoDeleteTargets === undefined
          ? undefined
          : new Set(alsoDeleteTargets.map((child) => child.id));
      const familyEvents = [
        ...verificationCancelEvents(
          thread,
          () => childEventBase(command, occurredAt)(thread.id),
          occurredAt,
        ),
        ...(thread.queuedFollowUps ?? []).flatMap((queued) =>
          peerDeliveryFailure(
            readModel,
            thread,
            queued,
            "cancelled",
            childEventBase(command, occurredAt),
            occurredAt,
          ),
        ),
        ...childDeletionEvents(
          readModel,
          thread,
          childEventBase(command, occurredAt),
          occurredAt,
          withChildren,
          "deleted",
          deletedChildIdSet,
        ),
        // Threads it asked for on linked computers: their requests are dropped
        // there; the threads keep running, like separated children here.
        ...remoteCancelEvents(
          childEventBase(command, occurredAt),
          thread,
          thread.childRequests.open,
          occurredAt,
          false,
        ),
      ];
      // Only the children the user was shown: the ones listed in `alsoDelete`,
      // or with `withChildren` alone the direct unarchived children. Archived
      // or unlisted children are separated instead and kept.
      const childrenToDelete =
        alsoDeleteTargets !== undefined
          ? [...alsoDeleteTargets].toReversed()
          : withChildren
            ? attachedChildrenOf(readModel, thread.id).filter((child) => child.archivedAt === null)
            : [];
      const childDeletes =
        childrenToDelete.length > 0
          ? yield* decideCommandSequence({
              readModel,
              commands: childrenToDelete.map(
                (child): Extract<OrchestrationCommand, { type: "thread.delete" }> => ({
                  type: "thread.delete",
                  commandId: command.commandId,
                  threadId: child.id,
                }),
              ),
            })
          : [];
      const leadEvents = leadClearEvents(readModel, [thread.id], command.commandId, occurredAt);
      const expired = expirePeerMessagesForRemovedThreads(
        readModel,
        thread.projectId,
        new Set([thread.id]),
        childEventBase(command, occurredAt),
        occurredAt,
        new Set(childrenToDelete.map((child) => child.id)),
      );
      return familyEvents.length === 0 &&
        childDeletes.length === 0 &&
        leadEvents.length === 0 &&
        expired.length === 0
        ? deletedEvent
        : [...familyEvents, ...childDeletes, ...expired, ...leadEvents, deletedEvent];
    }

    case "thread.action.request":
    case "thread.action.respond": {
      const decision = decideThreadActionReview(readModel, command, yield* nowIso);
      if ("refusal" in decision) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: decision.refusal,
        });
      }
      return yield* decideCommandSequence({ commands: decision.commands, readModel });
    }

    case "thread.archive": {
      const thread = yield* requireThreadNotArchived({
        readModel,
        command,
        threadId: command.threadId,
      });
      const occurredAt = yield* nowIso;
      const baseFor = childEventBase(command, occurredAt);
      const archivedEvent: PlannedOrchestrationEvent = {
        ...baseFor(command.threadId),
        type: "thread.archived",
        payload: {
          threadId: command.threadId,
          archivedAt: occurredAt,
          updatedAt: occurredAt,
        },
      };
      // Child threads: nothing it asked for comes back any more; its settled
      // children are archived with it and its live ones separated; a child's
      // parent stops waiting on it.
      const plan = childArchivePlan(readModel, thread);
      const familyEvents: ReadonlyArray<PlannedOrchestrationEvent> = [
        // Archiving stops its agent, and the background work with it: restored,
        // it must not read as waiting for work that is gone. First, as it writes
        // the whole session: what the events below end in it stays ended.
        ...(thread.session !== null && hasBackgroundWork(thread.session, "room")
          ? [
              {
                ...baseFor(thread.id),
                type: "thread.session-set" as const,
                payload: {
                  threadId: thread.id,
                  session: withOtherAgentsTasks(
                    { ...thread.session, ...NO_BACKGROUND_TASKS, updatedAt: occurredAt },
                    [],
                  ),
                },
              },
            ]
          : []),
        ...verificationCancelEvents(thread, () => baseFor(thread.id), occurredAt),
        ...expirePeerMessagesForRemovedThreads(
          readModel,
          thread.projectId,
          new Set([thread.id, ...plan.archive.map((child) => child.id)]),
          baseFor,
          occurredAt,
        ),
        ...[thread, ...plan.archive].flatMap((archived) =>
          expireThreadActionReview(archived, baseFor, occurredAt),
        ),
        ...decideChildDeliveriesStop(readModel, thread, baseFor, occurredAt, "archived"),
        ...plan.separate.map((child): PlannedOrchestrationEvent => ({
          ...baseFor(child.id),
          type: "thread.parent-attachment-set",
          payload: {
            threadId: child.id,
            attached: false,
            attachmentEpoch: child.parentAttachmentEpoch + 1,
            at: occurredAt,
          },
        })),
        ...plan.archive.map((child): PlannedOrchestrationEvent => ({
          ...baseFor(child.id),
          type: "thread.archived",
          payload: {
            threadId: child.id,
            archivedAt: occurredAt,
            withParent: true,
            updatedAt: occurredAt,
          },
        })),
        // An archived thread owes its parent nothing more: its attachment
        // epoch moves, as a separate does, so no report it owed comes back
        // after it is restored (docs/design/agent-autonomy-no-limits.md).
        ...[thread, ...plan.archive]
          .filter((archived) => archived.parentThreadId !== null && archived.attachedToParent)
          .map((archived): PlannedOrchestrationEvent => ({
            ...baseFor(archived.id),
            type: "thread.parent-attachment-set",
            payload: {
              threadId: archived.id,
              attached: true,
              attachmentEpoch: archived.parentAttachmentEpoch + 1,
              at: occurredAt,
            },
          })),
        ...childDeletionEvents(readModel, thread, baseFor, occurredAt, true, "archived"),
        // Its agents' settings cards waiting for an answer go with it.
        ...[thread, ...plan.archive].flatMap((archived) =>
          cancelWaitingSettingsChanges(
            archived,
            SETTINGS_CHANGE_CANCELLED.archived,
            occurredAt,
            baseFor,
          ),
        ),
        // So do the keys they asked for.
        ...[thread, ...plan.archive].flatMap((archived) =>
          cancelWaitingSecretRequests(
            archived,
            SECRET_REQUEST_CANCELLED.archived,
            occurredAt,
            baseFor,
          ),
        ),
        // An archived thread doesn't continue by itself, now or after it comes back.
        ...[thread, ...plan.archive].flatMap((archived): PlannedOrchestrationEvent[] => {
          const waits =
            usageContinuation(archived.session) !== null ||
            archived.session?.lastErrorUsageLimit?.switchAfterWork === true;
          const lastErrorAt = archived.session?.lastErrorAt ?? null;
          return !waits || lastErrorAt === null
            ? []
            : [
                {
                  ...baseFor(archived.id),
                  type: "thread.continue-at-reset-set",
                  payload: {
                    threadId: archived.id,
                    lastErrorAt,
                    continueAtReset: null,
                    updatedAt: occurredAt,
                  },
                },
              ];
        }),
      ];
      const leadEvents = leadClearEvents(
        readModel,
        [thread.id, ...plan.archive.map((child) => child.id)],
        command.commandId,
        occurredAt,
      );
      return familyEvents.length === 0 && leadEvents.length === 0
        ? archivedEvent
        : [...familyEvents, ...leadEvents, archivedEvent];
    }

    case "thread.unarchive": {
      const thread = yield* requireThreadArchived({
        readModel,
        command,
        threadId: command.threadId,
      });
      const occurredAt = yield* nowIso;
      const baseFor = childEventBase(command, occurredAt);
      const unarchivedEvent: PlannedOrchestrationEvent = {
        ...baseFor(command.threadId),
        type: "thread.unarchived",
        payload: {
          threadId: command.threadId,
          updatedAt: occurredAt,
        },
      };
      // The children its archive took along come back with it.
      const children = childrenArchivedWith(readModel, thread);
      return children.length === 0
        ? unarchivedEvent
        : [
            unarchivedEvent,
            ...children.map((child): PlannedOrchestrationEvent => ({
              ...baseFor(child.id),
              type: "thread.unarchived",
              payload: { threadId: child.id, updatedAt: occurredAt },
            })),
          ];
    }

    case "thread.pin": {
      yield* requireThreadNotPinned({
        readModel,
        command,
        threadId: command.threadId,
      });
      const occurredAt = yield* nowIso;
      return {
        ...withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt,
          commandId: command.commandId,
        }),
        type: "thread.pinned",
        payload: {
          threadId: command.threadId,
          pinnedAt: occurredAt,
          updatedAt: occurredAt,
        },
      };
    }

    case "thread.unpin": {
      yield* requireThreadPinned({
        readModel,
        command,
        threadId: command.threadId,
      });
      const occurredAt = yield* nowIso;
      return {
        ...withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt,
          commandId: command.commandId,
        }),
        type: "thread.unpinned",
        payload: {
          threadId: command.threadId,
          updatedAt: occurredAt,
        },
      };
    }

    // Setting the switch to the value it already holds still emits: the event
    // is the record of the user's word, and the projector writes the same
    // value either way. There is no "no change" outcome in this decider.
    case "thread.pull-request-automation.set": {
      const thread = yield* requireThreadNotArchived({
        readModel,
        command,
        threadId: command.threadId,
      });
      // A numbered switch belongs to a pull request the thread holds by
      // number. One it does not hold yet (its own branch's, usually) is taken
      // on here, so the switch stays with that pull request when the checkout
      // moves to another branch.
      const pullRequestNumber = command.pullRequestNumber;
      let takenOn: { readonly number: number; readonly url: string } | null = null;
      if (pullRequestNumber !== undefined) {
        const existingLinked = thread.linkedPullRequests.find(
          (linked) => linked.number === pullRequestNumber,
        );
        if (existingLinked === undefined) {
          const url = command.pullRequestUrl;
          if (url === undefined || pullRequestUrlNumber(url) !== pullRequestNumber) {
            return yield* new OrchestrationCommandInvariantError({
              commandType: command.type,
              detail:
                url === undefined
                  ? `Pull request #${pullRequestNumber} is not linked to thread '${command.threadId}'.`
                  : `'${url}' is not pull request #${pullRequestNumber}.`,
            });
          }
          takenOn = { number: pullRequestNumber, url };
        } else if (
          command.pullRequestUrl !== undefined &&
          !samePullRequestUrl(existingLinked.url, command.pullRequestUrl)
        ) {
          return yield* new OrchestrationCommandInvariantError({
            commandType: command.type,
            detail: `'${command.pullRequestUrl}' does not match linked pull request #${pullRequestNumber} (${existingLinked.url}).`,
          });
        }
      }
      const occurredAt = yield* nowIso;
      const changed: PlannedOrchestrationEvent = {
        ...withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt,
          commandId: command.commandId,
        }),
        type: "thread.pull-request-automation-changed",
        payload: {
          threadId: command.threadId,
          ...(pullRequestNumber === undefined ? {} : { pullRequestNumber }),
          ...(command.autoFix === undefined ? {} : { autoFix: command.autoFix }),
          ...(command.autoMerge === undefined ? {} : { autoMerge: command.autoMerge }),
          // The user here set a switch, so the offer to turn on what was on
          // before the move (Part 3e) has been answered.
          ...(thread.movedFrom?.pullRequestSwitches === undefined
            ? {}
            : { clearsMovedSwitches: true as const }),
          updatedAt: occurredAt,
        },
      };
      if (takenOn === null) {
        return changed;
      }
      return [
        {
          ...withEventBase({
            aggregateKind: "thread",
            aggregateId: command.threadId,
            occurredAt,
            commandId: command.commandId,
          }),
          type: "thread.pull-request-linked",
          payload: {
            threadId: command.threadId,
            number: takenOn.number,
            url: takenOn.url,
            linkedAt: occurredAt,
          },
        },
        changed,
      ];
    }

    case "thread.pull-request.link": {
      const thread = yield* requireThreadNotArchived({
        readModel,
        command,
        threadId: command.threadId,
      });
      if (thread.linkedPullRequests.some((linked) => linked.number === command.number)) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: `Pull request #${command.number} is already linked to thread '${command.threadId}'.`,
        });
      }
      return {
        ...withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        }),
        type: "thread.pull-request-linked",
        payload: {
          threadId: command.threadId,
          number: command.number,
          url: command.url,
          linkedAt: command.createdAt,
        },
      };
    }

    // Archived threads included: a closed row is the user's word about what
    // they see, wherever the thread is filed.
    case "thread.pull-request.dismiss": {
      yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      const occurredAt = yield* nowIso;
      return {
        ...withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt,
          commandId: command.commandId,
        }),
        type: "thread.pull-request-dismissed",
        payload: {
          threadId: command.threadId,
          number: command.number,
          dismissed: command.dismissed,
        },
      };
    }

    case "thread.done-override.set": {
      const thread = yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      // A quiet scheduled run wraps its thread only while its turn is still
      // the last thing there: newer work keeps the thread in front of the user.
      if (
        command.whileQuietAfter !== undefined &&
        !isQuietAfterTurn(thread, command.whileQuietAfter)
      ) {
        return [];
      }
      // A word from the parent's computer counts only while the thread is
      // still that link's (Part 3f, (g)), and never takes back a newer one
      // given here.
      if (!stillLinksThread(thread, command.byLink)) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: NOT_THE_LINKS_THREAD,
        });
      }
      // A parent's agent wraps up only a thread it started that has finished
      // (thread_wrap); the same rules the tool read first, read again here.
      const byParentAgent = command.byParentAgent;
      if (byParentAgent !== undefined) {
        const refusal =
          command.state !== "done"
            ? "An agent can only wrap a thread up, not reopen it."
            : agentWrapRefusal(
                readModel.threads.find(
                  (entry) => entry.id === byParentAgent && entry.deletedAt === null,
                ) ?? null,
                thread,
              )?.detail;
        if (refusal !== undefined) {
          return yield* new OrchestrationCommandInvariantError({
            commandType: command.type,
            detail: refusal,
          });
        }
      }
      const fromLinkedComputer = command.fromLinkedComputer === true;
      if (
        fromLinkedComputer &&
        thread.doneOverride !== null &&
        Date.parse(thread.doneOverride.at) >= Date.parse(command.at)
      ) {
        return [];
      }
      const occurredAt = yield* nowIso;
      // Child threads: a wrapped parent is not woken by a late answer.
      const wrapEvents =
        command.state === "done"
          ? decideChildDeliveriesStop(
              readModel,
              thread,
              childEventBase(command, occurredAt),
              occurredAt,
              "wrapped",
            )
          : [];
      const overrideEvent: PlannedOrchestrationEvent = {
        ...withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt,
          commandId: command.commandId,
        }),
        type: "thread.done-override-set",
        payload: {
          threadId: command.threadId,
          state: command.state,
          // The client's stamp, not `occurredAt`: the inbox compares this
          // against the thread's activity to decide whether the word still
          // stands.
          at: command.at,
        },
      };
      // A Wrap up from the parent's computer comes after the user read the
      // thread's answer there: the visit a thread gets before it is wrapped.
      // A parent's agent read its answer when it came back, so its wrap is a
      // visit too; otherwise the unseen answer would keep the thread in view.
      const marksSeen =
        command.whileQuietAfter !== undefined ||
        ((fromLinkedComputer || byParentAgent !== undefined) &&
          command.state === "done" &&
          !(thread.lastSeenAt !== null && Date.parse(thread.lastSeenAt) >= Date.parse(command.at)));
      const seenEvents: ReadonlyArray<PlannedOrchestrationEvent> = marksSeen
        ? [
            {
              ...withEventBase({
                aggregateKind: "thread",
                aggregateId: command.threadId,
                occurredAt,
                commandId: command.commandId,
              }),
              type: "thread.seen-set",
              payload: { threadId: command.threadId, at: command.at },
            },
          ]
        : [];
      return wrapEvents.length === 0 && seenEvents.length === 0
        ? overrideEvent
        : [...wrapEvents, overrideEvent, ...seenEvents];
    }

    case "thread.seen.set": {
      yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      const occurredAt = yield* nowIso;
      return {
        ...withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt,
          commandId: command.commandId,
        }),
        type: "thread.seen-set",
        payload: {
          threadId: command.threadId,
          // Last-write-wins, backwards included: "mark unread" sets seen to
          // just before the completion it is un-seeing.
          at: command.at,
        },
      };
    }

    case "thread.participant.add": {
      const thread = yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      if (!isValidParticipantId(command.participant.id)) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: `Agent id '${command.participant.id}' must be a UUID.`,
        });
      }
      if (thread.participants.some((entry) => entry.id === command.participant.id)) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: `Agent '${command.participant.id}' is already part of thread '${command.threadId}'.`,
        });
      }
      // Voice drives the thread's own runtime directly, which a room can not
      // route yet.
      if (thread.voiceActive === true) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "Stop voice before adding an agent to this thread.",
        });
      }
      if (findActiveParticipantByHandle(thread, command.participant.handle) !== undefined) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: `An agent called ${command.participant.handle} is already in this thread.`,
        });
      }
      const base = () =>
        withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        });
      return [
        ...(yield* endMoveForRoom(thread, command, base)),
        {
          ...base(),
          type: "thread.participant-added",
          payload: {
            threadId: command.threadId,
            participant: {
              id: command.participant.id,
              handle: command.participant.handle,
              modelSelection: command.participant.modelSelection,
              joinedAt: command.createdAt,
              leftAt: null,
            },
            updatedAt: command.createdAt,
          },
        },
      ];
    }

    case "thread.review.start": {
      const thread = yield* requireThread({ readModel, command, threadId: command.threadId });
      const cwd = resolveThreadWorkingCwd({
        projectCwd: readModel.projects.find((entry) => entry.id === thread.projectId)
          ?.workspaceRoot,
        effectiveCwd: thread.effectiveCwd,
        worktreePath: thread.worktreePath,
      });
      if (cwd !== command.checkoutCwd) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "The checkout changed. Request the review again.",
        });
      }
      // Plan against each previous start before committing any of them. A
      // busy or missing reviewer must not leave a partial batch running.
      return yield* decideCommandSequence({
        readModel,
        commands: command.reviewers.map((reviewer) => ({
          type: "thread.side-turn.start",
          commandId: command.commandId,
          threadId: command.threadId,
          participantId: reviewer.participantId,
          modelSelection: reviewer.modelSelection,
          sideTurnId: reviewer.sideTurnId,
          message: { messageId: reviewer.messageId, role: "user", text: command.request },
          reviewInput: command.reviewInput,
          ...(command.sentFrom !== undefined ? { sentFrom: command.sentFrom } : {}),
          createdAt: command.createdAt,
        })),
      });
    }

    case "thread.side-turn.start": {
      const thread = yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      const refuse = (detail: string) =>
        new OrchestrationCommandInvariantError({ commandType: command.type, detail });
      if (!isRoomThread(thread)) {
        return yield* refuse("Only a room can ask another agent while one works.");
      }
      // The id ends up in the side runtime's session key; see threadParticipants.
      if (!isValidParticipantId(command.sideTurnId)) {
        return yield* refuse(`Side answer id '${command.sideTurnId}' must be a UUID.`);
      }
      const participant =
        command.participantId === null
          ? null
          : (activeParticipants(thread).find((entry) => entry.id === command.participantId) ??
            null);
      if (command.participantId !== null && participant === null) {
        return yield* refuse(
          `Agent '${command.participantId}' is not in thread '${command.threadId}'.`,
        );
      }
      const review = command.reviewInput;
      if (
        review &&
        participant &&
        (participant.modelSelection.model !== command.modelSelection?.model ||
          participant.modelSelection.instanceId !== command.modelSelection.instanceId)
      ) {
        return yield* refuse("A reviewer's model changed. Check the selection and try again.");
      }
      if (
        sessionSlotParticipantId(thread.session) === command.participantId &&
        (!review ||
          thread.session?.status === "running" ||
          thread.session?.status === "starting" ||
          thread.session?.activeTurnId != null ||
          (thread.session?.awaitedBackgroundTaskCount ??
            thread.session?.pendingBackgroundTaskCount ??
            0) > 0)
      ) {
        return yield* refuse(
          review
            ? "This reviewer is still working or waiting on background tasks. Choose another agent."
            : "That agent holds the thread. Send it a normal message instead.",
        );
      }
      const busy = sideTurnStartRefusal(thread, command.participantId);
      if (busy !== null) {
        return yield* refuse(busy);
      }
      if (thread.voiceActive === true) {
        return yield* refuse("Stop voice before asking another agent.");
      }
      if (thread.messages.some((message) => message.id === command.message.messageId)) {
        return yield* refuse(`Message '${command.message.messageId}' was already sent.`);
      }
      // One id, one answer: it names the runtime and the answer's message, so
      // a reused one would pick up the old answer's late words. Clients make a
      // fresh UUID per question; this catches a resend against the messages
      // the read model holds, not every id ever used.
      if (thread.messages.some((message) => message.sideTurnId === command.sideTurnId)) {
        return yield* refuse(`Side answer '${command.sideTurnId}' was already asked.`);
      }
      const base = withEventBase({
        aggregateKind: "thread",
        aggregateId: command.threadId,
        occurredAt: command.createdAt,
        commandId: command.commandId,
      });
      const answerModel =
        command.modelSelection ?? currentAgentModel(thread, command.participantId);
      const messageSent: PlannedOrchestrationEvent = {
        ...base,
        type: "thread.message-sent",
        payload: {
          threadId: command.threadId,
          messageId: command.message.messageId,
          role: "user",
          text: command.message.text,
          attachments: [],
          ...(command.message.skills !== undefined ? { skills: command.message.skills } : {}),
          participantId: command.participantId,
          sideTurnId: command.sideTurnId,
          ...(review ? { requestKind: "review" as const, reviewInput: review } : {}),
          ...(command.pastedRanges !== undefined ? { pastedRanges: command.pastedRanges } : {}),
          ...(command.sentFrom !== undefined ? { sentFrom: command.sentFrom } : {}),
          agentModels: messageAgentModels(thread, [
            { participantId: command.participantId, modelSelection: answerModel },
          ]),
          turnId: null,
          streaming: false,
          createdAt: command.createdAt,
          updatedAt: command.createdAt,
        },
      };
      const started: PlannedOrchestrationEvent = {
        ...withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        }),
        causationEventId: messageSent.eventId,
        type: "thread.side-turn-started",
        payload: {
          threadId: command.threadId,
          sideTurn: {
            sideTurnId: command.sideTurnId,
            participantId: command.participantId,
            ...(review ? { kind: "review" as const } : {}),
            messageId: command.message.messageId,
            status: "starting",
            startedAt: command.createdAt,
          },
          modelSelection: answerModel,
        },
      };
      // A review doesn't answer outstanding questions or restart a stopped chain.
      if (review) return [messageSent, started];
      // The user wrote: agents may make requests again, and the questions
      // the agent asked to be answered with a message close.
      return [
        messageSent,
        started,
        ...closeMessageQuestions(thread, {
          commandId: command.commandId,
          agentId: command.participantId,
          messageId: command.message.messageId,
          createdAt: command.createdAt,
        }),
        ...resetAgentRequestsForUser(
          thread,
          () =>
            withEventBase({
              aggregateKind: "thread",
              aggregateId: command.threadId,
              occurredAt: command.createdAt,
              commandId: command.commandId,
            }),
          command.createdAt,
        ),
      ];
    }

    case "thread.side-turn.interrupt":
    case "thread.side-turn.mark-running":
    case "thread.side-turn.settle": {
      const thread = yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      const sideTurn = liveSideTurn(thread, command.sideTurnId) ?? null;
      // Every side-answer command names its answer; one that is over, or was
      // never this thread's, changes nothing.
      if (sideTurn === null) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: `Side answer '${command.sideTurnId}' is not running on thread '${command.threadId}'.`,
        });
      }
      const eventBase = () =>
        withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        });
      const base = eventBase();
      if (command.type === "thread.side-turn.interrupt") {
        return {
          ...base,
          type: "thread.side-turn-interrupt-requested",
          payload: {
            threadId: command.threadId,
            sideTurnId: command.sideTurnId,
            createdAt: command.createdAt,
          },
        };
      }
      if (command.type === "thread.side-turn.mark-running") {
        return {
          ...base,
          type: "thread.side-turn-running",
          payload: {
            threadId: command.threadId,
            sideTurnId: command.sideTurnId,
            updatedAt: command.createdAt,
          },
        };
      }
      // Settling is final in one step, whichever way the answer ended
      // (finished, stopped, timed out, or cut off by a restart): its text is
      // closed, and an answer without a finished reply records why. Nothing
      // later can add to it (see the side checks on delta, complete and
      // activity.append).
      const answer = thread.messages.find(
        (message) => message.role === "assistant" && message.sideTurnId === command.sideTurnId,
      );
      const closeAnswer: PlannedOrchestrationEvent[] =
        answer !== undefined && answer.streaming
          ? [
              {
                ...eventBase(),
                type: "thread.message-sent",
                payload: {
                  threadId: command.threadId,
                  messageId: answer.id,
                  role: "assistant",
                  text: "",
                  ...(sideTurn.participantId !== null
                    ? { participantId: sideTurn.participantId }
                    : {}),
                  sideTurnId: command.sideTurnId,
                  turnId: null,
                  streaming: false,
                  completesTurn: false,
                  createdAt: command.createdAt,
                  updatedAt: command.createdAt,
                },
              },
            ]
          : [];
      const reviewFailure =
        sideTurn.kind === "review" && answer === undefined && command.outcome === "completed"
          ? reviewToolFailure(thread.activities, command.sideTurnId)
          : undefined;
      const outcome = reviewFailure ? "failed" : command.outcome;
      const error = command.error ?? reviewFailure;
      const recordOutcome: PlannedOrchestrationEvent[] =
        outcome !== "completed" || answer === undefined
          ? [
              {
                ...eventBase(),
                type: "thread.activity-appended",
                payload: {
                  threadId: command.threadId,
                  activity: {
                    id: EventId.make(`side-answer-outcome:${command.sideTurnId}`),
                    tone: outcome === "failed" ? "error" : "info",
                    kind: SIDE_ANSWER_OUTCOME_ACTIVITY_KIND,
                    summary:
                      outcome === "failed"
                        ? "Side answer failed"
                        : outcome === "interrupted"
                          ? "Side answer stopped"
                          : "Side answer ended without a reply",
                    payload: {
                      outcome,
                      ...(error !== undefined ? { error } : {}),
                    },
                    turnId: null,
                    sideTurnId: command.sideTurnId,
                    participantId: sideTurn.participantId,
                    createdAt: command.createdAt,
                  },
                },
              },
            ]
          : [];
      const restart =
        command.fromPreviousProcess === true
          ? { tellCaller: command.continueAfterRestart === true }
          : undefined;
      // An agent's ask or review settles with its answer, in the same step.
      const settleRequest = settleAgentRequestForSideTurn(
        thread,
        sideTurn,
        outcome,
        answer,
        eventBase,
        command.createdAt,
        error,
        restart,
      );
      // An invite the user accepted while this answer ran starts its review now.
      const nextInvite = startQueuedInvite(
        thread,
        command.sideTurnId,
        eventBase,
        command.createdAt,
        restart,
      );
      return [
        ...closeAnswer,
        ...recordOutcome,
        ...settleRequest,
        {
          ...base,
          type: "thread.side-turn-settled",
          payload: {
            threadId: command.threadId,
            sideTurnId: command.sideTurnId,
            participantId: sideTurn.participantId,
            messageId: sideTurn.messageId,
            outcome,
            ...(answer !== undefined ? { answerMessageId: answer.id } : {}),
            ...(error !== undefined ? { error } : {}),
            ...(sideTurn.askedBy !== undefined ? { askedBy: sideTurn.askedBy } : {}),
            settledAt: command.createdAt,
          },
        },
        ...nextInvite,
      ];
    }

    case "thread.agent-request.submit":
    case "thread.agent-request.queue":
    case "thread.agent-request.detach":
    case "thread.agent-request.settle":
    case "thread.agent-invite.respond": {
      const thread = yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      const base = () =>
        withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        });
      const events = yield* planAgentRequestDecision(
        command.type,
        command.type === "thread.agent-request.submit"
          ? decideAgentRequestSubmit(thread, command, base)
          : command.type === "thread.agent-request.queue"
            ? decideAgentRequestQueue(thread, command, base)
            : command.type === "thread.agent-request.detach"
              ? decideAgentRequestDetach(thread, command, base)
              : command.type === "thread.agent-invite.respond"
                ? decideAgentInviteRespond(thread, command, base)
                : decideAgentRequestSettle(thread, command, base),
      );
      const joins = events.some(
        ({ type, payload }) =>
          type === "thread.participant-updated" && "joined" in payload && payload.joined === true,
      );
      return joins ? [...(yield* endMoveForRoom(thread, command, base)), ...events] : events;
    }

    // Never reached the agent after the queue let it go (the provider
    // reactor's last check, Stop, or a start that failed): a message no one
    // can send again is marked, so no history carries it.
    // A child's report whose turn start died before the provider took it (a
    // restart, a failed start) goes back to the front of the queue, or is
    // marked not run when it can no longer be delivered
    // (docs/design/agent-autonomy-no-limits.md, "Restart and turn binding",
    // rule A). Never a turn start: the queue's own send checks it again. The
    // chain epoch and the Stop hold stay as they are.
    case "thread.turn-start.take-back": {
      const thread = yield* requireThread({ readModel, command, threadId: command.threadId });
      const message = thread.messages.find((entry) => entry.id === command.messageId);
      const fromThread = message?.fromThread;
      if (
        message === undefined ||
        fromThread === undefined ||
        fromThread.kind !== "report" ||
        message.notSent === true ||
        (message.turnId ?? null) !== null ||
        (thread.queuedFollowUps ?? []).some((queued) => queued.messageId === message.id)
      ) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "That message is not a report whose start was cut off.",
        });
      }
      const base = () =>
        withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        });
      // In a thread that reports to a parent itself, the start's unclaimed
      // owed entry goes; the next start adds a new one.
      const owedEntryGone: ReadonlyArray<PlannedOrchestrationEvent> = (
        thread.childRequests.owedReports ?? []
      ).some((entry) => "messageId" in entry && entry.messageId === message.id)
        ? [
            {
              ...base(),
              type: "thread.child-report-dropped",
              payload: {
                threadId: thread.id,
                owed: { messageId: message.id },
                turnId: null,
                createdAt: command.createdAt,
              },
            },
          ]
        : [];
      const deliverable =
        !isStaleReport(readModel, thread, fromThread) &&
        !thread.agentRequests.hold &&
        thread.archivedAt === null &&
        (thread.move ?? null) === null;
      if (!deliverable) {
        return [
          ...owedEntryGone,
          outsideNotSentEvent(base(), thread.id, message.id, command.createdAt),
        ];
      }
      const participantId = message.participantId ?? null;
      const present =
        participantId !== null &&
        activeParticipants(thread).some((entry) => entry.id === participantId);
      return [
        ...owedEntryGone,
        {
          ...base(),
          type: "thread.follow-up-queued",
          payload: {
            threadId: command.threadId,
            followUp: {
              messageId: message.id,
              text: message.text,
              attachments: message.attachments ?? [],
              ...(present ? { participantId } : {}),
              fromThread,
              runtimeMode: thread.runtimeMode,
              interactionMode: thread.interactionMode,
              putBack: true,
              createdAt: command.createdAt,
            },
          },
        },
      ];
    }

    case "thread.message.not-run": {
      const target = yield* requireThread({ readModel, command, threadId: command.threadId });
      const message = target.messages.find((entry) => entry.id === command.messageId);
      if (message === undefined || message.notSent === true) {
        return [];
      }
      // An outside agent's message: the failure already said why in the
      // thread, and its tools tell the agent it was not sent. The event is
      // the one every client already reads as "never reached the agent".
      if (message.fromOutside !== undefined) {
        return [
          outsideNotSentEvent(
            withEventBase({
              aggregateKind: "thread",
              aggregateId: target.id,
              occurredAt: command.createdAt,
              commandId: command.commandId,
            }),
            target.id,
            message.id,
            command.createdAt,
          ),
        ];
      }
      // A lead chat's pass, refused at its ceiling or stopped: marked, said
      // once, and the lead hears on its next turn. One that failed otherwise
      // can be sent again by the user, so it stays as it is.
      if (message.fromThread?.ceiling === undefined) return [];
      if (command.reason === "failed") {
        // A transient start failure leaves the user's Retry available at the original access.
        return peerDeliveryFailure(
          readModel,
          target,
          { messageId: message.id, fromThread: message.fromThread },
          "failed",
          childEventBase(command, command.createdAt),
          command.createdAt,
        );
      }
      return passCeilingCancelEvents(
        readModel,
        target,
        { messageId: message.id, fromThread: message.fromThread },
        command.reason === "stopped"
          ? "Not run: this thread was stopped before it started."
          : message.fromThread.peer === true
            ? "Not run: this thread now has more access than the sender was approved to use."
            : "Not run: this thread has more access than the lead chat.",
        () =>
          withEventBase({
            aggregateKind: "thread",
            aggregateId: target.id,
            occurredAt: command.createdAt,
            commandId: command.commandId,
          }),
        command.createdAt,
        "start",
        command.reason,
      );
    }

    case "thread.child.start":
    case "thread.child-request.respond":
    case "thread.child.send":
    case "thread.lead.pass":
    case "thread.child-request.update":
    case "thread.child-request.settle":
    case "thread.child-report.settle":
    case "thread.child-notes.delivered":
    case "thread.remote-child.update":
    case "thread.remote-cancels.delivered":
    case "thread.remote-request.queue":
    case "thread.remote-handed-back.record": {
      const thread = yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      const baseFor = childEventBase(command, command.createdAt);
      return yield* planChildThreadDecision(
        command.type,
        command.type === "thread.child.start"
          ? decideChildStart(readModel, thread, command, baseFor)
          : command.type === "thread.child-request.respond"
            ? decideChildRespond(readModel, thread, command, baseFor)
            : command.type === "thread.child.send"
              ? decideChildSend(readModel, thread, command, baseFor)
              : command.type === "thread.lead.pass"
                ? decideLeadPass(readModel, thread, command, baseFor)
                : command.type === "thread.child-request.update"
                  ? decideChildRequestUpdate(thread, command, baseFor)
                  : command.type === "thread.child-request.settle"
                    ? decideChildRequestSettle(readModel, thread, command, baseFor)
                    : command.type === "thread.child-report.settle"
                      ? decideChildReportSettle(
                          readModel,
                          thread,
                          command,
                          baseFor,
                          command.createdAt,
                        )
                      : command.type === "thread.remote-child.update"
                        ? decideRemoteChildUpdate(thread, command, baseFor)
                        : command.type === "thread.remote-cancels.delivered"
                          ? decideRemoteCancelsDelivered(thread, command, baseFor)
                          : command.type === "thread.remote-request.queue"
                            ? decideRemoteRequestQueue(thread, command, baseFor)
                            : command.type === "thread.remote-handed-back.record"
                              ? decideRemoteHandedBackRecord(thread, command, baseFor)
                              : decideChildNotesDelivered(thread, command, baseFor),
      );
    }

    // The user's Wrap up or Reopen for a child on a linked computer.
    case "thread.remote-child.done-override.set": {
      const thread = yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      return yield* planChildThreadDecision(
        command.type,
        decideRemoteChildDoneOverride(thread, command, childEventBase(command, command.at)),
      );
    }

    case "thread.import": {
      return yield* planChildThreadDecision(
        command.type,
        decideThreadImport(readModel, command, childEventBase(command, command.createdAt)),
      );
    }

    // A first send (or a goal set on a draft) once its worktree is ready: the
    // thread, its checkout, the first work and the setup script's claim in one
    // decision, so nothing can reach the thread before it is ready.
    // The claim comes after the work so
    // the setup rows sit with the agent's first reply, not ahead of the
    // user's message.
    case "thread.start": {
      const { first } = command;
      const refuse = (detail: string) =>
        new OrchestrationCommandInvariantError({ commandType: command.type, detail });
      if (first.commandId !== command.commandId || first.threadId !== command.threadId) {
        return yield* refuse("A thread's start must carry its own first work.");
      }
      if (command.create !== undefined) {
        if (command.checkout !== undefined) {
          return yield* refuse("A new thread gets its checkout when it is created.");
        }
        yield* requireThreadAbsent({ readModel, command, threadId: command.threadId });
      } else {
        const thread = yield* requireThread({ readModel, command, threadId: command.threadId });
        if (hasThreadStarted(thread)) {
          return yield* refuse("This thread already started.");
        }
      }
      // A parent's request it answers must still be open, whether or not the
      // child reports back, so a Stop after the setup's last check wins.
      if (
        first.type === "thread.turn.start" &&
        first.fromThread?.kind === "request" &&
        !isOpenParentRequest(readModel, first.fromThread)
      ) {
        return yield* refuse("The request this turn answers was cancelled.");
      }
      const { bootstrap: _bootstrap, ...firstWork } = first;
      return yield* decideCommandSequence({
        readModel,
        commands: [
          ...(command.create !== undefined
            ? [
                {
                  ...command.create,
                  type: "thread.create" as const,
                  commandId: command.commandId,
                  threadId: command.threadId,
                },
              ]
            : []),
          ...(command.checkout !== undefined
            ? [
                {
                  type: "thread.meta.update" as const,
                  commandId: command.commandId,
                  threadId: command.threadId,
                  branch: command.checkout.branch,
                  worktreePath: command.checkout.worktreePath,
                },
              ]
            : []),
          firstWork,
          ...(command.setupScriptClaim !== undefined
            ? [
                {
                  type: "thread.activity.append" as const,
                  commandId: command.commandId,
                  threadId: command.threadId,
                  activity: command.setupScriptClaim,
                  createdAt: command.setupScriptClaim.createdAt,
                },
              ]
            : []),
        ],
      });
    }

    // A move that waits for the thread to be free.
    case "thread.move.queue": {
      // A parent with the children that move with it (Part 3f, (g)): all
      // queued in this one decision, the parent first, so no member packs
      // before the family's members are known. A child its own checks refuse
      // is left out and stays here.
      if (command.children !== undefined && command.children.length > 0) {
        const family = command.family;
        if (family === undefined || family.parentThreadId !== undefined) {
          return yield* new OrchestrationCommandInvariantError({
            commandType: command.type,
            detail: "Only a family's parent queues its children.",
          });
        }
        const { children, ...parentCommand } = command;
        const planned: PlannedOrchestrationEvent[] = [];
        let nextReadModel = readModel;
        let nextSequence = readModel.snapshotSequence;
        const take = (
          decided: PlannedOrchestrationEvent | ReadonlyArray<PlannedOrchestrationEvent>,
        ) =>
          Effect.gen(function* () {
            for (const event of Array.isArray(decided) ? decided : [decided]) {
              planned.push(event);
              nextSequence += 1;
              nextReadModel = yield* projectEvent(nextReadModel, {
                ...event,
                sequence: nextSequence,
              } as OrchestrationEvent).pipe(Effect.orDie);
            }
          });
        yield* take(yield* decideOrchestrationCommand({ command: parentCommand, readModel }));
        for (const child of children) {
          const decided = yield* decideOrchestrationCommand({
            command: {
              type: "thread.move.queue",
              commandId: command.commandId,
              threadId: child.threadId,
              requestId: child.requestId,
              target: command.target,
              mode: command.mode,
              requestedBy: command.requestedBy,
              ...(command.batchId !== undefined ? { batchId: command.batchId } : {}),
              ...(command.targetTakes !== undefined ? { targetTakes: command.targetTakes } : {}),
              family: { id: family.id, parentThreadId: command.threadId },
              createdAt: command.createdAt,
            },
            readModel: nextReadModel,
          }).pipe(Effect.result);
          if (decided._tag === "Success") yield* take(decided.success);
        }
        return planned;
      }
      const thread = yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      const baseFor = childEventBase(command, command.createdAt);
      const decided = decideMoveQueue(readModel, thread, command, baseFor);
      // "Stop and move now" holds command output the way Stop does, so a
      // command finishing later can't wake the agent the move stopped, and
      // ends its waits on the threads it started as Stop does (Part 3f, (g)).
      const held =
        command.mode === "stop-now" && !("refusal" in decided) && decided.length > 0
          ? [
              ...holdCommandOutputOnStop(thread, () => baseFor(thread.id), command.createdAt),
              ...childStopEvents(readModel, thread, command, command.createdAt),
            ]
          : [];
      return yield* planMoveWithSwitchCancellation(
        readModel,
        thread,
        command,
        "refusal" in decided ? decided : [...decided, ...held],
      );
    }

    // "Stop the agents and move now" for a move already waiting (Part 3c).
    case "thread.move.set-mode": {
      const thread = yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      const baseFor = childEventBase(command, command.createdAt);
      const decided = decideMoveSetMode(readModel, thread, command, baseFor);
      // Holds command output and ends child waits the way Stop does, as a
      // move queued this way does.
      const held =
        !("refusal" in decided) && decided.length > 0
          ? [
              ...holdCommandOutputOnStop(thread, () => baseFor(thread.id), command.createdAt),
              ...childStopEvents(readModel, thread, command, command.createdAt),
            ]
          : [];
      return yield* planMoveWithSwitchCancellation(
        readModel,
        thread,
        command,
        "refusal" in decided ? decided : [...decided, ...held],
      );
    }

    case "thread.move.unqueue":
    case "thread.move.quiesce":
    case "thread.move.queue-status":
    case "thread.move.queue-end": {
      const thread = yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      const baseFor = childEventBase(command, command.createdAt);
      return yield* planChildThreadDecision(
        command.type,
        command.type === "thread.move.unqueue"
          ? decideMoveUnqueue(readModel, thread, command, baseFor)
          : command.type === "thread.move.quiesce"
            ? decideMoveQuiesce(readModel, thread, command, baseFor)
            : command.type === "thread.move.queue-status"
              ? decideMoveQueueStatus(thread, command, baseFor)
              : decideMoveQueueEnd(readModel, thread, command, baseFor),
      );
    }

    // Put back what a move that didn't happen took (Part 3e).
    case "thread.move.restore": {
      const thread = yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      const restored = yield* planChildThreadDecision(
        command.type,
        decideMoveRestore(thread, command, childEventBase(command, command.createdAt)),
      );
      if (restored.length === 0 || command.sendQueued === undefined) return restored;
      // The queue that waited for the move, sent in the same decision.
      const sent = yield* decideCommandSequence({
        readModel,
        commands: [
          {
            type: "thread.follow-up.send-queued",
            commandId: command.commandId,
            threadId: command.threadId,
            messageId: command.sendQueued,
            createdAt: command.createdAt,
          },
        ],
      });
      return [...restored, ...sent];
    }

    case "thread.move.start":
    case "thread.move.progress":
    case "thread.move.cancel":
    case "thread.move.abort":
    case "thread.move.complete":
    case "thread.history-seed.delivered":
    case "thread.native-session.fall-back": {
      const thread = yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      const baseFor = childEventBase(command, command.createdAt);
      if (command.type === "thread.move.start") {
        return yield* planMoveWithSwitchCancellation(
          readModel,
          thread,
          command,
          decideMoveStart(readModel, thread, command, baseFor),
        );
      }
      return yield* planChildThreadDecision(
        command.type,
        command.type === "thread.move.progress"
          ? decideMoveProgress(thread, command, baseFor)
          : command.type === "thread.move.cancel"
            ? decideMoveCancel(thread, command, baseFor)
            : command.type === "thread.move.abort"
              ? decideMoveAbort(readModel, thread, command, baseFor)
              : command.type === "thread.move.complete"
                ? decideMoveComplete(readModel, thread, command, baseFor)
                : command.type === "thread.native-session.fall-back"
                  ? decideNativeSessionFallBack(thread, command, baseFor)
                  : decideHistorySeedDelivered(thread, command, baseFor),
      );
    }

    case "thread.parent-attachment.set": {
      const thread = yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      // A lead chat is top-level by definition.
      if (command.attached && isProjectLeadThread(readModel, thread)) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "This is the project's lead chat. Pick another lead first.",
        });
      }
      return yield* planChildThreadDecision(
        command.type,
        decideParentAttachmentSet(
          readModel,
          thread,
          command,
          childEventBase(command, command.createdAt),
        ),
      );
    }

    case "thread.place":
    case "thread.child-order.set": {
      const thread = yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      const baseFor = childEventBase(command, command.createdAt);
      return yield* planChildThreadDecision(
        command.type,
        command.type === "thread.place"
          ? decideThreadPlace(readModel, thread, command, baseFor)
          : decideChildOrderSet(thread, command, baseFor),
      );
    }

    case "thread.message.picture.remove": {
      const thread = yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      const refusal = pictureRemovalRefusal(thread, command);
      if (refusal !== null) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: refusal,
        });
      }
      return {
        ...withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        }),
        type: "thread.message-picture-removed",
        payload: {
          threadId: command.threadId,
          messageId: command.messageId,
          attachmentId: command.attachmentId,
          at: command.createdAt,
        },
      };
    }

    case "thread.children.stop": {
      const thread = yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      const decision = decideChildrenStop(
        readModel,
        thread,
        command,
        childEventBase(command, command.createdAt),
      );
      if ("refusal" in decision) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: decision.refusal,
        });
      }
      // The parent's requests settle first, so each child's own stop finds
      // nothing left to tell it about them.
      let nextReadModel = readModel;
      let nextSequence = readModel.snapshotSequence;
      for (const event of decision.events) {
        nextSequence += 1;
        nextReadModel = yield* projectEvent(nextReadModel, {
          ...event,
          sequence: nextSequence,
        } as OrchestrationEvent).pipe(Effect.orDie);
      }
      const stops = yield* decideCommandSequence({
        readModel: nextReadModel,
        commands: decision.childIds.map(
          (childId): Extract<OrchestrationCommand, { type: "thread.session.stop" }> => ({
            type: "thread.session.stop",
            commandId: command.commandId,
            threadId: childId,
            // Stopped with its family: no new Stop hold.
            cause: "family",
            createdAt: command.createdAt,
          }),
        ),
      });
      return [...decision.events, ...stops];
    }

    case "thread.room-context.record": {
      yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      return {
        ...withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        }),
        type: "thread.room-context-recorded",
        payload: {
          threadId: command.threadId,
          agentKey: command.agentKey,
          cursor: command.cursor,
          createdAt: command.createdAt,
        },
      };
    }

    case "thread.sent-model.record": {
      yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      return {
        ...withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        }),
        type: "thread.sent-model-recorded",
        payload: {
          threadId: command.threadId,
          agentKey: command.agentKey,
          modelSelection: command.modelSelection,
          createdAt: command.createdAt,
        },
      };
    }

    case "thread.participant.update": {
      const thread = yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      const refuse = (detail: string) =>
        new OrchestrationCommandInvariantError({ commandType: command.type, detail });
      if (!isRoomThread(thread)) {
        return yield* refuse("Only agents in a room can be updated.");
      }
      const participant =
        command.participantId === null
          ? null
          : (activeParticipants(thread).find((entry) => entry.id === command.participantId) ??
            null);
      if (command.participantId !== null && participant === null) {
        return yield* refuse(
          `Agent '${command.participantId}' is not in thread '${command.threadId}'.`,
        );
      }
      if (command.makeMain === true && activeParticipants(thread).length === 0) {
        return yield* refuse("Add another agent before switching who is main.");
      }
      // The thread's own agent keeps its model options with the thread.
      if (
        (command.modelOptions !== undefined || command.modelSelection !== undefined) &&
        participant === null
      ) {
        return yield* refuse("The thread's own agent takes its model from the composer.");
      }
      // A new model takes effect at the agent's next turn, so it waits until
      // the agent has nothing in flight.
      if (command.modelSelection !== undefined && participant !== null) {
        const session = thread.session;
        const holdsSlot = session !== null && sessionSlotParticipantId(session) === participant.id;
        if (
          holdsSlot &&
          (session.status === "running" ||
            session.status === "starting" ||
            (session.awaitedBackgroundTaskCount ?? session.pendingBackgroundTaskCount ?? 0) > 0)
        ) {
          return yield* refuse(
            `${participant.handle} is working. Change its model once it is done.`,
          );
        }
        if (isAnsweringOnTheSide(thread, participant.id)) {
          return yield* refuse(
            `${participant.handle} is answering. Change its model once it is done.`,
          );
        }
        // A guest's name counts as taken: it keeps it if the user adds it.
        const namesake =
          command.handle === undefined
            ? undefined
            : findActiveParticipantByHandle(thread, command.handle);
        if (namesake !== undefined && namesake.id !== participant.id) {
          return yield* refuse(`Another agent here is already called ${command.handle}.`);
        }
        if (hasOpenAgentRequests(thread, participant.id)) {
          return yield* refuse(
            `${participant.handle} has a request from another agent in progress. Change its model once it is done.`,
          );
        }
      }
      return {
        ...withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        }),
        type: "thread.participant-updated",
        payload: {
          threadId: command.threadId,
          participantId: command.participantId,
          ...(command.role !== undefined ? { role: command.role } : {}),
          ...(command.modelSelection !== undefined && participant !== null
            ? {
                modelSelection: command.modelSelection,
                ...(command.handle !== undefined ? { handle: command.handle } : {}),
              }
            : command.modelOptions !== undefined && participant !== null
              ? {
                  modelSelection: {
                    instanceId: participant.modelSelection.instanceId,
                    model: participant.modelSelection.model,
                    ...(command.modelOptions.length > 0 ? { options: command.modelOptions } : {}),
                  },
                }
              : {}),
          ...(command.makeMain === true ? { mainParticipantId: command.participantId } : {}),
          updatedAt: command.createdAt,
        },
      };
    }

    case "thread.participant.remove": {
      const thread = yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      const participant = activeParticipants(thread).find(
        (entry) => entry.id === command.participantId,
      );
      if (participant === undefined) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: `Agent '${command.participantId}' is not in thread '${command.threadId}'.`,
        });
      }
      if (resolveMainParticipantId(thread) === participant.id) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: `Switch another agent to main before removing ${participant.handle}.`,
        });
      }
      const session = thread.session;
      if (
        session !== null &&
        sessionSlotParticipantId(session) === participant.id &&
        (session.status === "running" ||
          session.status === "starting" ||
          (session.awaitedBackgroundTaskCount ?? session.pendingBackgroundTaskCount ?? 0) > 0)
      ) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: `${participant.handle} is working. Stop its turn before removing it.`,
        });
      }
      if (isAnsweringOnTheSide(thread, participant.id)) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: `${participant.handle} is answering. Stop its answer before removing it.`,
        });
      }
      const removed: PlannedOrchestrationEvent = {
        ...withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        }),
        type: "thread.participant-removed",
        payload: {
          threadId: command.threadId,
          participantId: participant.id,
          updatedAt: command.createdAt,
        },
      };
      const removeBase = () =>
        withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        });
      // Check the exact messages the user saw before changing the queue.
      const userMessages = queuedUserMessagesFor(thread.queuedFollowUps, participant.id);
      const expected = command.queue?.messageIds ?? [];
      if (
        expected.length !== userMessages.length ||
        userMessages.some((item, index) => item.messageId !== expected[index])
      ) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: command.queue
            ? "The queued messages changed. Try removing the agent again to review them."
            : "This agent has queued messages. Remove them first or use the latest app to redirect them.",
        });
      }
      const action = command.queue?.action;
      if (
        action?.type === "redirect" &&
        action.participantId !== null &&
        (action.participantId === participant.id ||
          !activeParticipants(thread).some((entry) => entry.id === action.participantId))
      ) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "Choose another agent who is still in the room.",
        });
      }
      const queueEvents = userMessages.map((item): PlannedOrchestrationEvent =>
        action?.type === "redirect"
          ? {
              ...removeBase(),
              type: "thread.follow-up-queued",
              payload: {
                threadId: thread.id,
                redirected: true,
                followUp: {
                  ...item,
                  participantId: action.participantId,
                  modelSelection: currentAgentModel(thread, action.participantId),
                },
              },
            }
          : {
              ...removeBase(),
              type: "thread.follow-up-unqueued",
              payload: {
                threadId: thread.id,
                messageId: item.messageId,
                reason: "cancelled",
                createdAt: command.createdAt,
              },
            },
      );
      // Child threads: what it asked of its threads has nobody to go back to.
      const leavingBase = childEventBase(command, command.createdAt);
      const leavingRequests = thread.childRequests.open.filter(
        (request) => request.from.participantId === participant.id,
      );
      const childEvents: ReadonlyArray<PlannedOrchestrationEvent> = [
        ...remoteCancelEvents(leavingBase, thread, leavingRequests, command.createdAt, false),
        ...leavingRequests.map((request): PlannedOrchestrationEvent => ({
          ...leavingBase(thread.id),
          type: "thread.child-request-settled",
          payload: {
            threadId: thread.id,
            requestId: request.requestId,
            childThreadId: request.childThreadId,
            outcome: "cancelled",
            error: "The agent that asked left the room.",
            settledAt: command.createdAt,
          },
        })),
        // Reports, answers and scheduled runs belong to the agent that asked.
        ...(thread.queuedFollowUps ?? [])
          .filter(
            (queued) =>
              ((queued.fromThread?.kind === "report" && queued.fromThread.followUp !== true) ||
                queued.scheduledTaskId !== undefined ||
                isQuestionAnswerMessageId(queued.messageId) ||
                isChatReadAnswerMessage(queued.messageId)) &&
              queued.participantId === participant.id,
          )
          .map((queued): PlannedOrchestrationEvent => ({
            ...leavingBase(thread.id),
            type: "thread.follow-up-unqueued",
            payload: {
              threadId: thread.id,
              messageId: queued.messageId,
              reason: "cancelled",
              createdAt: command.createdAt,
            },
          })),
        // A later report nobody asked for goes to the thread's own agent
        // instead (docs/design/agent-autonomy-no-limits.md, rule 8).
        ...(thread.queuedFollowUps ?? [])
          .filter(
            (queued) =>
              queued.fromThread?.kind === "report" &&
              queued.fromThread.followUp === true &&
              queued.participantId === participant.id,
          )
          .map((queued): PlannedOrchestrationEvent => {
            const { participantId: _leaving, ...forOwnAgent } = queued;
            return {
              ...leavingBase(thread.id),
              type: "thread.follow-up-queued",
              payload: { threadId: thread.id, followUp: forOwnAgent },
            };
          }),
      ];
      return [
        ...cancelAgentRequestsForLeaving(thread, participant.id, removeBase, command.createdAt),
        ...expirePeerMessages(
          thread,
          childEventBase(command, command.createdAt),
          command.createdAt,
          (proposal) => proposal.participantId === participant.id,
        ),
        ...closeMessageQuestions(thread, {
          commandId: command.commandId,
          agentId: participant.id,
          agentLeft: true,
          createdAt: command.createdAt,
        }),
        // Keys it asked for and nobody answered yet: nobody is left to use them.
        ...cancelWaitingSecretRequests(
          thread,
          SECRET_REQUEST_CANCELLED.agentLeft,
          command.createdAt,
          childEventBase(command, command.createdAt),
          (request) => request.participantId === participant.id,
          { noted: true },
        ),
        ...childEvents,
        ...queueEvents,
        removed,
      ];
    }

    case "thread.meta.update": {
      const thread = yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      const project = yield* requireProject({
        readModel,
        command,
        projectId: thread.projectId,
      });
      const worktreePath =
        command.worktreePath === undefined
          ? undefined
          : normalizeWorktreePath(command.worktreePath, project.workspaceRoot);
      const occurredAt = yield* nowIso;
      const checkoutChanged = worktreePath !== undefined && movesCheckout(thread, worktreePath);
      // A composer saves its pick after the send, which may have moved the thread by then.
      // A send still waiting behind a switch counts as moved. If it goes out itself instead,
      // its own start saves the pick.
      const waiting = thread.queuedFollowUps?.find((entry) => entry.messageId === command.sentWith);
      const stamp = originalAgentStamp(thread, waiting?.overtakes ?? command.sentWith);
      const left = stamp?.automaticSwitchFromModel;
      const keepsBackup =
        left !== undefined && left.instanceId === command.modelSelection?.instanceId;
      // The client still sends a save for older servers. Never replay it over a later pick.
      const handled = !waiting && stamp?.limitSwitchHandled;
      const metaUpdatedEvent = {
        ...withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt,
          commandId: command.commandId,
        }),
        type: "thread.meta-updated",
        payload: {
          threadId: command.threadId,
          ...(command.title !== undefined ? { title: command.title } : {}),
          ...(command.modelSelection !== undefined && !keepsBackup && !handled
            ? { modelSelection: command.modelSelection }
            : {}),
          ...(command.branch !== undefined ? { branch: command.branch } : {}),
          ...(worktreePath !== undefined ? { worktreePath } : {}),
          ...(checkoutChanged ? leavesLentWorktree(thread) : {}),
          updatedAt: occurredAt,
        },
      } as const;

      // A checkout move with no live session applies now, so the stale
      // session-scoped effectiveCwd must stop shadowing the new checkout.
      // Emitted as a real event rather than special-cased in the folds: the
      // in-memory projector, the SQLite pipeline, and the web store all
      // already know what thread.effective-cwd-set means. Only an actual
      // move clears — branch-only updates carry the unchanged worktree path
      // and must not wipe a valid cwd-follow value.
      const sessionInactive = thread.session == null || thread.session.status === "stopped";
      if (!checkoutChanged || !sessionInactive || thread.effectiveCwd == null) {
        return metaUpdatedEvent;
      }
      return [
        metaUpdatedEvent,
        {
          ...withEventBase({
            aggregateKind: "thread",
            aggregateId: command.threadId,
            occurredAt,
            commandId: command.commandId,
          }),
          causationEventId: metaUpdatedEvent.eventId,
          type: "thread.effective-cwd-set",
          payload: {
            threadId: command.threadId,
            effectiveCwd: null,
            updatedAt: occurredAt,
          },
        },
      ];
    }

    case "thread.checkout.select": {
      const thread = yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      const project = yield* requireProject({
        readModel,
        command,
        projectId: thread.projectId,
      });
      const occurredAt = yield* nowIso;
      const selectedWorktreePath = normalizeWorktreePath(
        command.worktreePath,
        project.workspaceRoot,
      );
      return checkoutSelectedEvents({
        thread,
        branch: command.branch,
        worktreePath: selectedWorktreePath,
        ...(command.existingWorktree === true && selectedWorktreePath !== null
          ? { worktreeOrigin: { kind: "existing" as const } }
          : {}),
        occurredAt,
        base: () =>
          withEventBase({
            aggregateKind: "thread",
            aggregateId: command.threadId,
            occurredAt,
            commandId: command.commandId,
          }),
      });
    }

    case "thread.runtime-mode.set": {
      yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      const occurredAt = yield* nowIso;
      return {
        ...withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt,
          commandId: command.commandId,
        }),
        type: "thread.runtime-mode-set",
        payload: {
          threadId: command.threadId,
          runtimeMode: command.runtimeMode,
          updatedAt: occurredAt,
        },
      };
    }

    case "thread.interaction-mode.set": {
      yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      const occurredAt = yield* nowIso;
      return {
        ...withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt,
          commandId: command.commandId,
        }),
        type: "thread.interaction-mode-set",
        payload: {
          threadId: command.threadId,
          interactionMode: command.interactionMode,
          updatedAt: occurredAt,
        },
      };
    }

    case "thread.turn.start": {
      yield* refuseSkippedSetup(command);
      const targetThread = yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      if (
        command.pullRequestWatchId !== undefined &&
        (!canStartWatchTurn(targetThread, command.participantId ?? null) ||
          command.requestCeiling === undefined ||
          command.runtimeMode !== targetThread.runtimeMode ||
          command.interactionMode !== targetThread.interactionMode)
      ) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "This thread cannot take a pull request update right now.",
        });
      }
      // Child threads: nothing runs in a child before its worktree exists,
      // and a parent's request that was cancelled (stopped, separated) never
      // starts.
      if (command.fromThread === undefined && isChildBeingSetUp(readModel, targetThread)) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "This thread is still being set up. Try again in a moment.",
        });
      }
      if (
        command.fromThread?.kind === "request" &&
        targetThread.attachedToParent &&
        !isOpenParentRequest(readModel, command.fromThread)
      ) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "The request this turn answers was cancelled.",
        });
      }
      // A lead chat's pass never starts above the access it was passed with.
      const passStartRefusal = passCeilingRefusal(command, targetThread);
      if (
        command.fromThread?.peer &&
        command.fromThread.crossProject &&
        !queuedPeerEligible(
          readModel,
          targetThread.id,
          command.fromThread.threadId,
          command.fromThread.crossProject,
        )
      ) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "The cross-project message can no longer run in this chat.",
        });
      }
      if (passStartRefusal !== null) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: passStartRefusal,
        });
      }
      // A parent's request (and any continue of its turn, including account
      // switch) never starts above the sender's access ceiling
      // (docs/design/agent-autonomy-no-limits.md).
      const continuedStartAccess =
        command.trigger !== undefined
          ? continuedMessageAccess(
              readModel,
              targetThread,
              command.participantId ?? null,
              command.message.messageId,
            )
          : { requestCeiling: undefined, passBlocked: undefined };
      const turnRequestCeiling =
        command.requestCeiling ??
        continuedStartAccess.requestCeiling ??
        storedRequestCeiling(readModel, targetThread, command);
      const turnPassBlocked =
        command.passBlocked === true || continuedStartAccess.passBlocked === true
          ? (true as const)
          : undefined;
      const requestStartRefusal = requestCeilingRefusal(turnRequestCeiling, targetThread);
      if (requestStartRefusal !== null) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: requestStartRefusal,
        });
      }
      // An outside agent's turn: only in a
      // thread it started (any thread at Work), never above its ceiling,
      // never into a busy thread (an answer's own turn passes over its
      // question). Checked here, in order with the user's own sends and
      // access changes.
      if (command.fromOutside !== undefined) {
        const outsideRefusal = outsideTurnRefusal(
          targetThread,
          command.fromOutside,
          command.answering,
          command.fromOutsideQueue === true,
        );
        if (outsideRefusal !== null) {
          return yield* new OrchestrationCommandInvariantError({
            commandType: command.type,
            detail: outsideRefusal.detail,
            ...(outsideRefusal.refusal !== undefined ? { refusal: outsideRefusal.refusal } : {}),
          });
        }
      }
      // The user writing while "Continue where you left off." is still on its
      // way to the agent: theirs wins, as a message for the agent at work.
      if (overtaken !== null && targetThread.session !== null) {
        return yield* decideFollowUpSubmit(
          targetThread,
          {
            type: "thread.follow-up.submit",
            commandId: command.commandId,
            threadId: command.threadId,
            // Its turn running: steered into it. Still starting: nothing to
            // steer yet, so it waits in the queue, marked to overtake it.
            turnId: targetThread.session.activeTurnId ?? startingTurnId(overtaken),
            message: command.message,
            delivery: "steer",
            ...(command.modelSelection !== undefined
              ? { modelSelection: command.modelSelection }
              : {}),
            ...(command.participantId !== undefined
              ? { participantId: command.participantId }
              : {}),
            runtimeMode: command.runtimeMode,
            interactionMode: command.interactionMode,
            ...(command.composer !== undefined ? { composer: command.composer } : {}),
            ...(command.pastedRanges !== undefined ? { pastedRanges: command.pastedRanges } : {}),
            ...(command.sentFrom !== undefined ? { sentFrom: command.sentFrom } : {}),
            ...(command.mayRaiseAccess === false ? { mayRaiseAccess: false as const } : {}),
            createdAt: command.createdAt,
          },
          { overtakes: overtaken },
        );
      }
      const sourceProposedPlan = command.sourceProposedPlan;
      const sourceThread = sourceProposedPlan
        ? yield* requireThread({
            readModel,
            command,
            threadId: sourceProposedPlan.threadId,
          })
        : null;
      const sourcePlan =
        sourceProposedPlan && sourceThread
          ? sourceThread.proposedPlans.find((entry) => entry.id === sourceProposedPlan.planId)
          : null;
      if (sourceProposedPlan && !sourcePlan) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: `Proposed plan '${sourceProposedPlan.planId}' does not exist on thread '${sourceProposedPlan.threadId}'.`,
        });
      }
      if (sourceThread && sourceThread.projectId !== targetThread.projectId) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: `Proposed plan '${sourceProposedPlan?.planId}' belongs to thread '${sourceThread.id}' in a different project.`,
        });
      }
      // In a room, the turn goes to one agent. Only one agent works at a time:
      // the session slot changes hands only once its holder is done, including
      // background work it is waiting on (a test run, a helper agent), which
      // would wake it up mid-turn of another. A command it left running on
      // purpose, like a dev server, keeps running and does not hold the slot.
      const participantId = command.participantId ?? null;
      const participant =
        participantId === null
          ? null
          : (activeParticipants(targetThread).find((entry) => entry.id === participantId) ?? null);
      if (participantId !== null && participant === null) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: `Agent '${participantId}' is not in thread '${command.threadId}'.`,
        });
      }
      const slotSession = targetThread.session;
      const slotHolderId = sessionSlotParticipantId(slotSession);
      const handsOverSlot = slotSession !== null && slotHolderId !== participantId;
      if (handsOverSlot) {
        const holderName =
          slotHolderId === null
            ? "The thread's agent"
            : (targetThread.participants.find((entry) => entry.id === slotHolderId)?.handle ??
              "The agent");
        if (slotSession.status === "running" || slotSession.status === "starting") {
          return yield* new OrchestrationCommandInvariantError({
            commandType: command.type,
            detail: `${holderName} is still working. Wait for its turn to finish, or stop it.`,
          });
        }
        if (
          (slotSession.awaitedBackgroundTaskCount ?? slotSession.pendingBackgroundTaskCount ?? 0) >
          0
        ) {
          return yield* new OrchestrationCommandInvariantError({
            commandType: command.type,
            detail: `${holderName} is still waiting on background work.`,
          });
        }
        if (targetThread.voiceActive === true) {
          return yield* new OrchestrationCommandInvariantError({
            commandType: command.type,
            detail: "Stop voice before asking another agent.",
          });
        }
      }
      // An agent answering on the side waits until that answer is over
      // before it can take the thread; a queued message whose turn came
      // meanwhile goes out when the answer settles (the reactor holds it).
      if (sideAnswerBlocksTurn(targetThread, participantId)) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "That agent is answering on the side. Wait for it to finish, or stop its answer.",
        });
      }
      // The internal continue follows the reset path to preserve child access
      // and delivery. Persist a switch as such so older servers don't grant
      // consent to retry at reset on the next failure. Proactive pre-send
      // switches on existing threads also record where they moved from so the
      // transcript shows why the account changed. So does a new thread that
      // starts on a backup: its agent is not the one the user picked.
      const automaticSwitchFrom =
        usageRoute?.switched &&
        (command.trigger === "usageLimitReset" ||
          command.trigger === "serverRestart" ||
          usageRoute.leaves !== undefined ||
          targetThread.messages.length > 0)
          ? usageRoute.binding?.sourceInstanceId
          : undefined;
      const switchedAtLimit = command.trigger === "usageLimitReset" && !!automaticSwitchFrom;
      const wait = switchedAtLimit ? usageContinuation(targetThread.session) : null;
      // Save with the start so a lost reply cannot strand the chat on the old account.
      const limitSwitch =
        participantId === null &&
        submitted.type === "thread.turn.start" &&
        submitted.trigger === "accountSwitch" &&
        submitted.modelSelection !== undefined
          ? submitted
          : undefined;
      const decision = limitSwitch?.modelSelection
        ? yield* manualLimitDecision(
            targetThread,
            limitSwitch.modelSelection,
            limitSwitch.limitSwitchFrom,
          )
        : undefined;
      // A refused switch can leave the last attempted model on the backup.
      // Ordinary picker changes still use the previously sent model.
      const lastModel = sentAgentModel(targetThread, participantId);
      const messageModel =
        command.modelSelection ??
        (participant?.pendingUsageSwitch === lastModel.instanceId
          ? participant.modelSelection
          : lastModel);
      const previous = targetThread.scheduledAttention;
      const latestUserMessageAt =
        drained?.scheduledTaskId !== undefined
          ? (targetThread.messages.findLast(isUserWrittenMessage)?.createdAt ?? null)
          : null;
      const userMessageEvent: Omit<OrchestrationEvent, "sequence"> = {
        ...withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        }),
        type: "thread.message-sent",
        payload: {
          threadId: command.threadId,
          messageId: command.message.messageId,
          // If a restart lost the preceding end, send the check visibly.
          ...(drained?.scheduledTaskId !== undefined && targetThread.latestTurn?.state !== "running"
            ? {
                scheduledAttention: {
                  messageId: command.message.messageId,
                  turnId: null,
                  quiet: false,
                  previousTurnId: previous
                    ? previous.previousTurnId
                    : (targetThread.latestTurn?.turnId ?? null),
                  previousCompletedAt: previous
                    ? previous.previousCompletedAt
                    : (targetThread.latestTurn?.completedAt ?? null),
                  previousStartedAt: previous
                    ? previous.previousStartedAt
                    : (targetThread.latestTurn?.startedAt ??
                      targetThread.latestTurn?.requestedAt ??
                      null),
                  previousUserMessageAt: previous
                    ? previous.previousUserMessageAt
                    : latestUserMessageAt,
                  previousActivityAt:
                    previous?.previousActivityAt ??
                    threadLastActivityAt({ ...targetThread, latestUserMessageAt }),
                  retainedFailedCheckId: visibleFailedCheckId(
                    targetThread.verification,
                    targetThread.latestTurn?.turnId ?? null,
                    previous?.previousTurnId,
                  ),
                  previousFailedAt: previous
                    ? previous.previousFailedAt
                    : targetThread.session?.status === "error"
                      ? targetThread.session.updatedAt
                      : null,
                },
              }
            : {}),
          role: "user",
          text: command.message.text,
          attachments: command.message.attachments,
          ...(command.message.skills !== undefined ? { skills: command.message.skills } : {}),
          ...(participantId !== null ? { participantId } : {}),
          ...(command.fromThread !== undefined ? { fromThread: command.fromThread } : {}),
          ...(command.fromOutside !== undefined
            ? {
                fromOutside: {
                  connectionId: command.fromOutside.connectionId,
                  name: command.fromOutside.name,
                },
              }
            : {}),
          ...(command.composer !== undefined ? { composer: command.composer } : {}),
          ...(command.pastedRanges !== undefined ? { pastedRanges: command.pastedRanges } : {}),
          ...(command.sentFrom !== undefined ? { sentFrom: command.sentFrom } : {}),
          ...(command.pullRequestWatchId !== undefined ? { pullRequestWatch: true as const } : {}),
          ...(command.trigger !== undefined
            ? { trigger: switchedAtLimit ? "accountSwitch" : command.trigger }
            : {}),
          ...(turnRequestCeiling !== undefined ? { requestCeiling: turnRequestCeiling } : {}),
          ...(turnPassBlocked === true ? { passBlocked: true as const } : {}),
          // A child request is recorded before its account is chosen. Fill
          // the missing stamp at dispatch so a later switch can exclude it.
          // Existing message stamps remain authoritative in both projections.
          ...(isNewMessage(targetThread, command.message.messageId) ||
          (usageRoute && drained?.fromThread?.kind === "request")
            ? {
                agentModels: messageAgentModels(targetThread, [
                  {
                    participantId,
                    modelSelection: messageModel,
                    ...(decision ? { limitSwitchHandled: true } : {}),
                    ...(automaticSwitchFrom ? { automaticSwitchFrom } : {}),
                    ...(usageRoute?.leaves ? { automaticSwitchFromModel: usageRoute.leaves } : {}),
                    ...(usageRoute?.leaves && targetThread.latestTurn
                      ? { automaticSwitchAfterTurn: targetThread.latestTurn.turnId }
                      : {}),
                    ...(wait && wait.accountSwitch !== "only"
                      ? { resetAfterSwitch: wait.resetsAt }
                      : {}),
                  },
                ]),
              }
            : {}),
          turnId: null,
          streaming: false,
          createdAt: command.createdAt,
          updatedAt: command.createdAt,
        },
      };
      const nextTitle =
        command.titleSeed !== undefined &&
        targetThread.messages.length === 0 &&
        targetThread.title !== command.titleSeed &&
        canReplaceThreadTitle(targetThread.title, command.titleSeed)
          ? command.titleSeed
          : undefined;
      const routedModelSelection =
        usageRoute?.switched &&
        participantId === null &&
        command.modelSelection !== undefined &&
        command.modelSelection.instanceId !== targetThread.modelSelection.instanceId
          ? command.modelSelection
          : undefined;
      const untakenMove = standingHandoff(targetThread);
      // A turn elsewhere, or a scheduled run on its task's own account, leaves the backup for good.
      const endedMove =
        command.scheduledTaskId !== undefined ||
        messageModel.instanceId !== untakenMove?.backup.instanceId
          ? untakenMove
          : undefined;
      // The user's message waited for this turn with Fast Mode off: see keepFastModeOff.
      const leavesFastMode =
        participantId === null &&
        drained !== undefined &&
        isUserQueuedFollowUp(drained) &&
        command.modelSelection !== undefined &&
        !picksFastMode(command.modelSelection);
      // While this message waited behind a move to a backup, its pick was not saved, or was undone.
      const savedModelSelection =
        routedModelSelection ??
        decision?.save ??
        (participantId === null &&
        originalAgentStamp(targetThread, drained?.overtakes)?.automaticSwitchFromModel
          ? command.modelSelection
          : leavesFastMode
            ? turnFastModeOff(
                endedMove ? pickAfterMove(targetThread, endedMove) : targetThread.modelSelection,
              )
            : undefined);
      const titleSeedEvent: Omit<OrchestrationEvent, "sequence"> | null =
        nextTitle !== undefined || savedModelSelection !== undefined
          ? {
              ...withEventBase({
                aggregateKind: "thread",
                aggregateId: command.threadId,
                occurredAt: command.createdAt,
                commandId: command.commandId,
              }),
              causationEventId: userMessageEvent.eventId,
              type: "thread.meta-updated",
              payload: {
                threadId: command.threadId,
                ...(nextTitle !== undefined ? { title: nextTitle } : {}),
                ...(savedModelSelection !== undefined
                  ? { modelSelection: savedModelSelection }
                  : {}),
                updatedAt: command.createdAt,
              },
            }
          : null;
      const requestedModelSelection =
        command.modelSelection ?? participant?.modelSelection ?? targetThread.modelSelection;
      // A handed-over slot starts clean: the previous holder's provider ids,
      // checkout and errors describe a different runtime.
      const priorSession = handsOverSlot ? null : slotSession;
      const startingSessionEvent: Omit<OrchestrationEvent, "sequence"> | null =
        priorSession?.status === "running"
          ? null
          : {
              ...withEventBase({
                aggregateKind: "thread",
                aggregateId: command.threadId,
                occurredAt: command.createdAt,
                commandId: command.commandId,
              }),
              causationEventId: userMessageEvent.eventId,
              type: "thread.session-set",
              payload: {
                threadId: command.threadId,
                session: withLastErrorState(
                  {
                    threadId: command.threadId,
                    status: "starting",
                    providerName: priorSession?.providerName ?? null,
                    // Preserve the outgoing instance when priorSession is absent on a thread with
                    // prior history (or a slot handover) so ProviderCommandReactor detects a
                    // cross-provider switch (such as handing off a historical retired Grok thread
                    // with session === null) and carries the transcript recap forward.
                    providerInstanceId:
                      priorSession?.providerInstanceId ??
                      (handsOverSlot || targetThread.messages.length > 0
                        ? (participant?.modelSelection.instanceId ??
                          targetThread.modelSelection.instanceId)
                        : requestedModelSelection.instanceId),
                    providerSessionId: priorSession?.providerSessionId ?? null,
                    providerThreadId: priorSession?.providerThreadId ?? null,
                    runtimeMode: targetThread.runtimeMode,
                    // The runtime is still in whatever checkout it started in;
                    // the reactor rewrites this once the session is (re)bound.
                    checkoutCwd: priorSession?.checkoutCwd ?? null,
                    participantId,
                    // Same reasoning: the live runtime still owns its background
                    // tasks. Dropping the count here would tell the reactor the
                    // session is free to be cycled into another checkout.
                    ...(handsOverSlot
                      ? returningAgentTasks(slotSession, participantId)
                      : carriedBackgroundTasks(priorSession)),
                    otherAgentsLeftRunningTasks: otherAgentsTasksFor(slotSession, participantId),
                    activeTurnId: null,
                    lastError: priorSession?.lastError ?? null,
                    updatedAt: command.createdAt,
                  },
                  priorSession,
                  command.createdAt,
                ),
              },
            };
      // Child threads: a turn the child takes on its own owes its parent a
      // report (docs/design/agent-autonomy-no-limits.md, rule 2). A queued
      // agent's message was written when it was queued, with what it is.
      const queuedMessage = targetThread.messages.find(
        (message) => message.id === command.message.messageId,
      );
      if (command.trigger === "verificationRetry") {
        const pendingRetry = pendingVerificationRetryRun(targetThread.verification);
        if (
          pendingRetry === undefined ||
          pendingRetry.retryMessageId !== command.message.messageId ||
          targetThread.verification?.paused === true ||
          (pendingRetry.turnId !== null && targetThread.latestTurn?.turnId !== pendingRetry.turnId)
        ) {
          return yield* new OrchestrationCommandInvariantError({
            commandType: command.type,
            detail: "Verification retry is no longer pending.",
          });
        }
      }
      const verificationHeld =
        command.trigger === "verificationRetry"
          ? verificationHeldRequestsOf(readModel, targetThread, command.message.messageId)
          : null;
      const retryVerificationRun =
        command.trigger === "verificationRetry"
          ? pendingVerificationRetryRun(targetThread.verification)
          : undefined;
      const restartHeld =
        command.continuesTurn !== undefined && participantId === null
          ? requestsRestartCutOff(readModel, targetThread, command.continuesTurn)
          : null;
      // The turn this one takes over from: its report is this one's to make.
      const replacedOwed: OwedReportKey | null =
        retryVerificationRun?.turnId != null
          ? { turnId: retryVerificationRun.turnId }
          : command.continuesTurn === undefined
            ? null
            : command.continuesTurn.turnId !== null
              ? { turnId: command.continuesTurn.turnId }
              : command.continuesTurn.messageId !== null
                ? { messageId: command.continuesTurn.messageId }
                : null;
      const replacedOwedReportEvents: ReadonlyArray<PlannedOrchestrationEvent> =
        replacedOwed !== null &&
        (targetThread.childRequests.owedReports ?? []).some((entry) =>
          isOwedReport(entry, replacedOwed),
        )
          ? [
              {
                ...withEventBase({
                  aggregateKind: "thread",
                  aggregateId: command.threadId,
                  occurredAt: command.createdAt,
                  commandId: command.commandId,
                }),
                type: "thread.child-report-dropped",
                payload: {
                  threadId: command.threadId,
                  owed: replacedOwed,
                  turnId: "turnId" in replacedOwed ? replacedOwed.turnId : null,
                  createdAt: command.createdAt,
                },
              },
            ]
          : [];
      // Moved onto this turn, which answers them now.
      const reboundRequestEvents = (
        found: Pick<NonNullable<typeof restartHeld>, "parent" | "held"> | null,
      ): ReadonlyArray<PlannedOrchestrationEvent> =>
        found === null
          ? []
          : found.held.map((request) => ({
              ...childEventBase(command, command.createdAt)(found.parent.id),
              type: "thread.child-request-updated" as const,
              payload: {
                threadId: found.parent.id,
                requestId: request.requestId,
                status: "running" as const,
                childMessageId: command.message.messageId,
                updatedAt: command.createdAt,
              },
            }));
      const owesReport = turnStartOwesReport(
        readModel,
        targetThread,
        { ...command, requestKind: queuedMessage?.requestKind },
        {
          origin:
            command.trigger === undefined
              ? undefined
              : continuedTurnMessage(targetThread, participantId, command.message.messageId),
          answersRequest:
            (command.trigger === "usageLimitReset" &&
              heldRequestsOf(readModel, targetThread) !== null) ||
            verificationHeld !== null ||
            restartHeld !== null,
        },
      );
      const turnStartRequestedEvent: Omit<OrchestrationEvent, "sequence"> = {
        ...withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        }),
        causationEventId: userMessageEvent.eventId,
        type: "thread.turn-start-requested",
        payload: {
          threadId: command.threadId,
          messageId: command.message.messageId,
          ...(usageRoute?.binding ? { usageBinding: usageRoute.binding } : {}),
          // An automatic retry can find the target already prepared by a
          // failed switch. Never pay a pending history debt with a recap,
          // except on a backup the user listed: that one starts from a recap, and
          // so does the account a called-off move to one gives the chat back to.
          ...(!usageRoute?.binding?.handoff &&
          !usageRoute?.fromRecap &&
          (usageRoute?.switched ||
            (usageRoute?.binding &&
              (command.trigger === "usageLimitReset" || command.trigger === "serverRestart")))
            ? { requireSharedHistory: true as const }
            : {}),
          // The message carries a room backup until the provider accepts the turn.
          // Saving it here would switch the next send even if startup refuses it.
          ...(command.modelSelection !== undefined && !isRoomAccountSwitch(command)
            ? { modelSelection: command.modelSelection }
            : {}),
          ...(participantId !== null ? { participantId } : {}),
          ...(command.titleSeed !== undefined ? { titleSeed: command.titleSeed } : {}),
          runtimeMode: targetThread.runtimeMode,
          interactionMode: targetThread.interactionMode,
          ...(sourceProposedPlan !== undefined ? { sourceProposedPlan } : {}),
          ...(command.message.skills !== undefined ? { skills: command.message.skills } : {}),
          // Rooms: the Stop count this turn was asked under (stamped on every
          // thread, since one can become a room while the turn is prepared),
          // and the turn of the agent it takes the thread from, which must be
          // recorded first.
          chainEpoch: targetThread.agentRequests.chainEpoch,
          ...(handsOverSlot && targetThread.latestTurn !== null
            ? { handoverFromTurnId: targetThread.latestTurn.turnId }
            : {}),
          ...(command.fromThread !== undefined ? { fromThread: command.fromThread } : {}),
          ...(command.fromOutside !== undefined ? { fromOutside: command.fromOutside } : {}),
          ...(turnRequestCeiling !== undefined ? { requestCeiling: turnRequestCeiling } : {}),
          ...(turnPassBlocked === true ? { passBlocked: true as const } : {}),
          ...(command.scheduledTaskId !== undefined
            ? { scheduledTaskId: command.scheduledTaskId }
            : {}),
          // A person's own message on a thread that moved here fenced: they
          // take it over. Only a message
          // proven theirs does (turnLiftsMoveFence).
          ...(turnLiftsMoveFence(targetThread, command) ? { liftsMoveFence: true as const } : {}),
          createdAt: command.createdAt,
          ...(owesReport !== undefined ? { owesReport } : {}),
        },
      };
      const turnBase = () =>
        withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        });
      // Child threads: a parent's request starting its turn in the child is
      // now running there.
      const origin = command.fromThread;
      const parentForRequest =
        origin?.kind === "request" && origin.environmentId === undefined
          ? readModel.threads.find((entry) => entry.id === origin.threadId)
          : undefined;
      const answeredRequest = parentForRequest?.childRequests.open.find(
        (request) =>
          request.requestId === origin?.requestId &&
          request.childThreadId === command.threadId &&
          (request.status === "starting" || request.status === "queued"),
      );
      const requestRunningEvents: ReadonlyArray<PlannedOrchestrationEvent> =
        parentForRequest !== undefined && answeredRequest !== undefined
          ? [
              {
                ...childEventBase(command, command.createdAt)(parentForRequest.id),
                type: "thread.child-request-updated",
                payload: {
                  threadId: parentForRequest.id,
                  requestId: answeredRequest.requestId,
                  status: "running",
                  updatedAt: command.createdAt,
                },
              },
            ]
          : [];
      // A lead chat's pass (or a parent's request sent while its own pass
      // block was active) starting its turn: until the user writes, or the
      // parent sends a fresh unblocked request, no threads may be started from
      // here, and its ceiling holds what this thread sends on.
      const passCeiling =
        command.fromThread?.ceiling ?? (turnPassBlocked === true ? turnRequestCeiling : undefined);
      const passStartedEvents: ReadonlyArray<PlannedOrchestrationEvent> =
        passCeiling !== undefined
          ? [
              {
                ...turnBase(),
                type: "thread.lead-pass-recorded",
                payload: {
                  threadId: command.threadId,
                  kind: "started",
                  messageId: command.message.messageId,
                  targetThreadId: command.threadId,
                  ceiling: passCeiling,
                  createdAt: command.createdAt,
                },
              },
            ]
          : command.fromThread?.kind === "request" &&
              command.fromThread.ceiling === undefined &&
              turnPassBlocked !== true
            ? resetChildRequestsForUser(targetThread, turnBase, command.createdAt)
            : [];
      // A turn starting while the thread waited to continue after a usage
      // limit ends that wait; the request it held won't get its continue.
      // (The continue itself, which the fire starts, answers it instead.)
      const waitEnded =
        command.trigger !== "usageLimitReset" && waitsForUsage(targetThread.session)
          ? yield* decideHeldRequestsEnd({
              readModel,
              child: targetThread,
              outcome: "failed",
              why: "another message started its turn before the reset.",
              createdAt: command.createdAt,
            })
          : [];
      return [
        ...expireThreadActionReview(targetThread, turnBase, command.createdAt),
        ...(command.trigger !== "verificationRetry"
          ? verificationCancelEvents(targetThread, turnBase, command.createdAt)
          : []),
        ...replacedOwedReportEvents,
        // A parent's request still waiting on this child's background work
        // settles with its answer so far, whatever starts this turn (rule 4),
        // unless a verification retry turn is rebinding it instead.
        ...reboundRequestEvents(restartHeld),
        ...(verificationHeld !== null
          ? reboundRequestEvents(verificationHeld)
          : settleWaitingAnswer(
              readModel,
              targetThread,
              childEventBase(command, command.createdAt),
              command.createdAt,
            )),
        ...(endedMove !== undefined
          ? endUntakenMove(targetThread, turnBase, command.createdAt, command.message.messageId)
          : []),
        ...redirectWaiting(
          targetThread,
          usageRoute?.redirected ?? [],
          turnBase,
          command.message.messageId,
        ),
        userMessageEvent,
        ...(titleSeedEvent ? [titleSeedEvent] : []),
        ...(handsOverSlot
          ? expirePeerMessages(
              targetThread,
              childEventBase(command, command.createdAt),
              command.createdAt,
            )
          : []),
        ...(startingSessionEvent ? [startingSessionEvent] : []),
        ...(isRoomAccountSwitch(command) && command.modelSelection && participantId !== null
          ? [
              {
                ...turnBase(),
                type: "thread.participant-updated" as const,
                payload: {
                  threadId: targetThread.id,
                  participantId,
                  pendingUsageSwitch: command.modelSelection.instanceId,
                  updatedAt: command.createdAt,
                },
              },
            ]
          : []),
        turnStartRequestedEvent,
        ...requestRunningEvents,
        ...passStartedEvents,
        ...waitEnded,
        // The user wrote: agents may make requests again. (A queued message
        // sent later drops these; it counted when the user queued it.) An
        // agent's message, another thread's or an outside agent's, is not
        // the user writing.
        ...(command.fromThread === undefined &&
        command.fromOutside === undefined &&
        command.pullRequestWatchId === undefined
          ? [
              ...resetAgentRequestsForUser(targetThread, turnBase, command.createdAt),
              ...resetChildRequestsForUser(targetThread, turnBase, command.createdAt, {
                keepsPassBlock: command.trigger !== undefined || !personWrote(command),
              }),
            ]
          : []),
        // Words the user typed now, not a message they queued earlier, which
        // closed the older questions when it was queued.
        ...(command.composer !== undefined &&
        !(targetThread.queuedFollowUps ?? []).some(
          (queued) => queued.messageId === command.message.messageId,
        )
          ? closeMessageQuestions(targetThread, {
              commandId: command.commandId,
              agentId: participantId,
              messageId: command.message.messageId,
              createdAt: command.createdAt,
            })
          : []),
      ];
    }

    case "thread.turn.retry":
    case "thread.turn.resend": {
      const targetThread = yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      const session = targetThread.session;
      if (session?.status === "running" || session?.status === "starting") {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: `Thread '${command.threadId}' already has a turn in flight and cannot retry.`,
        });
      }
      // What sits beside a turn (an invite, an invited review, a message
      // steered into it while it ran) is never the turn's own message, so it
      // is never what a retry sends again.
      // Nor is a message still waiting in the queue, or one taken back when
      // Stop cancelled it: it hasn't run, so it never started a turn.
      const queuedIds = new Set(
        (targetThread.queuedFollowUps ?? []).map((queued) => queued.messageId),
      );
      const turnMessages = targetThread.messages.filter(
        (message) =>
          !isTurnAside(message) &&
          message.requestOutcome !== "cancelled" &&
          !queuedIds.has(message.id),
      );
      const stoppedTurn =
        (targetThread.latestTurn?.state === "interrupted" &&
          targetThread.latestTurn.providerInitiated !== true) ||
        (targetThread.latestTurn === null && session?.status === "interrupted");
      if (
        !session ||
        (command.type === "thread.turn.retry" && session.lastError === null && !stoppedTurn)
      ) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: `Thread '${command.threadId}' has no failed or stopped turn to retry.`,
        });
      }
      // A child's report whose start failed was put back on the queue
      // ("Restart and turn binding", rule A). When it is the last start that
      // failed (nothing started from a message since it was put back), the
      // user's Retry sends it, never an earlier message of theirs; a message
      // tried since is retried itself.
      const putBack = (targetThread.queuedFollowUps ?? []).find(
        (queued) => queued.putBack === true,
      );
      const triedSincePutBack =
        putBack !== undefined &&
        turnMessages.some(
          (message) =>
            message.role === "user" &&
            Date.parse(message.createdAt) > Date.parse(putBack.createdAt),
        );
      if (
        command.type === "thread.turn.retry" &&
        session.lastError !== null &&
        putBack !== undefined &&
        !triedSincePutBack
      ) {
        if (command.retryAccount) {
          return yield* new OrchestrationCommandInvariantError({
            commandType: command.type,
            detail: "A queued report is waiting. Check the latest message before retrying.",
          });
        }
        return yield* decideCommandSequence({
          commands: [
            {
              type: "thread.follow-up.send-queued",
              commandId: command.commandId,
              threadId: command.threadId,
              messageId: putBack.messageId,
              createdAt: command.createdAt,
            },
          ],
          readModel,
        });
      }
      if (
        command.type === "thread.turn.resend" &&
        command.chainEpoch !== undefined &&
        command.chainEpoch !== targetThread.agentRequests.chainEpoch
      ) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: `Thread '${command.threadId}' was stopped after this message was sent.`,
        });
      }
      const lastUserMessage = findRetryTargetMessage(targetThread, command);
      if (!lastUserMessage) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: `Thread '${command.threadId}' has no user message to retry.`,
        });
      }
      // An outside agent's words would run again without its mark or its
      // ceiling (docs/design/assistants.md, step 3): it sends them again.
      if (lastUserMessage.fromOutside !== undefined) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: `This message came from ${lastUserMessage.fromOutside.name}, outside Threadlines. Ask it to send it again, or write it yourself.`,
        });
      }
      if (
        lastUserMessage.fromThread?.peer === true &&
        (lastUserMessage.imported === true ||
          lastUserMessage.fromThread.ceiling === undefined ||
          (lastUserMessage.fromThread.crossProject &&
            !queuedPeerEligible(
              readModel,
              targetThread.id,
              lastUserMessage.fromThread.threadId,
              lastUserMessage.fromThread.crossProject,
              "retry",
            )))
      ) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "This peer message cannot run again here. Ask the sender to send a new request.",
        });
      }
      // Another thread's words from before a move are history: they would run
      // without the access limit and the delivery they had there.
      if (lastUserMessage.fromThread !== undefined && lastUserMessage.imported === true) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail:
            "Another thread sent this message before this one moved here, so it can't run again. Write it yourself to run it.",
        });
      }
      // A message that never reached the agent stays out of its history for
      // good (OrchestrationMessage.notSent), so it never runs from here.
      if (lastUserMessage.notSent === true) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail:
            lastUserMessage.fromThread?.peer === true
              ? "This peer message was never sent. Ask the sender to request it again."
              : lastUserMessage.fromThread?.ceiling !== undefined
                ? "This message the lead chat passed on was never sent. Send it yourself to run it."
                : "This message was never sent. Write it again to send it.",
        });
      }
      // Sent with nothing of its own, the agent would answer the context around it.
      if (isEmptiedMessage(lastUserMessage)) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "Nothing is left in this message to send. Write a new message instead.",
        });
      }
      // Stopping a thread ends any agent hand-off or child request chain;
      // Retry after Stop only re-sends the user's own message.
      if (
        command.type === "thread.turn.retry" &&
        session.lastError === null &&
        isAgentOrigin(lastUserMessage)
      ) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "Only your own message can be retried after stopping a turn.",
        });
      }
      // A lead chat's pass runs again only within the access it was passed
      // with; above it, the user sends it themselves.
      const retryPassRefusal = passCeilingRefusal(lastUserMessage, targetThread);
      if (retryPassRefusal !== null) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: `${retryPassRefusal} Send it yourself to run it.`,
        });
      }
      const retryRequestCeiling = storedRequestCeiling(readModel, targetThread, lastUserMessage);
      const retryRequestRefusal = requestCeilingRefusal(retryRequestCeiling, targetThread);
      if (retryRequestRefusal !== null) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: retryRequestRefusal,
        });
      }
      // A failed or stopped turn is retried with the agent that ran it: the
      // slot still holds that agent's session.
      const retryParticipantId = sessionSlotParticipantId(session);
      if (
        retryParticipantId !== null &&
        !activeParticipants(targetThread).some((entry) => entry.id === retryParticipantId)
      ) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "The agent that ran this turn is no longer in the thread.",
        });
      }
      // A move to a backup that never got there is checked again, not only sent again.
      // Another agent's message only went along with the move, so it doesn't hold it.
      const unsent = unsentHandoff(targetThread);
      const sentModel = sentAgentModel(targetThread, null);
      const retriesMove =
        unsent !== undefined &&
        (unsent.message.id === lastUserMessage.id || isAgentOrigin(lastUserMessage)) &&
        sentModel.instanceId === unsent.backup.instanceId;
      const pick = command.type === "thread.turn.retry" ? command.retryAccount : undefined;
      const shownModel = command.type === "thread.turn.retry" ? command.retryModel : undefined;
      // A model picked since, on the account the message went to. Another account
      // has checks of its own (`retryAccount`), and a backup its listed model.
      const pickedModel =
        shownModel !== undefined &&
        shownModel.instanceId === sentModel.instanceId &&
        (shownModel.model !== sentModel.model ||
          JSON.stringify(shownModel.options ?? []) !== JSON.stringify(sentModel.options ?? [])) &&
        !pick &&
        !retriesMove &&
        retryParticipantId === null
          ? shownModel
          : undefined;
      const retryRoute =
        pick ||
        (retryParticipantId === null && (yield* keepsPickedAccount(targetThread, lastAttempt)))
          ? yield* routePickedRetry(
              targetThread,
              command.type,
              lastUserMessage,
              pick,
              retrySourceProposedPlan,
              pickedModel,
            )
          : retriesMove
            ? yield* routeHandoffRetry(targetThread, unsent, command.type)
            : retryParticipantId === null
              ? yield* routeUsageSelection(
                  targetThread,
                  pickedModel ?? sentModel,
                  command.type,
                  undefined,
                  retrySourceProposedPlan,
                  { message: lastUserMessage, lastAttempt, pickedModel },
                )
              : undefined;
      // A picked account the message still has to reach stays saved.
      const heldAccount = retryRoute?.binding?.pickedInstanceId;
      const savedModel = retryRoute?.savesPick
        ? retryRoute.modelSelection
        : pickedModel && heldAccount
          ? { ...pickedModel, instanceId: heldAccount }
          : pickedModel;
      // Mirrors thread.turn.start, but re-points at the persisted last user
      // message instead of appending a new one: the transcript keeps a single
      // bubble and attachments are reused as stored. A projected lastError is
      // carried forward (as in turn.start); providers that encode auth failure
      // as a completed assistant response can legitimately keep it null.
      const retrySessionEvent: Omit<OrchestrationEvent, "sequence"> = {
        ...withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        }),
        type: "thread.session-set",
        payload: {
          threadId: command.threadId,
          session: withLastErrorState(
            {
              threadId: command.threadId,
              status: "starting",
              participantId: retryParticipantId,
              providerName: session.providerName ?? null,
              providerInstanceId:
                session.providerInstanceId ?? targetThread.modelSelection.instanceId,
              providerSessionId: session.providerSessionId ?? null,
              providerThreadId: session.providerThreadId ?? null,
              runtimeMode: targetThread.runtimeMode,
              checkoutCwd: session.checkoutCwd ?? null,
              ...carriedBackgroundTasks(session),
              otherAgentsLeftRunningTasks: otherAgentsTasksFor(session, retryParticipantId),
              activeTurnId: null,
              lastError: session.lastError,
              updatedAt: command.createdAt,
            },
            session,
            command.createdAt,
          ),
        },
      };
      const resendOwes =
        command.type === "thread.turn.resend"
          ? turnStartOwesReport(readModel, targetThread, lastUserMessage, {
              origin:
                triggerHere(lastUserMessage) === undefined
                  ? undefined
                  : continuedTurnMessage(targetThread, retryParticipantId, lastUserMessage.id),
              answersRequest: false,
            })
          : undefined;
      const followUps =
        command.type === "thread.turn.retry" && !isAgentOrigin(lastUserMessage)
          ? unansweredFollowUps(targetThread, lastUserMessage, retryParticipantId)
          : [];
      const retrySkills = [
        ...new Map(
          [lastUserMessage, ...followUps]
            .flatMap((message) => message.skills ?? [])
            .map((skill) => [skill.path, skill]),
        ).values(),
      ].slice(0, PROVIDER_SEND_TURN_MAX_SKILLS);
      const retryTurnStartRequestedEvent: Omit<OrchestrationEvent, "sequence"> = {
        ...withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        }),
        causationEventId: retrySessionEvent.eventId,
        type: "thread.turn-start-requested",
        payload: {
          threadId: command.threadId,
          messageId: lastUserMessage.id,
          ...(retryRoute
            ? {
                modelSelection: retryRoute.modelSelection,
                ...(retryRoute.binding ? { usageBinding: retryRoute.binding } : {}),
              }
            : pickedModel
              ? { modelSelection: pickedModel }
              : {}),
          ...(retryRoute?.switched ? { requireSharedHistory: true as const } : {}),
          // Claude uses the provider-facing message id as a command UUID and
          // ignores a repeated UUID after reporting it completed. Keep the
          // persisted transcript message id stable while giving every retry
          // attempt a fresh provider command identity.
          providerMessageId: MessageId.make(crypto.randomUUID()),
          ...(followUps.length > 0
            ? { followUpMessageIds: followUps.map((message) => message.id) }
            : {}),
          // A retry of approved peer text still identifies the sending agent at the provider.
          ...(lastUserMessage.fromThread?.peer ? { fromThread: lastUserMessage.fromThread } : {}),
          ...(retryParticipantId !== null ? { participantId: retryParticipantId } : {}),
          runtimeMode: targetThread.runtimeMode,
          interactionMode: targetThread.interactionMode,
          ...(retrySourceProposedPlan !== undefined
            ? { sourceProposedPlan: retrySourceProposedPlan }
            : {}),
          ...(retrySkills.length > 0 || lastUserMessage.skills !== undefined
            ? { skills: retrySkills }
            : {}),
          ...(retryRequestCeiling !== undefined ? { requestCeiling: retryRequestCeiling } : {}),
          ...(lastUserMessage.passBlocked === true ? { passBlocked: true as const } : {}),
          chainEpoch: targetThread.agentRequests.chainEpoch,
          createdAt: command.createdAt,
          // A resend runs the same message again, so its turn owes what that
          // message's turn owed. A retry is the user acting: theirs.
          ...(resendOwes !== undefined ? { owesReport: resendOwes } : {}),
        },
      };
      // A request a wait to continue held stays open through a retry: the
      // retry sends the very message it is bound to, so its turn answers it.
      // Retrying is the user acting: agents may make requests again.
      return [
        ...expireThreadActionReview(
          targetThread,
          childEventBase(command, command.createdAt),
          command.createdAt,
        ),
        ...settleWaitingAnswer(
          readModel,
          targetThread,
          childEventBase(command, command.createdAt),
          command.createdAt,
        ),
        ...(savedModel
          ? [
              {
                ...childEventBase(command, command.createdAt)(command.threadId),
                type: "thread.meta-updated" as const,
                payload: {
                  threadId: command.threadId,
                  modelSelection: savedModel,
                  updatedAt: command.createdAt,
                },
              },
            ]
          : []),
        retrySessionEvent,
        retryTurnStartRequestedEvent,
        // A lead chat's pass, run again: still held to its ceiling.
        ...(lastUserMessage.fromThread?.ceiling !== undefined
          ? [
              {
                ...withEventBase({
                  aggregateKind: "thread",
                  aggregateId: command.threadId,
                  occurredAt: command.createdAt,
                  commandId: command.commandId,
                }),
                type: "thread.lead-pass-recorded" as const,
                payload: {
                  threadId: command.threadId,
                  kind: "started" as const,
                  messageId: lastUserMessage.id,
                  targetThreadId: command.threadId,
                  ceiling: lastUserMessage.fromThread.ceiling,
                  createdAt: command.createdAt,
                },
              },
            ]
          : []),
        ...resetAgentRequestsForUser(
          targetThread,
          () =>
            withEventBase({
              aggregateKind: "thread",
              aggregateId: command.threadId,
              occurredAt: command.createdAt,
              commandId: command.commandId,
            }),
          command.createdAt,
        ),
      ];
    }

    case "thread.follow-up.submit": {
      const targetThread = yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      return yield* decideFollowUpSubmit(targetThread, command);
    }

    case "thread.follow-up.unqueue": {
      const targetThread = yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      const unqueuing = (targetThread.queuedFollowUps ?? []).find(
        (queued) => queued.messageId === command.messageId,
      );
      if (unqueuing === undefined) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: `Message '${command.messageId}' is not queued on thread '${command.threadId}'; it may already have been sent.`,
        });
      }
      const unqueuedEvent: PlannedOrchestrationEvent = {
        ...withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        }),
        type: "thread.follow-up-unqueued",
        payload: {
          threadId: command.threadId,
          messageId: command.messageId,
          reason: "cancelled",
          createdAt: command.createdAt,
        },
      };
      // A parent's request taken back in its child can never be answered.
      const parentSettles =
        unqueuing.fromThread?.kind === "request"
          ? settleParentRequestsForUnqueued(
              readModel,
              targetThread,
              [command.messageId],
              childEventBase(command, command.createdAt),
              command.createdAt,
            )
          : [];
      const peerNotes = peerDeliveryFailure(
        readModel,
        targetThread,
        unqueuing,
        "cancelled",
        childEventBase(command, command.createdAt),
        command.createdAt,
      );
      return [unqueuedEvent, ...parentSettles, ...peerNotes];
    }

    case "thread.follow-up.send-now": {
      const targetThread = yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      const queued = (targetThread.queuedFollowUps ?? []).find(
        (entry) => entry.messageId === command.messageId,
      );
      if (!queued) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: `Message '${command.messageId}' is not queued on thread '${command.threadId}'; it may already have been sent.`,
        });
      }
      const fromThread = isSteerableThreadMessage(queued);
      if (!fromThread && !isUserQueuedFollowUp(queued)) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "That message waits for a turn of its own.",
        });
      }
      if (collectOpenPendingRequests(targetThread.activities, APPROVAL_ACTIVITY_KINDS).length > 0) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "Respond to the pending approval before sending a queued message.",
        });
      }
      if (countPendingUserInputs(targetThread.activities).blockingUserInputCount > 0) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "Answer the pending question before sending a queued message.",
        });
      }
      const session = targetThread.session;
      const addressedAgentId = queued.participantId ?? null;
      if (session?.status === "running") {
        const activeTurnId = session.activeTurnId;
        if (activeTurnId === null || activeTurnId === undefined) {
          return yield* new OrchestrationCommandInvariantError({
            commandType: command.type,
            detail: "Wait for the current turn to start before steering it.",
          });
        }
        if (addressedAgentId !== sessionSlotParticipantId(session)) {
          return yield* new OrchestrationCommandInvariantError({
            commandType: command.type,
            detail:
              "Wait for the current agent to finish before sending a message to another agent.",
          });
        }
        const sendBase = () =>
          withEventBase({
            aggregateKind: "thread",
            aggregateId: command.threadId,
            occurredAt: command.createdAt,
            commandId: command.commandId,
          });
        // Another thread's message keeps its place in the queue, marked to go
        // in: the reactor steers it the way it steers one its agent asked to.
        if (fromThread) {
          if (queued.fromThread?.kind === "request") {
            const plan = planSteeredRequest({
              parent: readModel.threads.find((entry) => entry.id === queued.fromThread?.threadId),
              child: targetThread,
              queued,
              turnId: activeTurnId,
            });
            if ("refusal" in plan) {
              return yield* new OrchestrationCommandInvariantError({
                commandType: command.type,
                detail: plan.refusal,
              });
            }
          }
          return [
            {
              ...sendBase(),
              type: "thread.follow-up-queued",
              payload: {
                threadId: command.threadId,
                followUp: { ...queued, steer: true, steerTurnId: activeTurnId },
              },
            },
          ];
        }
        // It waits again under this pick if it misses the turn.
        const picked = yield* waitingPick(targetThread, queued);
        return [
          {
            ...sendBase(),
            type: "thread.follow-up-unqueued",
            payload: {
              threadId: command.threadId,
              messageId: command.messageId,
              reason: "sent",
              createdAt: command.createdAt,
            },
          },
          ...keepFastModeOff(
            targetThread,
            queued.participantId ?? null,
            picked,
            sendBase,
            command.createdAt,
          ),
          {
            ...sendBase(),
            type: "thread.follow-up-submitted",
            payload: {
              threadId: command.threadId,
              turnId: activeTurnId,
              messageId: queued.messageId,
              role: "user",
              text: queued.text,
              attachments: queued.attachments,
              ...(queued.skills !== undefined ? { skills: queued.skills } : {}),
              ...(queued.participantId !== undefined && queued.participantId !== null
                ? { participantId: queued.participantId }
                : {}),
              ...(queued.composer !== undefined ? { composer: queued.composer } : {}),
              ...(queued.pastedRanges !== undefined ? { pastedRanges: queued.pastedRanges } : {}),
              ...(queued.sentFrom !== undefined ? { sentFrom: queued.sentFrom } : {}),
              ...(mayRaiseAccessWhenSent(queued) ? {} : { mayRaiseAccess: false as const }),
              ...(queued.overtakes !== undefined ? { overtakes: queued.overtakes } : {}),
              fromQueue: true as const,
              ...(picked !== undefined ? { modelSelection: picked } : {}),
              ...(queued.automaticSwitchFromModel !== undefined
                ? { automaticSwitchFromModel: queued.automaticSwitchFromModel }
                : {}),
              runtimeMode: queued.runtimeMode,
              interactionMode: queued.interactionMode,
              createdAt: command.createdAt,
            },
          },
        ];
      }
      if (session?.status === "starting") {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "Wait for the current turn to start before steering it.",
        });
      }
      return yield* decideCommandSequence({
        readModel,
        commands: [
          {
            type: "thread.follow-up.send-queued",
            commandId: command.commandId,
            threadId: command.threadId,
            messageId: command.messageId,
            ifIdle: true,
            createdAt: command.createdAt,
          },
        ],
      });
    }

    case "thread.follow-up.send-queued": {
      const targetThread = yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      const queued = (targetThread.queuedFollowUps ?? []).find(
        (entry) => entry.messageId === command.messageId,
      );
      if (!queued) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: `Message '${command.messageId}' is not queued on thread '${command.threadId}'.`,
        });
      }
      if (
        command.ifChainEpoch !== undefined &&
        targetThread.agentRequests.chainEpoch !== command.ifChainEpoch
      ) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "Stopped before it was sent.",
        });
      }
      if (
        command.ifIdle === true &&
        (targetThread.session?.status === "running" || targetThread.session?.status === "starting")
      ) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "A turn is already running on this thread.",
        });
      }
      const sendBase = () =>
        withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        });
      const unqueuedEvent: PlannedOrchestrationEvent = {
        ...sendBase(),
        type: "thread.follow-up-unqueued",
        payload: {
          threadId: command.threadId,
          messageId: command.messageId,
          reason: "sent",
          createdAt: command.createdAt,
        },
      };
      if (queued.fromThread?.peer === true) {
        if (command.steerIntoTurnId !== undefined || command.steeredTurnId !== undefined) {
          return yield* new OrchestrationCommandInvariantError({
            commandType: command.type,
            detail: "A peer message waits for its own turn.",
          });
        }
        if (
          !queuedPeerEligible(
            readModel,
            targetThread.id,
            queued.fromThread.threadId,
            queued.fromThread.crossProject,
          )
        ) {
          return [
            { ...unqueuedEvent, payload: { ...unqueuedEvent.payload, reason: "cancelled" } },
            ...peerDeliveryFailure(
              readModel,
              targetThread,
              queued,
              "cancelled",
              childEventBase(command, command.createdAt),
              command.createdAt,
            ),
          ];
        }
      }
      // An outside agent's message goes only under its connection's grant as
      // the server read it just now, and only where that would let it send
      // now; otherwise it is taken back, so the queue moves on. It runs with
      // the thread's own settings, like a send it made itself.
      if (queued.fromOutside !== undefined) {
        const origin = command.outsideOrigin;
        if (command.steerIntoTurnId !== undefined || command.steeredTurnId !== undefined) {
          return yield* new OrchestrationCommandInvariantError({
            commandType: command.type,
            detail: "An outside agent's queued message is never steered into a turn.",
          });
        }
        if (
          origin === undefined ||
          origin.connectionId !== queued.fromOutside.connectionId ||
          outsideTurnRefusal(targetThread, origin, undefined, true) !== null
        ) {
          return [{ ...unqueuedEvent, payload: { ...unqueuedEvent.payload, reason: "cancelled" } }];
        }
        const outsideTurn = yield* decideCommandSequence({
          readModel,
          commands: [
            {
              type: "thread.turn.start",
              commandId: command.commandId,
              threadId: command.threadId,
              message: {
                messageId: queued.messageId,
                role: "user",
                text: queued.text,
                attachments: [],
              },
              runtimeMode: targetThread.runtimeMode,
              interactionMode: targetThread.interactionMode,
              fromOutside: origin,
              fromOutsideQueue: true,
              createdAt: command.createdAt,
            },
          ],
        });
        return [unqueuedEvent, ...outsideTurn];
      }
      // A linked computer's request runs only while the thread is still that
      // computer's (Part 3f, (g)): once the thread that asked took it back
      // as a child here, it is taken back, so the queue moves on.
      if (
        queued.fromThread?.kind === "request" &&
        queued.fromThread.environmentId !== undefined &&
        (targetThread.remoteOrigin?.environmentId !== queued.fromThread.environmentId ||
          targetThread.remoteOrigin.threadId !== queued.fromThread.threadId)
      ) {
        return [{ ...unqueuedEvent, payload: { ...unqueuedEvent.payload, reason: "cancelled" } }];
      }
      // A message an agent queued (a hand-off, a routed reply, or a child
      // thread's report or request) goes only to the agent it was for. If that
      // agent left, it is taken back and its request cancelled, never handed
      // to another agent.
      const fromAgent = queued.fromAgent;
      const fromThread = queued.fromThread;
      const agentQueued = isAgentOrigin(queued);
      // The user's message that overtook "Continue where you left off." after
      // that reached the agent: steered into the turn it started, like a
      // message typed while it ran. A steer that misses the turn queues it again.
      if (command.steerIntoTurnId !== undefined) {
        if (agentQueued || queued.overtakes === undefined) {
          return yield* new OrchestrationCommandInvariantError({
            commandType: command.type,
            detail: "Only the user's message that overtook a continue is steered from the queue.",
          });
        }
        // It waits again under this pick and these modes if it misses the turn.
        const picked = yield* waitingPick(targetThread, queued);
        return [
          unqueuedEvent,
          ...keepFastModeOff(
            targetThread,
            queued.participantId ?? null,
            picked,
            sendBase,
            command.createdAt,
          ),
          {
            ...sendBase(),
            type: "thread.follow-up-submitted",
            payload: {
              threadId: command.threadId,
              turnId: command.steerIntoTurnId,
              messageId: queued.messageId,
              role: "user",
              text: queued.text,
              attachments: queued.attachments,
              ...(queued.skills !== undefined ? { skills: queued.skills } : {}),
              ...(queued.participantId !== undefined && queued.participantId !== null
                ? { participantId: queued.participantId }
                : {}),
              ...(queued.composer !== undefined ? { composer: queued.composer } : {}),
              ...(queued.pastedRanges !== undefined ? { pastedRanges: queued.pastedRanges } : {}),
              ...(queued.sentFrom !== undefined ? { sentFrom: queued.sentFrom } : {}),
              ...(mayRaiseAccessWhenSent(queued) ? {} : { mayRaiseAccess: false as const }),
              overtakes: queued.overtakes,
              ...(picked !== undefined ? { modelSelection: picked } : {}),
              ...(queued.automaticSwitchFromModel !== undefined
                ? { automaticSwitchFromModel: queued.automaticSwitchFromModel }
                : {}),
              runtimeMode: queued.runtimeMode,
              interactionMode: queued.interactionMode,
              createdAt: queued.createdAt,
            },
          },
        ];
      }
      // An agent's message the server already steered into the running turn of
      // the agent it was for (it checked first what a send checks): it is part
      // of that turn now, recorded there like a steer, with who wrote it and
      // its place in the chat kept. That turn answers a parent's request. One
      // whose turn ended meanwhile stays queued and goes again as its own:
      // twice rather than never answered.
      if (command.steeredTurnId !== undefined) {
        if (!agentQueued) {
          return yield* new OrchestrationCommandInvariantError({
            commandType: command.type,
            detail: "Only a message an agent queued is steered into a running turn.",
          });
        }
        const requestEvents =
          fromThread?.kind === "request"
            ? decideSteeredRequest(
                readModel,
                targetThread,
                queued,
                command.steeredTurnId,
                childEventBase(command, command.createdAt),
                command.createdAt,
              )
            : [];
        if ("refusal" in requestEvents) {
          return yield* new OrchestrationCommandInvariantError({
            commandType: command.type,
            detail: requestEvents.refusal,
          });
        }
        // A long turn can push it out of the messages kept here. A request's is
        // written from the queue then: which turn took it decides who answers.
        const written: OrchestrationMessage | undefined =
          targetThread.messages.find((message) => message.id === queued.messageId) ??
          (fromThread?.kind === "request"
            ? {
                id: queued.messageId,
                role: "user",
                text: queued.text,
                ...(queued.participantId != null ? { participantId: queued.participantId } : {}),
                fromThread,
                ...(queued.requestCeiling !== undefined
                  ? { requestCeiling: queued.requestCeiling }
                  : {}),
                turnId: null,
                streaming: false,
                createdAt: queued.createdAt,
                updatedAt: queued.createdAt,
              }
            : undefined);
        return [
          unqueuedEvent,
          ...(written === undefined
            ? []
            : [
                {
                  ...sendBase(),
                  type: "thread.message-sent" as const,
                  payload: {
                    threadId: command.threadId,
                    messageId: written.id,
                    role: written.role,
                    text: written.text,
                    attachments: [],
                    ...(written.participantId !== undefined
                      ? { participantId: written.participantId }
                      : {}),
                    ...(written.fromAgent !== undefined ? { fromAgent: written.fromAgent } : {}),
                    ...(written.requestId !== undefined ? { requestId: written.requestId } : {}),
                    ...(written.requestKind !== undefined
                      ? { requestKind: written.requestKind }
                      : {}),
                    ...(written.fromThread !== undefined ? { fromThread: written.fromThread } : {}),
                    ...(written.requestCeiling !== undefined
                      ? { requestCeiling: written.requestCeiling }
                      : {}),
                    turnId: command.steeredTurnId,
                    streaming: false,
                    createdAt: written.createdAt,
                    updatedAt: command.createdAt,
                  },
                },
              ]),
          ...requestEvents,
        ];
      }
      // A child's report whose delivery was cancelled after it was queued
      // (Stop, wrap, the child separated or gone) is taken back, not sent.
      // Likewise a parent's request cancelled meanwhile (Stop, wrap) in a child
      // still in its family. A separated child keeps it: it is its own work now.
      if (
        isStaleReport(readModel, targetThread, fromThread) ||
        (fromThread?.kind === "request" &&
          targetThread.attachedToParent &&
          !isOpenParentRequest(readModel, fromThread))
      ) {
        return [{ ...unqueuedEvent, payload: { ...unqueuedEvent.payload, reason: "cancelled" } }];
      }
      // A lead chat's pass runs only within the lead's access as it was when
      // passed. A user message queued ahead may have widened the thread's
      // access since; then the pass is taken back instead.
      const passRefusal = passCeilingRefusal(queued, targetThread);
      if (passRefusal !== null) {
        return passCeilingCancelEvents(
          readModel,
          targetThread,
          queued,
          passRefusal,
          sendBase,
          command.createdAt,
        );
      }
      // A parent's request runs only within the sender's ceiling (or, for work
      // queued before the ceiling existed, the parent's access now / the link's
      // launch access). If the thread was widened since, the request is taken
      // back and the parent's open request settles failed.
      const existingStoredMessage = targetThread.messages.find(
        (message) => message.id === queued.messageId,
      );
      const queuedRequestCeiling =
        queued.requestCeiling ??
        existingStoredMessage?.requestCeiling ??
        storedRequestCeiling(readModel, targetThread, queued);
      const queuedPassBlocked =
        queued.passBlocked === true || existingStoredMessage?.passBlocked === true
          ? (true as const)
          : undefined;
      const queuedCeilingRefusal = requestCeilingRefusal(queuedRequestCeiling, targetThread);
      if (queuedCeilingRefusal !== null) {
        const settledParent =
          fromThread?.kind === "request" && fromThread.environmentId === undefined
            ? (() => {
                const parent = readModel.threads.find((entry) => entry.id === fromThread.threadId);
                const open = parent?.childRequests.open.find(
                  (entry) =>
                    entry.requestId === fromThread.requestId &&
                    entry.childThreadId === targetThread.id,
                );
                return parent !== undefined && open !== undefined
                  ? { parentId: parent.id, requestId: open.requestId }
                  : null;
              })()
            : null;
        const settledEvents =
          settledParent === null
            ? []
            : yield* decideCommandSequence({
                readModel,
                commands: [
                  {
                    type: "thread.child-request.settle",
                    commandId: command.commandId,
                    threadId: settledParent.parentId,
                    requestId: settledParent.requestId,
                    outcome: "failed",
                    reply: {
                      messageId: childReportMessageId(settledParent.requestId),
                      text: queuedCeilingRefusal,
                      turnId: null,
                    },
                    error: queuedCeilingRefusal,
                    createdAt: command.createdAt,
                  },
                ],
              });
        return [
          { ...unqueuedEvent, payload: { ...unqueuedEvent.payload, reason: "cancelled" } },
          ...settledEvents,
        ];
      }
      const queuedParticipantPresent =
        queued.participantId === undefined ||
        queued.participantId === null ||
        activeParticipants(targetThread).some((entry) => entry.id === queued.participantId);
      // A run's output goes only to the agent it was for: if that agent left
      // while it waited, it is taken back and the run says why, never handed
      // to the thread's own agent.
      const outputRunId = commandRunIdOfOutputMessage(queued.messageId);
      // Even a late answer must never fall back to another agent.
      if (
        !queuedParticipantPresent &&
        (secretRequestIdOfAnswerMessage(queued.messageId) !== null ||
          isQuestionAnswerMessageId(queued.messageId))
      ) {
        return [{ ...unqueuedEvent, payload: { ...unqueuedEvent.payload, reason: "cancelled" } }];
      }
      if (outputRunId !== null && !queuedParticipantPresent) {
        const run = (targetThread.commandRuns ?? []).find((entry) => entry.runId === outputRunId);
        return [
          { ...unqueuedEvent, payload: { ...unqueuedEvent.payload, reason: "cancelled" } },
          ...(run === undefined
            ? []
            : [
                {
                  ...sendBase(),
                  type: "thread.command-run-updated" as const,
                  payload: {
                    threadId: command.threadId,
                    progress: {
                      runId: run.runId,
                      heldReason: "agent-left" as const,
                      outputSentAt: null,
                      outputMessageId: null,
                    },
                    createdAt: command.createdAt,
                  },
                },
              ]),
        ];
      }
      // Likewise a scheduled task's run: it is taken back, and the run says
      // its agent left.
      if (queued.scheduledTaskId !== undefined && !queuedParticipantPresent) {
        return [{ ...unqueuedEvent, payload: { ...unqueuedEvent.payload, reason: "cancelled" } }];
      }
      if (agentQueued && !queuedParticipantPresent) {
        return [
          { ...unqueuedEvent, payload: { ...unqueuedEvent.payload, reason: "cancelled" } },
          ...(fromAgent !== undefined &&
          queued.participantId !== undefined &&
          queued.participantId !== null
            ? cancelAgentRequestsForLeaving(
                targetThread,
                queued.participantId,
                sendBase,
                command.createdAt,
              ).filter(
                (event) =>
                  event.type === "thread.agent-request-settled" ||
                  event.type === "thread.side-turn-interrupt-requested",
              )
            : []),
        ];
      }
      // The user's queued message keeps its access and interaction modes,
      // applied the same way a normal send applies them before its turn
      // starts. Agent traffic never changes the thread's settings: it runs
      // with the thread's current ones, so a message queued before the user
      // narrowed access cannot widen it back. The message is stamped now, not
      // when it was queued, so it lands after the answer it waited for.
      // A scheduled run's message may lower the thread's access but never
      // raise it (the user may have lowered it while the message waited), and
      // keeps the thread's own interaction mode, which no task chooses.
      const scheduledQueued = queued.scheduledTaskId !== undefined;
      // A card reply carries no choice of access or interaction mode.
      const useThreadModes = agentQueued || isQuestionAnswerMessageId(queued.messageId);
      const runtimeMode = useThreadModes
        ? targetThread.runtimeMode
        : mayRaiseAccessWhenSent(queued)
          ? queued.runtimeMode
          : saferRuntimeMode(queued.runtimeMode, targetThread.runtimeMode);
      const interactionMode =
        useThreadModes || scheduledQueued ? targetThread.interactionMode : queued.interactionMode;
      // The agent it was queued for, while it is still in the thread;
      // otherwise the thread's current main agent takes it with its own model
      // (never forcing the departed agent's model onto another agent).
      const fallbackParticipantId = queuedParticipantPresent
        ? (queued.participantId ?? null)
        : resolveMainParticipantId(targetThread);
      // Starting a turn writes its model back to the participant. Use the
      // added agent's current pick so a waiting message cannot undo a model
      // or reasoning change. Scheduled runs keep their task's saved model.
      const useCurrentModel =
        !queuedParticipantPresent ||
        agentQueued ||
        (fallbackParticipantId !== null && !scheduledQueued);
      const effectiveModelSelection = useCurrentModel
        ? currentAgentModel(targetThread, fallbackParticipantId)
        : yield* waitingPick(targetThread, queued);
      const turnEvents = yield* decideCommandSequence({
        readModel,
        // A room's hand-off or reply drains while a move waits: its turn too.
        drained: queued,
        commands: [
          ...(runtimeMode !== targetThread.runtimeMode
            ? [
                {
                  type: "thread.runtime-mode.set" as const,
                  commandId: command.commandId,
                  threadId: command.threadId,
                  runtimeMode,
                  createdAt: command.createdAt,
                },
              ]
            : []),
          ...(interactionMode !== targetThread.interactionMode
            ? [
                {
                  type: "thread.interaction-mode.set" as const,
                  commandId: command.commandId,
                  threadId: command.threadId,
                  interactionMode,
                  createdAt: command.createdAt,
                },
              ]
            : []),
          {
            type: "thread.turn.start",
            commandId: command.commandId,
            threadId: command.threadId,
            message: {
              messageId: queued.messageId,
              role: "user",
              text: queued.text,
              attachments: queued.attachments,
              ...(queued.skills !== undefined ? { skills: queued.skills } : {}),
            },
            ...(effectiveModelSelection !== undefined
              ? { modelSelection: effectiveModelSelection }
              : {}),
            ...(fallbackParticipantId !== null ? { participantId: fallbackParticipantId } : {}),
            runtimeMode,
            interactionMode,
            ...(fromThread !== undefined ? { fromThread } : {}),
            ...(queuedRequestCeiling !== undefined ? { requestCeiling: queuedRequestCeiling } : {}),
            ...(queuedPassBlocked === true ? { passBlocked: true as const } : {}),
            // Only the user's own queued message carries it.
            ...(!agentQueued && queued.composer !== undefined ? { composer: queued.composer } : {}),
            ...(queued.pastedRanges !== undefined ? { pastedRanges: queued.pastedRanges } : {}),
            ...(!agentQueued && queued.sentFrom !== undefined ? { sentFrom: queued.sentFrom } : {}),
            ...(queued.scheduledTaskId !== undefined
              ? { scheduledTaskId: queued.scheduledTaskId }
              : {}),
            createdAt: command.createdAt,
          },
        ],
      });
      if (!agentQueued) {
        // It counted as the user writing when it was queued. One Threadlines
        // wrote for a move is written as such (OrchestrationMessage.afterMove).
        return [
          unqueuedEvent,
          ...turnEvents
            .filter(
              (event) =>
                event.type !== "thread.agent-requests-reset" &&
                event.type !== "thread.child-requests-reset",
            )
            .map((event): PlannedOrchestrationEvent => {
              // What the move carried, or Threadlines wrote for it, isn't the
              // user here taking the thread over: its fence stays.
              if (
                (queued.afterMove === true || queued.imported === true) &&
                event.type === "thread.turn-start-requested"
              ) {
                const { liftsMoveFence: _lift, ...payload } = event.payload as Extract<
                  OrchestrationEvent,
                  { type: "thread.turn-start-requested" }
                >["payload"];
                return { ...event, payload } as PlannedOrchestrationEvent;
              }
              return queued.afterMove === true &&
                event.type === "thread.message-sent" &&
                (event.payload as { readonly messageId?: unknown }).messageId === queued.messageId
                ? ({
                    ...event,
                    payload: {
                      ...(event.payload as Extract<
                        OrchestrationEvent,
                        { type: "thread.message-sent" }
                      >["payload"]),
                      afterMove: true,
                    },
                  } as PlannedOrchestrationEvent)
                : event;
            }),
        ];
      }
      // The agent's message was written when it was queued; sending it keeps
      // who wrote it, and a hand-off's request is now running.
      const existing = targetThread.messages.find((message) => message.id === queued.messageId);
      const request = targetThread.agentRequests.open.find(
        (entry) => entry.requestId === queued.requestId,
      );
      const sentEvents: PlannedOrchestrationEvent[] = turnEvents
        .filter((event) => event.type !== "thread.agent-requests-reset")
        .map((event): PlannedOrchestrationEvent => {
          if (
            event.type !== "thread.message-sent" ||
            (event.payload as { readonly messageId?: unknown }).messageId !== queued.messageId
          ) {
            return event;
          }
          return {
            ...event,
            payload: {
              ...(event.payload as Extract<
                OrchestrationEvent,
                { type: "thread.message-sent" }
              >["payload"]),
              // It keeps its place: it was written when it was queued.
              ...(existing !== undefined ? { createdAt: existing.createdAt } : {}),
              ...(fromAgent !== undefined ? { fromAgent } : {}),
              ...(queued.requestId !== undefined ? { requestId: queued.requestId } : {}),
              ...(existing?.requestKind !== undefined ? { requestKind: existing.requestKind } : {}),
            },
          } as PlannedOrchestrationEvent;
        });
      return [
        unqueuedEvent,
        ...sentEvents,
        ...(request !== undefined &&
        request.kind === "hand_off" &&
        request.status === "queued" &&
        request.requestMessageId === queued.messageId
          ? [
              {
                ...sendBase(),
                type: "thread.agent-request-updated" as const,
                payload: {
                  threadId: command.threadId,
                  requestId: request.requestId,
                  status: "running" as const,
                  updatedAt: command.createdAt,
                },
              },
            ]
          : []),
      ];
    }

    case "thread.turn.interrupt": {
      const thread = yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      // An outside agent's Stop: only in a thread it started (any thread at
      // Work), and only while the thread's access is within its ceiling.
      if (command.fromOutside !== undefined) {
        const refusal = outsideStopRefusal(thread, command.fromOutside);
        if (refusal !== null) {
          return yield* new OrchestrationCommandInvariantError({
            commandType: command.type,
            detail: refusal.detail,
            ...(refusal.refusal !== undefined ? { refusal: refusal.refusal } : {}),
          });
        }
      }
      const base = () =>
        withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        });
      // In a room, Stop also ends the agents' chain of requests; with child
      // threads, it ends what this thread was owed by its children, and stops
      // every thread in its Stop reach that is still going (attached threads
      // and flagged loose threads, docs/design/agent-autonomy-no-limits.md).
      // Every agent's check-backs end with it.
      const baseFor = childEventBase(command, command.createdAt);
      const hasOpenParentRequest = (child: OrchestrationThread) => {
        if (child.parentThreadId === null) return false;
        const owner = readModel.threads.find(
          (entry) => entry.id === child.parentThreadId && entry.deletedAt === null,
        );
        return (
          owner !== undefined &&
          owner.childRequests.open.some((request) => request.childThreadId === child.id)
        );
      };
      // Walk Stop's reach before settling anything so settling a parent first
      // cannot hide threads underneath it.
      const descendantsToStop = stopReachOf(readModel.threads, thread.id)
        .map((entry) => entry.thread)
        .filter((child) => {
          if (child.archivedAt !== null) return false;
          if (!threadIsStillGoing(child) && !hasOpenParentRequest(child)) return false;
          if (
            command.fromOutside !== undefined &&
            outsideStopRefusal(child, command.fromOutside) !== null
          ) {
            return false;
          }
          return true;
        });
      const inFamily =
        thread.childRequests.open.length > 0 ||
        attachedChildrenOf(readModel, thread.id).length > 0 ||
        isAttachedChild(thread);
      const handoff = preparingHandoff(thread);
      const stoppingSwitch = !inFamily && (handoff !== undefined || preparingAccountSwitch(thread));
      const chainStop = [
        ...decideAgentChainStop(thread, base, command.createdAt, {
          holdsFamily: inFamily || stoppingSwitch,
          keepHold: stoppingSwitch,
        }),
        ...(handoff ? undoHandoff(thread, handoff, base, command.createdAt) : []),
        ...childStopEvents(readModel, thread, command, command.createdAt),
        // An outside agent's Stop stays within what it may touch, which can't
        // be checked for a thread that isn't here.
        ...(command.fromOutside === undefined
          ? remoteChildrenStopEvents(thread, baseFor, command.createdAt)
          : []),
        ...verificationCancelEvents(thread, base, command.createdAt),
        ...holdCommandOutputOnStop(thread, base, command.createdAt),
        ...endCheckBacksOnStop(thread, base, command.createdAt),
        // Stop is the user's say: a goal paused for a wait stays as Stop
        // leaves it, never resumed when the waits Stop ends are over.
        ...goalTakenByUser(thread, command),
      ];
      const stopsTurnId = command.turnId ?? turnToKeepStopped(thread);
      const interruptEvent: PlannedOrchestrationEvent = {
        ...base(),
        type: "thread.turn-interrupt-requested",
        payload: {
          threadId: command.threadId,
          ...(command.turnId !== undefined ? { turnId: command.turnId } : {}),
          ...(stopsTurnId !== undefined ? { stopsTurnId } : {}),
          createdAt: command.createdAt,
        },
      };
      const waitEnd = yield* decideWaitEndOnStop(
        readModel,
        thread,
        command.commandId,
        command.createdAt,
      );
      const ownEvents: ReadonlyArray<PlannedOrchestrationEvent> = [
        interruptEvent,
        ...cancelScheduledChecksOnStop(thread, base, command.createdAt),
        ...chainStop,
        ...waitEnd,
        ...expirePeerMessages(
          thread,
          baseFor,
          command.createdAt,
          (proposal) =>
            command.turnId === undefined ||
            command.turnId === turnBeingStopped(thread) ||
            command.turnId === proposal.turnId,
        ),
      ];
      if (descendantsToStop.length === 0) {
        return ownEvents.length > 1 ? ownEvents : interruptEvent;
      }
      // Attached threads stopped with their parent owe nothing more and get
      // their running turn stamped handed back, like `thread.children.stop`.
      // Loose threads (stopsWithParent) were never attached and only stop.
      const descendantPrepEvents: PlannedOrchestrationEvent[] = descendantsToStop.flatMap(
        (child): ReadonlyArray<PlannedOrchestrationEvent> =>
          !child.attachedToParent
            ? []
            : [
                {
                  ...baseFor(child.id),
                  type: "thread.parent-attachment-set",
                  payload: {
                    threadId: child.id,
                    attached: true,
                    attachmentEpoch: child.parentAttachmentEpoch + 1,
                    at: command.createdAt,
                  },
                },
                ...stoppedTurnHandedBack(baseFor, child, command.createdAt),
              ],
      );
      let nextReadModel = readModel;
      let nextSequence = readModel.snapshotSequence;
      for (const event of [...ownEvents, ...descendantPrepEvents]) {
        nextSequence += 1;
        nextReadModel = yield* projectEvent(nextReadModel, {
          ...event,
          sequence: nextSequence,
        } as OrchestrationEvent).pipe(Effect.orDie);
      }
      const descendantStops = yield* decideCommandSequence({
        readModel: nextReadModel,
        commands: descendantsToStop.map(
          (child): Extract<OrchestrationCommand, { type: "thread.session.stop" }> => ({
            type: "thread.session.stop",
            commandId: command.commandId,
            threadId: child.id,
            // Stopped with its family: no new Stop hold (any existing hold stays).
            cause: "family",
            createdAt: command.createdAt,
          }),
        ),
      });
      return [...ownEvents, ...descendantPrepEvents, ...descendantStops];
    }

    case "thread.realtime.start": {
      const thread = yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      // Voice drives one agent's runtime directly; rooms do not route it yet.
      if (isRoomThread(thread)) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "Voice is not available in rooms yet.",
        });
      }
      if (thread.session?.providerName !== "codex") {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: `Thread '${command.threadId}' does not have a Codex provider session.`,
        });
      }
      if (
        thread.session.status === "starting" ||
        thread.session.status === "stopped" ||
        thread.session.status === "error"
      ) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: `Thread '${command.threadId}' does not have an active provider session.`,
        });
      }
      if (thread.voiceActive === true) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: `Thread '${command.threadId}' already has an active realtime session.`,
        });
      }
      return {
        ...withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        }),
        type: "thread.realtime-start-requested",
        payload: {
          threadId: command.threadId,
          ...(command.outputModality !== undefined
            ? { outputModality: command.outputModality }
            : {}),
          createdAt: command.createdAt,
        },
      };
    }

    case "thread.realtime.stop": {
      yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      return {
        ...withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        }),
        type: "thread.realtime-stop-requested",
        payload: {
          threadId: command.threadId,
          createdAt: command.createdAt,
        },
      };
    }

    case "thread.background-task.stop": {
      yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      return {
        ...withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        }),
        type: "thread.background-task-stop-requested",
        payload: {
          threadId: command.threadId,
          taskId: command.taskId,
          createdAt: command.createdAt,
        },
      };
    }

    case "thread.context-compact.request": {
      yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      return {
        ...withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        }),
        type: "thread.context-compact-requested",
        payload: {
          threadId: command.threadId,
          createdAt: command.createdAt,
        },
      };
    }

    case "thread.approval.respond": {
      yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      return {
        ...withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
          metadata: {
            requestId: command.requestId,
          },
        }),
        type: "thread.approval-response-requested",
        payload: {
          threadId: command.threadId,
          requestId: command.requestId,
          decision: command.decision,
          createdAt: command.createdAt,
        },
      };
    }

    case "thread.user-input.respond": {
      const thread = yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      // An outside agent's answer (docs/design/assistants.md, step 3): Work,
      // a question that's open and asked by the agent holding the thread,
      // never above the ceiling. It marks that agent (the projector reads
      // `fromOutside` with `participantId`).
      const outside =
        command.fromOutside === undefined
          ? undefined
          : outsideAnswerDecision(thread, command.fromOutside, command.requestId);
      if (outside?.type === "refused") {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: outside.refusal.detail,
          ...(outside.refusal.refusal !== undefined ? { refusal: outside.refusal.refusal } : {}),
        });
      }
      // Skipping, closing or replying in chat is checked here, against the
      // question still open, so a refusal reaches the client while its draft
      // is still there to keep.
      if (command.unanswered !== undefined || command.reply !== undefined) {
        const refusal = unansweredResponseRefusal(thread, command);
        if (refusal !== undefined) {
          return yield* new OrchestrationCommandInvariantError({
            commandType: command.type,
            detail: refusal,
          });
        }
      }
      return {
        ...withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
          metadata: {
            requestId: command.requestId,
          },
        }),
        type: "thread.user-input-response-requested",
        payload: {
          threadId: command.threadId,
          requestId: command.requestId,
          answers: command.answers,
          ...(command.unanswered !== undefined ? { unanswered: command.unanswered } : {}),
          ...(command.reply !== undefined ? { reply: command.reply } : {}),
          ...(command.sentFrom !== undefined ? { sentFrom: command.sentFrom } : {}),
          ...(command.fromOutside !== undefined && outside?.type === "allowed"
            ? { fromOutside: command.fromOutside, participantId: outside.participantId }
            : {}),
          createdAt: command.createdAt,
        },
      };
    }

    case "thread.outside-work.clear": {
      const thread = yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      // Only the mark the fresh start saw: outside text that reached the
      // agent since (a newer version) keeps it.
      if (outsideWorkOf(thread, command.participantId)?.version !== command.version) {
        return [];
      }
      return {
        ...withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        }),
        type: "thread.outside-work-cleared",
        payload: {
          threadId: command.threadId,
          participantId: command.participantId,
          clearedAt: command.createdAt,
        },
      };
    }

    case "thread.checkpoint.revert":
    case "thread.checkpoint.revert-files": {
      const thread = yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      if (thread.peerMessages?.pending.length) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "Answer the pending peer message before reverting this thread.",
        });
      }
      // Rewinding one agent's conversation cannot take back what the other
      // agents in a room have already read, so rooms have no revert.
      if (isRoomThread(thread)) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "Revert is off in rooms: the other agents have already seen this work.",
        });
      }
      // An invited agent's review, or its answer on the way back, would land
      // after the revert and talk about work that is gone.
      if (
        thread.agentRequests.open.length > 0 ||
        (thread.queuedFollowUps ?? []).some((queued) => queued.fromAgent !== undefined)
      ) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "Finish or decline the agent's request first.",
        });
      }
      // Child threads: answers on their way, or a child working on its
      // parent's request, are about work a revert would take back.
      const familyRefusal = childRevertRefusal(readModel, thread);
      if (familyRefusal !== null) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: familyRefusal,
        });
      }
      // A workflow's agents keep editing files after their turn ends; they
      // would write into the checkout the revert is restoring.
      if ((thread.workflowRuns ?? []).some((run) => run.status === "running")) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "A workflow is still running. Stop it first.",
        });
      }
      const base = () =>
        withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        });
      const cancelEvents = verificationCancelEvents(thread, base, command.createdAt);
      const revertEvent: PlannedOrchestrationEvent = {
        ...base(),
        type: "thread.checkpoint-revert-requested",
        payload: {
          threadId: command.threadId,
          turnCount: command.turnCount,
          workspaceRestoreConfirmed: command.workspaceRestoreConfirmed === true,
          files: command.files,
          expectedTurnId: command.expectedTurnId,
          expectedCheckpoint: command.expectedCheckpoint,
          createdAt: command.createdAt,
        },
      };
      return cancelEvents.length > 0 ? [...cancelEvents, revertEvent] : revertEvent;
    }

    case "thread.session.stop": {
      const thread = yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      // A linked computer's stop stops only a thread still its own (Part 3f, (g)).
      if (!stillLinksThread(thread, command.byLink)) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: NOT_THE_LINKS_THREAD,
        });
      }
      // A stop meant for one turn never ends the next.
      if (
        (command.expectedTurnId !== undefined &&
          (turnBeingStopped(thread) ?? null) !== command.expectedTurnId) ||
        (command.expectedStartMessageId !== undefined &&
          (newestTurnStart(thread)?.id ?? null) !== command.expectedStartMessageId)
      ) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: STOP_TURN_MOVED_ON,
        });
      }
      const base = () =>
        withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        });
      // In a room, stopping the session ends the agents' chain the same way
      // Stop does, so a turn still being prepared for an agent is dropped.
      // The user's own session stop holds a family like their Stop does; one
      // the server makes (with its family, as cleanup) leaves no new hold.
      const inFamily =
        thread.childRequests.open.length > 0 ||
        attachedChildrenOf(readModel, thread.id).length > 0 ||
        isAttachedChild(thread);
      const handoff = preparingHandoff(thread);
      const stoppingSwitch = !inFamily && (handoff !== undefined || preparingAccountSwitch(thread));
      const chainStop = [
        ...decideAgentChainStop(thread, base, command.createdAt, {
          holdsFamily:
            inFamily ||
            stoppingSwitch ||
            (command.cause !== undefined &&
              (thread.stopsWithParent === true || thread.session?.status === "starting")),
          keepHold: command.cause !== undefined || stoppingSwitch,
        }),
        ...(handoff ? undoHandoff(thread, handoff, base, command.createdAt) : []),
        ...childStopEvents(readModel, thread, command, command.createdAt),
        ...expirePeerMessages(
          thread,
          childEventBase(command, command.createdAt),
          command.createdAt,
        ),
        ...holdCommandOutputOnStop(thread, base, command.createdAt),
        ...verificationCancelEvents(thread, base, command.createdAt),
        ...(command.cause !== "cleanup"
          ? [
              ...cancelScheduledChecksOnStop(thread, base, command.createdAt),
              ...endCheckBacksOnStop(thread, base, command.createdAt),
            ]
          : []),
        // Stop is the user's say: a goal paused for a wait stays as Stop
        // leaves it, never resumed when the waits Stop ends are over.
        ...goalTakenByUser(thread, command),
      ];
      const stopsTurnId = turnToKeepStopped(thread);
      const stopEvent: PlannedOrchestrationEvent = {
        ...base(),
        type: "thread.session-stop-requested",
        payload: {
          threadId: command.threadId,
          ...(stopsTurnId !== undefined ? { stopsTurnId } : {}),
          createdAt: command.createdAt,
        },
      };
      const waitEnd = yield* decideWaitEndOnStop(
        readModel,
        thread,
        command.commandId,
        command.createdAt,
      );
      return chainStop.length > 0 || waitEnd.length > 0
        ? [stopEvent, ...chainStop, ...waitEnd]
        : stopEvent;
    }

    case "thread.session.set": {
      const thread = yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      if (
        command.requireCurrentSession === true &&
        !runtimeSessionUpdateMatchesSlot(thread.session, command.session)
      ) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "Thread session has already moved to another provider or participant.",
        });
      }
      const peerEvents = peerTurnDeliveryEvents(
        readModel,
        thread,
        command,
        childEventBase(command, command.createdAt),
      );
      const namedTurnAccepted =
        command.turnStartedBy !== undefined &&
        "messageId" in command.turnStartedBy &&
        command.turnStartedBy.turnId !== undefined;
      // Mark the source proposed plan implemented atomically when the provider
      // accepts a named turn for it. Preserve first implementation and skip
      // missing, already-implemented, or dismissed plans without rejecting the
      // session binding.
      const sourcePlanImplementedEvents: ReadonlyArray<PlannedOrchestrationEvent> = (() => {
        if (!namedTurnAccepted || command.sourceProposedPlan === undefined) {
          return [];
        }
        const sourceThread = readModel.threads.find(
          (entry) => entry.id === command.sourceProposedPlan?.threadId,
        );
        const sourcePlan = sourceThread?.proposedPlans.find(
          (entry) => entry.id === command.sourceProposedPlan?.planId,
        );
        if (
          !sourceThread ||
          !sourcePlan ||
          sourcePlan.implementedAt !== null ||
          (sourcePlan.dismissedAt ?? null) !== null
        ) {
          return [];
        }
        return [
          {
            ...childEventBase(command, command.createdAt)(sourceThread.id),
            type: "thread.proposed-plan-upserted",
            payload: {
              threadId: sourceThread.id,
              proposedPlan: {
                ...sourcePlan,
                implementedAt: command.createdAt,
                implementationThreadId: command.threadId,
                updatedAt: command.createdAt,
              },
            },
          },
        ];
      })();
      const turnAlreadyMovedOn =
        command.turnStartedBy !== undefined &&
        "messageId" in command.turnStartedBy &&
        command.turnStartedBy.turnId !== undefined &&
        thread.session !== null &&
        (thread.session.status === "stopped" ||
          thread.session.status === "error" ||
          thread.session.status === "interrupted" ||
          (thread.session.status === "ready" &&
            thread.session.activeTurnId === null &&
            thread.latestTurn?.turnId === command.turnStartedBy.turnId) ||
          (thread.session.activeTurnId !== null &&
            thread.session.activeTurnId !== command.turnStartedBy.turnId) ||
          (thread.latestTurn?.turnId === command.turnStartedBy.turnId &&
            thread.latestTurn.state !== "running"));
      const keepSession = command.keepCurrentSession === true || turnAlreadyMovedOn;
      const acceptedEvents = [
        ...peerEvents,
        ...sourcePlanImplementedEvents,
        ...settleRoomSwitch(thread, command, keepSession),
      ];
      if (keepSession) {
        if (thread.session === null) {
          return acceptedEvents;
        }
        const binding = {
          ...withEventBase({
            aggregateKind: "thread",
            aggregateId: command.threadId,
            occurredAt: command.createdAt,
            commandId: command.commandId,
            metadata: {},
          }),
          type: "thread.session-set",
          payload: {
            threadId: command.threadId,
            ...(command.turnStartedBy !== undefined
              ? { turnStartedBy: command.turnStartedBy }
              : {}),
            ...(command.refusedMove !== undefined ? { refusedMove: command.refusedMove } : {}),
            session: thread.session,
          },
        } as const;
        return withLeadingEvents(acceptedEvents, binding);
      }
      const project = yield* requireProject({
        readModel,
        command,
        projectId: thread.projectId,
      });
      // Child threads: a turn starts in the runtime. One the provider started
      // with no message owes the parent a report (rule 2), and a request
      // waiting on background work settles with its answer so far (rule 4).
      // What earlier turns still owe is swept by ingestion, which sees every
      // turn's end before the next turn's start.
      const startedTurnId =
        command.session.status === "running" &&
        command.session.activeTurnId !== null &&
        command.session.activeTurnId !== (thread.session?.activeTurnId ?? null)
          ? command.session.activeTurnId
          : null;
      const providerTurnStamps =
        startedTurnId !== null &&
        command.turnStartedBy !== undefined &&
        "provider" in command.turnStartedBy
          ? owedReportStamps(readModel, thread)
          : null;
      const owedReport =
        startedTurnId !== null && providerTurnStamps !== null
          ? { turnId: startedTurnId, ...providerTurnStamps, createdAt: command.createdAt }
          : undefined;
      // The turn claims the message that started it ("Restart and turn
      // binding", rule B): its owed report is keyed by the turn from here on,
      // and a parent's request it answers records the turn, so every later
      // reader knows the turn by its id, never by its message. Only the writer
      // that sent the message names it, and every other start was recorded as
      // the provider's: the name corrects that, whether or not the turn is
      // still running (it names the turn by its id).
      const named =
        command.turnStartedBy !== undefined && "messageId" in command.turnStartedBy
          ? command.turnStartedBy
          : null;
      const namedTurnId =
        named === null
          ? null
          : (named.turnId ??
            (command.session.status === "running" ? command.session.activeTurnId : null));
      const startedMessageId = named !== null && namedTurnId !== null ? named.messageId : null;
      const owedReportBinds =
        startedMessageId !== null &&
        namedTurnId !== null &&
        (thread.childRequests.owedReports ?? []).some(
          (entry) => "messageId" in entry && entry.messageId === startedMessageId,
        )
          ? { messageId: startedMessageId, turnId: namedTurnId }
          : null;
      // Named for a message that owes nothing (a person's, a request's, a
      // continue of either): a report recorded for the turn as the
      // provider's goes. Judged as the turn's start was (rule 2).
      const namedMessage =
        startedMessageId === null
          ? undefined
          : thread.messages.find((message) => message.id === startedMessageId);
      const namedOwesNothing =
        namedMessage !== undefined &&
        turnStartOwesReport(readModel, thread, namedMessage, {
          origin:
            triggerHere(namedMessage) === undefined
              ? undefined
              : continuedTurnMessage(thread, namedMessage.participantId ?? null, namedMessage.id),
          answersRequest: (
            (thread.parentThreadId === null
              ? undefined
              : readModel.threads.find((entry) => entry.id === thread.parentThreadId)
            )?.childRequests.open ?? []
          ).some(
            (request) =>
              request.childThreadId === thread.id &&
              request.status === "running" &&
              request.childMessageId === namedMessage.id,
          ),
        }) === undefined;
      const providerEntryCorrected: ReadonlyArray<PlannedOrchestrationEvent> =
        namedTurnId !== null &&
        owedReportBinds === null &&
        namedOwesNothing &&
        (thread.childRequests.owedReports ?? []).some((entry) =>
          isOwedReport(entry, { turnId: namedTurnId }),
        )
          ? [
              {
                ...childEventBase(command, command.createdAt)(thread.id),
                type: "thread.child-report-dropped",
                payload: {
                  threadId: thread.id,
                  owed: { turnId: namedTurnId },
                  turnId: namedTurnId,
                  createdAt: command.createdAt,
                },
              },
            ]
          : [];
      const parentForTurn =
        startedMessageId !== null && thread.parentThreadId !== null
          ? readModel.threads.find((entry) => entry.id === thread.parentThreadId)
          : undefined;
      const answeredRequests: ReadonlyArray<PlannedOrchestrationEvent> =
        parentForTurn === undefined || namedTurnId === null
          ? []
          : parentForTurn.childRequests.open
              .filter(
                (request) =>
                  request.childThreadId === thread.id &&
                  request.remote === undefined &&
                  request.status === "running" &&
                  request.childMessageId === startedMessageId &&
                  request.answeringTurnId !== namedTurnId,
              )
              .map((request) => ({
                ...childEventBase(command, command.createdAt)(parentForTurn.id),
                type: "thread.child-request-updated" as const,
                payload: {
                  threadId: parentForTurn.id,
                  requestId: request.requestId,
                  status: "running" as const,
                  answeringTurnId: namedTurnId,
                  updatedAt: command.createdAt,
                },
              }));
      const turnStartEvents: ReadonlyArray<PlannedOrchestrationEvent> = [
        ...(startedTurnId === null
          ? []
          : settleWaitingAnswer(
              readModel,
              thread,
              childEventBase(command, command.createdAt),
              command.createdAt,
            )),
        // A provider can start a turn without a user message. In that case
        // thread.turn.start never ran to retire the previous turn's request.
        ...(startedTurnId !== null && thread.latestTurn?.turnId !== startedTurnId
          ? expireThreadActionReview(
              thread,
              childEventBase(command, command.createdAt),
              command.createdAt,
            )
          : []),
        ...providerEntryCorrected,
        ...answeredRequests,
        ...acceptedEvents,
      ];
      const nextSession = withOtherAgentsTasks(
        command.keepBackgroundTasks === true
          ? { ...command.session, ...carriedBackgroundTasks(thread.session) }
          : command.session,
        otherAgentsTasksFor(
          thread.session,
          command.session.participantId === undefined
            ? sessionSlotParticipantId(thread.session)
            : command.session.participantId,
        ),
      );
      const switchable =
        command.usageLimit !== undefined &&
        (yield* nextUsageAccount(thread, { ...command.session, ...NO_BACKGROUND_TASKS })) !== null;
      const switchWhen = hasBackgroundWork(nextSession, "any") ? "afterWork" : "now";
      const refusedMove =
        command.refusedMove ?? turnBeforeBackup(thread, command.session.providerInstanceId);
      const sessionSetEvent = {
        ...withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
          metadata: {},
        }),
        type: "thread.session-set",
        payload: {
          threadId: command.threadId,
          ...(owedReport !== undefined ? { owedReport } : {}),
          ...(command.turnStartedBy !== undefined ? { turnStartedBy: command.turnStartedBy } : {}),
          ...(refusedMove !== undefined ? { refusedMove } : {}),
          ...(owedReportBinds !== null ? { owedReportBinds } : {}),
          session: withArmedContinueAtReset(
            readModel,
            thread,
            withLastErrorState(
              nextSession,
              thread.session,
              command.createdAt,
              command.usageLimit !== undefined
                ? usageLimitAsOf(command.usageLimit, command.createdAt)
                : undefined,
              thread.session?.activeTurnId === null
                ? messageStillStarting(thread, sessionSlotParticipantId(thread.session))?.id
                : undefined,
            ),
            thread.session,
            command.continueAfterUsageLimits === true,
            switchable ? switchWhen : null,
            command.createdAt,
          ),
        },
      } as const;

      // A session stopping with a queued checkout switch applies the switch:
      // the effectiveCwd the dead session left behind must not keep pointing
      // panels at the checkout the user already moved away from. A session
      // stopping in its own configured checkout keeps its effectiveCwd, so a
      // cwd-follow into a subfolder still reads correctly after a stop.
      const configuredCheckout = thread.worktreePath ?? project.workspaceRoot;
      const sessionCheckout = command.session.checkoutCwd ?? null;
      const checkoutDiffers =
        configuredCheckout === null || sessionCheckout === null
          ? configuredCheckout !== sessionCheckout
          : !areFilesystemPathsEqual(configuredCheckout, sessionCheckout);
      const selectionSettled =
        thread.effectiveCwdSource === "selection" &&
        command.session.status !== "starting" &&
        command.session.status !== "running" &&
        command.session.activeTurnId === null &&
        (nextSession.pendingBackgroundTaskCount ?? 0) === 0 &&
        (command.session.status === "stopped" || !checkoutDiffers);
      const stoppedCheckoutMove =
        command.session.status === "stopped" && checkoutDiffers && thread.effectiveCwd !== null;
      // The update ended a wait to continue without its continue (a new
      // failure, the session moving on): the request it held settles now.
      const waitEnded =
        waitsForUsage(thread.session) && !waitsForUsage(sessionSetEvent.payload.session)
          ? yield* decideHeldRequestsEnd({
              readModel,
              child: thread,
              outcome: "failed",
              why: command.session.lastError ?? "it moved on before the reset.",
              createdAt: command.createdAt,
            })
          : [];
      const expired = expirePeerMessagesOnSessionChange(
        thread,
        sessionSetEvent.payload.session,
        childEventBase(command, command.createdAt),
        command.createdAt,
      );
      if (!selectionSettled && !stoppedCheckoutMove) {
        return waitEnded.length === 0 && turnStartEvents.length === 0 && expired.length === 0
          ? sessionSetEvent
          : [...turnStartEvents, sessionSetEvent, ...waitEnded, ...expired];
      }
      return [
        ...turnStartEvents,
        sessionSetEvent,
        ...waitEnded,
        ...expired,
        {
          ...withEventBase({
            aggregateKind: "thread",
            aggregateId: command.threadId,
            occurredAt: command.createdAt,
            commandId: command.commandId,
            metadata: {},
          }),
          causationEventId: sessionSetEvent.eventId,
          type: "thread.effective-cwd-set",
          payload: {
            threadId: command.threadId,
            effectiveCwd: null,
            updatedAt: command.createdAt,
          },
        },
      ];
    }

    // Closing is not work on the thread, so nothing else about the session
    // changes. A failure newer than the one the user saw stays showing.
    case "thread.error.dismiss": {
      const thread = yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      const session = thread.session;
      if (
        session === null ||
        session.lastError !== command.lastError ||
        (session.lastErrorAt ?? null) !== command.lastErrorAt ||
        session.lastErrorDismissedAt != null
      ) {
        return [];
      }
      return {
        ...withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        }),
        type: "thread.error-dismissed",
        payload: {
          threadId: command.threadId,
          lastError: command.lastError,
          lastErrorAt: command.lastErrorAt,
          dismissedAt: command.createdAt,
        },
      };
    }

    case "thread.continue-at-reset.set": {
      const thread = yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      const session = thread.session;
      if (session === null || (session.lastErrorAt ?? null) !== command.lastErrorAt) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "That usage limit is no longer the thread's latest error.",
        });
      }
      let continueAtReset: OrchestrationContinueAtReset | null = null;
      if (command.enabled) {
        const resetsAt = session.lastErrorUsageLimit?.resetsAt ?? null;
        if (resetsAt === null) {
          return yield* new OrchestrationCommandInvariantError({
            commandType: command.type,
            detail: "This usage limit didn't say when it resets.",
          });
        }
        if (session.status === "starting" || session.status === "running") {
          return yield* new OrchestrationCommandInvariantError({
            commandType: command.type,
            detail: "The thread is already working again.",
          });
        }
        // Turned on after the reset passed: continue at the next check.
        continueAtReset =
          session.continueAtReset ?? continueAtResetFor(resetsAt, command.createdAt);
      } else if (session.status === "running") {
        // The switch or retry already reached the provider: do not falsely acknowledge cancel.
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "The thread is already working again. Stop it to interrupt.",
        });
      }
      const base = () =>
        withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        });
      const setEvent: PlannedOrchestrationEvent = {
        ...base(),
        type: "thread.continue-at-reset-set",
        payload: {
          threadId: command.threadId,
          lastErrorAt: command.lastErrorAt,
          continueAtReset,
          updatedAt: command.createdAt,
        },
      };
      // If the sweeper just won the race and started preparing a switch before
      // Cancel arrived, cancel the preparation atomically so it cannot send.
      const cancellingPreparedSwitch = !command.enabled && preparingAccountSwitch(thread);
      const cancelPreparedEvents: PlannedOrchestrationEvent[] = [];
      if (cancellingPreparedSwitch) {
        const startMsg = turnStartingMessage(thread, session);
        const stamp = startMsg?.agentModels?.primary;
        const restoredSelection = automaticSwitchSource(stamp);
        cancelPreparedEvents.push(
          ...decideAgentChainStop(thread, base, command.createdAt, {
            holdsFamily: true,
            keepHold: true,
          }),
        );
        if (startMsg && startMsg.notSent !== true) {
          cancelPreparedEvents.push({
            ...base(),
            type: "thread.continue-at-reset-skipped",
            payload: {
              threadId: command.threadId,
              messageId: startMsg.id,
              skippedAt: command.createdAt,
            },
          });
        }
        if (restoredSelection) {
          const backup = stamp?.automaticSwitchFromModel ? stamp.modelSelection : undefined;
          cancelPreparedEvents.push(
            ...returnToPick(thread, restoredSelection, backup, base, command.createdAt),
          );
        }
        cancelPreparedEvents.push(
          ...endPreparedStart(command.threadId, session, base, command.createdAt),
        );
      }
      // Turned off while it waited (or while preparing): the request it held won't be answered.
      const ended =
        continueAtReset === null && (waitsForUsage(session) || cancellingPreparedSwitch)
          ? yield* decideHeldRequestsEnd({
              readModel,
              child: thread,
              outcome: "failed",
              why: "Continue at reset was turned off for it.",
              createdAt: command.createdAt,
            })
          : [];
      const allEvents = [setEvent, ...cancelPreparedEvents, ...ended];
      return allEvents.length === 1 ? setEvent : allEvents;
    }

    case "thread.continue-at-reset.postpone": {
      const thread = yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      const waiting = continueAtResetWaiting(thread, command.lastErrorAt);
      if (waiting === null || waiting.accountSwitch) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "The thread is no longer waiting to continue.",
        });
      }
      return {
        ...withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        }),
        type: "thread.continue-at-reset-set",
        payload: {
          threadId: command.threadId,
          lastErrorAt: command.lastErrorAt,
          continueAtReset: { resetsAt: command.resetsAt ?? waiting.resetsAt, at: command.at },
          updatedAt: command.createdAt,
        },
      };
    }

    case "thread.continue-at-reset.skip": {
      const thread = yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      const message = thread.messages.find((entry) => entry.id === command.messageId);
      if (message === undefined || !isAutomaticContinue(message) || message.notSent === true) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "Only a waiting continue message is left unsent.",
        });
      }
      const skipped: PlannedOrchestrationEvent = {
        ...withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        }),
        type: "thread.continue-at-reset-skipped",
        payload: {
          threadId: command.threadId,
          messageId: command.messageId,
          skippedAt: command.createdAt,
        },
      };
      if (command.restoreReset) {
        const session = thread.session;
        const stamp = message.agentModels?.primary;
        const restoredSelection = automaticSwitchSource(stamp);
        const rearmSwitch = command.restoreReset.rearmSwitch;
        const resetsAt =
          stamp?.resetAfterSwitch ??
          (rearmSwitch ? (session?.lastErrorUsageLimit?.resetsAt ?? undefined) : undefined);
        const resetPassed =
          resetsAt !== undefined && Date.parse(resetsAt) <= Date.parse(command.createdAt);
        // Only the reactor can report a failure known to precede dispatch.
        // Do not revive a cancelled wait or retry an ambiguous send. A handoff
        // to a backup may have closed the old conversation, so waiting to
        // reopen it could never succeed: that failure shows with its Retry.
        // The backup does not depend on that reset either, so a restart after
        // it still tries the backup again.
        const toBackup = stamp?.automaticSwitchFromModel !== undefined;
        const lapsed = resetPassed && !toBackup;
        if (
          message.trigger !== "accountSwitch" ||
          !stamp ||
          !restoredSelection ||
          (!rearmSwitch && toBackup) ||
          !resetsAt ||
          (!rearmSwitch && resetPassed) ||
          (rearmSwitch === "only" && lapsed) ||
          !session ||
          !preparingAccountSwitch(thread) ||
          turnStartingMessage(thread, session)?.id !== command.messageId ||
          session.stopRequestedTurnId != null ||
          thread.agentRequests.chainEpoch !== command.restoreReset.chainEpoch ||
          thread.archivedAt !== null ||
          thread.deletedAt !== null ||
          thread.pendingMove != null ||
          (thread.queuedFollowUps ?? []).length > 0 ||
          sentAgentModel(thread, null).instanceId !== stamp.modelSelection.instanceId
        ) {
          return yield* new OrchestrationCommandInvariantError({
            commandType: command.type,
            detail: "This account switch cannot return to a reset wait.",
          });
        }
        // The failed start recorded its intended target. Restore the model
        // that actually ran, leaving any live provider binding intact. A
        // child's request stays on this message until the next continue.
        const base = () =>
          withEventBase({
            aggregateKind: "thread",
            aggregateId: thread.id,
            occurredAt: command.createdAt,
            commandId: command.commandId,
          });
        const shouldRearmSwitch = rearmSwitch !== undefined && !lapsed;
        const restoredLimit: OrchestrationSessionUsageLimit = {
          window: session.lastErrorUsageLimit?.window ?? "other",
          resetsAt,
          retryInstanceId: restoredSelection.instanceId,
          ...(shouldRearmSwitch ? { pendingSwitch: rearmSwitch } : {}),
        };
        return [
          skipped,
          {
            ...base(),
            type: "thread.sent-model-recorded",
            payload: {
              threadId: thread.id,
              agentKey: "primary",
              modelSelection: restoredSelection,
              createdAt: command.createdAt,
            },
          },
          {
            ...base(),
            type: "thread.meta-updated",
            payload: {
              threadId: thread.id,
              modelSelection: restoredSelection,
              updatedAt: command.createdAt,
            },
          },
          {
            ...base(),
            type: "thread.session-set",
            payload: {
              threadId: thread.id,
              session: {
                ...withLastErrorState(
                  {
                    ...session,
                    status: "ready",
                    lastError: command.restoreReset.detail,
                    lastErrorAt: command.createdAt,
                    updatedAt: command.createdAt,
                  },
                  session,
                  command.createdAt,
                  restoredLimit,
                ),
                lastErrorUsageLimit: restoredLimit,
                continueAtReset: shouldRearmSwitch
                  ? null
                  : continueAtResetFor(resetsAt, command.createdAt),
              },
            },
          },
        ];
      }
      // The move to a backup that wrote this message ends with it, unless a newer message made its own.
      const handoff = preparingHandoff(thread);
      const unsent =
        handoff?.message.id === command.messageId
          ? undoHandoff(
              thread,
              handoff,
              () =>
                withEventBase({
                  aggregateKind: "thread",
                  aggregateId: thread.id,
                  occurredAt: command.createdAt,
                  commandId: command.commandId,
                }),
              command.createdAt,
            )
          : [skipped];
      // A request bound to that continue will never get its answer from it:
      // the user took over before it could continue.
      const parent =
        isAttachedChild(thread) && thread.parentThreadId !== null
          ? readModel.threads.find((entry) => entry.id === thread.parentThreadId)
          : undefined;
      const bound = (parent?.childRequests.open ?? []).filter(
        (request) =>
          request.childThreadId === thread.id &&
          request.remote === undefined &&
          request.status === "running" &&
          request.childMessageId === command.messageId,
      );
      // A restart's own message is settled by the reactor, which says why.
      if (parent === undefined || bound.length === 0 || message.trigger === "serverRestart") {
        return unsent;
      }
      const ended = yield* decideCommandSequence({
        readModel,
        commands: bound.map((request): OrchestrationCommand => ({
          ...heldRequestEnded(
            thread,
            request,
            "failed",
            "the user took over before it could continue.",
          ),
          threadId: parent.id,
          createdAt: command.createdAt,
        })),
      });
      return [...unsent, ...ended];
    }

    // One decision checks the wait and starts the turn, so a message the user
    // sent, a Retry, or the switch turned off meanwhile always wins.
    case "thread.continue-at-reset.fire": {
      const thread = yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      const waiting = continueAtResetWaiting(thread, command.lastErrorAt);
      const session = thread.session;
      if (
        waiting === null ||
        session === null ||
        (command.resetEarly !== true && Date.parse(waiting.at) > Date.parse(command.createdAt))
      ) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "The thread is no longer waiting to continue.",
        });
      }
      const participantId = sessionSlotParticipantId(session);
      const cleared: PlannedOrchestrationEvent = {
        ...withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        }),
        type: "thread.continue-at-reset-set",
        payload: {
          threadId: command.threadId,
          lastErrorAt: command.lastErrorAt,
          continueAtReset: null,
          updatedAt: command.createdAt,
        },
      };
      // Nothing to continue: the wait just ends.
      if (
        thread.archivedAt !== null ||
        (participantId !== null &&
          !activeParticipants(thread).some((entry) => entry.id === participantId))
      ) {
        return cleared;
      }
      // A queued switch is a one-shot decision. Revalidate usage, the failed
      // account and the user's opt-in now. A reset retry is separate consent.
      // A short-window reset never overrides a weekly cap. If we cannot
      // safely send, keep the user's wait until a later usage check.
      const resetRoute =
        !waiting.accountSwitch && participantId === null
          ? yield* routeUsageSelection(thread, sentAgentModel(thread, null), command.type).pipe(
              Effect.catch(() => Effect.succeed("refused" as const)),
            )
          : undefined;
      const waitForReset = (notBefore?: string): PlannedOrchestrationEvent => ({
        ...cleared,
        payload: {
          ...cleared.payload,
          continueAtReset: continueAtResetFor(waiting.resetsAt, notBefore),
        },
      });
      if (resetRoute === "refused") {
        return waitForReset(new Date(Date.parse(command.createdAt) + 5 * 60_000).toISOString());
      }
      const replacement = waiting.accountSwitch
        ? yield* nextUsageAccount(thread, session)
        : resetRoute?.modelSelection;
      if (waiting.accountSwitch && !replacement) {
        if (waiting.accountSwitch === "orReset") return waitForReset();
        const ended = yield* decideHeldRequestsEnd({
          readModel,
          child: thread,
          outcome: "failed",
          why: "no compatible account still has enough usage.",
          createdAt: command.createdAt,
        });
        return [cleared, ...ended];
      }
      // A Codex goal the limit paused picks up by itself once it is active; in
      // a room it belongs to the agent holding the slot. Otherwise the continue
      // keeps the access ceiling of the turn it continues: if the thread was
      // widened above it while waiting, the wait ends and any held request
      // settles failed (docs/design/agent-autonomy-no-limits.md, "Access").
      const continuedAccess = continuedMessageAccess(
        readModel,
        thread,
        participantId,
        command.messageId,
      );
      if (thread.goal?.status !== "usageLimited") {
        const continueCeilingRefusal = requestCeilingRefusal(
          continuedAccess.requestCeiling,
          thread,
        );
        if (continueCeilingRefusal !== null) {
          const ended = yield* decideHeldRequestsEnd({
            readModel,
            child: thread,
            outcome: "failed",
            why: continueCeilingRefusal,
            createdAt: command.createdAt,
          });
          return [cleared, ...ended];
        }
      }
      const continueCommand: OrchestrationCommand =
        thread.goal?.status === "usageLimited"
          ? {
              type: "thread.goal.set",
              commandId: command.commandId,
              threadId: command.threadId,
              status: "active",
              createdAt: command.createdAt,
            }
          : {
              type: "thread.turn.start",
              commandId: command.commandId,
              threadId: command.threadId,
              message: {
                messageId: command.messageId,
                role: "user",
                text: CONTINUE_AT_RESET_MESSAGE,
                attachments: [],
              },
              ...(participantId !== null ? { participantId } : {}),
              runtimeMode: thread.runtimeMode,
              interactionMode: thread.interactionMode,
              ...(replacement ? { modelSelection: replacement } : {}),
              trigger: "usageLimitReset",
              ...(continuedAccess.requestCeiling !== undefined
                ? { requestCeiling: continuedAccess.requestCeiling }
                : {}),
              ...(continuedAccess.passBlocked === true ? { passBlocked: true as const } : {}),
              createdAt: command.createdAt,
            };
      const decided = yield* decideCommandSequence({
        commands: [continueCommand],
        readModel,
      }).pipe(Effect.result);
      if (decided._tag === "Failure") {
        // A rejected receipt would strand this one-shot switch forever.
        // Commit its fallback or finish the request in the same decision.
        if (!waiting.accountSwitch) return yield* decided.failure;
        if (waiting.accountSwitch === "orReset") return waitForReset();
        const ended = yield* decideHeldRequestsEnd({
          readModel,
          child: thread,
          outcome: "failed",
          why: decided.failure.detail,
          createdAt: command.createdAt,
        });
        return [cleared, ...ended];
      }
      const continued = decided.success;
      // A Codex goal picks up by itself and sends no message to answer with:
      // the request the wait held won't get an answer from it.
      if (continueCommand.type !== "thread.turn.start") {
        const ended = yield* decideHeldRequestsEnd({
          readModel,
          child: thread,
          outcome: "failed",
          why: "it went back to its goal, which answers no request.",
          createdAt: command.createdAt,
        });
        return [cleared, ...continued, ...ended];
      }
      // The request this wait held is now answered by the continue's turn.
      const held = heldRequestsOf(readModel, thread);
      const rebound: PlannedOrchestrationEvent[] =
        held === null
          ? []
          : held.held.map((request) => ({
              ...withEventBase({
                aggregateKind: "thread",
                aggregateId: held.parent.id,
                occurredAt: command.createdAt,
                commandId: command.commandId,
              }),
              type: "thread.child-request-updated" as const,
              payload: {
                threadId: held.parent.id,
                requestId: request.requestId,
                status: "running" as const,
                childMessageId: command.messageId,
                updatedAt: command.createdAt,
              },
            }));
      return [cleared, ...continued, ...rebound];
    }

    // One decision reads the thread as the restart left it and either
    // continues the turn or says it stopped, so the two never both happen.
    case "thread.restart.continue": {
      const thread = yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      const cut: RestartedTurn = {
        turnId: command.turnId,
        messageId:
          command.turnMessageAssumed === true && command.turnId !== null
            ? null
            : (command.turnMessageId ?? null),
      };
      const verdict = restartContinueVerdict(thread, {
        turnStarted: command.turnId !== null,
        turnId: command.turnId,
        answersOpenRequest:
          command.participantId === null &&
          thread.goal?.status !== "usageLimited" &&
          requestsRestartCutOff(readModel, thread, cut) !== null,
        scheduledRun: command.scheduledTaskId !== undefined,
        ...(command.chainEpoch !== undefined ? { chainEpoch: command.chainEpoch } : {}),
        participantId: command.participantId,
        waitingOnUser: command.waitingOnUser,
        settingOn: command.continueAfterRestart,
        now: command.createdAt,
        ...(command.turnMessageId !== undefined ? { turnMessageId: command.turnMessageId } : {}),
      });
      if (verdict.kind === "movedOn") {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "The thread moved on since the restart.",
        });
      }
      const interrupted = (detail: string): PlannedOrchestrationEvent => ({
        ...withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        }),
        type: "thread.activity-appended",
        payload: {
          threadId: command.threadId,
          activity: {
            id: command.activityId,
            tone: "error",
            kind: "provider.session.restart-interrupted",
            summary: "Turn interrupted by a server restart",
            payload: { detail },
            turnId: command.turnId,
            createdAt: command.createdAt,
          },
        },
      });
      if (verdict.kind === "note") return interrupted(verdict.detail);
      const restartAccess = continuedMessageAccess(
        readModel,
        thread,
        verdict.participantId,
        command.messageId,
        command.turnMessageId,
      );
      const restartCeilingRefusal = requestCeilingRefusal(restartAccess.requestCeiling, thread);
      if (restartCeilingRefusal !== null) return interrupted(restartCeilingRefusal);
      // Nobody else would send it again.
      const unsentTask =
        command.sendTaskAgain === true
          ? thread.messages.find((message) => message.id === command.turnMessageId)
          : undefined;
      return yield* decideCommandSequence({
        commands: [
          {
            type: "thread.turn.start",
            commandId: command.commandId,
            threadId: command.threadId,
            message: {
              messageId: command.messageId,
              role: "user",
              text:
                unsentTask === undefined
                  ? restartContinueMessage(command.stoppedWork)
                  : triggerHere(unsentTask) === "serverRestart"
                    ? unsentTask.text
                    : restartedTaskMessage(unsentTask.text),
              attachments: [],
            },
            continuesTurn: cut,
            // On the task's own model, which the thread's can differ from.
            ...(command.scheduledTaskId !== undefined
              ? {
                  scheduledTaskId: command.scheduledTaskId,
                  modelSelection: sentAgentModel(thread, verdict.participantId),
                }
              : {}),
            ...(verdict.participantId !== null ? { participantId: verdict.participantId } : {}),
            runtimeMode: thread.runtimeMode,
            interactionMode: thread.interactionMode,
            trigger: "serverRestart",
            ...(restartAccess.requestCeiling !== undefined
              ? { requestCeiling: restartAccess.requestCeiling }
              : {}),
            ...(restartAccess.passBlocked === true ? { passBlocked: true as const } : {}),
            createdAt: command.createdAt,
          },
        ],
        readModel,
      }).pipe(Effect.catch((error) => Effect.succeed(interrupted(error.detail))));
    }

    case "thread.realtime.state.set": {
      yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      return {
        ...withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
          metadata: {},
        }),
        type: "thread.realtime-state-set",
        payload: {
          threadId: command.threadId,
          active: command.active,
          updatedAt: command.createdAt,
        },
      };
    }

    case "thread.effective-cwd.set": {
      yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      return {
        ...withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
          metadata: {},
        }),
        type: "thread.effective-cwd-set",
        payload: {
          threadId: command.threadId,
          effectiveCwd: command.effectiveCwd,
          ...(command.effectiveCwd !== null ? { effectiveCwdSource: "session" as const } : {}),
          updatedAt: command.createdAt,
        },
      };
    }

    case "thread.goal.set": {
      yield* refuseSkippedSetup(command);
      const goalThread = yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      // Resume on a moved thread whose agent hasn't been given the
      // conversation yet: no provider call, the goal waits for the message
      // that gives it.
      // The user's own pause, resume or edit stands: a goal Threadlines paused
      // for a wait, or one whose thread waits now, is theirs for this wait.
      const unmarked = goalTakenByUser(goalThread, command);
      const movedResume = decideMovedGoalResume(
        goalThread,
        command,
        childEventBase(command, command.createdAt),
      );
      if (movedResume !== null) {
        const moved = yield* planChildThreadDecision(command.type, movedResume);
        return [...unmarked, ...(Array.isArray(moved) ? moved : [moved])];
      }
      yield* checkGoalStart(goalThread, command);
      return [
        ...unmarked,
        {
          ...withEventBase({
            aggregateKind: "thread",
            aggregateId: command.threadId,
            occurredAt: command.createdAt,
            commandId: command.commandId,
            metadata: {},
          }),
          type: "thread.goal-set-requested",
          payload: {
            threadId: command.threadId,
            ...(command.objective !== undefined ? { objective: command.objective } : {}),
            ...(command.status !== undefined ? { status: command.status } : {}),
            ...(command.tokenBudget !== undefined ? { tokenBudget: command.tokenBudget } : {}),
            ...(command.participantId !== undefined
              ? { participantId: command.participantId }
              : {}),
            createdAt: command.createdAt,
          },
        },
      ];
    }

    case "thread.goal.clear": {
      const clearedThread = yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      return [
        // Nothing resumes a goal the user cleared, whatever the provider says first.
        ...goalTakenByUser(clearedThread, command),
        {
          ...withEventBase({
            aggregateKind: "thread",
            aggregateId: command.threadId,
            occurredAt: command.createdAt,
            commandId: command.commandId,
            metadata: {},
          }),
          type: "thread.goal-clear-requested",
          payload: {
            threadId: command.threadId,
            ...(command.participantId !== undefined
              ? { participantId: command.participantId }
              : {}),
            createdAt: command.createdAt,
          },
        },
      ];
    }

    // The goal pauses while the thread waits on a card or on threads it
    // started, and resumes when that wait ends.
    case "thread.goal.wait.sync": {
      const thread = yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      const step = goalWaitStep({
        goal: thread.goal,
        waiting: goalWaitOf(thread, command.scheduleAnswerWaiting) !== null,
        turnStarting: turnAboutToStart(thread),
        userActed: command.userActed,
        retryPause: command.retryPause,
        retryResume: command.retryResume,
      });
      if (step === null) {
        return [];
      }
      // Past a wait, a goal goes on only where the user could resume it. Otherwise it stays
      // paused, and is theirs to resume.
      const staysPaused =
        step.send === "active" &&
        (yield* checkGoalStart(thread, { type: command.type, status: step.send }).pipe(
          Effect.as(false),
          Effect.orElseSucceed(() => true),
        ));
      return [
        ...goalWithWaitMark(thread, staysPaused ? null : step.mark, command),
        ...(step.send === null || staysPaused
          ? []
          : [
              {
                ...withEventBase({
                  aggregateKind: "thread",
                  aggregateId: command.threadId,
                  occurredAt: command.createdAt,
                  commandId: command.commandId,
                  metadata: {},
                }),
                type: "thread.goal-set-requested" as const,
                payload: {
                  threadId: command.threadId,
                  status: step.send,
                  ...(thread.goal?.participantId !== undefined
                    ? { participantId: thread.goal.participantId }
                    : {}),
                  origin: "automatic" as const,
                  createdAt: command.createdAt,
                },
              },
            ]),
      ];
    }

    case "thread.check-backs.set": {
      yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      return {
        ...withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
          metadata: {},
        }),
        type: "thread.check-backs-set",
        payload: {
          threadId: command.threadId,
          participantId: command.participantId,
          // Stamped with their agent, whatever the runtime sent.
          checkBacks: command.checkBacks.map((checkBack) => ({
            ...checkBack,
            participantId: command.participantId,
          })),
          updatedAt: command.createdAt,
        },
      };
    }

    case "thread.other-agent-tasks.set": {
      const thread = yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      const session = thread.session;
      const agentId = command.participantId;
      if (session === null || agentId === sessionSlotParticipantId(session)) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "The session slot holder's tasks are recorded with its session.",
        });
      }
      const current = session.otherAgentsLeftRunningTasks ?? [];
      const isTheirs = (task: OrchestrationRoomAgentTask) =>
        agentId === undefined || task.participantId === agentId;
      if (sameAwaitedBackgroundTasks(current.filter(isTheirs), command.tasks)) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "Those tasks are already recorded.",
        });
      }
      return {
        ...withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
          metadata: {},
        }),
        type: "thread.session-set",
        payload: {
          threadId: command.threadId,
          // Not this session's own news, so its time stays.
          session: withOtherAgentsTasks(session, [
            ...current.filter((task) => !isTheirs(task)),
            ...(agentId === undefined
              ? []
              : command.tasks.map((task) => ({ ...task, participantId: agentId }))),
          ]),
        },
      };
    }

    case "thread.check-back.cancel": {
      const thread = yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      // Cancelling stops the agent's runtime, so it is only accepted while
      // that agent has a check-back it could cancel.
      const cancellable = (thread.checkBacks ?? []).some(
        (checkBack) => checkBack.participantId === command.participantId && !checkBack.durable,
      );
      if (!cancellable) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: `Thread '${command.threadId}' has no check-back this agent can cancel.`,
        });
      }
      return {
        ...withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        }),
        type: "thread.check-back-cancel-requested",
        payload: {
          threadId: command.threadId,
          participantId: command.participantId,
          stopBackgroundWork: command.stopBackgroundWork,
          createdAt: command.createdAt,
        },
      };
    }

    case "thread.goal.state.set": {
      const goalThread = yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      // A goal's wait mark lives through the provider's reports while it
      // means something (carriedGoalWaitMark); the provider's own copy of the
      // goal never carries one.
      const { waitPause: _reported, ...reported } = command.goal ?? {};
      const carried = carriedGoalWaitMark(goalThread.goal, command.goal);
      const goal =
        command.goal === null
          ? null
          : carried === undefined
            ? (reported as typeof command.goal)
            : { ...command.goal, waitPause: carried };
      return {
        ...withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
          metadata: {},
        }),
        type: "thread.goal-state-set",
        payload: {
          threadId: command.threadId,
          goal,
          updatedAt: command.createdAt,
        },
      };
    }

    case "thread.message.user.record": {
      yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      return {
        ...withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        }),
        type: "thread.message-sent",
        payload: {
          threadId: command.threadId,
          messageId: command.messageId,
          role: "user",
          text: command.text,
          attachments: [],
          ...(command.sentFrom !== undefined ? { sentFrom: command.sentFrom } : {}),
          turnId: command.turnId ?? null,
          streaming: false,
          createdAt: command.createdAt,
          updatedAt: command.createdAt,
        },
      };
    }

    case "thread.message.assistant.delta": {
      const thread = yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      yield* requireSideTurnOpen(thread, command);
      // Ingestion names the agent whose runtime wrote this; the slot holder
      // is only a fallback, since the slot can change hands mid-flush.
      const authorId =
        command.participantId !== undefined
          ? command.participantId
          : sessionSlotParticipantId(thread.session);
      return {
        ...withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        }),
        type: "thread.message-sent",
        payload: {
          threadId: command.threadId,
          messageId: command.messageId,
          role: "assistant",
          text: command.delta,
          ...(authorId !== null ? { participantId: authorId } : {}),
          ...assistantMessageStamp(thread, command.messageId, authorId, command.sideTurnId),
          // A side answer is never part of a main turn.
          ...(command.sideTurnId !== undefined ? { sideTurnId: command.sideTurnId } : {}),
          turnId: command.sideTurnId !== undefined ? null : (command.turnId ?? null),
          streaming: true,
          createdAt: command.createdAt,
          updatedAt: command.createdAt,
        },
      };
    }

    case "thread.message.assistant.complete": {
      const thread = yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      yield* requireSideTurnOpen(thread, command);
      const authorId =
        command.participantId !== undefined
          ? command.participantId
          : sessionSlotParticipantId(thread.session);
      return {
        ...withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        }),
        type: "thread.message-sent",
        payload: {
          threadId: command.threadId,
          messageId: command.messageId,
          role: "assistant",
          text: "",
          ...(authorId !== null ? { participantId: authorId } : {}),
          ...assistantMessageStamp(thread, command.messageId, authorId, command.sideTurnId),
          ...(command.sideTurnId !== undefined ? { sideTurnId: command.sideTurnId } : {}),
          turnId: command.sideTurnId !== undefined ? null : (command.turnId ?? null),
          streaming: false,
          completesTurn: command.sideTurnId !== undefined ? false : command.completesTurn,
          ...(command.headline !== undefined ? { headline: command.headline } : {}),
          createdAt: command.createdAt,
          updatedAt: command.createdAt,
        },
      };
    }

    case "thread.follow-up.accept": {
      const acceptingThread = yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      const steeredAgentId =
        command.participantId !== undefined
          ? command.participantId
          : sessionSlotParticipantId(acceptingThread.session);
      return {
        ...withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        }),
        type: "thread.follow-up-accepted",
        payload: {
          threadId: command.threadId,
          turnId: command.turnId,
          messageId: command.message.messageId,
          role: "user",
          text: command.message.text,
          attachments: command.message.attachments,
          ...(command.message.skills !== undefined ? { skills: command.message.skills } : {}),
          ...(steeredAgentId !== null ? { participantId: steeredAgentId } : {}),
          ...(command.composer !== undefined ? { composer: command.composer } : {}),
          ...(command.pastedRanges !== undefined ? { pastedRanges: command.pastedRanges } : {}),
          ...(command.sentFrom !== undefined ? { sentFrom: command.sentFrom } : {}),
          ...(command.fromOutside !== undefined ? { fromOutside: command.fromOutside } : {}),
          ...(isNewMessage(acceptingThread, command.message.messageId)
            ? {
                agentModels: messageAgentModels(acceptingThread, [
                  {
                    participantId: steeredAgentId,
                    modelSelection: sentAgentModel(acceptingThread, steeredAgentId),
                  },
                ]),
              }
            : {}),
          createdAt: command.createdAt,
        },
      };
    }

    case "thread.proposed-plan.upsert": {
      const thread = yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      const existingPlan = thread.proposedPlans.find(
        (entry) => entry.id === command.proposedPlan.id,
      );
      // Preserve existing implementation and dismissal markers so a late or
      // stale plan upsert cannot revert an already-accepted or dismissed plan.
      const implementedAt = existingPlan?.implementedAt ?? command.proposedPlan.implementedAt;
      const implementationThreadId =
        existingPlan?.implementedAt !== null && existingPlan?.implementedAt !== undefined
          ? existingPlan.implementationThreadId
          : command.proposedPlan.implementationThreadId;
      const dismissedAt =
        implementedAt !== null
          ? null
          : (existingPlan?.dismissedAt ?? command.proposedPlan.dismissedAt);
      return {
        ...withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        }),
        type: "thread.proposed-plan-upserted",
        payload: {
          threadId: command.threadId,
          proposedPlan: {
            ...command.proposedPlan,
            implementedAt,
            implementationThreadId,
            dismissedAt,
          },
        },
      };
    }

    case "thread.page.publish": {
      const thread = yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      // A page belongs to the turn that published it. A publish that lands
      // after that turn was taken back has no turn left to show in.
      if (!threadHasTurn(thread, command.page.turnId)) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: `The turn that published page '${command.page.pageId}' is no longer part of this thread.`,
        });
      }
      // Versions count up per page; a slow publish that lands after a newer
      // one is refused rather than shown in its place.
      if (isStaleAgentPagePublication(thread.pages ?? [], command.page)) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: `A newer version of page '${command.page.pageId}' is already shown.`,
        });
      }
      return {
        ...withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        }),
        type: "thread.page-published",
        payload: {
          threadId: command.threadId,
          page: command.page,
          createdAt: command.createdAt,
        },
      };
    }

    case "thread.peer-message.deliver-notes": {
      const thread = yield* requireThread({ readModel, command, threadId: command.threadId });
      const state = thread.peerMessages;
      const feedback = command.feedback;
      const hasFeedback =
        feedback &&
        state?.feedback?.some(
          (note) =>
            note.sessionKey === feedback.sessionKey && feedback.requestIds.includes(note.requestId),
        );
      if (command.through <= (state?.deliveredCount ?? 0) && !hasFeedback) return [];
      if (command.through > (state?.inbox.length ?? 0)) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "The quiet message cursor is past the end of the inbox.",
        });
      }
      return {
        ...childEventBase(command, command.createdAt)(thread.id),
        type: "thread.peer-message-notes-delivered",
        payload: {
          threadId: thread.id,
          through: command.through,
          ...(hasFeedback ? { feedback } : {}),
        },
      };
    }

    case "thread.peer-message.request":
    case "thread.peer-message.respond":
      return yield* planChildThreadDecision(
        command.type,
        decidePeerMessageCommand(readModel, command, childEventBase(command, command.createdAt)),
      );

    // Agents' settings changes (settingsChangeDecisions.ts).
    case "thread.settings-change.request":
    case "thread.settings-change.claim":
    case "thread.settings-change.settle":
    case "thread.settings-change.report-device":
    case "thread.settings-change.deliver-notes": {
      const thread = yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      const baseFor = childEventBase(command, command.createdAt);
      return yield* planSettingsChangeDecision(
        command.type,
        command.type === "thread.settings-change.request"
          ? decideSettingsChangeRequest(thread, command, baseFor)
          : command.type === "thread.settings-change.claim"
            ? decideSettingsChangeClaim(thread, command, baseFor)
            : command.type === "thread.settings-change.settle"
              ? decideSettingsChangeSettle(thread, command, baseFor)
              : command.type === "thread.settings-change.report-device"
                ? decideSettingsChangeDeviceReport(thread, command, baseFor)
                : decideSettingsChangeNotesDelivered(thread, command, baseFor),
      );
    }

    // Agents' requests for keys (secretRequestDecisions.ts).
    case "thread.secret-request.request":
    case "thread.secret-request.claim":
    case "thread.secret-request.remove":
    case "thread.secret-request.deliver-notes": {
      const thread = yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      const baseFor = childEventBase(command, command.createdAt);
      return yield* planSecretRequestDecision(
        command.type,
        command.type === "thread.secret-request.request"
          ? decideSecretRequest(thread, command, baseFor)
          : command.type === "thread.secret-request.claim"
            ? decideSecretRequestClaim(thread, command, baseFor)
            : command.type === "thread.secret-request.remove"
              ? decideSecretRequestRemove(thread, command, baseFor)
              : decideSecretRequestNotesDelivered(thread, command, baseFor),
      );
    }

    // Settled, and the asking agent told in the same decision: steered into
    // its turn, or queued for it, as a finished command's output is.
    case "thread.secret-request.settle": {
      const thread = yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      const decision = decideSecretRequestSettle(
        thread,
        command,
        childEventBase(command, command.createdAt),
      );
      if ("refusal" in decision) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: decision.refusal,
        });
      }
      if (decision.deliver === undefined) return decision.events;
      const delivered = yield* decideFollowUpSubmit(thread, {
        type: "thread.follow-up.submit",
        commandId: command.commandId,
        threadId: command.threadId,
        turnId: thread.session?.activeTurnId ?? decision.deliver.turnId,
        message: {
          messageId: decision.deliver.messageId,
          role: "user",
          text: decision.deliver.text,
          attachments: [],
        },
        delivery: "steer",
        participantId: decision.deliver.participantId,
        createdAt: command.createdAt,
      });
      return [...decision.events, ...(Array.isArray(delivered) ? delivered : [delivered])];
    }

    case "thread.command-request.create": {
      const thread = yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      if (!threadHasTurn(thread, command.request.turnId)) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: `The turn that asked to run a command is no longer part of thread '${command.threadId}'.`,
        });
      }
      if (
        (thread.commandRequests ?? []).some(
          (request) => request.requestId === command.request.requestId,
        )
      ) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: `Command request '${command.request.requestId}' already exists.`,
        });
      }
      return {
        ...withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        }),
        type: "thread.command-requested",
        payload: {
          threadId: command.threadId,
          request: command.request,
          createdAt: command.createdAt,
        },
      };
    }

    case "thread.command-request.dismiss": {
      const thread = yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      if (
        !(thread.commandRequests ?? []).some((request) => request.requestId === command.requestId)
      ) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: `Command request '${command.requestId}' is not part of thread '${command.threadId}'.`,
        });
      }
      const base = () =>
        withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        });
      // Skipping a request also keeps its output from going to the agent by itself.
      const held: ReadonlyArray<PlannedOrchestrationEvent> = command.dismissed
        ? (thread.commandRuns ?? [])
            .filter(
              (run) =>
                run.source.kind === "request" &&
                run.source.requestId === command.requestId &&
                commandRunAwaitsAutoSend(run),
            )
            .map((run) => ({
              ...base(),
              type: "thread.command-run-updated" as const,
              payload: {
                threadId: command.threadId,
                progress: { runId: run.runId, autoSend: false, heldReason: "skipped" as const },
                createdAt: command.createdAt,
              },
            }))
        : [];
      return withLeadingEvents(held, {
        ...base(),
        type: "thread.command-request-dismissed",
        payload: {
          threadId: command.threadId,
          requestId: command.requestId,
          dismissed: command.dismissed,
          createdAt: command.createdAt,
        },
      });
    }

    case "thread.command-run.start": {
      const thread = yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      const { run } = command;
      if ((thread.commandRuns ?? []).some((entry) => entry.runId === run.runId)) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: `Command run '${run.runId}' already exists.`,
        });
      }
      // A run hangs off a card or a code block still in the thread, and takes
      // its turn and its agent from there.
      const sourceMatches =
        run.source.kind === "request"
          ? (() => {
              const requestId = run.source.requestId;
              const request = (thread.commandRequests ?? []).find(
                (entry) => entry.requestId === requestId,
              );
              return (
                request !== undefined &&
                request.dismissedAt === null &&
                request.turnId === run.turnId &&
                request.participantId === run.participantId
              );
            })()
          : (() => {
              const messageId = run.source.messageId;
              const message = thread.messages.findLast((entry) => entry.id === messageId);
              return (
                message !== undefined &&
                message.role === "assistant" &&
                message.turnId === run.turnId &&
                (message.participantId ?? null) === run.participantId
              );
            })();
      if (!sourceMatches) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: `The command's card or message is no longer part of thread '${command.threadId}'.`,
        });
      }
      return {
        ...withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        }),
        type: "thread.command-run-started",
        payload: { threadId: command.threadId, run, createdAt: command.createdAt },
      };
    }

    case "thread.command-run.update": {
      const thread = yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      const run = (thread.commandRuns ?? []).find(
        (entry) => entry.runId === command.progress.runId,
      );
      if (run === undefined) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: `Command run '${command.progress.runId}' is not part of thread '${command.threadId}'.`,
        });
      }
      // A take-back of one send never undoes a later one.
      if (
        command.ifOutputMessageId !== undefined &&
        run.outputMessageId !== command.ifOutputMessageId
      ) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: `Command run '${command.progress.runId}' was sent again since.`,
        });
      }
      const base = () =>
        withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        });
      const updated: PlannedOrchestrationEvent = {
        ...base(),
        type: "thread.command-run-updated",
        payload: {
          threadId: command.threadId,
          progress: command.progress,
          createdAt: command.createdAt,
        },
      };
      // Output is recorded for the server alone; clients only learn it exists.
      return command.output === undefined
        ? updated
        : [
            updated,
            {
              ...base(),
              type: "thread.command-run-output-recorded",
              payload: {
                threadId: command.threadId,
                runId: command.progress.runId,
                output: command.output,
                createdAt: command.createdAt,
              },
            },
          ];
    }

    case "thread.command-run.deliver-output": {
      const thread = yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      const run = (thread.commandRuns ?? []).find((entry) => entry.runId === command.runId);
      if (run === undefined) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: `Command run '${command.runId}' is not part of thread '${command.threadId}'.`,
        });
      }
      if (command.automatic && !commandRunAwaitsAutoSend(run)) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: `Command run '${command.runId}' no longer sends its output by itself.`,
        });
      }
      // Output goes to the agent it was meant for, never to another one.
      if (
        run.participantId !== null &&
        !activeParticipants(thread).some((participant) => participant.id === run.participantId)
      ) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "The agent this output was for has left the room.",
        });
      }
      const delivered = yield* decideFollowUpSubmit(thread, {
        type: "thread.follow-up.submit",
        commandId: command.commandId,
        threadId: command.threadId,
        turnId: thread.session?.activeTurnId ?? run.turnId,
        message: {
          messageId: command.message.messageId,
          role: "user",
          text: command.message.text,
          attachments: [],
        },
        delivery: "steer",
        participantId: run.participantId,
        ...(command.pastedRanges !== undefined ? { pastedRanges: command.pastedRanges } : {}),
        createdAt: command.createdAt,
      });
      return [
        ...(Array.isArray(delivered) ? delivered : [delivered]),
        {
          ...withEventBase({
            aggregateKind: "thread",
            aggregateId: command.threadId,
            occurredAt: command.createdAt,
            commandId: command.commandId,
          }),
          type: "thread.command-run-updated",
          payload: {
            threadId: command.threadId,
            progress: {
              runId: run.runId,
              outputSentAt: command.createdAt,
              outputMessageId: command.message.messageId,
            },
            createdAt: command.createdAt,
          },
        },
      ];
    }

    case "thread.proposed-plan.dismiss": {
      const thread = yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      const proposedPlan = thread.proposedPlans.find((entry) => entry.id === command.planId);
      if (!proposedPlan) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: `Proposed plan '${command.planId}' does not exist on thread '${command.threadId}'.`,
        });
      }
      if (proposedPlan.implementedAt !== null) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: `Proposed plan '${command.planId}' is already implemented and cannot be dismissed.`,
        });
      }
      return {
        ...withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        }),
        type: "thread.proposed-plan-upserted",
        payload: {
          threadId: command.threadId,
          proposedPlan: {
            ...proposedPlan,
            dismissedAt: proposedPlan.dismissedAt ?? command.createdAt,
            updatedAt: command.createdAt,
          },
        },
      };
    }

    case "thread.turn.diff.complete": {
      const thread = yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      const completed: PlannedOrchestrationEvent = {
        ...withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        }),
        type: "thread.turn-diff-completed",
        payload: {
          threadId: command.threadId,
          turnId: command.turnId,
          checkpointTurnCount: command.checkpointTurnCount,
          checkpointRef: command.checkpointRef,
          status: command.status,
          files: command.files,
          ...(command.threadDiffStat !== undefined
            ? { threadDiffStat: command.threadDiffStat }
            : {}),
          assistantMessageId: command.assistantMessageId ?? null,
          completedAt: command.completedAt,
          completesTurn: command.completesTurn,
        },
      };
      if (!command.completesTurn || command.status === "ready") return completed;
      const expired = expirePeerMessagesOnFailedTurn(
        thread,
        command.turnId,
        childEventBase(command, command.createdAt),
        command.createdAt,
      );
      return expired.length ? [completed, ...expired] : completed;
    }

    case "thread.turn.complete": {
      // Whether the turn is still the one running is the projections' call:
      // the command read model's latest turn can trail them.
      const thread = yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      const completed: PlannedOrchestrationEvent = {
        ...withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        }),
        type: "thread.turn-completed",
        payload: {
          threadId: command.threadId,
          turnId: command.turnId,
          state: command.state,
          completedAt: command.completedAt,
        },
      };
      if (command.state === "completed") return completed;
      const expired = expirePeerMessagesOnFailedTurn(
        thread,
        command.turnId,
        childEventBase(command, command.createdAt),
        command.createdAt,
      );
      return expired.length ? [completed, ...expired] : completed;
    }

    case "thread.turn.diff.summary.update": {
      // Checkpoint existence is not an invariant here: the command read model
      // does not hydrate checkpoint bodies, so the projector no-ops instead
      // when the turn has no checkpoint to refresh.
      yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      return {
        ...withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        }),
        type: "thread.turn-diff-summary-updated",
        payload: {
          threadId: command.threadId,
          turnId: command.turnId,
          files: command.files,
          updatedAt: command.createdAt,
        },
      };
    }

    case "thread.diffstat.rebase": {
      const thread = yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      yield* requireNonNegativeInteger({
        commandType: command.type,
        field: "baselineTurnCount",
        value: command.baselineTurnCount,
      });
      // Forward-only. Rejecting an equal baseline is what makes the clean-
      // checkout observer idempotent: a checkout that stays clean re-derives
      // the same baseline on every poll and must not append an event each time.
      if (command.baselineTurnCount <= thread.diffStatBaselineTurnCount) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: `Thread '${command.threadId}' already counts its diff from turn ${thread.diffStatBaselineTurnCount}; baseline cannot move to ${command.baselineTurnCount}.`,
        });
      }
      return {
        ...withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        }),
        type: "thread.diffstat-rebased",
        payload: {
          threadId: command.threadId,
          baselineTurnCount: command.baselineTurnCount,
          occurredAt: command.createdAt,
        },
      };
    }

    case "thread.revert.complete": {
      const thread = yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      const revertedEvent: PlannedOrchestrationEvent = {
        ...withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        }),
        type: "thread.reverted",
        payload: {
          threadId: command.threadId,
          turnCount: command.turnCount,
          ...(command.fromMessageId !== undefined ? { fromMessageId: command.fromMessageId } : {}),
          ...(command.earlierTurnIds !== undefined
            ? { earlierTurnIds: command.earlierTurnIds }
            : {}),
          ...(command.keptMessageIds !== undefined
            ? { keptMessageIds: command.keptMessageIds }
            : {}),
          ...(command.removedMessageIds !== undefined
            ? { removedMessageIds: command.removedMessageIds }
            : {}),
        },
      };
      // Settings cards waiting from the turns the revert took away go with
      // them. Decided here, where the revert happened, not when it was
      // asked for: a revert can still fail before this.
      const cancelled = [
        ...cancelWaitingSettingsChanges(
          thread,
          SETTINGS_CHANGE_CANCELLED.reverted,
          command.createdAt,
          childEventBase(command, command.createdAt),
          (request) =>
            command.keptTurnIds !== undefined && !command.keptTurnIds.includes(request.turnId),
        ),
        ...cancelWaitingSecretRequests(
          thread,
          SECRET_REQUEST_CANCELLED.reverted,
          command.createdAt,
          childEventBase(command, command.createdAt),
          (request) =>
            command.keptTurnIds !== undefined && !command.keptTurnIds.includes(request.turnId),
        ),
      ];
      // The message that made an unfinished move goes with the revert.
      const moveEnded = endUntakenMove(
        thread,
        () => childEventBase(command, command.createdAt)(thread.id),
        command.createdAt,
      );
      const before = [...moveEnded, ...cancelled];
      return before.length === 0 ? revertedEvent : [...before, revertedEvent];
    }

    case "thread.workflow-run.record": {
      yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      return {
        ...withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        }),
        type: "thread.workflow-run-recorded",
        payload: {
          threadId: command.threadId,
          patch: command.patch,
          createdAt: command.createdAt,
        },
      };
    }

    case "thread.activity.append": {
      const thread = yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      if (command.requireActiveQuestionTurn) {
        const refusal = choiceRequestRefusal(thread, command.activity);
        if (refusal !== undefined) {
          return yield* new OrchestrationCommandInvariantError({
            commandType: command.type,
            detail: refusal,
          });
        }
      }
      if (command.activity.sideTurnId !== undefined) {
        yield* requireSideTurnOpen(thread, {
          type: command.type,
          sideTurnId: command.activity.sideTurnId,
        });
      }
      const requestId =
        typeof command.activity.payload === "object" &&
        command.activity.payload !== null &&
        "requestId" in command.activity.payload &&
        typeof (command.activity.payload as { requestId?: unknown }).requestId === "string"
          ? ((command.activity.payload as { requestId: string })
              .requestId as OrchestrationEvent["metadata"]["requestId"])
          : undefined;
      return {
        ...withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
          ...(requestId !== undefined ? { metadata: { requestId } } : {}),
        }),
        type: "thread.activity-appended",
        payload: {
          threadId: command.threadId,
          activity: command.activity,
        },
      };
    }

    case "thread.verification.run": {
      const thread = yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      const project = yield* requireWorkspaceProject({
        readModel,
        command,
        projectId: thread.projectId,
      });
      const undoRun =
        command.undoTestsOfRunId !== undefined
          ? yield* requireUndecidedTestEdits({ thread, command, runId: command.undoTestsOfRunId })
          : undefined;
      const checks = verifyProjectScripts(project.scripts);
      // A run of one script that isn't a check (any more) is repeated as it was.
      const scriptId =
        command.scriptId ??
        (undoRun?.checks === undefined && !checks.some((check) => check.id === undoRun?.scriptId)
          ? undoRun?.scriptId
          : undefined);
      if (
        scriptId !== undefined
          ? !project.scripts.some((entry) => entry.id === scriptId)
          : checks.length === 0
      ) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "No verification script is configured for this project.",
        });
      }
      if (
        thread.latestTurn?.state === "running" ||
        thread.session?.status === "running" ||
        thread.session?.status === "starting" ||
        thread.session?.activeTurnId != null
      ) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "Wait for the current turn to finish before running verification.",
        });
      }
      return {
        ...withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        }),
        type: "thread.verification-requested",
        payload: {
          threadId: command.threadId,
          ...(scriptId !== undefined ? { scriptId } : {}),
          ...(command.undoTestsOfRunId !== undefined
            ? { undoTestsOfRunId: command.undoTestsOfRunId }
            : {}),
          requestedAt: command.createdAt,
        },
      };
    }

    case "thread.verification.tests.keep":
    case "thread.verification.tests.undo.fail": {
      const thread = yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      const run = yield* requireUndecidedTestEdits({ thread, command, runId: command.runId });
      const kept = command.type === "thread.verification.tests.keep";
      const passed = everyCheckPassed(run);
      // The run again, with what became of its test edits. Kept ones make its
      // own result count.
      return {
        ...withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        }),
        type: "thread.verification-finished",
        payload: {
          threadId: command.threadId,
          runId: run.runId,
          turnId: run.turnId,
          status: kept && passed ? "passed" : "failed",
          finishedAt: run.finishedAt ?? command.createdAt,
          durationMs: run.durationMs ?? 0,
          exitCode: run.exitCode ?? null,
          timedOut: run.timedOut ?? false,
          outputTail: run.outputTail ?? null,
          willRetry: false,
          ...(kept
            ? {
                testsDecision: "kept" as const,
                failureCause: null,
                ...(passed ? {} : { exhaustedReason: "manual" as const }),
              }
            : { testsUndoFailed: command.detail }),
        },
      };
    }

    case "thread.verification.cancel": {
      const thread = yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      const targetRunId =
        command.runId ??
        activeVerificationRun(thread.verification)?.runId ??
        pendingVerificationRetryRun(thread.verification)?.runId ??
        null;
      return {
        ...withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        }),
        type: "thread.verification-cancelled",
        payload: {
          threadId: command.threadId,
          runId: targetRunId,
          reason: command.reason ?? "cancelled",
          cancelledAt: command.createdAt,
        },
      };
    }

    case "thread.verification.pause.set": {
      const thread = yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      const base = () =>
        withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        });
      const pauseEvent: PlannedOrchestrationEvent = {
        ...base(),
        type: "thread.verification-pause-set",
        payload: {
          threadId: command.threadId,
          paused: command.paused,
          updatedAt: command.createdAt,
        },
      };
      const cancelEvents = command.paused
        ? verificationCancelEvents(thread, base, command.createdAt)
        : [];
      return cancelEvents.length > 0 ? [pauseEvent, ...cancelEvents] : pauseEvent;
    }

    case "thread.verification.start": {
      const thread = yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      // A run is recorded again as it moves on: from waiting for the worktree's
      // setup, and from one check to the next. A stopped one must not come back.
      const recorded = thread.verification?.runs.find((run) => run.runId === command.run.runId);
      if (recorded !== undefined && recorded.status !== "running") {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "Verification run is no longer running.",
        });
      }
      return {
        ...withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        }),
        type: "thread.verification-started",
        payload: {
          threadId: command.threadId,
          run: command.run,
        },
      };
    }

    case "thread.verification.finish": {
      const thread = yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      const existing = thread.verification?.runs.find((entry) => entry.runId === command.runId);
      if (!existing || existing.status !== "running") {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "Verification run is no longer running.",
        });
      }
      return {
        ...withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        }),
        type: "thread.verification-finished",
        payload: {
          threadId: command.threadId,
          runId: command.runId,
          turnId: existing.turnId,
          status: command.status,
          finishedAt: command.finishedAt,
          durationMs: command.durationMs,
          exitCode: command.exitCode,
          timedOut: command.timedOut,
          outputTail: command.outputTail,
          willRetry: command.willRetry,
          ...(command.retryMessageId !== undefined
            ? { retryMessageId: command.retryMessageId }
            : {}),
          ...(command.exhaustedReason !== undefined
            ? { exhaustedReason: command.exhaustedReason }
            : {}),
          ...(command.failureCause !== undefined ? { failureCause: command.failureCause } : {}),
          ...(command.maxRetries !== undefined ? { maxRetries: command.maxRetries } : {}),
          ...(command.checks !== undefined ? { checks: command.checks } : {}),
          ...(command.code !== undefined ? { code: command.code } : {}),
        },
      };
    }

    case "thread.verification.skip": {
      yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      return {
        ...withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        }),
        type: "thread.verification-skipped",
        payload: {
          threadId: command.threadId,
          run: {
            runId: command.runId,
            turnId: command.turnId,
            rootTurnId: command.turnId,
            scriptId: command.scriptId,
            scriptName: command.scriptName,
            command: command.command,
            trigger: "auto",
            status: "skipped",
            attempt: 0,
            maxRetries: 0,
            startedAt: command.createdAt,
            finishedAt: command.createdAt,
            durationMs: 0,
            skipReason: command.skipReason,
          },
        },
      };
    }

    case "thread.verification.retry.fail": {
      const thread = yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      const existing = verificationRunForRetryMessage(thread.verification, command.retryMessageId);
      if (!existing || existing.willRetry !== true) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "No verification retry is waiting on that message.",
        });
      }
      return {
        ...withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        }),
        type: "thread.verification-retry-failed",
        payload: {
          threadId: command.threadId,
          runId: existing.runId,
          turnId: existing.turnId,
          retryMessageId: command.retryMessageId,
          reason: command.reason,
          ...(command.detail !== undefined ? { detail: command.detail } : {}),
          failedAt: command.createdAt,
        },
      };
    }

    default: {
      command satisfies never;
      const fallback = command as never as { type: string };
      return yield* new OrchestrationCommandInvariantError({
        commandType: fallback.type,
        detail: `Unknown command type: ${fallback.type}`,
      });
    }
  }
});
