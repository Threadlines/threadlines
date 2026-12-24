/**
 * Room tools: the decider's side of requests one room agent makes of another.
 * Each function returns the events to
 * plan, or a refusal to report. The rules for who may ask live in
 * `@threadlines/shared/roomAgentRequests`, shared with the room MCP server.
 */
import {
  MAX_LIVE_SIDE_TURNS,
  MessageId,
  type OrchestrationAgentRequest,
  type OrchestrationCommand,
  type OrchestrationEvent,
  type OrchestrationQueuedFollowUp,
  type OrchestrationSideTurn,
  type OrchestrationSideTurnOutcome,
  type OrchestrationThread,
  type OrchestrationThreadParticipant,
  type RoomAgentRef,
  type RoomAgentRequestId,
  type RoomAgentRequestOutcome,
  type SideTurnId,
} from "@threadlines/contracts";
import {
  agentInviteAcceptRefusal,
  agentInviteRefusal,
  agentRequestRefusal,
  isAgentOrigin,
} from "@threadlines/shared/roomAgentRequests";
import {
  activeParticipants,
  findActiveParticipantByHandle,
  hasAgentRecords,
  isRoomThread,
  isValidParticipantId,
  roomAgentKey,
  sessionSlotParticipantId,
} from "@threadlines/shared/threadParticipants";
import {
  liveSideTurnForRequest,
  liveSideTurns,
  sideTurnStartRefusal,
} from "@threadlines/shared/sideTurns";
import { sameProviderOptionSelections } from "@threadlines/shared/model";
import { currentAgentModel, messageAgentModels, sentAgentModel } from "./messageAgentModels.ts";

type PlannedEvent = Omit<OrchestrationEvent, "sequence">;
type EventBase = () => Omit<OrchestrationEvent, "sequence" | "type" | "payload">;
type CommandOf<Type extends OrchestrationCommand["type"]> = Extract<
  OrchestrationCommand,
  { readonly type: Type }
>;

/** How much of a reply or an answer goes back to the agent that asked for it. */
export const AGENT_REPLY_CHAR_LIMIT = 24_000;

const NO_REPLY_TEXT = "(The agent finished without writing a reply.)";

/** A hand-off's reply as the agent that handed off receives it. */
export function handOffReplyText(text: string | undefined): string {
  const trimmed = text?.trim() ?? "";
  if (trimmed.length === 0) {
    return NO_REPLY_TEXT;
  }
  return trimmed.length > AGENT_REPLY_CHAR_LIMIT
    ? `${trimmed.slice(0, AGENT_REPLY_CHAR_LIMIT)} [clipped; the full reply is in the chat]`
    : trimmed;
}

/**
 * A side answer (to an ask, a review or an invite) as the agent that asked
 * receives it, in its tool call or as a reply. The answer is everything the
 * answering agent wrote, progress notes first and its conclusion last, so a
 * long one loses its start rather than its conclusion.
 */
export function clipSideAnswer(text: string): { readonly text: string; readonly clipped: boolean } {
  const trimmed = text.trim();
  return trimmed.length > AGENT_REPLY_CHAR_LIMIT
    ? {
        text: `[earlier part clipped; the full answer is in the chat]\n${trimmed.slice(-AGENT_REPLY_CHAR_LIMIT).trimStart()}`,
        clipped: true,
      }
    : { text: trimmed, clipped: false };
}

/** A side answer that comes back as a reply message; see clipSideAnswer. */
export function sideAnswerReplyText(text: string | undefined): string {
  const clipped = clipSideAnswer(text ?? "").text;
  return clipped.length === 0 ? NO_REPLY_TEXT : clipped;
}

/** Events to plan, or why the command is refused. */
export type AgentRequestDecision = ReadonlyArray<PlannedEvent> | { readonly refusal: string };

const refuse = (refusal: string) => ({ refusal });

const findOpenRequest = (thread: OrchestrationThread, requestId: RoomAgentRequestId) =>
  thread.agentRequests.open.find((request) => request.requestId === requestId);

const isPresent = (thread: OrchestrationThread, agent: RoomAgentRef) =>
  agent.participantId === null ||
  activeParticipants(thread).some((participant) => participant.id === agent.participantId);

const settledEvent = (
  base: EventBase,
  thread: OrchestrationThread,
  request: OrchestrationAgentRequest,
  outcome: RoomAgentRequestOutcome,
  settledAt: string,
  error?: string,
): PlannedEvent => ({
  ...base(),
  type: "thread.agent-request-settled",
  payload: {
    threadId: thread.id,
    requestId: request.requestId,
    requestMessageId: request.requestMessageId,
    outcome,
    ...(request.kind === "hand_off" && (request.status === "pending" || request.status === "queued")
      ? { notSent: true as const }
      : {}),
    ...(error !== undefined ? { error } : {}),
    settledAt,
  },
});

