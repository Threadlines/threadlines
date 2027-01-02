/**
 * Child threads: the decider's side of threads an agent starts, the answers
 * they owe it, and the family they form, on
 * this computer or on a linked one. A child on
 * a linked computer is not in this read model: its requests carry `remote`,
 * the parent keeps it in `childRequests.remoteChildren`, and every decision
 * about it writes only the parent; what that computer must hear goes into the
 * parent's outbox (`remoteCancels`) for RemoteChildReactor to send. Each
 * function returns the events to plan, or a refusal to report. A decision can
 * touch both ends of a family (a settle writes the report into the parent and
 * marks the child handed back), so events are based per thread through
 * `baseFor`. The rules for who may ask live in `@threadlines/shared/childThreads`,
 * shared with the room MCP server.
 */
import { waitsForUsage } from "@threadlines/shared/usageLimits";
import { CHILD_REPORT_MESSAGE_ID_PREFIX } from "../persistence/activityPayloadCompaction.ts";
import { holdsRuntimeCheckBack } from "@threadlines/shared/checkBacks";
import { hasLiveCommandRun } from "@threadlines/shared/commandRuns";
import { hasLiveSideTurn } from "@threadlines/shared/sideTurns";
import { isVerificationLive } from "@threadlines/shared/threadVerification";
import { exceedsRuntimeMode, saferRuntimeMode } from "@threadlines/shared/runtimeMode";
import {
  ChildRequestBatchId,
  ChildRequestId,
  type ChildRequestOutcome,
  type ChildThreadCheckout,
  type EnvironmentId,
  EventId,
  MessageId,
  type OrchestrationChildRequest,
  type OrchestrationCommand,
  type OrchestrationEvent,
  type OrchestrationQueuedFollowUp,
  type OrchestrationReadModel,
  type OrchestrationThread,
  type ProviderInteractionMode,
  type RuntimeMode,
  ThreadCheckoutMovedActivityKind,
  type ThreadCheckoutMovedPayload,
  type ThreadId,
  type RemoteChildThread,
} from "@threadlines/contracts";
import {
  attachedDescendantsOf,
  childAttachRefusal,
  childSendRefusal,
  childStartRefusal,
  effectiveRequestCeiling,
  isAttachedChild,
  isSettingUpChildStart,
  isStillGoing,
  narrowerModeCeiling,
  ownChildRefusal,
  owesRemoteStop,
  remoteChildOf,
  leadPassRefusal,
  stopReachOf,
  withinModeCeiling,
} from "@threadlines/shared/childThreads";
import {
  APPROVAL_ACTIVITY_KINDS,
  collectOpenPendingRequests,
  countPendingUserInputs,
} from "@threadlines/shared/pendingRequests";
import { awaitingInvite, isAgentOrigin } from "@threadlines/shared/roomAgentRequests";
import { PLACEMENT_REFUSALS } from "@threadlines/shared/threadPlacement";
import { hasPendingSecretRequest } from "@threadlines/shared/secretRequestState";
import { hasPendingSettingsChange } from "@threadlines/shared/settingsChangeState";
import { activeParticipants } from "@threadlines/shared/threadParticipants";

import { handOffReplyText } from "./agentRequestDecisions.ts";
import { isProjectLeadThread } from "./commandInvariants.ts";
import { NOT_THE_LINKS_THREAD, stillLinksThread } from "./linkFence.ts";

import { checkoutSelectedEvents } from "./threadCheckout.ts";
import { currentAgentModel, messageAgentModels } from "./messageAgentModels.ts";
import { hasBackgroundWork } from "./sessionBackgroundTasks.ts";

type PlannedEvent = Omit<OrchestrationEvent, "sequence">;
/** Event fields for an event on `threadId`'s aggregate, from the command being decided. */
export type ChildEventBase = (
  threadId: ThreadId,
) => Omit<OrchestrationEvent, "sequence" | "type" | "payload">;
type CommandOf<Type extends OrchestrationCommand["type"]> = Extract<
  OrchestrationCommand,
  { readonly type: Type }
>;

/** Events to plan, or why the command is refused. */
export type ChildThreadDecision = ReadonlyArray<PlannedEvent> | { readonly refusal: string };

const refuse = (refusal: string) => ({ refusal });

/**
 * A launch narrowed to its parent's access now: a request approved after the
 * parent's access was lowered starts with the lower access, never the access
 * it was asked under.
 */
export function clampLaunchToCeiling<
  Launch extends {
    readonly runtimeMode: RuntimeMode;
    readonly interactionMode: ProviderInteractionMode;
  },
>(
  launch: Launch,
  ceiling: { readonly runtimeMode: RuntimeMode; readonly interactionMode: ProviderInteractionMode },
): Launch {
  return {
    ...launch,
    runtimeMode: saferRuntimeMode(launch.runtimeMode, ceiling.runtimeMode),
    interactionMode: ceiling.interactionMode === "plan" ? "plan" : launch.interactionMode,
  };
}

/**
 * Whether a thread.create (or a bootstrap's createThread) claims lineage only
 * the server may give: another thread's child (an agent's thread_start), one
 * a linked computer's agent asked for (the link handler),
 * a scheduled task's run (the scheduler), or one an outside agent
 * started (`/mcp/connect`). Every path that
 * takes a create from a client refuses these.
 */
export function claimsServerLineage(fields: {
  readonly parentThreadId?: unknown;
  readonly parentTurnId?: unknown;
  readonly attachedToParent?: unknown;
  readonly stopsWithParent?: unknown;
  readonly remoteOrigin?: unknown;
  readonly scheduledRun?: unknown;
  readonly outsideOrigin?: unknown;
  readonly worktreeOrigin?: unknown;
}): boolean {
  return (
    fields.parentThreadId !== undefined ||
    fields.parentTurnId !== undefined ||
    fields.attachedToParent !== undefined ||
    fields.stopsWithParent !== undefined ||
    fields.remoteOrigin !== undefined ||
    fields.scheduledRun !== undefined ||
    fields.outsideOrigin !== undefined ||
    // Picking up a worktree the repository already had is the user's to say.
    (fields.worktreeOrigin !== undefined &&
      (fields.worktreeOrigin as { readonly kind?: unknown } | null)?.kind !== "existing")
  );
}

/**
 * The parent's request that is still setting a child on this computer up,
 * if any. The child only exists once its start commits, with its first turn,
 * so until then the request is all
 * there is of it; an older build made the thread first, so one may exist.
 */
export function pendingChildRequest(
  parent: Pick<OrchestrationThread, "childRequests">,
  childThreadId: ThreadId,
) {
  return parent.childRequests.open.find(
    (request) => request.childThreadId === childThreadId && isSettingUpChildStart(request),
  );
}

/**
 * Whether a child an older build made before its first turn is still being
 * set up: nothing may run in it yet, or it would run before its worktree
 * exists.
 */
export function isChildBeingSetUp(
  readModel: OrchestrationReadModel,
  thread: Pick<OrchestrationThread, "id" | "parentThreadId">,
): boolean {
  if (thread.parentThreadId === null) {
    return false;
  }
  const parent = readModel.threads.find((entry) => entry.id === thread.parentThreadId);
  return parent !== undefined && pendingChildRequest(parent, thread.id) !== undefined;
}

/**
 * Whether a parent's request is still open: the only kind a child may still
 * run. A parent on a linked computer is not in this read model; that
 * computer's ledger decides for its requests (see LinkRequestReactor).
 */
export function isOpenParentRequest(
  readModel: OrchestrationReadModel,
  origin: {
    readonly threadId: ThreadId;
    readonly requestId: ChildRequestId;
    readonly environmentId?: unknown;
  },
): boolean {
  if (origin.environmentId !== undefined) {
    return true;
  }
  return (
    readModel.threads
      .find((entry) => entry.id === origin.threadId)
      ?.childRequests.open.some((request) => request.requestId === origin.requestId) ?? false
  );
}

const findThread = (readModel: OrchestrationReadModel, threadId: ThreadId) =>
  readModel.threads.find((thread) => thread.id === threadId && thread.deletedAt === null) ?? null;

/** The live threads in `parent`'s family. */
export const attachedChildrenOf = (readModel: OrchestrationReadModel, parentId: ThreadId) =>
  readModel.threads.filter(
    (thread) =>
      thread.deletedAt === null && thread.parentThreadId === parentId && thread.attachedToParent,
  );

/** The threads the user put under `parentId` in the sidebar, archived ones aside. */
export const placedThreadsUnder = (readModel: OrchestrationReadModel, parentId: ThreadId) =>
  readModel.threads.filter(
    (thread) =>
      thread.deletedAt === null &&
      thread.archivedAt === null &&
      thread.placedUnderThreadId === parentId,
  );

/**
 * Threads the user put under `parentId` and archived since lose that place
 * once `parentId` goes under a thread itself: brought back there, they would
 * sit two levels deep.
 */
export const archivedPlacesCleared = (
  readModel: OrchestrationReadModel,
  parentId: ThreadId,
  baseFor: ChildEventBase,
  at: string,
): PlannedEvent[] =>
  readModel.threads.flatMap((thread): PlannedEvent[] =>
    thread.deletedAt === null &&
    thread.archivedAt !== null &&
    thread.placedUnderThreadId === parentId
      ? [
          {
            ...baseFor(thread.id),
            type: "thread.placed",
            payload: { threadId: thread.id, underThreadId: null, at },
          },
        ]
      : [],
  );

const isPresent = (thread: OrchestrationThread, agent: { readonly participantId: unknown }) =>
  agent.participantId === null ||
  activeParticipants(thread).some((participant) => participant.id === agent.participantId);

const requestsFor = (parent: OrchestrationThread, childThreadId: ThreadId) =>
  parent.childRequests.open.filter((request) => request.childThreadId === childThreadId);

/** A request leaves its parent's open ones, with no word of its own to the agent that asked. */
export const settledEvent = (
  baseFor: ChildEventBase,
  parent: OrchestrationThread,
  request: OrchestrationChildRequest,
  outcome: ChildRequestOutcome,
  settledAt: string,
  options: { readonly error?: string | undefined; readonly note?: string | undefined } = {},
): PlannedEvent => ({
  ...baseFor(parent.id),
  type: "thread.child-request-settled",
  payload: {
    threadId: parent.id,
    requestId: request.requestId,
    childThreadId: request.childThreadId,
    outcome,
    ...(options.error !== undefined ? { error: options.error } : {}),
    ...(options.note !== undefined
      ? {
          note: {
            requestId: request.requestId,
            recipient: request.from,
            text: options.note,
            createdAt: settledAt,
          },
        }
      : {}),
    settledAt,
  },
});

/** Reports from `childThreadId` still queued in `parent`, taken back. */
const unqueueReportsFrom = (
  baseFor: ChildEventBase,
  parent: OrchestrationThread,
  childThreadId: ThreadId | null,
  createdAt: string,
): ReadonlyArray<PlannedEvent> =>
  (parent.queuedFollowUps ?? [])
    .filter(
      (queued) =>
        queued.fromThread?.kind === "report" &&
        (childThreadId === null || queued.fromThread.threadId === childThreadId),
    )
    .map((queued): PlannedEvent => ({
      ...baseFor(parent.id),
      type: "thread.follow-up-unqueued",
      payload: {
        threadId: parent.id,
        messageId: queued.messageId,
        reason: "cancelled",
        createdAt,
      },
    }));

