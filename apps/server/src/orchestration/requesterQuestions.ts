import type {
  ChildRequestId,
  MessageId,
  ThreadParticipantId,
  OrchestrationThread,
  ThreadMessageOrigin,
  TurnId,
} from "@threadlines/contracts";
import { REQUESTER_QUESTION } from "@threadlines/shared/threadActivityRetention";
import * as Option from "effect/Option";
import { personWrote } from "./childThreadDecisions.ts";
import { restartedMessage } from "./continueTurns.ts";
import { readRequestedUserInput } from "./userInput.ts";

export const REQUESTER_GUIDANCE =
  "If you need missing context or files, ask the requesting agent in your final reply and finish the turn. It can answer in a follow-up. Use the user approval and secret tools when required. Ask the requesting agent to relay any decisions only the user can make.";

/** Only the request that actually started this turn can supply a return address. */
export function reportsToRequester(
  thread: Pick<OrchestrationThread, "attachedToParent" | "parentThreadId" | "remoteOrigin">,
  origin: ThreadMessageOrigin,
): boolean {
  if (origin.kind !== "request" || origin.peer || origin.ceiling || origin.noReport) return false;
  return origin.environmentId === undefined
    ? thread.attachedToParent && thread.parentThreadId === origin.threadId
    : thread.remoteOrigin?.environmentId === origin.environmentId &&
        thread.remoteOrigin.threadId === origin.threadId;
}

type QuestionRecipient = { childRequestId: ChildRequestId } | { handOffMessageId: MessageId };

export function questionRecipient(
  thread: OrchestrationThread,
  messageId: MessageId,
  turnId: TurnId,
  participantId: ThreadParticipantId | null,
): QuestionRecipient | undefined {
  const started = thread.messages.find((message) => message.id === messageId);
  if (!started || (started.participantId ?? null) !== participantId) return undefined;
  // A restart's continue still answers whoever asked for the work it picked up.
  const start = restartedMessage(thread, started) ?? started;
  // A person who steered this agent during the turn now owns the conversation.
  if (
    thread.messages.some(
      (message) =>
        message.role === "user" &&
        message.turnId === turnId &&
        message.id !== messageId &&
        (message.participantId ?? null) === participantId &&
        personWrote(message),
    )
  )
    return undefined;
  if (start.fromThread)
    return reportsToRequester(thread, start.fromThread)
      ? { childRequestId: start.fromThread.requestId }
      : undefined;
  return thread.agentRequests.open.some(
    (entry) =>
      entry.kind === "hand_off" &&
      entry.status === "running" &&
      entry.requestMessageId === messageId &&
      (entry.to.participantId ?? null) === participantId,
  )
    ? { handOffMessageId: messageId }
    : undefined;
}

/** Keep questions with the answer even when the agent wrote more after asking. */
export function withRequesterQuestions(
  thread: Pick<OrchestrationThread, "activities">,
  turnId: TurnId | null,
  reply: string | undefined,
  recipient?: QuestionRecipient,
): string | undefined {
  const questions: string[] = [];
  for (const entry of thread.activities) {
    if (entry.kind !== REQUESTER_QUESTION) continue;
    // Background work and a retry after a usage limit can finish on a different turn.
    const payload = entry.payload;
    if (typeof payload !== "object" || payload === null) continue;
    if (recipient && "handOffMessageId" in recipient) {
      if (
        !("handOffMessageId" in payload) ||
        payload.handOffMessageId !== recipient.handOffMessageId
      )
        continue;
    } else if ("childRequestId" in payload) {
      if (!recipient || payload.childRequestId !== recipient.childRequestId) continue;
    } else if (turnId === null || entry.turnId !== turnId) continue;
    const input = readRequestedUserInput(entry.payload);
    if (Option.isNone(input)) continue;
    for (const question of input.value.questions) {
      questions.push(
        [question.question, ...question.options.map((o) => `- ${o.label}`)].join("\n"),
      );
    }
  }
  if (questions.length === 0) return reply;
  return [
    "The agent asked for help while working. If the question is still open, answer it or ask the user for any decision only they can make.",
    ...questions,
    reply,
  ]
    .filter(Boolean)
    .join("\n\n");
}
