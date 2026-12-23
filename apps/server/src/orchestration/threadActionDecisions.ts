/** User-confirmed thread actions. Only the server can create a card or name its effects. */
import {
  EventId,
  type OrchestrationCommand,
  type OrchestrationEvent,
  type OrchestrationReadModel,
  type OrchestrationThread,
  type RoomAgentRef,
  type ThreadId,
  type TurnId,
} from "@threadlines/contracts";
import { isAttachedChild } from "@threadlines/shared/childThreads";
import { goalWaitOf } from "@threadlines/shared/goalWaitPause";
import { isQuestionAnswerMessageId } from "@threadlines/shared/queuedFollowUps";
import { goalUnfinished } from "@threadlines/shared/threadGoal";
import { resolveMainParticipantId } from "@threadlines/shared/threadParticipants";
import { isTurnAside } from "@threadlines/shared/transcriptRevert";
import {
  THREAD_ACTION_ANSWERED,
  THREAD_ACTION_REQUESTED,
  type ThreadActionPreview,
  pendingThreadActionRequest,
  unansweredThreadActionRequest,
} from "@threadlines/shared/threadActionRequest";

import { derivedUuid } from "./childRequestIds.ts";
import {
  type ChildEventBase,
  attachedChildrenOf,
  childArchivePlan,
  childHasLiveWork,
  childrenArchivedWith,
  threadIsStillGoing,
} from "./childThreadDecisions.ts";
import { isAutomaticContinue } from "./continueTurns.ts";
import { isLinkFenced } from "./linkFence.ts";
import { continuesPersonTurn, turnMessageOrigin } from "./turnOrigin.ts";

type Request = Extract<OrchestrationCommand, { type: "thread.action.request" }>;
type Answer = Extract<OrchestrationCommand, { type: "thread.action.respond" }>;
type Decision =
  | { readonly refusal: string }
  | { readonly commands: ReadonlyArray<OrchestrationCommand> };

const unavailable = "Choose an eligible thread in this project on this computer.";
export const staleThreadAction =
  "The request changed or expired. Check the thread and request a fresh review.";
const busy = "Finish pending work, requests and check-backs before continuing.";
const requested = {
  archive: "Requested archive",
  unarchive: "Requested restore",
  delete: "Requested deletion",
};
const answered = {
  archive: "Archived thread",
  unarchive: "Restored thread",
  delete: "Deleted thread",
  dismiss: "Declined request",
};

/** The lookup and the executor must agree on which local threads are in scope. */
export function actionTargetUnavailable(
  thread: Pick<
    OrchestrationThread,
    | "remoteOrigin"
    | "movedFrom"
    | "adoptedFromLink"
    | "move"
    | "pendingMove"
    | "outsideOrigin"
    | "outsideWork"
  >,
): boolean {
  return (
    isLinkFenced(thread) ||
    thread.move != null ||
    thread.pendingMove != null ||
    thread.outsideOrigin != null ||
    (thread.outsideWork?.length ?? 0) > 0
  );
}

const unavailableThread = (thread: OrchestrationThread) =>
  thread.deletedAt !== null || actionTargetUnavailable(thread);

/** Only a turn a person started (or its automatic continuation) may look up or propose actions. */
function startedByPerson(thread: OrchestrationThread): boolean {
  const participantId = resolveMainParticipantId(thread);
  const queuedMessageIds = new Set((thread.queuedFollowUps ?? []).map((entry) => entry.messageId));
  const message = thread.messages.findLast(
    (entry) =>
      entry.role === "user" &&
      entry.notSent !== true &&
      entry.requestOutcome !== "cancelled" &&
      !isTurnAside(entry) &&
      !queuedMessageIds.has(entry.id) &&
      (entry.participantId ?? null) === participantId &&
      !(
        entry.fromThread?.kind === "report" &&
        entry.turnId !== null &&
        entry.turnId === thread.latestTurn?.turnId
      ),
  );
  if (!message) return false;
  const origin = turnMessageOrigin({ message });
  if (origin === "person") return true;
  if (origin === "automatic" && isQuestionAnswerMessageId(message.id)) return true;
  if (
    (origin === "automatic" && isAutomaticContinue(message)) ||
    (origin === "room_agent" && message.requestKind === "reply")
  ) {
    return continuesPersonTurn({
      messages: thread.messages,
      queuedMessageIds,
      currentMessageId: message.id,
      participantId,
    });
  }
  return false;
}

