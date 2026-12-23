import type {
  MessageId,
  OrchestrationMessage,
  OrchestrationThread,
  ProviderTurnOrigin,
  ThreadMessageOrigin,
  ThreadParticipantId,
} from "@threadlines/contracts";
import { isAttachedChild } from "@threadlines/shared/childThreads";
import { commandRunIdOfOutputMessage } from "@threadlines/shared/commandRuns";
import { isTurnAside } from "@threadlines/shared/transcriptRevert";

import { isAutomaticContinue, triggerHere } from "./continueTurns.ts";
import { isOutsideMarked } from "./outsideTurns.ts";

/**
 * Who the message that starts a turn came from (ProviderTurnOrigin), read
 * from the marks the message and its turn already carry. A person's message
 * is one a client app sent for its user: the server stamps the device it came
 * from (`sentFrom`) and the composer marks what they typed (`composer`). A
 * message with no mark is one the server wrote, so it never counts as a
 * person's. A user's own script on the app's sign-in also gets a device
 * stamp, and counts as a person.
 */
export function turnMessageOrigin(input: {
  readonly message: Pick<
    OrchestrationMessage,
    | "fromAgent"
    | "fromThread"
    | "fromOutside"
    | "composer"
    | "sentFrom"
    | "trigger"
    | "imported"
    | "agentModels"
  >;
  /** The turn start's own marks (`thread.turn-start-requested`), when it has them. */
  readonly fromThread?: unknown;
  readonly fromOutside?: unknown;
  readonly scheduledTaskId?: unknown;
  /** A side answer another agent in the room asked for. */
  readonly askedByAgent?: boolean;
}): ProviderTurnOrigin {
  const { message } = input;
  if (input.fromOutside !== undefined || message.fromOutside !== undefined) return "outside_agent";
  if (input.fromThread !== undefined || message.fromThread !== undefined) return "other_thread";
  if (input.askedByAgent === true || message.fromAgent !== undefined) return "room_agent";
  if (input.scheduledTaskId !== undefined) return "task";
  // A manual switch from the limit notice is the user's choice, even
  // though Threadlines wrote the words.
  if (
    message.composer !== undefined ||
    message.sentFrom !== undefined ||
    (triggerHere(message) === "accountSwitch" && !isAutomaticContinue(message))
  ) {
    return "person";
  }
  return "automatic";
}

type SuggestionHistoryMessage = Pick<
  OrchestrationMessage,
  | "id"
  | "role"
  | "turnId"
  | "sideTurnId"
  | "participantId"
  | "fromAgent"
  | "fromThread"
  | "fromOutside"
  | "composer"
  | "sentFrom"
  | "trigger"
  | "imported"
  | "agentModels"
  | "requestKind"
  | "requestOutcome"
  | "notSent"
>;

/**
 * Whether `participantId`'s current chain of continues or room replies traces
 * back to a message a person sent. Used on non-top-level threads (attached
 * child, remote child, scheduled run, outside-agent thread) so that once a user
 * steps in and chats directly, a restart or limit-reset continue (or a room
 * reply) for their turn still gets prompt suggestions, while automated turns
 * for a parent, schedule, or outside agent do not.
 */
export function continuesPersonTurn(input: {
  readonly messages: ReadonlyArray<SuggestionHistoryMessage>;
  readonly queuedMessageIds: ReadonlySet<MessageId>;
  readonly currentMessageId: MessageId | undefined;
  readonly participantId: ThreadParticipantId | null;
}): boolean {
  const currentIndex =
    input.currentMessageId !== undefined
      ? input.messages.findIndex((entry) => entry.id === input.currentMessageId)
      : -1;
  const startIndex = currentIndex >= 0 ? currentIndex - 1 : input.messages.length - 1;
  for (let index = startIndex; index >= 0; index -= 1) {
    const entry = input.messages[index];
    if (
      entry === undefined ||
      entry.role !== "user" ||
      entry.notSent === true ||
      entry.requestOutcome === "cancelled" ||
      isTurnAside(entry) ||
      input.queuedMessageIds.has(entry.id) ||
      (entry.participantId ?? null) !== input.participantId
    ) {
      continue;
    }
    if (
      isAutomaticContinue(entry) ||
      (entry.fromAgent !== undefined && entry.requestKind === "reply")
    ) {
      continue;
    }
    return turnMessageOrigin({ message: entry }) === "person";
  }
  return false;
}

