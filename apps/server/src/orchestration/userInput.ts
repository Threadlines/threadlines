import {
  ApprovalRequestId,
  EventId,
  type MessageId,
  UserInputRequestedPayload,
  type OrchestrationThread,
  type OrchestrationThreadActivity,
  type ProviderUserInputAnswers,
  type ThreadParticipantId,
  type UserInputChatReply,
  type UserInputUnanswered,
  type UserInputUnansweredReason,
} from "@threadlines/contracts";
import {
  choiceActivityId,
  collectOpenPendingRequests,
  PENDING_REQUEST_EXPIRED_REASON,
  PENDING_REQUEST_USER_MESSAGE_REASON,
  USER_INPUT_ACTIVITY_KINDS,
} from "@threadlines/shared/pendingRequests";
import { unansweredQuestionText } from "@threadlines/shared/questionAnswers";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

const decodeRequestedInput = Schema.decodeUnknownOption(UserInputRequestedPayload);

export {
  questionAnswerMessageId,
  isQuestionAnswerMessageId,
} from "@threadlines/shared/queuedFollowUps";

export { choiceActivityId };

export { formatUserInputReply } from "@threadlines/shared/questionAnswers";

/** Read durable questions so message replies survive a provider process restart. */
export const readRequestedUserInput = decodeRequestedInput;

/** Check again at dispatch since the calling agent or its open questions can change. */
export function choiceRequestRefusal(
  thread: OrchestrationThread,
  asking: Pick<OrchestrationThreadActivity, "participantId" | "turnId">,
): string | undefined {
  const participant = asking.participantId ?? null;
  if (
    thread.archivedAt !== null ||
    thread.move != null ||
    thread.session?.status !== "running" ||
    asking.turnId === null ||
    thread.session.activeTurnId !== asking.turnId ||
    (thread.session.participantId ?? null) !== participant
  ) {
    return "Only the agent working on the current turn can post this question.";
  }
  const pending = collectOpenPendingRequests(thread.activities, USER_INPUT_ACTIVITY_KINDS);
  if (pending.some(({ activity }) => (activity.participantId ?? null) === participant)) {
    return "A question is already open. Wait for its reply.";
  }
  return undefined;
}

/** Whether an answer holds anything the agent can read. */
function hasAnswer(answer: unknown): boolean {
  if (typeof answer === "string") return answer.trim().length > 0;
  return (
    Array.isArray(answer) &&
    answer.length > 0 &&
    answer.every((value) => typeof value === "string" && value.trim().length > 0)
  );
}

export type ComposedUserInputAnswers =
  | {
      readonly _tag: "Composed";
      /** Every question answered, the unanswered ones in words the agent reads. */
      readonly answers: ProviderUserInputAnswers;
      /** The questions that went unanswered, and how (for the provider's own record). */
      readonly unanswered: UserInputUnanswered;
    }
  | { readonly _tag: "Invalid"; readonly detail: string };

/**
 * A response that leaves questions unanswered, as answers every agent can
 * read: a skipped question says so, a closed card says so, and a chat reply
 * is the answer to the first question it covers (the rest point to it).
 * Refused unless the question was asked with `canLeaveUnanswered`, every
 * question is either answered or marked, and a chat reply comes with its text.
 */
export function composeUserInputAnswers(input: {
  readonly requested: UserInputRequestedPayload;
  readonly answers: ProviderUserInputAnswers;
  readonly unanswered: UserInputUnanswered | undefined;
  readonly reply: UserInputChatReply | undefined;
}): ComposedUserInputAnswers {
  const { requested, answers, reply } = input;
  const unanswered = input.unanswered ?? {};
  if (Object.keys(unanswered).length === 0 && reply === undefined) {
    return { _tag: "Composed", answers, unanswered: {} };
  }
  if (requested.canLeaveUnanswered !== true || requested.elicitation !== undefined) {
    return { _tag: "Invalid", detail: "These questions need an answer." };
  }
  const questionIds = new Set(requested.questions.map((question) => question.id));
  if (Object.keys(unanswered).some((id) => !questionIds.has(id))) {
    return { _tag: "Invalid", detail: "That isn't one of the questions asked." };
  }
  const repliedInChat = Object.values(unanswered).includes("replied_in_chat");
  if (repliedInChat !== (reply !== undefined)) {
    return {
      _tag: "Invalid",
      detail: repliedInChat ? "The chat reply is missing." : "The reply answers no question.",
    };
  }
  const composed: Record<string, unknown> = {};
  const marked: Record<string, UserInputUnansweredReason> = {};
  let replyPlaced = false;
  for (const question of requested.questions) {
    const reason = unanswered[question.id];
    if (reason === undefined) {
      if (!hasAnswer(answers[question.id])) {
        return { _tag: "Invalid", detail: "Answer or skip each question." };
      }
      composed[question.id] = answers[question.id];
      continue;
    }
    marked[question.id] = reason;
    if (reason === "replied_in_chat") {
      composed[question.id] = unansweredQuestionText(
        reason,
        replyPlaced ? null : (reply?.text ?? null),
      );
      replyPlaced = true;
    } else {
      composed[question.id] = unansweredQuestionText(reason);
    }
  }
  return { _tag: "Composed", answers: composed, unanswered: marked };
}