const titleOf = (
  readModel: OrchestrationReadModel,
  request: OrchestrationChildRequest,
  parent?: OrchestrationThread,
) =>
  (request.remote === undefined
    ? findThread(readModel, request.childThreadId)?.title
    : undefined) ??
  (parent !== undefined
    ? remoteChildOf(parent.childRequests, request.childThreadId)?.title
    : undefined) ??
  request.launch?.title ??
  "a thread";

/**
 * What a linked computer must still hear about requests given up on here
 * (Stop, a wrap, thread_stop, a participant leaving): each is cancelled
 * there, and with `stopThread` the child's session there is stopped too.
 * The stop holds even when this computer never heard the child's id (the
 * start's answer was lost): that computer finds the thread from the request.
 * Requests it never got (still waiting for this computer's user) need
 * nothing.
 */
export function remoteCancelEvents(
  baseFor: ChildEventBase,
  parent: OrchestrationThread,
  requests: ReadonlyArray<OrchestrationChildRequest>,
  createdAt: string,
  stopThread: boolean,
): ReadonlyArray<PlannedEvent> {
  return requests.flatMap((request): ReadonlyArray<PlannedEvent> => {
    const remote = request.remote;
    if (remote === undefined || request.status === "awaiting_user") {
      return [];
    }
    const threadId = remote.threadId ?? (request.kind === "send" ? request.childThreadId : null);
    return [
      {
        ...baseFor(parent.id),
        type: "thread.remote-cancel-queued",
        payload: {
          threadId: parent.id,
          cancel: {
            requestId: request.requestId,
            environmentId: remote.environmentId,
            threadId,
            cancelRequest: true,
            stopThread,
            createdAt,
          },
          createdAt,
        },
      },
    ];
  });
}

/**
 * Every open request of `parent` (optionally only those for one child) is
 * over without an answer: each settles with `outcome`, and the agent that
 * asked hears of it at its next turn, one note per agent.
 */
function settleOpenRequests(
  readModel: OrchestrationReadModel,
  baseFor: ChildEventBase,
  parent: OrchestrationThread,
  requests: ReadonlyArray<OrchestrationChildRequest>,
  outcome: ChildRequestOutcome,
  createdAt: string,
  noteFor: (titles: ReadonlyArray<string>) => string,
): ReadonlyArray<PlannedEvent> {
  const noted = new Set<string>();
  return requests.map((request) => {
    const recipient = request.from.participantId ?? "primary";
    if (noted.has(recipient)) {
      return settledEvent(baseFor, parent, request, outcome, createdAt);
    }
    noted.add(recipient);
    const titles = requests
      .filter((entry) => (entry.from.participantId ?? "primary") === recipient)
      .map((entry) => titleOf(readModel, entry, parent));
    return settledEvent(baseFor, parent, request, outcome, createdAt, { note: noteFor(titles) });
  });
}

const quotedList = (titles: ReadonlyArray<string>) =>
  titles.length === 1
    ? `'${titles[0]}'`
    : `${titles.length} threads (${titles.map((title) => `'${title}'`).join(", ")})`;

/**
 * Why `parent`'s agent may not put a thread in `checkout`, or null: a
 * checkout is lent only by the parent itself or by a thread it started, in
 * the same project. Whether its owner is working is the caller's to check
 * when the thread is about to work there (thread_start, a child's setup,
 * thread_send); a request waiting for the user's yes outlives that moment.
 */
export function checkoutLendingRefusal(
  readModel: OrchestrationReadModel,
  parent: OrchestrationThread,
  checkout: ChildThreadCheckout,
): string | null {
  const owner = findThread(readModel, checkout.threadId);
  if (owner === null) {
    return `'${checkout.title}' is gone, so no thread can be put in its checkout.`;
  }
  if (
    owner.projectId !== parent.projectId ||
    (owner.id !== parent.id && owner.parentThreadId !== parent.id)
  ) {
    return "A thread can only be put in the checkout of the thread that starts it, or of one that thread started.";
  }
  return null;
}

/**
 * Why a checkout can't take another thread right now, or null: the thread it
 * belongs to is at work in it. The parent's own is always free to lend: it is
 * in its turn whenever it asks.
 */
export function checkoutOwnerBusy(
  readModel: OrchestrationReadModel,
  parent: OrchestrationThread,
  checkout: ChildThreadCheckout,
): string | null {
  const owner = checkout.threadId === parent.id ? null : findThread(readModel, checkout.threadId);
  return owner !== null && childHasLiveWork(owner)
    ? `'${owner.title}' is working in its checkout. Wait for it to finish, then try again.`
    : null;
}

/**
 * Why a thread can't move to another checkout now, as the rest of a sentence
 * about it ("... is busy"), or null. It moves only between its turns, and
 * only with nothing of its still running: a session with background work
 * left (a dev server, say) stays in the folder it is in until that ends, so
 * its next turn would read the message there, not where it was sent. In a
 * room that goes for each agent's session.
 */
export function checkoutMoveRefusal(thread: OrchestrationThread): string | null {
  if (childHasLiveWork(thread)) {
    return "is busy, and a thread only moves to another checkout between its turns.";
  }
  if (hasBackgroundWork(thread.session, "room")) {
    return "still has background work running where it is (a dev server, say), and it can't move while that runs. Stop it first.";
  }
  return null;
}

/** Start threads (`thread.child.start`). */
export function decideChildStart(
  readModel: OrchestrationReadModel,
  parent: OrchestrationThread,
  command: CommandOf<"thread.child.start">,
  baseFor: ChildEventBase,
): ChildThreadDecision {
  const refusal = childStartRefusal(parent, {
    from: command.from,
    callerTurnId: command.callerTurnId,
    count: command.children.length,
  });
  if (refusal !== null) {
    return refuse(refusal.detail);
  }
  const seen = new Set<string>();
  for (const child of command.children) {
    // A child on a linked computer gets its id there; only this computer's
    // ids can collide with threads here.
    if (
      seen.has(child.childThreadId) ||
      (child.launch.target === undefined &&
        readModel.threads.some((thread) => thread.id === child.childThreadId))
    ) {
      return refuse(`Thread '${child.childThreadId}' already exists.`);
    }
    seen.add(child.childThreadId);
    if (!withinModeCeiling(child.launch, parent)) {
      return refuse("A thread cannot be started with more access than the thread starting it.");
    }
    if ((child.launch.target === undefined) !== (child.launch.workspace.kind !== "remote")) {
      return refuse("A thread on another computer needs that computer's workspace, and only it.");
    }
    const checkout = child.launch.checkout;
    if (checkout !== undefined) {
      if (child.launch.workspace.kind !== "project_folder" || child.launch.runSetup) {
        return refuse(
          "A thread that works in another thread's checkout gets no worktree or setup of its own.",
        );
      }
      const lent = checkoutLendingRefusal(readModel, parent, checkout);
      if (lent !== null) {
        return refuse(lent);
      }
    }
  }
  const requestCeiling = effectiveRequestCeiling(parent);
  return command.children.map((child): PlannedEvent => ({
    ...baseFor(parent.id),
    type: "thread.child-request-submitted",
    payload: {
      threadId: parent.id,
      request: {
        requestId: child.requestId,
        batchId: command.batchId,
        kind: "start",
        from: command.from,
        callerTurnId: command.callerTurnId,
        deliveryEpoch: parent.childRequests.deliveryEpoch,
        status: command.mode === "ask" ? "awaiting_user" : "starting",
        childThreadId: child.childThreadId,
        childMessageId: child.childMessageId,
        requestCeiling,
        launch: child.launch,
        ...(child.launch.target !== undefined
          ? {
              remote: {
                environmentId: child.launch.target.environmentId,
                label: child.launch.target.label,
                threadId: null,
                status: "sending" as const,
              },
            }
          : {}),
        createdAt: command.createdAt,
      },
      createdAt: command.createdAt,
    },
  }));
}

/** The user's yes or no to starting a batch (`thread.child-request.respond`). */
export function decideChildRespond(
  readModel: OrchestrationReadModel,
  parent: OrchestrationThread,
  command: CommandOf<"thread.child-request.respond">,
  baseFor: ChildEventBase,
): ChildThreadDecision {
  const batch = parent.childRequests.open.filter(
    (request) => request.batchId === command.batchId && request.status === "awaiting_user",
  );
  if (batch.length === 0) {
    return refuse("Those threads are no longer waiting for an answer.");
  }
  if (command.choice === "decline") {
    return settleOpenRequests(
      readModel,
      baseFor,
      parent,
      batch,
      "declined",
      command.createdAt,
      (titles) =>
        `The user said not now to starting ${quotedList(titles)}. Don't ask again unless the user asks you to.`,
    );
  }
  // Some of the batch, picked on the card: the rest are declined with it.
  const picked = command.requestIds === undefined ? undefined : new Set(command.requestIds);
  const starting =
    picked === undefined ? batch : batch.filter((request) => picked.has(request.requestId));
  if (starting.length === 0) {
    return refuse("Pick at least one thread to start, or say not now.");
  }
  const declined = batch.filter((request) => !starting.includes(request));
  const startedTitles = starting.map((request) => titleOf(readModel, request, parent));
  return [
    ...(declined.length === 0
      ? []
      : settleOpenRequests(
          readModel,
          baseFor,
          parent,
          declined,
          "declined",
          command.createdAt,
          (titles) =>
            `The user started ${quotedList(startedTitles)} but not ${quotedList(titles)}. Don't ask again for those unless the user asks you to.`,
        )),
    ...starting.map((request): PlannedEvent => ({
      ...baseFor(parent.id),
      type: "thread.child-request-updated",
      payload: {
        threadId: parent.id,
        requestId: request.requestId,
        status: "starting",
        updatedAt: command.createdAt,
      },
    })),
  ];
}

/**
 * Why a parent's message can't go to `child` now, or null: a child frozen
 * for its move takes nothing here, as a
 * message written now would never reach it. Nor does one whose move is
 * stopping it (`quiescing`): its queue no longer drains, so the move would
 * wait on the message and the parent on its answer. For a parent here
 * (`thread.child.send`) and on another computer (`thread.remote-request.queue`).
 */
export function movingChildRefusal(
  child: Pick<OrchestrationThread, "move" | "pendingMove">,
): string | null {
  const move = child.move ?? (child.pendingMove?.stage === "quiescing" ? child.pendingMove : null);
  return move === null
    ? null
    : `That thread is moving to ${move.target.label}. Send it the message once it's there.`;
}

/** How a parent's message queued in `child` with `steer` is marked: for the turn running there now. */
const steerFields = (
  child: Pick<OrchestrationThread, "session">,
  command: { readonly steer?: true | undefined },
) =>
  command.steer !== true
    ? {}
    : {
        steer: true as const,
        ...(child.session?.status === "running" && child.session.activeTurnId !== null
          ? { steerTurnId: child.session.activeTurnId }
          : {}),
      };

