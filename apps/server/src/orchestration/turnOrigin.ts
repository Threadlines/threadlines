import type {
  MessageId,
  OrchestrationMessage,
  OrchestrationThread,
  ProviderTurnOrigin,
  ThreadId,
  ThreadParticipantId,
} from "@threadlines/contracts";
import { isAttachedChild } from "@threadlines/shared/childThreads";
import { commandRunIdOfOutputMessage } from "@threadlines/shared/commandRuns";
import { isTurnAside } from "@threadlines/shared/transcriptRevert";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { isAutomaticContinue, triggerHere } from "./continueTurns.ts";
import { isOutsideMarked } from "./outsideTurns.ts";
import type { ProjectionSnapshotQueryShape } from "./Services/ProjectionSnapshotQuery.ts";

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
 * back to a message a person sent. Used on threads that work for someone else
 * (attached child, remote child, outside-agent thread) so that once a user
 * steps in and chats directly, a restart or limit-reset continue (or a room
 * reply) for their turn still gets prompt suggestions, while automated turns
 * for a parent or outside agent do not. Agent Git rules read it for scheduled
 * runs too.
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

/**
 * What a turn led to, sent back to its agent: the output of a command the user
 * ran from the chat (a request card or a code block), or a failed check to fix.
 */
function isTurnResult(
  message: Pick<OrchestrationMessage, "trigger" | "imported"> &
    Partial<Pick<OrchestrationMessage, "id">>,
): boolean {
  return (
    (message.id !== undefined && commandRunIdOfOutputMessage(message.id) !== null) ||
    triggerHere(message) === "verificationRetry"
  );
}

/**
 * Whether a completed turn's reply will wait for a person in the composer, so
 * the provider can suggest the next message.
 *
 * It does unless the reply goes back to someone else: an outside agent, the
 * room agent that handed over or asked, or the thread, linked computer or
 * outside agent this thread works for. So a scheduled run, a pull request
 * fix, a failed check's retry, a child's report and a continue all qualify on
 * a thread that answers to nobody, whoever started the turn.
 *
 * In a thread that works for someone else, only a turn that carries on what a
 * person started there qualifies: a continue, a room reply, the output of a command
 * they ran, or a failed check's retry.
 */
export function shouldSuggestNextMessage(input: {
  readonly origin: ProviderTurnOrigin;
  readonly message: Pick<
    OrchestrationMessage,
    "fromAgent" | "requestKind" | "trigger" | "imported" | "agentModels"
  > &
    Partial<Pick<OrchestrationMessage, "id">>;
  readonly participantId?: ThreadParticipantId | null | undefined;
  readonly thread: Pick<
    OrchestrationThread,
    | "parentThreadId"
    | "attachedToParent"
    | "remoteOrigin"
    | "outsideOrigin"
    | "outsideWork"
    | "agentRequests"
  > & {
    readonly messages?: ReadonlyArray<SuggestionHistoryMessage> | undefined;
    readonly queuedFollowUps?: ReadonlyArray<{ readonly messageId: MessageId }> | undefined;
  };
}): boolean {
  if (input.origin === "person") return true;

  const participantId = input.participantId ?? null;
  if (input.origin === "outside_agent" || isOutsideMarked(input.thread, participantId)) {
    return false;
  }

  const isRoomReply =
    input.message.fromAgent !== undefined && input.message.requestKind === "reply";
  if (input.origin === "room_agent" && !isRoomReply) return false;
  const answeringHandOff = input.thread.agentRequests.open.some(
    (request) =>
      request.kind === "hand_off" && (request.to.participantId ?? null) === participantId,
  );
  if (answeringHandOff) return false;

  const worksForSomeoneElse =
    isAttachedChild(input.thread) ||
    (input.thread.remoteOrigin ?? null) !== null ||
    (input.thread.outsideOrigin ?? null) !== null;
  if (!worksForSomeoneElse) return true;

  const carriesTurnForward =
    isRoomReply ||
    (input.origin === "automatic" &&
      (isAutomaticContinue(input.message) || isTurnResult(input.message)));
  if (!carriesTurnForward) return false;

  return continuesPersonTurn({
    // Earlier results are left out here, not in continuesPersonTurn: that one
    // also decides what an agent may do as the user's own request.
    messages: (input.thread.messages ?? []).filter(
      (entry) => entry.id === input.message.id || !isTurnResult(entry),
    ),
    queuedMessageIds: new Set((input.thread.queuedFollowUps ?? []).map((entry) => entry.messageId)),
    currentMessageId: input.message.id,
    participantId,
  });
}

/**
 * Whether the thread waits for the person's next message right now, read
 * again when its turn ends: not archived or planning, and with no goal or
 * queued message that already is the next step. False on a failed read.
 */
export const waitsForNextMessage = (
  query: Pick<ProjectionSnapshotQueryShape, "getThreadShellById">,
  threadId: ThreadId,
): Effect.Effect<boolean> =>
  query.getThreadShellById(threadId).pipe(
    Effect.map(
      (thread) =>
        Option.isSome(thread) &&
        !thread.value.archivedAt &&
        thread.value.interactionMode !== "plan" &&
        thread.value.goal?.status !== "active" &&
        !thread.value.queuedFollowUps?.length,
    ),
    Effect.orElseSucceed(() => false),
  );