/** An attached child, scheduled task or automated turn cannot drive the user's inbox. */
function restrictedCaller(thread: OrchestrationThread): boolean {
  return (
    unavailableThread(thread) ||
    thread.archivedAt !== null ||
    isAttachedChild(thread) ||
    thread.scheduledRun != null ||
    thread.agentRequests.hold ||
    thread.childRequests.passCeiling !== undefined ||
    thread.latestTurn?.providerInitiated === true ||
    !startedByPerson(thread)
  );
}

/** Recheck the live speaker in the command queue, including on a delayed or retried call. */
export function actionCallerRefusal(
  thread: OrchestrationThread,
  from: RoomAgentRef,
  callerTurnId: TurnId,
): string | null {
  if (restrictedCaller(thread) || resolveMainParticipantId(thread) !== from.participantId)
    return unavailable;
  if (
    thread.latestTurn?.turnId !== callerTurnId ||
    thread.latestTurn.state !== "running" ||
    thread.session?.activeTurnId !== callerTurnId ||
    (thread.session.participantId ?? null) !== from.participantId
  ) {
    return "Only the agent working in this turn can ask.";
  }
  return null;
}

/** At proposal time only, the requesting turn itself is expected to be running. */
function hasWork(thread: OrchestrationThread, requesting: boolean): boolean {
  const check = requesting
    ? {
        ...thread,
        latestTurn: thread.latestTurn && { ...thread.latestTurn, state: "completed" as const },
        session: thread.session && {
          ...thread.session,
          activeTurnId: null,
          status: "idle" as const,
        },
      }
    : thread;
  return (
    childHasLiveWork(check, { running: true }) ||
    threadIsStillGoing(check) ||
    check.session?.activeTurnId != null ||
    check.agentRequests.open.length > 0 ||
    (check.childRequests.owedReports?.length ?? 0) > 0 ||
    goalWaitOf(check, false) !== null ||
    goalUnfinished(check.goal) ||
    check.voiceActive === true ||
    (check.checkBacks ?? []).some((job) => !job.dormant) ||
    (check.workflowRuns ?? []).some((run) => run.status === "running") ||
    (check.subagents ?? []).some(
      (agent) =>
        agent.status === "running" || agent.status === "starting" || agent.status === "waiting",
    )
  );
}