/** A message from an agent to one of its children (`thread.child.send`). */
export function decideChildSend(
  readModel: OrchestrationReadModel,
  parent: OrchestrationThread,
  command: CommandOf<"thread.child.send">,
  baseFor: ChildEventBase,
): ChildThreadDecision {
  const remoteChild = remoteChildOf(parent.childRequests, command.childThreadId);
  if (remoteChild !== undefined) {
    return decideRemoteChildSend(parent, command, baseFor, remoteChild);
  }
  if (pendingChildRequest(parent, command.childThreadId) !== undefined) {
    return refuse("That thread is still being set up. Send it a message once it has started.");
  }
  const child = findThread(readModel, command.childThreadId);
  const refusal = childSendRefusal(parent, child, {
    from: command.from,
    callerTurnId: command.callerTurnId,
  });
  if (refusal !== null || child === null) {
    return refuse(refusal?.detail ?? "That thread is gone.");
  }
  const moving = movingChildRefusal(child);
  if (moving !== null) return refuse(moving);
  if (
    child.messages.some((message) => message.id === command.childMessageId) ||
    parent.childRequests.open.some((request) => request.requestId === command.requestId)
  ) {
    return refuse("That message was already sent.");
  }
  // A move into another thread's checkout first: only between the child's
  // turns, with nothing of its still running in the folder it leaves, and
  // not while the thread that checkout belongs to is at work in it.
  const checkout = command.checkout;
  if (checkout !== undefined) {
    const stays = checkoutMoveRefusal(child);
    const lent =
      checkout.threadId === child.id
        ? "A thread moves into another thread's checkout, never its own."
        : (checkoutLendingRefusal(readModel, parent, checkout) ??
          checkoutOwnerBusy(readModel, parent, checkout) ??
          (stays !== null ? `That thread ${stays}` : null));
    if (lent !== null) {
      return refuse(lent);
    }
  }
  const fromThread = {
    threadId: parent.id,
    requestId: command.requestId,
    kind: "request" as const,
  };
  const accessFields = {
    requestCeiling: effectiveRequestCeiling(parent),
    ...(parent.childRequests.passCeiling !== undefined ? { passBlocked: true as const } : {}),
  };
  return [
    ...(checkout === undefined
      ? []
      : [
          ...checkoutSelectedEvents({
            thread: child,
            branch: checkout.branch,
            worktreePath: checkout.worktreePath,
            // The project folder is nobody's worktree: only a worktree is lent.
            ...(checkout.worktreePath !== null
              ? { worktreeOrigin: { kind: "thread" as const, threadId: checkout.threadId } }
              : {}),
            occurredAt: command.createdAt,
            base: () => baseFor(child.id),
          }),
          // The move, on the child's record: its line in the chat, and the
          // point no revert reaches back past (CheckpointRevert).
          {
            ...baseFor(child.id),
            type: "thread.activity-appended",
            payload: {
              threadId: child.id,
              activity: {
                id: EventId.make(crypto.randomUUID()),
                tone: "info",
                kind: ThreadCheckoutMovedActivityKind,
                summary: `Moved into the checkout of '${checkout.threadId === parent.id ? parent.title : checkout.title}'`,
                payload: {
                  ownerThreadId: checkout.threadId,
                  ownerTitle: checkout.title,
                  fromWorktreePath: child.worktreePath,
                  toWorktreePath: checkout.worktreePath,
                  turnCount: child.checkpoints.reduce(
                    (latest, checkpoint) => Math.max(latest, checkpoint.checkpointTurnCount),
                    0,
                  ),
                } satisfies ThreadCheckoutMovedPayload,
                turnId: null,
                createdAt: command.createdAt,
              },
            },
          } satisfies PlannedEvent,
        ]),
    {
      ...baseFor(parent.id),
      type: "thread.child-request-submitted",
      payload: {
        threadId: parent.id,
        request: {
          requestId: command.requestId,
          // A send is its own batch of one.
          batchId: ChildRequestBatchId.make(command.requestId),
          kind: "send",
          from: command.from,
          callerTurnId: command.callerTurnId,
          deliveryEpoch: parent.childRequests.deliveryEpoch,
          status: "queued",
          childThreadId: child.id,
          childMessageId: command.childMessageId,
          ...accessFields,
          createdAt: command.createdAt,
        },
        createdAt: command.createdAt,
      },
    },
    {
      ...baseFor(child.id),
      type: "thread.message-sent",
      payload: {
        threadId: child.id,
        messageId: command.childMessageId,
        role: "user",
        text: command.text,
        attachments: [],
        fromThread,
        ...accessFields,
        turnId: null,
        streaming: false,
        createdAt: command.createdAt,
        updatedAt: command.createdAt,
      },
    },
    {
      ...baseFor(child.id),
      type: "thread.follow-up-queued",
      payload: {
        threadId: child.id,
        followUp: {
          messageId: command.childMessageId,
          text: command.text,
          attachments: [],
          fromThread,
          ...accessFields,
          ...steerFields(child, command),
          runtimeMode: child.runtimeMode,
          interactionMode: child.interactionMode,
          createdAt: command.createdAt,
        },
      },
    },
  ];
}

/**
 * The lead chat passes a message to a thread it did not start
 * (`thread.lead.pass`). One-way: the
 * message is queued in the target as the lead's, with the lead's access as
 * its ceiling, and only the lead's send count is recorded. The tool handler
 * checked the same rules first.
 */
export function decideLeadPass(
  readModel: OrchestrationReadModel,
  lead: OrchestrationThread,
  command: CommandOf<"thread.lead.pass">,
  baseFor: ChildEventBase,
): ChildThreadDecision {
  const target = findThread(readModel, command.targetThreadId);
  const refusal = leadPassRefusal(lead, target, {
    from: command.from,
    callerTurnId: command.callerTurnId,
    isLead: isProjectLeadThread(readModel, lead),
  });
  if (refusal !== null || target === null) {
    return refuse(refusal?.detail ?? "That thread is gone.");
  }
  if (target.messages.some((message) => message.id === command.messageId)) {
    return refuse("That message was already sent.");
  }
  const ceiling = { runtimeMode: lead.runtimeMode, interactionMode: lead.interactionMode };
  if (!withinModeCeiling(target, ceiling)) {
    return refuse(
      "That thread has more access than the lead chat, so it can't take work from it. Tell the user, who can send it there.",
    );
  }
  const fromThread = {
    threadId: lead.id,
    requestId: command.requestId,
    kind: "request" as const,
    ceiling,
    ...(command.from.participantId !== null && command.from.participantId !== undefined
      ? { passedBy: command.from.participantId }
      : {}),
  };
  return [
    {
      ...baseFor(target.id),
      type: "thread.message-sent",
      payload: {
        threadId: target.id,
        messageId: command.messageId,
        role: "user",
        text: command.text,
        attachments: [],
        fromThread,
        turnId: null,
        streaming: false,
        createdAt: command.createdAt,
        updatedAt: command.createdAt,
      },
    },
    {
      ...baseFor(target.id),
      type: "thread.follow-up-queued",
      payload: {
        threadId: target.id,
        followUp: {
          messageId: command.messageId,
          text: command.text,
          attachments: [],
          fromThread,
          runtimeMode: target.runtimeMode,
          interactionMode: target.interactionMode,
          createdAt: command.createdAt,
        },
      },
    },
    {
      ...baseFor(lead.id),
      type: "thread.lead-pass-recorded",
      payload: {
        threadId: lead.id,
        kind: "sent",
        messageId: command.messageId,
        targetThreadId: target.id,
        createdAt: command.createdAt,
      },
    },
  ];
}

/**
 * A message to a child on a linked computer: only the parent's request is
 * written here. RemoteChildReactor sends it there, where it is queued in the
 * child like a local send.
 */
function decideRemoteChildSend(
  parent: OrchestrationThread,
  command: CommandOf<"thread.child.send">,
  baseFor: ChildEventBase,
  remoteChild: NonNullable<ReturnType<typeof remoteChildOf>>,
): ChildThreadDecision {
  const refusal = childSendRefusal(
    parent,
    {
      id: remoteChild.threadId,
      parentThreadId: parent.id,
      attachedToParent: true,
      archivedAt: null,
    },
    { from: command.from, callerTurnId: command.callerTurnId },
  );
  if (refusal !== null) {
    return refuse(refusal.detail);
  }
  if (parent.childRequests.open.some((request) => request.requestId === command.requestId)) {
    return refuse("That message was already sent.");
  }
  if (
    parent.childRequests.open.some(
      (request) =>
        request.childThreadId === remoteChild.threadId &&
        request.kind === "start" &&
        request.remote?.threadId === null,
    )
  ) {
    return refuse("That thread is still being set up. Send it a message once it has started.");
  }
  const accessFields = {
    requestCeiling: effectiveRequestCeiling(parent),
    ...(parent.childRequests.passCeiling !== undefined ? { passBlocked: true as const } : {}),
  };
  return [
    {
      ...baseFor(parent.id),
      type: "thread.child-request-submitted",
      payload: {
        threadId: parent.id,
        request: {
          requestId: command.requestId,
          batchId: ChildRequestBatchId.make(command.requestId),
          kind: "send",
          from: command.from,
          callerTurnId: command.callerTurnId,
          deliveryEpoch: parent.childRequests.deliveryEpoch,
          status: "queued",
          childThreadId: remoteChild.threadId,
          childMessageId: command.childMessageId,
          text: command.text,
          ...(command.steer === true ? { steer: true as const } : {}),
          ...accessFields,
          remote: {
            environmentId: remoteChild.environmentId,
            label: remoteLabelOf(parent, remoteChild.environmentId, remoteChild.label),
            threadId: remoteChild.threadId,
            status: "sending",
          },
          createdAt: command.createdAt,
        },
        createdAt: command.createdAt,
      },
    },
  ];
}

/** The name a parent last knew a linked computer by: its newest request's, else its child's record's. */
const remoteLabelOf = (parent: OrchestrationThread, environmentId: string, recorded: string) =>
  parent.childRequests.open
    .toReversed()
    .find((request) => request.remote?.environmentId === environmentId)?.remote?.label ?? recorded;

/** A request moved on (`thread.child-request.update`). */
export function decideChildRequestUpdate(
  parent: OrchestrationThread,
  command: CommandOf<"thread.child-request.update">,
  baseFor: ChildEventBase,
): ChildThreadDecision {
  const request = parent.childRequests.open.find((entry) => entry.requestId === command.requestId);
  if (request === undefined) {
    return refuse(`Request '${command.requestId}' is not open.`);
  }
  if (request.status === "awaiting_user" && command.status !== "awaiting_user") {
    return refuse("That request is waiting for the user.");
  }
  return [
    {
      ...baseFor(parent.id),
      type: "thread.child-request-updated",
      payload: {
        threadId: parent.id,
        requestId: request.requestId,
        status: command.status,
        ...(command.candidateTurnId !== undefined
          ? { candidateTurnId: command.candidateTurnId }
          : {}),
        ...(command.remote !== undefined ? { remote: command.remote } : {}),
        updatedAt: command.createdAt,
      },
    },
  ];
}