/** An agent's request: its message, its record, and for asks and reviews its side answer. */
export function decideAgentRequestSubmit(
  thread: OrchestrationThread,
  command: CommandOf<"thread.agent-request.submit">,
  base: EventBase,
): AgentRequestDecision {
  if (command.kind === "invite") {
    return decideAgentInviteSubmit(thread, command, base);
  }
  if (command.invite !== undefined) {
    return refuse("Only an invite brings in another agent.");
  }
  if (!isRoomThread(thread)) {
    return refuse("Only a room has other agents to ask.");
  }
  const refusal = agentRequestRefusal(thread, command);
  if (refusal !== null) {
    return refuse(refusal.detail);
  }
  if (findOpenRequest(thread, command.requestId) !== undefined) {
    return refuse(`Request '${command.requestId}' was already made.`);
  }
  if (thread.messages.some((message) => message.id === command.message.messageId)) {
    return refuse(`Message '${command.message.messageId}' was already sent.`);
  }
  const answersOnTheSide = command.kind !== "hand_off";
  if (answersOnTheSide) {
    // The id ends up in the side runtime's session key; see threadParticipants.
    if (command.sideTurnId === undefined || !isValidParticipantId(command.sideTurnId)) {
      return refuse("An ask or a review needs a side answer id that is a UUID.");
    }
    const sideTurnId = command.sideTurnId;
    if (thread.messages.some((message) => message.sideTurnId === sideTurnId)) {
      return refuse(`Side answer '${sideTurnId}' was already asked.`);
    }
    if (thread.voiceActive === true) {
      return refuse("Voice is on. Agents cannot ask each other while it is.");
    }
  } else if (command.sideTurnId !== undefined) {
    return refuse("A hand-off has no side answer.");
  }
  if ((command.kind === "review") !== (command.reviewInput !== undefined)) {
    return refuse("A review, and only a review, carries its captured input.");
  }
  if (command.batchId !== undefined && command.kind !== "review") {
    return refuse("Only reviews are asked of several agents at once.");
  }
  const target =
    command.to.participantId === null
      ? null
      : (activeParticipants(thread).find((entry) => entry.id === command.to.participantId) ?? null);
  const messageSent: PlannedEvent = {
    ...base(),
    type: "thread.message-sent",
    payload: {
      threadId: thread.id,
      messageId: command.message.messageId,
      role: "user",
      text: command.message.text,
      attachments: [],
      participantId: command.to.participantId,
      ...(command.sideTurnId !== undefined ? { sideTurnId: command.sideTurnId } : {}),
      fromAgent: command.from,
      requestId: command.requestId,
      requestKind: command.kind,
      agentModels: messageAgentModels(thread, [
        {
          participantId: command.from.participantId,
          modelSelection: sentAgentModel(thread, command.from.participantId),
        },
        {
          participantId: command.to.participantId,
          modelSelection: currentAgentModel(thread, command.to.participantId),
        },
      ]),
      ...(command.reviewInput !== undefined ? { reviewInput: command.reviewInput } : {}),
      turnId: null,
      streaming: false,
      createdAt: command.createdAt,
      updatedAt: command.createdAt,
    },
  };
  const submitted: PlannedEvent = {
    ...base(),
    type: "thread.agent-request-submitted",
    payload: {
      threadId: thread.id,
      request: {
        requestId: command.requestId,
        kind: command.kind,
        from: command.from,
        to: command.to,
        callerTurnId: command.callerTurnId,
        chainEpoch: command.chainEpoch,
        // A hand-off waits for the turn that made it to complete.
        status: answersOnTheSide ? "running" : "pending",
        requestMessageId: command.message.messageId,
        ...(command.sideTurnId !== undefined ? { sideTurnId: command.sideTurnId } : {}),
        ...(command.batchId !== undefined ? { batchId: command.batchId } : {}),
        ...(command.kind === "review" && command.replyAsMessage ? { replyAsMessage: true } : {}),
        ...(command.waitDeadlineAt !== undefined ? { waitDeadlineAt: command.waitDeadlineAt } : {}),
        createdAt: command.createdAt,
      },
    },
  };
  if (!answersOnTheSide || command.sideTurnId === undefined) {
    return [messageSent, submitted];
  }
  const sideTurn: OrchestrationSideTurn = {
    sideTurnId: command.sideTurnId,
    participantId: command.to.participantId,
    messageId: command.message.messageId,
    status: "starting",
    startedAt: command.createdAt,
    kind: command.kind === "review" ? "review" : "ask",
    askedBy: command.from,
    requestId: command.requestId,
  };
  return [
    messageSent,
    submitted,
    {
      ...base(),
      type: "thread.side-turn-started",
      payload: {
        threadId: thread.id,
        sideTurn,
        modelSelection: target?.modelSelection ?? thread.modelSelection,
      },
    },
  ];
}

/** The review message an accepted invite's side answer answers. */
export const inviteReviewMessageId = (requestId: RoomAgentRequestId) =>
  MessageId.make(`invite-review:${requestId}`);

/**
 * The message a side answer comes back to its caller as: an invite's review,
 * or an ask's or review's answer that outran its call.
 */
export const sideAnswerReplyMessageId = (
  request: Pick<OrchestrationAgentRequest, "kind" | "requestId">,
) => MessageId.make(`${request.kind}-reply:${request.requestId}`);

/** What the caller gets when a side answer it was promised never came. */
function missingAnswerReplyText(error: string | undefined): string {
  return error === undefined ? "(No answer came.)" : `(No answer came: ${error})`;
}

