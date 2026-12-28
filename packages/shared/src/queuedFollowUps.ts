import { MessageId, type OrchestrationQueuedFollowUp } from "@threadlines/contracts";

import { isAgentOrigin } from "./roomAgentRequests.ts";
import { commandRunIdOfOutputMessage } from "./commandRuns.ts";
import { secretRequestIdOfAnswerMessage } from "./secretRequests.ts";

const QUESTION_ANSWER_MESSAGE_PREFIX = "question-answer:";

/** The message an answer goes to the agent as. Stable, so a replay finds it already sent. */
export const questionAnswerMessageId = (requestId: string) =>
  MessageId.make(`${QUESTION_ANSWER_MESSAGE_PREFIX}${requestId}`);

export const isQuestionAnswerMessageId = (messageId: string) =>
  messageId.startsWith(QUESTION_ANSWER_MESSAGE_PREFIX);

/** Whether a queued follow-up is a message the user wrote (not agent, system, scheduled, or card output). */
export function isUserQueuedFollowUp(
  item: Pick<
    OrchestrationQueuedFollowUp,
    "messageId" | "fromAgent" | "fromThread" | "fromOutside" | "scheduledTaskId" | "afterMove"
  >,
): boolean {
  return (
    !isAgentOrigin(item) &&
    !isQuestionAnswerMessageId(item.messageId) &&
    commandRunIdOfOutputMessage(item.messageId) === null &&
    secretRequestIdOfAnswerMessage(item.messageId) === null &&
    item.scheduledTaskId === undefined &&
    item.afterMove !== true
  );
}

/**
 * Whether another thread's queued message can go into a running turn: a
 * parent's request or a child's report on this computer. The rest wait for a
 * turn of their own. A peer's message or a lead chat's pass has its limits set
 * as its turn starts, and a linked computer keeps track of its requests by the
 * turn each one starts.
 */
export const isSteerableThreadMessage = (
  item: Pick<OrchestrationQueuedFollowUp, "fromThread">,
): boolean => {
  const origin = item.fromThread;
  return (
    origin !== undefined &&
    origin.peer !== true &&
    origin.ceiling === undefined &&
    (origin.kind === "report" || origin.environmentId === undefined)
  );
};

/** The user's own messages that need a decision when an agent leaves. */
export function queuedUserMessagesFor(
  queue: ReadonlyArray<OrchestrationQueuedFollowUp> | undefined,
  participantId: string,
) {
  return (queue ?? []).filter(
    (item) => item.participantId === participantId && isUserQueuedFollowUp(item),
  );
}

/**
 * A thread's queue after `followUp` was queued: one already there with the
 * same message id is replaced where it stands (a report handed to another
 * agent keeps its turn in line); a child's report put back after its start
 * died (`putBack`) goes ahead of every other message an agent queued; a new
 * one goes last, except a message Threadlines wrote because the thread moved
 * or its move didn't happen (`afterMove`),
 * which goes ahead of every message the user queued, behind any other one
 * like it. Every reader of
 * `thread.follow-up-queued` (server read models, clients) applies it, so they
 * agree on what goes next.
 */
export function withQueuedFollowUp(
  current: ReadonlyArray<OrchestrationQueuedFollowUp>,
  followUp: OrchestrationQueuedFollowUp,
): ReadonlyArray<OrchestrationQueuedFollowUp> {
  const at = current.findIndex((queued) => queued.messageId === followUp.messageId);
  if (
    at >= 0 &&
    (current[at]!.afterMove === true) === (followUp.afterMove === true) &&
    (current[at]!.putBack === true) === (followUp.putBack === true)
  ) {
    return current.map((queued, index) => (index === at ? followUp : queued));
  }
  const rest = current.filter((queued) => queued.messageId !== followUp.messageId);
  if (followUp.putBack === true) {
    // Ahead of every other message an agent queued, behind one put back
    // earlier; the user's own keep their place.
    const before = rest.findIndex((queued) => isAgentOrigin(queued) && queued.putBack !== true);
    return before < 0
      ? [...rest, followUp]
      : [...rest.slice(0, before), followUp, ...rest.slice(before)];
  }
  if (followUp.afterMove !== true) return [...rest, followUp];
  const ahead = rest.filter((queued) => queued.afterMove === true);
  const behind = rest.filter((queued) => queued.afterMove !== true);
  return [...ahead, followUp, ...behind];
}