export { CHILD_REPORT_MESSAGE_ID_PREFIX };

/** The id of the report a request's answer is delivered as, so routing it twice finds it sent. */
export const childReportMessageId = (requestId: ChildRequestId) =>
  MessageId.make(`${CHILD_REPORT_MESSAGE_ID_PREFIX}${requestId}`);

/**
 * A request is over (`thread.child-request.settle`). An answer (or a failure
 * the asking agent must hear of) is written into the parent as a report and
 * queued for the agent that asked, in the same step, unless its delivery was
 * cancelled meanwhile: Stop or wrap moved the parent's epoch, the child was
 * separated or is gone, or the asking agent left. A start whose setup failed
 * before its thread was made (a thread is made last) still reports, with no
 * child to check. Only a report actually written marks the child handed back.
 */
export function decideChildRequestSettle(
  readModel: OrchestrationReadModel,
  parent: OrchestrationThread,
  command: CommandOf<"thread.child-request.settle">,
  baseFor: ChildEventBase,
): ChildThreadDecision {
  const request = parent.childRequests.open.find((entry) => entry.requestId === command.requestId);
  if (request === undefined) {
    return refuse(`Request '${command.requestId}' is not open.`);
  }
  const settled = settledEvent(baseFor, parent, request, command.outcome, command.createdAt, {
    error: command.error,
    note: command.note,
  });
  const reply = command.reply;
  if (request.remote !== undefined) {
    return decideRemoteRequestSettle(parent, command, baseFor, request, settled);
  }
  const child = findThread(readModel, request.childThreadId);
  // Deleting a child settles its requests, so an open start without its
  // thread is one whose thread was never made.
  const neverMade = child === null && request.kind === "start";
  if (
    reply === undefined ||
    (!neverMade &&
      (child === null || !child.attachedToParent || child.parentThreadId !== parent.id)) ||
    request.deliveryEpoch !== parent.childRequests.deliveryEpoch ||
    parent.archivedAt !== null ||
    !isPresent(parent, request.from) ||
    parent.messages.some((message) => message.id === reply.messageId)
  ) {
    return [settled];
  }
  const fromThread = {
    threadId: request.childThreadId,
    requestId: request.requestId,
    kind: "report" as const,
    deliveryEpoch: parent.childRequests.deliveryEpoch,
    ...(child !== null ? { attachmentEpoch: child.parentAttachmentEpoch } : { neverMade: true }),
  };
  const text = reply.text;
  const participantId = request.from.participantId;
  return [
    settled,
    {
      ...baseFor(parent.id),
      type: "thread.message-sent",
      payload: {
        threadId: parent.id,
        messageId: reply.messageId,
        role: "user",
        text,
        attachments: [],
        participantId,
        fromThread,
        agentModels: messageAgentModels(parent, [
          { participantId, modelSelection: currentAgentModel(parent, participantId) },
        ]),
        turnId: null,
        streaming: false,
        createdAt: command.createdAt,
        updatedAt: command.createdAt,
      },
    },
    {
      ...baseFor(parent.id),
      type: "thread.follow-up-queued",
      payload: {
        threadId: parent.id,
        followUp: {
          messageId: reply.messageId,
          text,
          attachments: [],
          ...(participantId !== null ? { participantId } : {}),
          fromThread,
          runtimeMode: parent.runtimeMode,
          interactionMode: parent.interactionMode,
          createdAt: command.createdAt,
        },
      },
    },
    ...(child !== null
      ? [
          {
            ...baseFor(child.id),
            type: "thread.handed-back" as const,
            payload: { threadId: child.id, turnId: reply.turnId, handedBackAt: command.createdAt },
          },
        ]
      : []),
  ];
}

/**
 * A request to a linked computer is over. Its answer (or what went wrong
 * there) is delivered like a local child's, unless Stop or a wrap moved the
 * epoch, the parent stopped that child since (its attachment epoch moved),
 * the parent is archived, or the asking agent left. Nothing is written on
 * the child, which isn't here. The thread the report names there
 * (`remoteChild`) is recorded in the same decision, so a request never
 * settles without it.
 */
function decideRemoteRequestSettle(
  parent: OrchestrationThread,
  command: CommandOf<"thread.child-request.settle">,
  baseFor: ChildEventBase,
  request: OrchestrationChildRequest,
  settled: PlannedEvent,
): ChildThreadDecision {
  const reply = command.reply;
  const remote = request.remote!;
  const remoteChild = remoteChildOf(parent.childRequests, request.childThreadId);
  const named = command.remoteChild;
  const childRecorded: ReadonlyArray<PlannedEvent> =
    named !== undefined && named.environmentId === remote.environmentId
      ? [
          {
            ...baseFor(parent.id),
            type: "thread.remote-child-updated",
            payload: {
              threadId: parent.id,
              // What the record holds now outranks what the reactor read
              // before: that computer's newest word, and the user's.
              child: keptOnRecord(
                parent,
                named,
                remoteChildOf(parent.childRequests, named.threadId)?.filing,
              ),
              updatedAt: command.createdAt,
            },
          },
        ]
      : // A request that settles without naming its child (a refused send,
        // a link removed) still dates the child's record: its family reads
        // that as when its work for the parent ended (FamilyRemoteChild).
        named === undefined && remoteChild?.environmentId === remote.environmentId
        ? [
            {
              ...baseFor(parent.id),
              type: "thread.remote-child-updated",
              payload: {
                threadId: parent.id,
                child: { ...remoteChild, updatedAt: command.createdAt },
                updatedAt: command.createdAt,
              },
            },
          ]
        : [];
  if (
    reply === undefined ||
    request.deliveryEpoch !== parent.childRequests.deliveryEpoch ||
    parent.archivedAt !== null ||
    !isPresent(parent, request.from) ||
    parent.messages.some((message) => message.id === reply.messageId)
  ) {
    return [...childRecorded, settled];
  }
  const fromThread = {
    threadId: request.childThreadId,
    requestId: request.requestId,
    kind: "report" as const,
    deliveryEpoch: parent.childRequests.deliveryEpoch,
    attachmentEpoch: remoteChild?.attachmentEpoch ?? 0,
    environmentId: remote.environmentId,
  };
  const participantId = request.from.participantId;
  return [
    ...childRecorded,
    settled,
    {
      ...baseFor(parent.id),
      type: "thread.message-sent",
      payload: {
        threadId: parent.id,
        messageId: reply.messageId,
        role: "user",
        text: reply.text,
        attachments: [],
        participantId,
        fromThread,
        agentModels: messageAgentModels(parent, [
          { participantId, modelSelection: currentAgentModel(parent, participantId) },
        ]),
        turnId: null,
        streaming: false,
        createdAt: command.createdAt,
        updatedAt: command.createdAt,
      },
    },
    {
      ...baseFor(parent.id),
      type: "thread.follow-up-queued",
      payload: {
        threadId: parent.id,
        followUp: {
          messageId: reply.messageId,
          text: reply.text,
          attachments: [],
          ...(participantId !== null ? { participantId } : {}),
          fromThread,
          runtimeMode: parent.runtimeMode,
          interactionMode: parent.interactionMode,
          createdAt: command.createdAt,
        },
      },
    },
  ];
}

/**
 * A linked computer's word on a child: its thread started, or its status
 * moved (`thread.remote-child.update`). Only a child this thread asked for
 * is recorded, and Stop's attachment epoch never goes back.
 */
export function decideRemoteChildUpdate(
  parent: OrchestrationThread,
  command: CommandOf<"thread.remote-child.update">,
  baseFor: ChildEventBase,
): ChildThreadDecision {
  const existing = remoteChildOf(parent.childRequests, command.child.threadId);
  const asked = parent.childRequests.open.some(
    (request) =>
      request.remote?.environmentId === command.child.environmentId &&
      request.childThreadId === command.child.threadId,
  );
  if (existing === undefined && !asked) {
    return refuse("This thread didn't start that thread.");
  }
  return [
    {
      ...baseFor(parent.id),
      type: "thread.remote-child-updated",
      payload: {
        threadId: parent.id,
        child: keptOnRecord(parent, command.child, command.child.filing ?? existing?.filing),
        updatedAt: command.createdAt,
      },
    },
  ];
}

/**
 * A child's record as written from what a reactor read: Stop's attachment
 * epoch never goes back, and the user's Wrap up or Reopen given here stays as
 * the record has it (only `thread.remote-child.done-override.set` sets it), so
 * a status that raced a click can't take the click back. Nor can one sent
 * before that computer took a Stop: what it says still runs is what the Stop
 * still owed there ends.
 */
function keptOnRecord(
  parent: OrchestrationThread,
  child: RemoteChildThread,
  filing: RemoteChildThread["filing"],
): RemoteChildThread {
  const existing = remoteChildOf(parent.childRequests, child.threadId);
  const { override: _read, filing: _filing, ...reported } = child;
  return {
    ...reported,
    attachmentEpoch: Math.max(child.attachmentEpoch, existing?.attachmentEpoch ?? 0),
    ...(filing !== undefined
      ? {
          filing:
            filing.running === true && owesRemoteStop(parent.childRequests, child.threadId)
              ? { ...filing, running: false }
              : filing,
        }
      : {}),
    ...(existing?.override !== undefined ? { override: existing.override } : {}),
  };
}

/**
 * The user's Wrap up or Reopen for a child on a linked computer, given here
 * (`thread.remote-child.done-override.set`): kept on the parent's record of
 * it, which the remote child reactor sends on to that computer.
 */
export function decideRemoteChildDoneOverride(
  parent: OrchestrationThread,
  command: CommandOf<"thread.remote-child.done-override.set">,
  baseFor: ChildEventBase,
): ChildThreadDecision {
  const existing = remoteChildOf(parent.childRequests, command.childThreadId);
  if (existing === undefined || existing.environmentId !== command.environmentId) {
    return refuse("This thread didn't start that thread.");
  }
  return [
    {
      ...baseFor(parent.id),
      type: "thread.remote-child-updated",
      payload: {
        threadId: parent.id,
        child: { ...existing, override: { state: command.state, at: command.at } },
        updatedAt: command.at,
      },
    },
  ];
}

/**
 * On a child's computer: the parent's computer wrote this thread's answer from
 * `turnId` into the parent (`thread.remote-handed-back.record`). Like a local
 * child's delivered answer, it is recorded on the thread while that turn is
 * still its newest: an answer from an older turn, or one a retried ack brings
 * again, leaves the thread as it is (refused). The answer goes back before
 * the turn's checkpoint ends it, so the ack often lands while the turn still
 * reads as running; it is recorded then too, and `isHandedBackCompletion`
 * counts it once the turn has ended.
 */