/** Why a request the previous server process had running ended. */
export const RESTART_CUT_ERROR = "The server restarted before this finished.";
/** The same for an accepted review that still waited for its turn. */
const RESTART_CUT_WAITING_ERROR = "The server restarted before this review started.";

/** A queued message telling an agent that a restart cut off the review it waits for. */
export const isRestartNotice = (
  queued: Pick<OrchestrationQueuedFollowUp, "requestId" | "text">,
): boolean =>
  queued.requestId !== undefined &&
  (queued.text === missingAnswerReplyText(RESTART_CUT_ERROR) ||
    queued.text === missingAnswerReplyText(RESTART_CUT_WAITING_ERROR));

/**
 * An agent asks the user to bring in an agent the thread does not have, for
 * an independent review. The agent is
 * recorded as a guest in the same step, so its review keeps an author. The
 * invite waits for the user, unless `autoChoice` (the "without asking"
 * setting) decides it now.
 */
function decideAgentInviteSubmit(
  thread: OrchestrationThread,
  command: CommandOf<"thread.agent-request.submit">,
  base: EventBase,
): AgentRequestDecision {
  const invite = command.invite;
  if (invite === undefined) {
    return refuse("An invite names the agent it brings in.");
  }
  const refusal = agentInviteRefusal(thread, {
    from: command.from,
    callerTurnId: command.callerTurnId,
    chainEpoch: command.chainEpoch,
  });
  if (refusal !== null) {
    return refuse(refusal.detail);
  }
  const guestId = command.to.participantId;
  // The id ends up in the side runtime's session key; see threadParticipants.
  if (guestId === null || !isValidParticipantId(guestId)) {
    return refuse("An invite brings in a new agent, named by a UUID.");
  }
  // The same model invited again reviews as the guest it was before, under
  // the same name; a fresh review all the same, with the options (reasoning)
  // this invite names.
  const earlierGuest = thread.participants.find((participant) => participant.id === guestId);
  if (
    earlierGuest !== undefined &&
    (earlierGuest.guest !== true ||
      earlierGuest.handle !== invite.guest.handle ||
      earlierGuest.modelSelection.instanceId !== invite.guest.modelSelection.instanceId ||
      earlierGuest.modelSelection.model !== invite.guest.modelSelection.model)
  ) {
    return refuse(`Agent '${guestId}' is already in this thread.`);
  }
  const namesake = findActiveParticipantByHandle(thread, invite.guest.handle);
  if (namesake !== undefined && namesake.id !== guestId) {
    return refuse(`An agent called ${invite.guest.handle} is already in this thread.`);
  }
  if (findOpenRequest(thread, command.requestId) !== undefined) {
    return refuse(`Request '${command.requestId}' was already made.`);
  }
  if (
    thread.messages.some(
      (message) =>
        message.id === command.message.messageId ||
        message.id === inviteReviewMessageId(command.requestId),
    )
  ) {
    return refuse(`Message '${command.message.messageId}' was already sent.`);
  }
  const sideTurnId = command.sideTurnId;
  if (sideTurnId === undefined || !isValidParticipantId(sideTurnId)) {
    return refuse("An invite needs a side answer id that is a UUID.");
  }
  if (thread.messages.some((message) => message.sideTurnId === sideTurnId)) {
    return refuse(`Side answer '${sideTurnId}' was already asked.`);
  }
  if (command.reviewInput === undefined) {
    return refuse("An invite carries the changes its review is of.");
  }
  const guest: OrchestrationThreadParticipant =
    earlierGuest === undefined
      ? {
          id: guestId,
          handle: invite.guest.handle,
          modelSelection: invite.guest.modelSelection,
          joinedAt: command.createdAt,
          leftAt: command.createdAt,
          guest: true,
        }
      : { ...earlierGuest, modelSelection: invite.guest.modelSelection };
  const optionsChanged =
    earlierGuest !== undefined &&
    !sameProviderOptionSelections(
      earlierGuest.modelSelection.options,
      invite.guest.modelSelection.options,
    );
  const request: OrchestrationAgentRequest = {
    requestId: command.requestId,
    kind: "invite",
    from: command.from,
    to: command.to,
    callerTurnId: command.callerTurnId,
    chainEpoch: command.chainEpoch,
    status:
      invite.autoChoice === undefined
        ? "awaiting_user"
        : sideTurnStartRefusal(thread, command.to.participantId ?? null) !== null
          ? "queued"
          : "running",
    requestMessageId: command.message.messageId,
    sideTurnId,
    createdAt: command.createdAt,
  };
  const recorded: ReadonlyArray<PlannedEvent> = [
    ...(earlierGuest === undefined
      ? [
          {
            ...base(),
            type: "thread.participant-added" as const,
            payload: { threadId: thread.id, participant: guest, updatedAt: command.createdAt },
          },
        ]
      : optionsChanged
        ? [
            {
              ...base(),
              type: "thread.participant-updated" as const,
              payload: {
                threadId: thread.id,
                participantId: guestId,
                modelSelection: guest.modelSelection,
                updatedAt: command.createdAt,
              },
            },
          ]
        : []),
    {
      ...base(),
      type: "thread.message-sent",
      payload: {
        threadId: thread.id,
        messageId: command.message.messageId,
        role: "user",
        text: command.message.text,
        attachments: [],
        participantId: guestId,
        fromAgent: command.from,
        requestId: command.requestId,
        requestKind: "invite",
        agentModels: messageAgentModels(thread, [
          {
            participantId: command.from.participantId,
            modelSelection: sentAgentModel(thread, command.from.participantId),
          },
          { participantId: guestId, modelSelection: guest.modelSelection },
        ]),
        reviewInput: command.reviewInput,
        invite: {
          reason: invite.reason,
          suggestion: invite.suggestion,
          billing: invite.billing,
          ...(invite.autoChoice !== undefined
            ? { choice: invite.autoChoice, automatic: true }
            : {}),
        },
        turnId: null,
        streaming: false,
        createdAt: command.createdAt,
        updatedAt: command.createdAt,
      },
    },
    {
      ...base(),
      type: "thread.agent-request-submitted",
      payload: { threadId: thread.id, request },
    },
  ];
  if (invite.autoChoice === undefined) {
    return recorded;
  }
  return [
    ...recorded,
    ...inviteAcceptedEvents({
      thread,
      request,
      guest,
      text: command.message.text,
      reviewInput: command.reviewInput,
      choice: invite.autoChoice,
      automatic: true,
      base,
      createdAt: command.createdAt,
    }),
  ];
}