/** The output of a command the user ran from the chat (a request card or a code block). */
function isCommandOutput(message: { readonly id?: MessageId | undefined }): boolean {
  return message.id !== undefined && commandRunIdOfOutputMessage(message.id) !== null;
}

/**
 * Whether a completed turn's reply will wait for a person in the composer, so
 * the provider can suggest the next message.
 *
 * A person's own message always qualifies. On a top-level user thread (not an
 * attached child, remote child, scheduled run, outside-agent thread, or an
 * agent answering a hand-off), turns that finish back to the user also qualify:
 * a child thread's report waking its parent (such as a Lead chat), a room
 * hand-off or review reply returning control to the agent, an automatic
 * continue after a server restart or usage-limit reset, or the output of a
 * command the user ran from the chat. On non-top-level threads, all but the
 * child's report still qualify when the turn they carry forward was started by
 * a person.
 */
export function shouldSuggestNextMessage(input: {
  readonly origin: ProviderTurnOrigin;
  readonly message: Pick<
    OrchestrationMessage,
    "fromThread" | "fromAgent" | "requestKind" | "trigger" | "imported" | "agentModels"
  > &
    Partial<Pick<OrchestrationMessage, "id">>;
  readonly fromThread?: ThreadMessageOrigin | undefined;
  readonly participantId?: ThreadParticipantId | null | undefined;
  readonly thread: Pick<
    OrchestrationThread,
    | "parentThreadId"
    | "attachedToParent"
    | "remoteOrigin"
    | "scheduledRun"
    | "outsideOrigin"
    | "outsideWork"
    | "agentRequests"
  > & {
    readonly messages?: ReadonlyArray<SuggestionHistoryMessage> | undefined;
    readonly queuedFollowUps?: ReadonlyArray<{ readonly messageId: MessageId }> | undefined;
  };
}): boolean {
  if (input.origin === "person") return true;

  const targetParticipantId = input.participantId ?? null;
  if (isOutsideMarked(input.thread, targetParticipantId)) {
    return false;
  }

  const answeringHandOff = input.thread.agentRequests.open.some(
    (request) =>
      request.kind === "hand_off" && (request.to.participantId ?? null) === targetParticipantId,
  );
  if (answeringHandOff) return false;

  const effectiveFromThread = input.fromThread ?? input.message.fromThread;
  const isChildReport = effectiveFromThread?.kind === "report";
  const carriesTurnForward =
    (input.message.fromAgent !== undefined && input.message.requestKind === "reply") ||
    (input.origin === "automatic" &&
      (isAutomaticContinue(input.message) || isCommandOutput(input.message)));
  if (!isChildReport && !carriesTurnForward) return false;

  const isNonTopLevelThread =
    isAttachedChild(input.thread) ||
    (input.thread.remoteOrigin ?? null) !== null ||
    (input.thread.scheduledRun ?? null) !== null ||
    (input.thread.outsideOrigin ?? null) !== null;
  if (!isNonTopLevelThread) return true;
  if (!carriesTurnForward) return false;

  return continuesPersonTurn({
    // Earlier output is left out here, not in continuesPersonTurn: that one
    // also decides what an agent may do as the user's own request.
    messages: (input.thread.messages ?? []).filter(
      (entry) => entry.id === input.message.id || !isCommandOutput(entry),
    ),
    queuedMessageIds: new Set((input.thread.queuedFollowUps ?? []).map((entry) => entry.messageId)),
    currentMessageId: input.message.id,
    participantId: targetParticipantId,
  });
}