export function decideRemoteHandedBackRecord(
  thread: OrchestrationThread,
  command: CommandOf<"thread.remote-handed-back.record">,
  baseFor: ChildEventBase,
): ChildThreadDecision {
  // Only on a thread still that link's (Part 3f, (g)).
  if (!stillLinksThread(thread, command.byLink)) {
    return refuse(NOT_THE_LINKS_THREAD);
  }
  const latest = thread.latestTurn;
  if (
    latest === null ||
    latest.turnId !== command.turnId ||
    thread.handedBackTurnId === command.turnId
  ) {
    return refuse("That answer is not from the thread's newest turn, or it is already recorded.");
  }
  return [
    {
      ...baseFor(thread.id),
      type: "thread.handed-back",
      payload: { threadId: thread.id, turnId: command.turnId, handedBackAt: command.createdAt },
    },
  ];
}

/** A linked computer confirmed cancels and stops (`thread.remote-cancels.delivered`). */
export function decideRemoteCancelsDelivered(
  parent: OrchestrationThread,
  command: CommandOf<"thread.remote-cancels.delivered">,
  baseFor: ChildEventBase,
): ChildThreadDecision {
  if (
    !(parent.childRequests.remoteCancels ?? []).some((entry) =>
      command.requestIds.includes(entry.requestId),
    )
  ) {
    return refuse("Those were already delivered.");
  }
  return [
    {
      ...baseFor(parent.id),
      type: "thread.remote-cancels-delivered",
      payload: {
        threadId: parent.id,
        requestIds: command.requestIds,
        createdAt: command.createdAt,
      },
    },
  ];
}

/**
 * On the child's computer: a message the parent's agent on another computer
 * sent this thread (`thread.remote-request.queue`), written and queued the
 * way `thread.child.send` writes into a local child. Only a thread that
 * computer's link started takes it.
 */
export function decideRemoteRequestQueue(
  thread: OrchestrationThread,
  command: CommandOf<"thread.remote-request.queue">,
  baseFor: ChildEventBase,
): ChildThreadDecision {
  const origin = thread.remoteOrigin ?? null;
  if (
    origin === null ||
    command.fromThread.kind !== "request" ||
    command.fromThread.environmentId !== origin.environmentId ||
    command.fromThread.threadId !== origin.threadId
  ) {
    return refuse("Only the thread that started this one can send it work.");
  }
  if (thread.archivedAt !== null) {
    return refuse("That thread is archived.");
  }
  const moving = movingChildRefusal(thread);
  if (moving !== null) return refuse(moving);
  if (thread.messages.some((message) => message.id === command.messageId)) {
    return refuse("That message was already sent.");
  }
  // Older senders send no ceiling: hold the request to the thread's access
  // now, or to the access the link started the thread with if narrower
  // (docs/design/agent-autonomy-no-limits.md, "Access", sequence 2).
  const requestCeiling =
    command.requestCeiling ??
    narrowerModeCeiling(origin.launchedAccess, {
      runtimeMode: thread.runtimeMode,
      interactionMode: thread.interactionMode,
    });
  const accessFields = {
    requestCeiling,
    ...(command.passBlocked === true ? { passBlocked: true as const } : {}),
  };
  return [
    {
      ...baseFor(thread.id),
      type: "thread.message-sent",
      payload: {
        threadId: thread.id,
        messageId: command.messageId,
        role: "user",
        text: command.text,
        attachments: [],
        fromThread: command.fromThread,
        ...accessFields,
        turnId: null,
        streaming: false,
        createdAt: command.createdAt,
        updatedAt: command.createdAt,
      },
    },
    {
      ...baseFor(thread.id),
      type: "thread.follow-up-queued",
      payload: {
        threadId: thread.id,
        followUp: {
          messageId: command.messageId,
          text: command.text,
          attachments: [],
          fromThread: command.fromThread,
          ...accessFields,
          ...steerFields(thread, command),
          runtimeMode: thread.runtimeMode,
          interactionMode: thread.interactionMode,
          createdAt: command.createdAt,
        },
      },
    },
  ];
}

/** Notes went out with an agent's turn (`thread.child-notes.delivered`). */
export function decideChildNotesDelivered(
  parent: OrchestrationThread,
  command: CommandOf<"thread.child-notes.delivered">,
  baseFor: ChildEventBase,
): ChildThreadDecision {
  if (
    !parent.childRequests.pendingNotes.some((note) => command.requestIds.includes(note.requestId))
  ) {
    return refuse("Those notes were already delivered.");
  }
  return [
    {
      ...baseFor(parent.id),
      type: "thread.child-notes-delivered",
      payload: {
        threadId: parent.id,
        requestIds: command.requestIds,
        createdAt: command.createdAt,
      },
    },
  ];
}

/**
 * Separate a thread from its parent's family, or put it back
 * (`thread.parent-attachment.set`). Separating cancels what its parent was
 * still owed from it, and takes back its reports still queued there.
 */
export function decideParentAttachmentSet(
  readModel: OrchestrationReadModel,
  child: OrchestrationThread,
  command: CommandOf<"thread.parent-attachment.set">,
  baseFor: ChildEventBase,
): ChildThreadDecision {
  if (child.parentThreadId === null) {
    return refuse("This thread was not started by another thread.");
  }
  if (child.attachedToParent === command.attached) {
    return refuse(
      command.attached ? "It is already in its family." : "It is already its own thread.",
    );
  }
  const parent = findThread(readModel, child.parentThreadId);
  const attachmentEvent: PlannedEvent = {
    ...baseFor(child.id),
    type: "thread.parent-attachment-set",
    payload: {
      threadId: child.id,
      attached: command.attached,
      attachmentEpoch: child.parentAttachmentEpoch + 1,
      at: command.createdAt,
    },
  };
  if (command.attached) {
    const refusal = childAttachRefusal(
      child,
      parent,
      attachedChildrenOf(readModel, child.id).length > 0,
    );
    if (refusal !== null) return refuse(refusal);
    // A family has no room for threads the user put under one of its children.
    if (placedThreadsUnder(readModel, child.id).length > 0) {
      return refuse(PLACEMENT_REFUSALS.hasThreads);
    }
    return [
      attachmentEvent,
      ...archivedPlacesCleared(readModel, child.id, baseFor, command.createdAt),
      // Back in its starter's family, it no longer sits where the user put it.
      ...((child.placedUnderThreadId ?? null) === null
        ? []
        : [
            {
              ...baseFor(child.id),
              type: "thread.placed" as const,
              payload: { threadId: child.id, underThreadId: null, at: command.createdAt },
            },
          ]),
    ];
  }
  return [
    attachmentEvent,
    ...separationEvents(readModel, baseFor, parent, child, command.createdAt),
  ];
}

/**
 * Whether `parent`'s agent still waits for `child`: an open request, a report
 * queued for the parent or one the child has yet to send, all of which making
 * the child its own thread would cancel.
 */
export const parentAwaitsChild = (parent: OrchestrationThread, child: OrchestrationThread) =>
  requestsFor(parent, child.id).length > 0 ||
  (child.childRequests.owedReports ?? []).length > 0 ||
  (parent.queuedFollowUps ?? []).some(
    (queued) => queued.fromThread?.kind === "report" && queued.fromThread.threadId === child.id,
  );

/**
 * Whether a message from `parent`'s agent is still queued in `child`. One
 * taken back since (the parent was wrapped or stopped) never runs while the
 * child is attached, but would once it is its own.
 */
export const parentMessageQueuedIn = (child: OrchestrationThread, parent: OrchestrationThread) =>
  (child.queuedFollowUps ?? []).some(
    (queued) => queued.fromThread?.kind === "request" && queued.fromThread.threadId === parent.id,
  );

/** Activity on a child that moved to another computer without its parent. */
export const MovedAloneActivityKind = "thread.moved-alone";

/**
 * A child that moved to another computer without its parent,
 * on the computer it left, in the
 * decision that records the move. Its copy here leaves the family, so the
 * parent never counts it as a child here; the parent's requests for it
 * settle as cancelled, with a note for its agent. When that computer kept it
 * the parent's child across the link (`keptParent`, its answer over the
 * link), the parent keeps it as a child there, as a thread it started there,
 * and reaches it over the link from now on. One that already came back here
 * before this computer heard it landed (`returned`) is never kept there: it
 * came back under the parent (`adopted`) or as a thread of its own (`own`).
 */
export function movedAloneEvents(
  readModel: OrchestrationReadModel,
  baseFor: ChildEventBase,
  child: OrchestrationThread,
  moved: {
    readonly target: { readonly environmentId: EnvironmentId; readonly label: string };
    readonly threadId: ThreadId;
    readonly keptParent: boolean;
    readonly returned?: "adopted" | "own" | undefined;
  },
  at: string,
): ReadonlyArray<PlannedEvent> {
  if (child.parentThreadId === null || !child.attachedToParent) return [];
  const parent = findThread(readModel, child.parentThreadId);
  const label = moved.target.label;
  const kept =
    moved.returned === undefined &&
    moved.keptParent &&
    parent !== null &&
    parent.deletedAt === null;
  const words =
    moved.returned === "adopted" && parent !== null
      ? `It moved to ${label} and back, and is still a thread of '${parent.title}' here.`
      : moved.returned !== undefined
        ? `It moved to ${label} and back, as a thread of its own.`
        : kept
          ? `It's still a thread of '${parent.title}', which reaches it on ${label}.`
          : `It's its own thread on ${label}, so the thread that started it can't reach it there.`;
  return [
    {
      ...baseFor(child.id),
      type: "thread.parent-attachment-set",
      payload: {
        threadId: child.id,
        attached: false,
        attachmentEpoch: child.parentAttachmentEpoch + 1,
        at,
      },
    },
    {
      ...baseFor(child.id),
      type: "thread.activity-appended",
      payload: {
        threadId: child.id,
        activity: {
          id: EventId.make(`moved-alone:${child.id}:${child.parentAttachmentEpoch + 1}`),
          tone: "info",
          kind: MovedAloneActivityKind,
          summary: words,
          payload: { parentThreadId: child.parentThreadId, targetLabel: label, kept },
          turnId: null,
          createdAt: at,
        },
      },
    },
    ...(parent === null
      ? []
      : settleOpenRequests(
          readModel,
          baseFor,
          parent,
          requestsFor(parent, child.id),
          "cancelled",
          at,
          (titles) =>
            moved.returned === "adopted"
              ? `${quotedList(titles)} moved to ${label} and back before it answered. Send it the message again.`
              : moved.returned !== undefined
                ? `${quotedList(titles)} moved to ${label} and back as its own thread, so its answer won't come back to you.`
                : kept
                  ? `${quotedList(titles)} moved to ${label} before it answered. Send it the message again there.`
                  : `${quotedList(titles)} moved to ${label} as its own thread, so its answer won't come back to you.`,
        )),
    ...(kept
      ? [
          {
            ...baseFor(parent.id),
            type: "thread.remote-child-updated" as const,
            payload: {
              threadId: parent.id,
              child: {
                environmentId: moved.target.environmentId,
                label,
                threadId: moved.threadId,
                // The name RemoteChildReactor gives an asker it can't name.
                handle: "Agent",
                title: child.title,
                attachmentEpoch: 0,
                cachedStatus: "idle",
                updatedAt: at,
              },
              updatedAt: at,
            },
          },
        ]
      : []),
  ];
}