/**
 * The user's answer to an invite. Declining settles it and pauses invites
 * until the user writes. Accepting checks again what may have changed while
 * the user thought it over, then brings the agent in and starts its review.
 */
export function decideAgentInviteRespond(
  thread: OrchestrationThread,
  command: CommandOf<"thread.agent-invite.respond">,
  base: EventBase,
): AgentRequestDecision {
  const request = findOpenRequest(thread, command.requestId);
  if (request === undefined || request.kind !== "invite" || request.status !== "awaiting_user") {
    return refuse("This invite was already answered or is over.");
  }
  if (command.choice === "decline") {
    return [settledEvent(base, thread, request, "declined", command.createdAt)];
  }
  const refusal = agentInviteAcceptRefusal(thread, request);
  if (refusal !== null) {
    return refuse(refusal);
  }
  const guest = thread.participants.find(
    (participant) => participant.id === request.to.participantId && participant.guest === true,
  );
  const message = thread.messages.find((entry) => entry.id === request.requestMessageId);
  if (guest === undefined || message === undefined || message.reviewInput === undefined) {
    return refuse("This invite's record is incomplete. Ask the agent to invite again.");
  }
  // Its name is kept free for it (see findActiveParticipantByHandle), so the
  // room and the chat keep calling it the same.
  if (
    command.choice === "teammate" &&
    activeParticipants(thread).some(
      (participant) => participant.handle.toLowerCase() === guest.handle.toLowerCase(),
    )
  ) {
    return refuse(`An agent called ${guest.handle} is already in this thread.`);
  }
  return inviteAcceptedEvents({
    thread,
    request,
    guest,
    text: message.text,
    reviewInput: message.reviewInput,
    choice: command.choice,
    automatic: false,
    base,
    createdAt: command.createdAt,
  });
}

/**
 * An invite accepted, by the user or by the setting: for a teammate, the
 * guest joins the thread (under a free name), and its review starts. While
 * another side answer runs, the invite is `queued` instead and its review
 * starts when that answer settles (startQueuedInvite).
 */
function inviteAcceptedEvents(input: {
  readonly thread: OrchestrationThread;
  readonly request: OrchestrationAgentRequest;
  readonly guest: OrchestrationThreadParticipant;
  readonly text: string;
  readonly reviewInput: NonNullable<OrchestrationThread["messages"][number]["reviewInput"]>;
  readonly choice: "review" | "teammate";
  readonly automatic: boolean;
  readonly base: EventBase;
  readonly createdAt: string;
}): ReadonlyArray<PlannedEvent> {
  const { thread, request, guest, base, createdAt } = input;
  if (request.sideTurnId === undefined) {
    return [];
  }
  // It waits while its agent is answering, or the most answer at once.
  const waits = sideTurnStartRefusal(thread, guest.id) !== null;
  return [
    ...(input.choice === "teammate"
      ? [
          {
            ...base(),
            type: "thread.participant-updated" as const,
            payload: {
              threadId: thread.id,
              participantId: guest.id,
              joined: true as const,
              updatedAt: createdAt,
            },
          },
        ]
      : []),
    ...(input.automatic
      ? []
      : [
          {
            ...base(),
            type: "thread.agent-request-updated" as const,
            payload: {
              threadId: thread.id,
              requestId: request.requestId,
              status: waits ? ("queued" as const) : ("running" as const),
              inviteChoice: {
                requestMessageId: request.requestMessageId,
                choice: input.choice,
                automatic: false,
              },
              updatedAt: createdAt,
            },
          },
        ]),
    ...(waits
      ? []
      : inviteReviewEvents({
          thread,
          request,
          guest,
          text: input.text,
          reviewInput: input.reviewInput,
          base,
          createdAt,
        })),
  ];
}