/** Bind the approval to one turn, its last user input, and every affected thread. */
function preview(
  model: OrchestrationReadModel,
  source: OrchestrationThread,
  targetId: ThreadId,
  action: ThreadActionPreview["action"],
  requesting: boolean,
): ThreadActionPreview | { readonly refusal: string } {
  const project = model.projects.find((entry) => entry.id === source.projectId);
  const target = model.threads.find((entry) => entry.id === targetId);
  if (
    !project ||
    project.deletedAt != null ||
    !target ||
    target.projectId !== project.id ||
    unavailableThread(target) ||
    (action === "archive" && target.archivedAt !== null) ||
    (action === "unarchive" && target.archivedAt === null)
  ) {
    return { refusal: unavailable };
  }

  const plan = action === "archive" ? childArchivePlan(model, target) : null;
  if (plan && plan.separate.length > 0) {
    return { refusal: "A child is still at work. Archiving now would separate it." };
  }
  // Archive separates independently archived children and takes the other
  // settled children with it. Deletion separates all children and deletes none.
  const children =
    action === "unarchive"
      ? childrenArchivedWith(model, target)
      : attachedChildrenOf(model, target.id);
  // SQLite and the live projector can order ties differently on restart.
  const affected = children.toSorted((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const family = [target, ...affected];
  if (family.some((entry) => entry.projectId !== project.id || unavailableThread(entry))) {
    return { refusal: unavailable };
  }

  if (action !== "unarchive") {
    for (const entry of family) {
      if (entry.pinnedAt !== null || project.leadThreadId === entry.id) {
        return { refusal: "Manage pinned threads and project leads manually." };
      }
      const isCaller = requesting && entry.id === source.id;
      // Only block on a review that the user can actually see and dismiss.
      if (entry.id !== source.id && reviewableRequest(entry)) {
        return { refusal: busy };
      }
      // Only the requester must have a successful reply. A stopped child or
      // an empty peer can be idle too. Still check all work and owed reports.
      if (hasWork(entry, isCaller)) {
        return { refusal: busy };
      }
    }
    if (target.parentThreadId !== null) {
      const parent = model.threads.find((item) => item.id === target.parentThreadId);
      if (
        (isAttachedChild(target) &&
          (!parent ||
            parent.childRequests.open.some((item) => item.childThreadId === target.id))) ||
        (parent?.queuedFollowUps ?? []).some(
          (queued) =>
            queued.fromThread?.kind === "report" && queued.fromThread.threadId === target.id,
        )
      ) {
        return { refusal: "The parent is still waiting on this thread." };
      }
    }
  }

  // An idle provider stop changes updatedAt without changing the proposed
  // action. The command queue also checks the affected peers' event history
  // so an intervening action undone before approval cannot slip through.
  const members = family.map((entry) => ({
    id: entry.id,
    title: entry.title,
    project: entry.projectId,
    parent: entry.parentThreadId,
    attached: entry.attachedToParent,
    epoch: entry.parentAttachmentEpoch,
    archived: entry.archivedAt,
    turn: entry.latestTurn?.turnId,
    user: entry.messages.findLast((message) => message.role === "user")?.id,
    state: entry.id === source.id ? null : entry.latestTurn?.state,
  }));
  const guard = derivedUuid(
    "thread-action-scope-v2",
    JSON.stringify([
      source.id,
      source.agentRequests.chainEpoch,
      source.latestTurn?.turnId,
      source.messages.findLast((message) => message.role === "user")?.id,
      source.title,
      resolveMainParticipantId(source),
      project.title,
      action,
      members,
    ]),
  );
  const normalizedTargetTitle = target.title.trim().toLowerCase();
  const targetAmbiguous = model.threads.some(
    (entry) =>
      entry.id !== target.id &&
      entry.projectId === project.id &&
      entry.deletedAt === null &&
      entry.title.trim().toLowerCase() === normalizedTargetTitle &&
      (target.archivedAt !== null ||
        entry.archivedAt !== null ||
        (entry.branch ?? null) === (target.branch ?? null)),
  );
  return {
    action,
    targetThreadId: target.id,
    targetTitle: target.title,
    ...(target.archivedAt !== null ? { targetArchivedAt: target.archivedAt } : {}),
    ...(targetAmbiguous ? { targetAmbiguous: true as const } : {}),
    projectTitle: project.title,
    children: affected.map((child) => ({
      threadId: child.id,
      title: child.title,
      ...(action !== "unarchive" && child.archivedAt !== null ? { archived: true } : {}),
    })),
    guard,
  };
}

/** The proposal records only an activity. A change requires the user's answer. */
function proposal(
  model: OrchestrationReadModel,
  thread: OrchestrationThread,
  command: Request,
  now: string,
): Decision {
  const refusal = actionCallerRefusal(thread, command.from, command.callerTurnId);
  if (refusal) return { refusal };
  if (
    thread.activities.some(
      (item) => item.turnId === command.callerTurnId && item.kind === THREAD_ACTION_REQUESTED,
    )
  ) {
    return { refusal: "Review one thread action per turn." };
  }
  const scope = preview(model, thread, command.targetThreadId, command.action, true);
  if ("refusal" in scope) return scope;
  return {
    commands: [
      {
        type: "thread.activity.append",
        commandId: command.commandId,
        threadId: thread.id,
        createdAt: now,
        activity: {
          id: EventId.make(derivedUuid(THREAD_ACTION_REQUESTED, command.commandId)),
          kind: THREAD_ACTION_REQUESTED,
          summary: requested[command.action],
          payload: scope,
          tone: "info",
          turnId: command.callerTurnId,
          participantId: command.from.participantId,
          createdAt: now,
        },
      },
    ],
  };
}

/** Keep the expiration on the original turn so restoring a checkpoint cannot revive the card. */
export function expireThreadActionReview(
  thread: OrchestrationThread,
  baseFor: ChildEventBase,
  now: string,
): ReadonlyArray<Omit<OrchestrationEvent, "sequence">> {
  const turnId = thread.latestTurn?.turnId;
  if (!turnId) return [];
  const request = unansweredThreadActionRequest(thread.activities, turnId);
  if (!request) return [];
  return [
    {
      ...baseFor(thread.id),
      type: "thread.activity-appended",
      payload: {
        threadId: thread.id,
        activity: {
          id: EventId.make(derivedUuid(THREAD_ACTION_ANSWERED, request.activityId)),
          kind: THREAD_ACTION_ANSWERED,
          turnId,
          tone: "info",
          createdAt: now,
          summary: "Thread action request expired",
          payload: { activityId: request.activityId, action: "expired" },
        },
      },
    },
  ];
}

function reviewableRequest(source: OrchestrationThread) {
  // On a no-diff turn, the SQL projection links its answer while the command
  // model can still lack the checkpoint's message id. Only the same turn's
  // finished, main-speaker reply is evidence for that missing link.
  const turn = source.latestTurn;
  const reply =
    turn?.state === "completed" && turn.assistantMessageId == null
      ? source.messages.findLast(
          (message) =>
            message.role === "assistant" &&
            message.turnId === turn.turnId &&
            message.sideTurnId === undefined &&
            !message.streaming &&
            (message.participantId ?? null) === resolveMainParticipantId(source),
        )
      : undefined;
  return pendingThreadActionRequest(
    source.activities,
    turn && reply ? { ...turn, assistantMessageId: reply.id } : turn,
  );
}

/** Consume the user's answer and the normal thread command in a single transaction. */
export function decideThreadActionReview(
  model: OrchestrationReadModel,
  command: Request | Answer,
  now: string,
): Decision {
  const sourceId =
    command.type === "thread.action.request" ? command.threadId : command.sourceThreadId;
  const source = model.threads.find((entry) => entry.id === sourceId);
  if (!source || source.deletedAt !== null) return { refusal: unavailable };
  if (command.type === "thread.action.request") return proposal(model, source, command, now);

  const request = reviewableRequest(source);
  if (
    !request ||
    request.activityId !== command.activityId ||
    request.targetThreadId !== command.threadId ||
    source.archivedAt !== null
  ) {
    return { refusal: staleThreadAction };
  }
  const dismiss = command.action === "dismiss";
  const receipt: OrchestrationCommand = {
    type: "thread.activity.append",
    threadId: source.id,
    commandId: command.commandId,
    createdAt: now,
    activity: {
      id: EventId.make(derivedUuid(THREAD_ACTION_ANSWERED, command.activityId)),
      kind: THREAD_ACTION_ANSWERED,
      turnId: source.latestTurn?.turnId ?? null,
      tone: "info",
      createdAt: now,
      summary: answered[command.action],
      payload: { activityId: request.activityId, action: command.action },
    },
  };
  if (dismiss) return { commands: [receipt] };
  if (command.action !== request.action || restrictedCaller(source) || hasWork(source, false)) {
    return { refusal: staleThreadAction };
  }
  const checked = preview(model, source, command.threadId, request.action, false);
  if ("refusal" in checked) return checked;
  if (checked.guard !== request.guard) return { refusal: staleThreadAction };
  const target = { commandId: command.commandId, threadId: command.threadId };
  const apply: OrchestrationCommand =
    request.action === "delete"
      ? {
          ...target,
          type: "thread.delete",
          ...(checked.targetArchivedAt ? { expectedArchivedAt: checked.targetArchivedAt } : {}),
        }
      : { ...target, type: request.action === "archive" ? "thread.archive" : "thread.unarchive" };
  return { commands: [receipt, apply] };
}