/**
 * A thread this computer's agent started on another computer, back home,
 * on the parent, in the decision that
 * imports it as the parent's child here: the record of it on that computer
 * goes, and the requests still open for it there settle as cancelled (that
 * computer settles its side when the thread leaves it).
 */
export function cameHomeEvents(
  readModel: OrchestrationReadModel,
  baseFor: ChildEventBase,
  parent: OrchestrationThread,
  from: { readonly environmentId: EnvironmentId; readonly threadId: ThreadId },
  at: string,
): ReadonlyArray<PlannedEvent> {
  return remoteChildGoneEvents(
    readModel,
    baseFor,
    parent,
    from,
    at,
    (titles, label) =>
      `${quotedList(titles)} moved back to this computer before it answered from ${label}. Send it the message again here.`,
  );
}

/**
 * Threads a moved parent's agent started on the computer it moved to, which
 * that computer took back as the parent's children there (`adopted` on the
 * move's answer), on the parent's
 * read-only copy here, in the decision that records the move: their records
 * go, and the requests still open for them settle as cancelled.
 */
export function adoptedThereEvents(
  readModel: OrchestrationReadModel,
  baseFor: ChildEventBase,
  parent: OrchestrationThread,
  environmentId: EnvironmentId,
  threadIds: ReadonlyArray<ThreadId>,
  at: string,
): ReadonlyArray<PlannedEvent> {
  return [...new Set(threadIds)].flatMap((threadId) =>
    remoteChildGoneEvents(
      readModel,
      baseFor,
      parent,
      { environmentId, threadId },
      at,
      (titles, label) =>
        `${quotedList(titles)} is this thread's again on ${label}, so its answer won't come back here.`,
    ),
  );
}

/**
 * A parent's record of its child on a linked computer goes, and the
 * requests still open for it there settle as cancelled with `words`. None
 * when the parent holds no such record.
 */
function remoteChildGoneEvents(
  readModel: OrchestrationReadModel,
  baseFor: ChildEventBase,
  parent: OrchestrationThread,
  from: { readonly environmentId: EnvironmentId; readonly threadId: ThreadId },
  at: string,
  words: (titles: ReadonlyArray<string>, label: string) => string,
): ReadonlyArray<PlannedEvent> {
  const record = (parent.childRequests.remoteChildren ?? []).find(
    (entry) => entry.environmentId === from.environmentId && entry.threadId === from.threadId,
  );
  if (record === undefined) return [];
  const open = parent.childRequests.open.filter(
    (request) =>
      request.remote?.environmentId === from.environmentId &&
      (request.childThreadId === from.threadId || request.remote.threadId === from.threadId),
  );
  return [
    ...settleOpenRequests(readModel, baseFor, parent, open, "cancelled", at, (titles) =>
      words(titles, record.label),
    ),
    {
      ...baseFor(parent.id),
      type: "thread.remote-child-updated",
      payload: { threadId: parent.id, child: record, removed: true, updatedAt: at },
    },
  ];
}

/** Activity on a child whose parent moved to another computer without it. */
export const ParentMovedAwayActivityKind = "thread.parent-moved-away";

/**
 * A child that stays on this computer when its parent moves to another one:
 * it becomes its own thread, as a
 * separation makes it, and its timeline says why ("Its parent thread moved
 * to Windows PC, so this is its own thread now."). The parent can't reach it
 * from there.
 */
export function leftBehindEvents(
  readModel: OrchestrationReadModel,
  baseFor: ChildEventBase,
  parent: OrchestrationThread,
  child: OrchestrationThread,
  targetLabel: string,
  at: string,
): ReadonlyArray<PlannedEvent> {
  const words = `Its parent thread moved to ${targetLabel}, so this is its own thread now.`;
  return [
    {
      ...baseFor(child.id),
      type: "thread.parent-attachment-set",
      payload: {
        threadId: child.id,
        attached: false,
        attachmentEpoch: child.parentAttachmentEpoch + 1,
        at,
      },
    },
    ...separationEvents(readModel, baseFor, parent, child, at),
    {
      ...baseFor(child.id),
      type: "thread.activity-appended",
      payload: {
        threadId: child.id,
        activity: {
          id: EventId.make(`parent-moved-away:${child.id}:${child.parentAttachmentEpoch + 1}`),
          tone: "info",
          kind: ParentMovedAwayActivityKind,
          summary: words,
          payload: { parentThreadId: parent.id, targetLabel },
          turnId: null,
          createdAt: at,
        },
      },
    },
  ];
}

/** What the parent loses when `child` leaves its family. */
function separationEvents(
  readModel: OrchestrationReadModel,
  baseFor: ChildEventBase,
  parent: OrchestrationThread | null,
  child: OrchestrationThread,
  createdAt: string,
): ReadonlyArray<PlannedEvent> {
  if (parent === null) {
    return [];
  }
  return [
    ...settleOpenRequests(
      readModel,
      baseFor,
      parent,
      requestsFor(parent, child.id),
      "cancelled",
      createdAt,
      (titles) =>
        `The user made ${quotedList(titles)} its own thread, so its answer won't come back to you.`,
    ),
    ...unqueueReportsFrom(baseFor, parent, child.id, createdAt),
  ];
}

/**
 * Whether a child has work going: a turn, a start, background work its agent
 * waits on, or work it asked for. `running` also counts what keeps running
 * without its agent and dies with its runtime or terminal: background work
 * nobody waits on (a dev server) and a command still going in its terminal.
 * Ask for it where the thread is about to be stopped and its terminals
 * closed (archiving a parent's family). A thread's move waits on the same
 * pieces (threadMoveDecisions.ts, workWaits). A check-back is not work
 * here: it doesn't keep a thread from wrapping up or being reported idle.
 * Archiving, which stops the runtime it fires in, checks for one itself
 * (childArchivePlan).
 */
export function childHasLiveWork(
  thread: OrchestrationThread,
  options: {
    readonly running?: boolean;
    /** An earlier result can still alert while a scheduled check waits or runs. */
    readonly ignoreScheduledFollowUps?: boolean;
  } = {},
): boolean {
  const session = thread.session;
  const running = options.running === true;
  const latestTurnId = thread.latestTurn?.turnId ?? null;
  const scheduled = options.ignoreScheduledFollowUps ? thread.scheduledAttention : undefined;
  const queue = thread.queuedFollowUps ?? [];
  return (
    // Waiting on the user counts too: an approval, a question, a plan to act on.
    collectOpenPendingRequests(thread.activities, APPROVAL_ACTIVITY_KINDS).length > 0 ||
    countPendingUserInputs(thread.activities).pendingUserInputCount > 0 ||
    thread.proposedPlans.some(
      (plan) =>
        latestTurnId !== null &&
        plan.turnId === latestTurnId &&
        plan.implementedAt === null &&
        plan.dismissedAt === null,
    ) ||
    (thread.latestTurn?.state === "running" && latestTurnId !== scheduled?.turnId) ||
    ((session?.status === "running" || session?.status === "starting") &&
      (!scheduled ||
        (session.activeTurnId != null && session.activeTurnId !== scheduled.turnId))) ||
    hasBackgroundWork(session, running ? "room" : "awaited") ||
    (running && hasLiveCommandRun(thread.commandRuns)) ||
    (options.ignoreScheduledFollowUps
      ? queue.some((item) => item.scheduledTaskId == null)
      : queue.length > 0) ||
    hasLiveSideTurn(thread) ||
    isVerificationLive(thread.verification) ||
    thread.childRequests.open.length > 0
  );
}

/**
 * The shared "still going" test (`isStillGoing`, docs/design/
 * agent-autonomy-no-limits.md, "Stop") over a loaded thread: what Stop
 * targets, what "Stop N working threads" counts, and what holds a revert.
 */
export function threadIsStillGoing(thread: OrchestrationThread): boolean {
  const session = thread.session;
  const latestTurnId = thread.latestTurn?.turnId ?? null;
  return isStillGoing({
    turnInFlight:
      thread.latestTurn?.state === "running" ||
      session?.status === "running" ||
      session?.status === "starting",
    queuedCount: (thread.queuedFollowUps ?? []).length,
    waitsOnUser:
      collectOpenPendingRequests(thread.activities, APPROVAL_ACTIVITY_KINDS).length > 0 ||
      countPendingUserInputs(thread.activities).pendingUserInputCount > 0 ||
      thread.proposedPlans.some(
        (plan) =>
          latestTurnId !== null &&
          plan.turnId === latestTurnId &&
          plan.implementedAt === null &&
          plan.dismissedAt === null,
      ) ||
      hasPendingSettingsChange(thread.settingsRequests ?? []) ||
      hasPendingSecretRequest(thread.secretRequests ?? []) ||
      awaitingInvite(thread.agentRequests) !== undefined,
    backgroundWork: hasBackgroundWork(session, "room"),
    openRequestCount: thread.childRequests.open.length,
    waitsForReset: waitsForUsage(session),
    sideAnswerRunning: hasLiveSideTurn(thread),
    verificationRunning: isVerificationLive(thread.verification),
    checkBacks: thread.checkBacks,
  });
}

/**
 * The turn a parent's agent cut off with thread_stop is over as far as that
 * parent is concerned: it chose to end it, so nothing from it is owed back.
 * Recording it as handed back lets the child wrap itself once the interrupt
 * lands, like one whose answer went back. Only a turn that is running is
 * stamped: a finished turn the user started stays theirs to read, and a later
 * turn (a new thread_send, the user writing) is newer than the stamp.
 */
export function stoppedTurnHandedBack(
  baseFor: ChildEventBase,
  child: OrchestrationThread,
  createdAt: string,
): ReadonlyArray<PlannedEvent> {
  const turn = child.latestTurn;
  if (turn === null || turn.state !== "running" || child.handedBackTurnId === turn.turnId) {
    return [];
  }
  return [
    {
      ...baseFor(child.id),
      type: "thread.handed-back",
      payload: { threadId: child.id, turnId: turn.turnId, handedBackAt: createdAt },
    },
  ];
}

/**
 * The children on linked computers that still run something there (a dev
 * server left on after the answer, say), and aren't owed a stop already.
 */
const remoteChildrenRunning = (parent: OrchestrationThread) =>
  (parent.childRequests.remoteChildren ?? []).filter(
    (child) =>
      child.filing?.running === true && !owesRemoteStop(parent.childRequests, child.threadId),
  );

/**
 * Whether a Stop has to name the child to reach it there. Cancelling a request
 * that computer took stops its thread too. With none open there is nothing to
 * cancel, and one still on its way may be cancelled before it arrives, which
 * leaves what already ran there alone.
 */
const stoppedByName = (parent: OrchestrationThread, child: RemoteChildThread) => {
  if (owesRemoteStop(parent.childRequests, child.threadId)) return false;
  const asked = requestsFor(parent, child.threadId);
  return (
    asked.length === 0 ||
    (child.filing?.running === true &&
      !asked.some((request) => request.remote?.status === "accepted"))
  );
};