/**
 * An accepted invite's review starts: it is sent as its own message, so the
 * chat shows it like any independent review, and its side answer starts.
 */
function inviteReviewEvents(input: {
  readonly thread: OrchestrationThread;
  readonly request: OrchestrationAgentRequest;
  readonly guest: OrchestrationThreadParticipant;
  readonly text: string;
  readonly reviewInput: NonNullable<OrchestrationThread["messages"][number]["reviewInput"]>;
  readonly base: EventBase;
  readonly createdAt: string;
}): ReadonlyArray<PlannedEvent> {
  const { thread, request, guest, base, createdAt } = input;
  const sideTurnId = request.sideTurnId;
  if (sideTurnId === undefined) {
    return [];
  }
  const reviewMessageId = inviteReviewMessageId(request.requestId);
  const sideTurn: OrchestrationSideTurn = {
    sideTurnId,
    participantId: guest.id,
    messageId: reviewMessageId,
    status: "starting",
    startedAt: createdAt,
    kind: "review",
    askedBy: request.from,
    requestId: request.requestId,
  };
  return [
    {
      ...base(),
      type: "thread.message-sent",
      payload: {
        threadId: thread.id,
        messageId: reviewMessageId,
        role: "user",
        text: input.text,
        attachments: [],
        participantId: guest.id,
        sideTurnId,
        fromAgent: request.from,
        requestId: request.requestId,
        requestKind: "review",
        agentModels: messageAgentModels(thread, [
          {
            participantId: request.from.participantId,
            modelSelection: sentAgentModel(thread, request.from.participantId),
          },
          { participantId: guest.id, modelSelection: guest.modelSelection },
        ]),
        reviewInput: input.reviewInput,
        turnId: null,
        streaming: false,
        createdAt,
        updatedAt: createdAt,
      },
    },
    {
      ...base(),
      type: "thread.side-turn-started",
      payload: { threadId: thread.id, sideTurn, modelSelection: guest.modelSelection },
    },
  ];
}

/**
 * The turn that made a hand-off completed: its target's turn joins the queue.
 * The queued entry carries no model: the target's current one applies when it
 * runs, so a model change in between is picked up rather than overruled.
 */
export function decideAgentRequestQueue(
  thread: OrchestrationThread,
  command: CommandOf<"thread.agent-request.queue">,
  base: EventBase,
): AgentRequestDecision {
  const request = findOpenRequest(thread, command.requestId);
  if (request === undefined || request.kind !== "hand_off" || request.status !== "pending") {
    return refuse(`Request '${command.requestId}' is not a hand-off waiting to be queued.`);
  }
  if (!isPresent(thread, request.to)) {
    return [
      settledEvent(
        base,
        thread,
        request,
        "cancelled",
        command.createdAt,
        "The agent left the room.",
      ),
    ];
  }
  const message = thread.messages.find((entry) => entry.id === request.requestMessageId);
  if (message === undefined) {
    return [
      settledEvent(base, thread, request, "failed", command.createdAt, "The request was lost."),
    ];
  }
  return [
    {
      ...base(),
      type: "thread.follow-up-queued",
      payload: {
        threadId: thread.id,
        followUp: {
          messageId: request.requestMessageId,
          text: message.text,
          attachments: [],
          ...(request.to.participantId !== null ? { participantId: request.to.participantId } : {}),
          fromAgent: request.from,
          requestId: request.requestId,
          runtimeMode: thread.runtimeMode,
          interactionMode: thread.interactionMode,
          createdAt: command.createdAt,
        },
      },
    },
    {
      ...base(),
      type: "thread.agent-request-updated",
      payload: {
        threadId: thread.id,
        requestId: request.requestId,
        status: "queued",
        updatedAt: command.createdAt,
      },
    },
  ];
}

/**
 * An ask's or review's call stopped waiting: it ran out of time, or the user
 * wrote to the caller. While the caller's turn that made it still runs, its
 * answer goes on and comes back as a reply message
 * instead. Once that turn is over, the turn's end has already stopped the
 * answer (or is about to), so this is refused: the two cannot cross.
 */
export function decideAgentRequestDetach(
  thread: OrchestrationThread,
  command: CommandOf<"thread.agent-request.detach">,
  base: EventBase,
): AgentRequestDecision {
  const request = findOpenRequest(thread, command.requestId);
  if (
    request === undefined ||
    (request.kind !== "ask" && request.kind !== "review") ||
    request.status !== "running" ||
    request.replyAsMessage === true
  ) {
    return refuse(`Request '${command.requestId}' is not an ask or review waiting on its call.`);
  }
  const sideTurn = liveSideTurnForRequest(thread, request.requestId) ?? null;
  if (sideTurn === null || sideTurn.status === "cancelling") {
    return refuse("Its side answer is no longer running.");
  }
  const state = thread.agentRequests;
  if (state.hold || request.chainEpoch !== state.chainEpoch) {
    return refuse("The user stopped this request.");
  }
  if (
    !isPresent(thread, request.from) ||
    (thread.session?.participantId ?? null) !== (request.from.participantId ?? null) ||
    thread.session?.activeTurnId !== request.callerTurnId
  ) {
    return refuse("The turn that made it is over.");
  }
  return [
    {
      ...base(),
      type: "thread.agent-request-updated",
      payload: {
        threadId: thread.id,
        requestId: request.requestId,
        status: request.status,
        replyAsMessage: true,
        updatedAt: command.createdAt,
      },
    },
  ];
}