/**
 * Why a response that skips, closes or replies in chat can't go to the agent,
 * or undefined when it can. Checked against the question as it is still open
 * in `thread`, so one answered meanwhile (from another device) is refused.
 */
export function unansweredResponseRefusal(
  thread: Pick<OrchestrationThread, "activities">,
  response: {
    readonly requestId: string;
    readonly answers: ProviderUserInputAnswers;
    readonly unanswered?: UserInputUnanswered | undefined;
    readonly reply?: UserInputChatReply | undefined;
  },
): string | undefined {
  const open = collectOpenPendingRequests(thread.activities, USER_INPUT_ACTIVITY_KINDS).find(
    (request) => request.requestId === response.requestId,
  );
  const requested = open ? readRequestedUserInput(open.activity.payload) : Option.none();
  if (Option.isNone(requested)) {
    return "These questions were already answered or closed.";
  }
  const composed = composeUserInputAnswers({
    requested: requested.value,
    answers: response.answers,
    unanswered: response.unanswered,
    reply: response.reply,
  });
  return composed._tag === "Invalid" ? composed.detail : undefined;
}

/** An agent's message questions end on a new user message or the agent leaving the room. */
export type MessageQuestionClosure =
  | { readonly agentId: ThreadParticipantId | null; readonly messageId: MessageId }
  | { readonly agentId: ThreadParticipantId; readonly agentLeft: true };

/** Match the asking agent and exclude prompts that require a live provider callback. */
export function isMessageQuestionFor(
  activity: OrchestrationThreadActivity,
  agentId: ThreadParticipantId | null,
): boolean {
  const question = readRequestedUserInput(activity.payload);
  return (
    Option.isSome(question) &&
    question.value.responseMode === "message" &&
    (activity.participantId ?? null) === agentId
  );
}

/** Leave other agents' questions and live provider callbacks alone. */
export function messageQuestionClosures(
  input: MessageQuestionClosure & {
    readonly thread: Pick<OrchestrationThread, "activities">;
    readonly createdAt: string;
  },
): ReadonlyArray<{
  readonly requestId: ApprovalRequestId;
  readonly activity: OrchestrationThreadActivity;
}> {
  const closedByMessage = "messageId" in input;
  const idPrefix = closedByMessage
    ? `question-closed-by-message:${input.messageId}`
    : `question-closed-by-removal:${input.agentId}`;
  const reason = closedByMessage
    ? PENDING_REQUEST_USER_MESSAGE_REASON
    : PENDING_REQUEST_EXPIRED_REASON;
  return collectOpenPendingRequests(input.thread.activities, USER_INPUT_ACTIVITY_KINDS)
    .filter(({ activity, requestId }) => {
      // A normal steer can concern other work. Only an explicit reply answers a choice card.
      if (closedByMessage && activity.id === choiceActivityId(requestId)) return false;
      return isMessageQuestionFor(activity, input.agentId);
    })
    .map(({ requestId, activity }) => ({
      requestId: ApprovalRequestId.make(requestId),
      activity: {
        id: EventId.make(`${idPrefix}:${requestId}`),
        tone: "info",
        kind: USER_INPUT_ACTIVITY_KINDS.resolved,
        summary: closedByMessage
          ? "Question closed"
          : "Question closed because the agent left the room",
        payload: { requestId, reason },
        turnId: activity.turnId,
        ...(activity.participantId != null ? { participantId: activity.participantId } : {}),
        createdAt: input.createdAt,
      },
    }));
}