/** A child on a linked computer as its parent records it once told to stop. */
const stoppedRemoteChild = (
  baseFor: ChildEventBase,
  parent: OrchestrationThread,
  child: RemoteChildThread,
  createdAt: string,
): PlannedEvent => ({
  ...baseFor(parent.id),
  type: "thread.remote-child-updated",
  payload: {
    threadId: parent.id,
    child: {
      ...child,
      attachmentEpoch: child.attachmentEpoch + 1,
      // Until that computer says otherwise, so one Stop is sent, not one a click.
      ...(child.filing?.running === true ? { filing: { ...child.filing, running: false } } : {}),
      updatedAt: createdAt,
    },
    updatedAt: createdAt,
  },
});

/** The stop a linked computer is owed for a child itself, whatever was asked of it. */
const remoteStopQueued = (
  baseFor: ChildEventBase,
  parent: OrchestrationThread,
  child: RemoteChildThread,
  createdAt: string,
): PlannedEvent => ({
  ...baseFor(parent.id),
  type: "thread.remote-cancel-queued",
  payload: {
    threadId: parent.id,
    cancel: {
      requestId: ChildRequestId.make(`stop:${child.threadId}:${child.attachmentEpoch + 1}`),
      environmentId: child.environmentId,
      threadId: child.threadId,
      cancelRequest: false,
      stopThread: true,
      createdAt,
    },
    createdAt,
  },
});

/**
 * The user's Stop in a parent, for the children that still run something on a
 * linked computer. `decideChildDeliveriesStop` reaches one only through a
 * request that computer took; the rest are stopped by name. Children here that
 * are still going stop with their parent alike.
 */
export function remoteChildrenStopEvents(
  parent: OrchestrationThread,
  baseFor: ChildEventBase,
  createdAt: string,
): ReadonlyArray<PlannedEvent> {
  return remoteChildrenRunning(parent).flatMap((child) => [
    stoppedRemoteChild(baseFor, parent, child, createdAt),
    ...(stoppedByName(parent, child) ? [remoteStopQueued(baseFor, parent, child, createdAt)] : []),
  ]);
}

/**
 * Stop threads in a parent's family (`thread.children.stop`): the parent's
 * requests for them settle stopped, its agent hears of it at its next turn,
 * and each child's whole session is stopped (decided by the caller, which
 * appends `thread.session.stop` for every child returned).
 */
export function decideChildrenStop(
  readModel: OrchestrationReadModel,
  parent: OrchestrationThread,
  command: CommandOf<"thread.children.stop">,
  baseFor: ChildEventBase,
):
  | { readonly events: ReadonlyArray<PlannedEvent>; readonly childIds: ReadonlyArray<ThreadId> }
  | { readonly refusal: string } {
  const remoteChildren = parent.childRequests.remoteChildren ?? [];
  const isRemote = (id: ThreadId) => remoteChildren.some((entry) => entry.threadId === id);
  const running = remoteChildrenRunning(parent);
  const remoteTargets =
    command.childThreadIds === undefined
      ? remoteChildren.filter(
          (entry) => requestsFor(parent, entry.threadId).length > 0 || running.includes(entry),
        )
      : remoteChildren.filter((entry) => command.childThreadIds!.includes(entry.threadId));
  // Children still being set up have no thread yet: stopping one settles
  // its request, so its setup never makes it.
  const isPending = (id: ThreadId) =>
    findThread(readModel, id) === null && pendingChildRequest(parent, id) !== undefined;
  const pendingIds =
    command.childThreadIds === undefined
      ? parent.childRequests.open
          .map((request) => request.childThreadId)
          .filter((id, index, ids) => ids.indexOf(id) === index && isPending(id))
      : command.childThreadIds.filter((id) => !isRemote(id) && isPending(id));
  if (pendingIds.length > 0 && isAttachedChild(parent)) {
    return refuse("This thread was started by another thread, so it cannot stop threads itself.");
  }
  const hasOpenParentRequest = (child: OrchestrationThread) => {
    if (child.parentThreadId === null) return false;
    const owner = findThread(readModel, child.parentThreadId);
    return owner !== null && requestsFor(owner, child.id).length > 0;
  };
  const children: OrchestrationThread[] = [];
  const seenChildIds = new Set<ThreadId>();
  const addChild = (child: OrchestrationThread) => {
    if (seenChildIds.has(child.id)) return;
    seenChildIds.add(child.id);
    children.push(child);
  };
  if (command.childThreadIds === undefined) {
    // Stop's reach: every attached thread under parent, plus flagged loose
    // threads (reportBack: false not yet written in by the user), that is
    // still going or has an open request on its parent.
    for (const { thread: member } of stopReachOf(readModel.threads, parent.id)) {
      if (member.archivedAt !== null) continue;
      if (threadIsStillGoing(member) || hasOpenParentRequest(member)) {
        addChild(member);
      }
    }
  } else {
    for (const id of command.childThreadIds.filter(
      (entry) => !isRemote(entry) && !pendingIds.includes(entry),
    )) {
      const child = findThread(readModel, id);
      const refusal = ownChildRefusal(parent, child);
      if (refusal !== null || child === null) {
        return refuse(refusal?.detail ?? "That thread is gone.");
      }
      addChild(child);
      for (const { thread: member } of stopReachOf(readModel.threads, child.id)) {
        if (member.archivedAt !== null) continue;
        if (threadIsStillGoing(member) || hasOpenParentRequest(member)) {
          addChild(member);
        }
      }
    }
  }
  if (remoteTargets.length > 0 && isAttachedChild(parent)) {
    return refuse("This thread was started by another thread, so it cannot stop threads itself.");
  }
  if (children.length === 0 && remoteTargets.length === 0 && pendingIds.length === 0) {
    return refuse("None of its threads are working.");
  }
  const stoppedIds = new Set([
    ...children.map((child) => child.id),
    ...remoteTargets.map((entry) => entry.threadId),
    ...pendingIds,
  ]);
  const remoteRequests = parent.childRequests.open.filter(
    (request) => request.remote !== undefined && stoppedIds.has(request.childThreadId),
  );
  // Settle open requests on every parent whose child is being stopped
  // (walking from parent down covers both direct children and any nested ones).
  const ownersWithStoppedChildren = [
    parent,
    ...children.filter((child) =>
      child.childRequests.open.some((request) => stoppedIds.has(request.childThreadId)),
    ),
  ];
  return {
    events: [
      ...ownersWithStoppedChildren.flatMap((owner) =>
        settleOpenRequests(
          readModel,
          baseFor,
          owner,
          owner.childRequests.open.filter((request) => stoppedIds.has(request.childThreadId)),
          "stopped",
          command.createdAt,
          (titles) =>
            `${quotedList(titles)} ${titles.length === 1 ? "was" : "were"} stopped, so no answer will come back.`,
        ),
      ),
      // An answer an attached child gave just before it was stopped does not
      // come back either: queued ones are taken back, and one already on its
      // way to a turn is cut off by moving the child's attachment epoch. A
      // loose thread (stopsWithParent) was never attached and reports to nobody.
      ...children.flatMap((child): ReadonlyArray<PlannedEvent> => {
        if (!child.attachedToParent) {
          return [];
        }
        const owner =
          child.parentThreadId === null ? null : findThread(readModel, child.parentThreadId);
        return [
          ...(owner !== null
            ? unqueueReportsFrom(baseFor, owner, child.id, command.createdAt)
            : []),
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
        ];
      }),
      // A child on a linked computer: the same, kept on the parent, and its
      // computer is told to drop the requests and stop its session.
      ...remoteCancelEvents(baseFor, parent, remoteRequests, command.createdAt, true),
      ...remoteTargets.flatMap((entry): ReadonlyArray<PlannedEvent> => [
        ...unqueueReportsFrom(baseFor, parent, entry.threadId, command.createdAt),
        stoppedRemoteChild(baseFor, parent, entry, command.createdAt),
        ...(stoppedByName(parent, entry)
          ? [remoteStopQueued(baseFor, parent, entry, command.createdAt)]
          : []),
      ]),
    ],
    childIds: children.map((child) => child.id),
  };
}

/**
 * Stop in a parent, or the parent was wrapped or archived: no answer asked
 * for so far comes back. The delivery epoch moves (catching a report already
 * on its way to a turn), every open request settles, and reports still
 * queued are taken back. The children keep running.
 */
export function decideChildDeliveriesStop(
  readModel: OrchestrationReadModel,
  parent: OrchestrationThread,
  baseFor: ChildEventBase,
  createdAt: string,
  cause: "stopped" | "wrapped" | "archived",
): ReadonlyArray<PlannedEvent> {
  const open = parent.childRequests.open;
  // Stop's chain stop already takes back every message agents queued, these
  // reports included; wrapping and archiving have no chain stop to do it.
  const unqueueReports = cause !== "stopped";
  const hasQueuedReports = (parent.queuedFollowUps ?? []).some(
    (queued) => queued.fromThread?.kind === "report",
  );
  // A report already taken off the queue and being prepared leaves nothing
  // open and nothing queued; while the thread has a family the epoch moves
  // anyway, so that report is caught before it is sent. A thread that was
  // never made left no family, only its report.
  if (
    open.length === 0 &&
    !hasQueuedReports &&
    attachedChildrenOf(readModel, parent.id).length === 0 &&
    (parent.childRequests.remoteChildren ?? []).length === 0 &&
    !parent.messages.some((message) => message.fromThread?.neverMade === true)
  ) {
    return [];
  }
  const outcome: ChildRequestOutcome = cause === "stopped" ? "stopped" : "cancelled";
  const why =
    cause === "stopped"
      ? "The user stopped you."
      : cause === "wrapped"
        ? "The user wrapped up this thread."
        : "The user archived this thread.";
  return [
    {
      ...baseFor(parent.id),
      type: "thread.child-deliveries-cancelled",
      payload: {
        threadId: parent.id,
        deliveryEpoch: parent.childRequests.deliveryEpoch + 1,
        createdAt,
      },
    },
    ...settleOpenRequests(
      readModel,
      baseFor,
      parent,
      open,
      outcome,
      createdAt,
      (titles) =>
        `${why} ${quotedList(titles)} ${titles.length === 1 ? "keeps" : "keep"} running unless stopped, but no answer will come back to you.`,
    ),
    // Threads on linked computers are told too, and stopped there: nothing
    // here shows them working.
    ...remoteCancelEvents(baseFor, parent, open, createdAt, true),
    ...(unqueueReports ? unqueueReportsFrom(baseFor, parent, null, createdAt) : []),
  ];
}

/**
 * A parent's request messages taken back in its child before they ran (the
 * user unqueued one, or Stop in the child): those requests can never be
 * answered, so they settle cancelled and the asking agent hears of it.
 */