/**
 * A hand-off is over. An answered one queues its target's reply back to the
 * caller in the same step, unless Stop came since or the caller left. The
 * reply's message id comes from the caller of this command, derived from the
 * request, so routing it twice finds it already sent.
 */
export function decideAgentRequestSettle(
  thread: OrchestrationThread,
  command: CommandOf<"thread.agent-request.settle">,
  base: EventBase,
): AgentRequestDecision {
  const request = findOpenRequest(thread, command.requestId);
  if (request === undefined) {
    return refuse(`Request '${command.requestId}' is not open.`);
  }
  // An ask or review settles with its side answer, unless that answer is
  // already gone (a restart) or ran out of time, and then it is closed
  // directly; its side answer is stopped next and finds it already closed.
  if (
    request.kind !== "hand_off" &&
    liveSideTurnForRequest(thread, request.requestId) !== undefined &&
    command.outcome !== "timeout"
  ) {
    return refuse("Asks and reviews settle with their side answer.");
  }
  const settled = settledEvent(
    base,
    thread,
    request,
    command.outcome,
    command.createdAt,
    command.error,
  );
  const reply = command.reply;
  if (
    command.outcome !== "answered" ||
    reply === undefined ||
    request.chainEpoch !== thread.agentRequests.chainEpoch ||
    !isPresent(thread, request.from) ||
    thread.messages.some((message) => message.id === reply.messageId)
  ) {
    return [settled];
  }
  return [
    settled,
    ...replyEvents(base, thread, request, reply.messageId, reply.text, command.createdAt),
  ];
}

/** A request's answer, sent and queued back to the agent that made it. */
function replyEvents(
  base: EventBase,
  thread: OrchestrationThread,
  request: OrchestrationAgentRequest,
  messageId: MessageId,
  text: string,
  createdAt: string,
): ReadonlyArray<PlannedEvent> {
  return [
    {
      ...base(),
      type: "thread.message-sent",
      payload: {
        threadId: thread.id,
        messageId,
        role: "user",
        text,
        attachments: [],
        participantId: request.from.participantId,
        fromAgent: request.to,
        requestId: request.requestId,
        requestKind: "reply",
        agentModels: messageAgentModels(thread, [
          {
            participantId: request.to.participantId,
            modelSelection: sentAgentModel(thread, request.to.participantId),
          },
          {
            participantId: request.from.participantId,
            modelSelection: currentAgentModel(thread, request.from.participantId),
          },
        ]),
        turnId: null,
        streaming: false,
        createdAt,
        updatedAt: createdAt,
      },
    },
    {
      ...base(),
      type: "thread.follow-up-queued",
      payload: {
        threadId: thread.id,
        followUp: {
          messageId,
          text,
          attachments: [],
          ...(request.from.participantId !== null
            ? { participantId: request.from.participantId }
            : {}),
          fromAgent: request.to,
          requestId: request.requestId,
          runtimeMode: thread.runtimeMode,
          interactionMode: thread.interactionMode,
          createdAt,
        },
      },
    },
  ];
}

/** A side answer settled at startup, left running by the previous server process. */
export interface RestartCut {
  /** Continue after a restart is on, so a waiting caller may be told. */
  readonly tellCaller: boolean;
}

/** Whether the end of a request's side answer goes to its caller as a message. */
function repliesAsMessage(
  thread: OrchestrationThread,
  request: OrchestrationAgentRequest,
): boolean {
  const replyId = sideAnswerReplyMessageId(request);
  return (
    (request.kind === "invite" || request.replyAsMessage === true) &&
    request.chainEpoch === thread.agentRequests.chainEpoch &&
    isPresent(thread, request.from) &&
    !thread.messages.some((message) => message.id === replyId)
  );
}

/**
 * Whether a caller is told that a restart cut its request off. Only one whose
 * turn was over: nothing else would wake it. A turn the restart cut off too is
 * continued or noted as stopped on its own (`thread.restart.continue`). An
 * archived thread stays quiet, and one set to move goes without waiting for
 * another turn. Startup settles the session after the side answers, so
 * `thread` still shows who was working.
 */
function hearsOfRestart(
  thread: OrchestrationThread,
  caller: RoomAgentRef,
  restart: RestartCut,
): boolean {
  const session = thread.session;
  const working =
    (session?.status === "running" || session?.status === "starting") &&
    sessionSlotParticipantId(session) === caller.participantId;
  return (
    restart.tellCaller &&
    !working &&
    thread.archivedAt === null &&
    (thread.pendingMove ?? null) === null &&
    (thread.move ?? null) === null
  );
}

/** An ask, review or invite settles with its side answer, in the same step. */
export function settleAgentRequestForSideTurn(
  thread: OrchestrationThread,
  sideTurn: OrchestrationSideTurn,
  outcome: OrchestrationSideTurnOutcome,
  /** Its answer, when it wrote one; final by the time it settles. */
  answer: { readonly text: string } | undefined,
  base: EventBase,
  settledAt: string,
  error?: string,
  restart?: RestartCut,
): ReadonlyArray<PlannedEvent> {
  const request =
    sideTurn.requestId === undefined ? undefined : findOpenRequest(thread, sideTurn.requestId);
  if (request === undefined) {
    return [];
  }
  const mapped: RoomAgentRequestOutcome =
    outcome === "completed"
      ? answer !== undefined
        ? "answered"
        : "failed"
      : outcome === "failed"
        ? "failed"
        : "stopped";
  const settled = settledEvent(base, thread, request, mapped, settledAt, error);
  // A background review, an invite's review, or an answer that
  // outran its call: it comes back to the caller as its next message, like a
  // hand-off's reply, unless Stop came since or it left. A failure (a crash
  // included) comes back too, so a caller told to expect an answer is not
  // left waiting for one. One asked to stop does not, even if its answer
  // landed first.
  if (
    !repliesAsMessage(thread, request) ||
    sideTurn.status === "cancelling" ||
    (restart !== undefined && !hearsOfRestart(thread, request.from, restart))
  ) {
    return [settled];
  }
  const text =
    mapped === "answered" ? sideAnswerReplyText(answer?.text) : missingAnswerReplyText(error);
  // A restart cut off the rest of the batch too, so none is pending.
  const pending =
    request.batchId === undefined || restart !== undefined
      ? 0
      : thread.agentRequests.open.filter(
          (other) => other.requestId !== request.requestId && other.batchId === request.batchId,
        ).length;
  const reply = pending
    ? text +
      "\n\n" +
      (pending === 1
        ? "One other review is still pending."
        : pending + " other reviews are still pending.")
    : text;
  return [
    settled,
    ...replyEvents(base, thread, request, sideAnswerReplyMessageId(request), reply, settledAt),
  ];
}

/**
 * A side answer settled: the oldest invite accepted while it ran starts its
 * review, in the same step. One that can no longer start (the agents were
 * stopped, voice came on, its caller left) is cancelled with the reason, and
 * the next one gets the turn. After a restart none starts, since the previous
 * process's runtimes are gone and nothing is listening yet; they fail with
 * the reason, and their callers hear it, like the review that was running.
 */
export function startQueuedInvite(
  thread: OrchestrationThread,
  settledSideTurnId: SideTurnId,
  base: EventBase,
  createdAt: string,
  restart?: RestartCut,
): ReadonlyArray<PlannedEvent> {
  const queued = thread.agentRequests.open.filter(
    (request) => request.kind === "invite" && request.status === "queued",
  );
  const events: PlannedEvent[] = [];
  // Who answers once this one is over, as queued reviews start: each starts
  // while its agent is free and fewer than the most answer, oldest first; the
  // rest go on waiting for the next answer to settle.
  const answering = liveSideTurns(thread)
    .filter((sideTurn) => sideTurn.sideTurnId !== settledSideTurnId)
    .map((sideTurn) => sideTurn.participantId);
  for (const request of queued) {
    if (restart !== undefined) {
      const error = RESTART_CUT_WAITING_ERROR;
      events.push(settledEvent(base, thread, request, "failed", createdAt, error));
      if (repliesAsMessage(thread, request) && hearsOfRestart(thread, request.from, restart)) {
        events.push(
          ...replyEvents(
            base,
            thread,
            request,
            sideAnswerReplyMessageId(request),
            missingAnswerReplyText(error),
            createdAt,
          ),
        );
      }
      continue;
    }
    const guest = thread.participants.find(
      (participant) => participant.id === request.to.participantId,
    );
    const message = thread.messages.find((entry) => entry.id === request.requestMessageId);
    const refusal =
      agentInviteAcceptRefusal(thread, request) ??
      (guest === undefined || message?.reviewInput === undefined
        ? "This invite's record is incomplete. Ask the agent to invite again."
        : null);
    if (refusal !== null || guest === undefined || message?.reviewInput === undefined) {
      events.push(
        settledEvent(base, thread, request, "cancelled", createdAt, refusal ?? undefined),
      );
      continue;
    }
    if (answering.includes(guest.id) || answering.length >= MAX_LIVE_SIDE_TURNS) {
      continue;
    }
    answering.push(guest.id);
    // At the model and reasoning its invite named, which a later invite of
    // the same agent may have changed on the guest since.
    const asked = message.agentModels?.[roomAgentKey(guest.id)]?.modelSelection;
    events.push(
      {
        ...base(),
        type: "thread.agent-request-updated",
        payload: {
          threadId: thread.id,
          requestId: request.requestId,
          status: "running",
          updatedAt: createdAt,
        },
      },
      ...inviteReviewEvents({
        thread,
        request,
        guest: asked === undefined ? guest : { ...guest, modelSelection: asked },
        text: message.text,
        reviewInput: message.reviewInput,
        base,
        createdAt,
      }),
    );
  }
  return events;
}