export function settleParentRequestsForUnqueued(
  readModel: OrchestrationReadModel,
  child: OrchestrationThread,
  messageIds: ReadonlyArray<MessageId>,
  baseFor: ChildEventBase,
  createdAt: string,
): ReadonlyArray<PlannedEvent> {
  if (child.parentThreadId === null || messageIds.length === 0) {
    return [];
  }
  const parent = findThread(readModel, child.parentThreadId);
  if (parent === null) {
    return [];
  }
  const requests = parent.childRequests.open.filter(
    (request) => request.childThreadId === child.id && messageIds.includes(request.childMessageId),
  );
  return settleOpenRequests(
    readModel,
    baseFor,
    parent,
    requests,
    "cancelled",
    createdAt,
    (titles) => `Your message to ${quotedList(titles)} was taken back before it ran.`,
  );
}

/**
 * A thread is deleted. A parent's family is separated (or, with
 * `withChildren`, deleted by the caller); a child's open requests on its
 * parent are cancelled and its queued reports taken back, whether or not it
 * reports back, so an open start never outlives its thread (a start without
 * a thread is one never made).
 */
export function childDeletionEvents(
  readModel: OrchestrationReadModel,
  thread: OrchestrationThread,
  baseFor: ChildEventBase,
  createdAt: string,
  withChildren: boolean,
  verb: "deleted" | "archived" = "deleted",
  deletedChildIds?: ReadonlySet<ThreadId>,
): ReadonlyArray<PlannedEvent> {
  // Children deleted along with it need nothing; the rest (all of them, or
  // with `withChildren` the archived ones, or with `deletedChildIds` any not
  // named in the list) are separated.
  const familyEvents = attachedChildrenOf(readModel, thread.id)
    .filter((child) =>
      deletedChildIds !== undefined
        ? !deletedChildIds.has(child.id)
        : !withChildren || child.archivedAt !== null,
    )
    .map((child): PlannedEvent => ({
      ...baseFor(child.id),
      type: "thread.parent-attachment-set",
      payload: {
        threadId: child.id,
        attached: false,
        attachmentEpoch: child.parentAttachmentEpoch + 1,
        at: createdAt,
      },
    }));
  const parent =
    thread.parentThreadId !== null ? findThread(readModel, thread.parentThreadId) : null;
  return [
    ...familyEvents,
    ...(parent !== null
      ? [
          ...settleOpenRequests(
            readModel,
            baseFor,
            parent,
            requestsFor(parent, thread.id),
            "cancelled",
            createdAt,
            (titles) => `The user ${verb} ${quotedList(titles)}, so no answer will come back.`,
          ),
          ...unqueueReportsFrom(baseFor, parent, thread.id, createdAt),
        ]
      : []),
  ];
}

/**
 * What archiving a parent does to its family: settled children archive with
 * it (stamped, so unarchiving the parent brings them back), live ones are
 * separated first and keep running on their own.
 */
export function childArchivePlan(
  readModel: OrchestrationReadModel,
  parent: OrchestrationThread,
): {
  readonly archive: ReadonlyArray<OrchestrationThread>;
  readonly separate: ReadonlyArray<OrchestrationThread>;
} {
  const children = attachedChildrenOf(readModel, parent.id).filter(
    (child) => child.archivedAt === null,
  );
  // A child its parent still has a request open for is at work for it, even
  // one with nothing running yet because it is still being set up. Archiving
  // stops a child's runtime and closes its terminals, so a dev server or a
  // command still going in its terminal keeps it out too, and so does a
  // check-back its agent set that would die with the runtime: unarchiving
  // brings the thread back, not the promise to come back.
  const live = (child: OrchestrationThread) =>
    childHasLiveWork(child, { running: true }) ||
    requestsFor(parent, child.id).length > 0 ||
    holdsRuntimeCheckBack(child);
  return {
    archive: children.filter((child) => !live(child)),
    separate: children.filter(live),
  };
}

/**
 * Why a parent's agent can't wrap up `child` (thread_wrap), or null. Only a
 * thread `parent` started that is still attached to it, and only once nothing
 * runs in it, waits on the user or is owed to `parent`, so a wrap never files
 * away work still going. The decider applies it to a
 * `thread.done-override.set` carrying `byParentAgent`; the handler reads it
 * first for a precise outcome.
 */
export function agentWrapRefusal(
  parent: Pick<OrchestrationThread, "id" | "childRequests"> | null,
  child: OrchestrationThread,
): { readonly kind: "not_yours" | "refused" | "working"; readonly detail: string } | null {
  if (parent === null || child.parentThreadId !== parent.id) {
    return {
      kind: "not_yours",
      detail: "That is not a thread you started. You can only wrap up your own threads.",
    };
  }
  if (!child.attachedToParent) {
    return {
      kind: "not_yours",
      detail: "The user made that thread its own, so it's theirs to wrap up.",
    };
  }
  if (child.archivedAt !== null) {
    return { kind: "refused", detail: "That thread is archived." };
  }
  if (
    childHasLiveWork(child) ||
    (child.childRequests.owedReports ?? []).length > 0 ||
    hasPendingSettingsChange(child.settingsRequests ?? []) ||
    hasPendingSecretRequest(child.secretRequests ?? []) ||
    awaitingInvite(child.agentRequests) !== undefined ||
    parent.childRequests.open.some((request) => request.childThreadId === child.id)
  ) {
    return {
      kind: "working",
      detail: `'${child.title}' is still working or waiting for the user. Wait for its reply, or stop it with thread_stop first.`,
    };
  }
  // The user has been talking to it since its work for the parent: an answer
  // they may not have read is theirs, not the parent's agent's, to put away.
  if (personWroteSince(child, child.handedBackAt ?? child.createdAt)) {
    return {
      kind: "refused",
      detail: `The user has been writing to '${child.title}' since, so it's theirs to wrap up.`,
    };
  }
  return null;
}

/**
 * Whether a person sent this message from the app (they typed it, or their
 * signed-in device sent it), never an agent, another thread, a scheduled run,
 * an automatic fix or a continue after a usage limit.
 */
export const personWrote = (message: {
  readonly composer?: unknown;
  readonly sentFrom?: unknown;
}): boolean => message.composer !== undefined || message.sentFrom !== undefined;

/** Whether a person wrote to `thread` after `since` (personWrote). */
export const personWroteSince = (
  thread: Pick<OrchestrationThread, "messages">,
  since: string,
): boolean => {
  const after = Date.parse(since);
  return thread.messages.some(
    (message) =>
      message.role === "user" && personWrote(message) && Date.parse(message.createdAt) > after,
  );
};

/** The children an unarchive of `parent` brings back: those its archive took along. */
export const childrenArchivedWith = (
  readModel: OrchestrationReadModel,
  parent: OrchestrationThread,
) =>
  parent.archivedAt === null
    ? []
    : readModel.threads.filter(
        (thread) =>
          thread.deletedAt === null &&
          thread.parentThreadId === parent.id &&
          thread.archivedAt !== null &&
          thread.archivedWithParentAt === parent.archivedAt,
      );

/**
 * Whether a revert would land work out from under a family: a parent with
 * requests or reports still owed, or a child working on its parent's request.
 */
export function childRevertRefusal(
  readModel: OrchestrationReadModel,
  thread: OrchestrationThread,
): string | null {
  // Any attached thread under this one that is still going (by Stop's test,
  // excluding loose threads which report to nobody) can still wake it about
  // work a revert would take back (docs/design/agent-autonomy-no-limits.md).
  if (
    thread.childRequests.open.length > 0 ||
    (thread.queuedFollowUps ?? []).some((queued) => queued.fromThread?.kind === "report") ||
    attachedDescendantsOf(readModel.threads, thread.id).some(
      ({ thread: child }) => child.archivedAt === null && threadIsStillGoing(child),
    )
  ) {
    return "Finish or stop its threads first: their answers are about work a revert would take back.";
  }
  if (thread.parentThreadId !== null && thread.attachedToParent) {
    const parent = findThread(readModel, thread.parentThreadId);
    if (parent !== null && requestsFor(parent, thread.id).length > 0) {
      return "This thread is working on its parent's request. Let it finish, or stop it first.";
    }
  }
  return null;
}

/**
 * A queued report whose delivery was cancelled after it was queued (Stop,
 * wrap, the child separated or gone): sending it is refused and it is taken
 * back instead.
 */
export function isStaleReport(
  readModel: OrchestrationReadModel,
  parent: OrchestrationThread,
  origin: OrchestrationQueuedFollowUp["fromThread"],
): boolean {
  if (origin === undefined || origin.kind !== "report") {
    return false;
  }
  return isCancelledReport(parent, origin, findThread(readModel, origin.threadId));
}

/**
 * Whether a report's delivery was cancelled since it was queued: Stop or a
 * wrap moved the parent's epoch, or its child was separated or is gone.
 * `child` is the report's thread on this computer, null when there is none.
 * A child on a linked computer isn't here, so the parent's record of it
 * decides; a child that was never made has only the epoch to go by.
 */
export function isCancelledReport(
  parent: Pick<OrchestrationThread, "id" | "childRequests">,
  origin: NonNullable<OrchestrationQueuedFollowUp["fromThread"]>,
  child: Pick<
    OrchestrationThread,
    "deletedAt" | "parentThreadId" | "attachedToParent" | "parentAttachmentEpoch"
  > | null,
): boolean {
  if (origin.environmentId !== undefined) {
    return isStaleRemoteReport(parent, origin);
  }
  if (origin.deliveryEpoch !== parent.childRequests.deliveryEpoch) {
    return true;
  }
  if (origin.neverMade === true) {
    return false;
  }
  return (
    child === null ||
    child.deletedAt !== null ||
    child.parentThreadId !== parent.id ||
    !child.attachedToParent ||
    origin.attachmentEpoch !== child.parentAttachmentEpoch
  );
}

/**
 * A report from a child on a linked computer whose delivery was cancelled
 * since it was queued: Stop or a wrap moved the epoch, or the parent stopped
 * that child (its attachment epoch moved). The parent's own record of the
 * child decides, since the child isn't here.
 */
function isStaleRemoteReport(
  parent: Pick<OrchestrationThread, "childRequests">,
  origin: NonNullable<OrchestrationQueuedFollowUp["fromThread"]>,
): boolean {
  const remoteChild = remoteChildOf(parent.childRequests, origin.threadId);
  return (
    origin.deliveryEpoch !== parent.childRequests.deliveryEpoch ||
    (remoteChild !== undefined &&
      (remoteChild.environmentId !== origin.environmentId ||
        origin.attachmentEpoch !== remoteChild.attachmentEpoch)) ||
    (remoteChild === undefined && (origin.attachmentEpoch ?? 0) !== 0)
  );
}

/** The text an answer is delivered as: the child's last reply, clipped like a hand-off's. */
export const childReportText = (text: string | undefined) => handOffReplyText(text);

/** Whether an entry is agent traffic, which never changes the thread's settings when sent. */
export const isAgentQueued = (queued: {
  readonly fromAgent?: unknown;
  readonly fromThread?: unknown;
}) => isAgentOrigin(queued);

export { isAttachedChild, withinModeCeiling };