/**
 * Stop ends the agents' chain for good: the hold goes on, the epoch moves,
 * every open request (an invite waiting for the user included) is stopped,
 * an agent's side answer is stopped, and messages agents queued (a room
 * agent's, or another thread's request or report) are taken back. The user's
 * own side answer and queued messages are left alone.
 */
export function decideAgentChainStop(
  thread: OrchestrationThread,
  base: EventBase,
  createdAt: string,
  options: {
    /**
     * The user's Stop in a thread with a family of its own (threads attached
     * to it, or requests open to them): the hold always goes on, so a child's
     * later report can't wake it, now or after a restart, until the user
     * writes (docs/design/agent-autonomy-no-limits.md, "Stop").
     */
    readonly holdsFamily?: boolean;
    /**
     * Stopped with its family or as cleanup: bump `chainEpoch` and clear
     * queued agent work without putting a new hold on the thread (any hold it
     * already had stays).
     */
    readonly keepHold?: boolean;
  } = {},
): ReadonlyArray<PlannedEvent> {
  const state = thread.agentRequests;
  // Outside rooms only invites make requests. A thread that never had one has
  // no chain to end; one that did still moves its epoch, so a review's reply
  // already on its way to a turn is caught too.
  if (
    options.holdsFamily !== true &&
    !hasAgentRecords(thread) &&
    state.open.length === 0 &&
    !(thread.queuedFollowUps ?? []).some(isAgentOrigin)
  ) {
    return [];
  }
  return [
    {
      ...base(),
      type: "thread.agent-requests-held",
      payload: {
        threadId: thread.id,
        chainEpoch: state.chainEpoch + 1,
        ...(options.keepHold === true ? { keepHold: true as const } : {}),
        createdAt,
      },
    },
    ...state.open.map((request) => settledEvent(base, thread, request, "stopped", createdAt)),
    // Every answer an agent asked for stops; the user's own go on.
    ...liveSideTurns(thread)
      .filter((sideTurn) => sideTurn.askedBy !== undefined && sideTurn.status !== "cancelling")
      .map((sideTurn): PlannedEvent => ({
        ...base(),
        type: "thread.side-turn-interrupt-requested",
        payload: { threadId: thread.id, sideTurnId: sideTurn.sideTurnId, createdAt },
      })),
    ...(thread.queuedFollowUps ?? []).filter(isAgentOrigin).map((queued): PlannedEvent => ({
      ...base(),
      type: "thread.follow-up-unqueued",
      payload: {
        threadId: thread.id,
        messageId: queued.messageId,
        reason: "cancelled",
        createdAt,
      },
    })),
  ];
}

/** The user wrote: the hold comes off and invites resume. */
export function resetAgentRequestsForUser(
  thread: OrchestrationThread,
  base: EventBase,
  createdAt: string,
): ReadonlyArray<PlannedEvent> {
  const state = thread.agentRequests;
  if (!state.hold && !state.invitesPaused) {
    return [];
  }
  return [
    {
      ...base(),
      type: "thread.agent-requests-reset",
      payload: { threadId: thread.id, createdAt },
    },
  ];
}

/**
 * An agent leaves: requests to or from it are cancelled (with a side answer
 * one of them started), and messages agents queued for it or from it are
 * taken back instead of going to another agent.
 */
export function cancelAgentRequestsForLeaving(
  thread: OrchestrationThread,
  participantId: OrchestrationThread["participants"][number]["id"],
  base: EventBase,
  createdAt: string,
): ReadonlyArray<PlannedEvent> {
  const involves = (agent: RoomAgentRef) => agent.participantId === participantId;
  const cancelled = thread.agentRequests.open.filter(
    (request) => involves(request.from) || involves(request.to),
  );
  // A side answer one of them started has nobody to go back to.
  const orphanedSideTurns = liveSideTurns(thread).filter(
    (sideTurn) =>
      sideTurn.status !== "cancelling" &&
      cancelled.some((request) => request.requestId === sideTurn.requestId),
  );
  return [
    ...cancelled.map((request) =>
      settledEvent(base, thread, request, "cancelled", createdAt, "The agent left the room."),
    ),
    ...orphanedSideTurns.map((sideTurn): PlannedEvent => ({
      ...base(),
      type: "thread.side-turn-interrupt-requested",
      payload: { threadId: thread.id, sideTurnId: sideTurn.sideTurnId, createdAt },
    })),
    ...(thread.queuedFollowUps ?? [])
      .filter(
        (queued) =>
          queued.fromAgent !== undefined &&
          (queued.participantId === participantId || involves(queued.fromAgent)),
      )
      .map((queued): PlannedEvent => ({
        ...base(),
        type: "thread.follow-up-unqueued",
        payload: {
          threadId: thread.id,
          messageId: queued.messageId,
          reason: "cancelled",
          createdAt,
        },
      })),
  ];
}

/** Whether an agent has requests waiting on it or from it. */
export const hasOpenAgentRequests = (
  thread: OrchestrationThread,
  participantId: OrchestrationThread["participants"][number]["id"],
): boolean =>
  thread.agentRequests.open.some(
    (request) =>
      request.from.participantId === participantId || request.to.participantId === participantId,
  );
