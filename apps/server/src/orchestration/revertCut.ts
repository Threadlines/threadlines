/**
 * Where a revert cuts the thread. Its turn count counts checkpoints, and a turn
 * that ran before the folder had Git left none, so the count alone would take
 * such turns away with the work being undone. The turn rows know both.
 */
import type { MessageId, TurnId } from "@threadlines/contracts";
import { compareTranscriptOrder } from "@threadlines/shared/transcriptOrder";
import { isTurnAside, type RevertableMessage } from "@threadlines/shared/transcriptRevert";

import type { ProjectionTurn } from "../persistence/Services/ProjectionTurns.ts";

type CuttableMessage = RevertableMessage & { readonly id: MessageId };

type CuttableTurn = Pick<
  ProjectionTurn,
  "turnId" | "pendingMessageId" | "requestedAt" | "checkpointTurnCount"
>;

/** What `thread.reverted` says beside its count; see ThreadRevertedPayload. */
export interface RevertCut {
  readonly fromMessageId: MessageId | undefined;
  readonly earlierTurnIds: ReadonlyArray<TurnId>;
  readonly keptMessageIds: ReadonlyArray<MessageId>;
  readonly removedMessageIds: ReadonlyArray<MessageId>;
  /** Turns the agent has to forget, with or without a checkpoint. */
  readonly undoneTurnCount: number;
}

/**
 * For a turn row that doesn't name its first message: the user message right
 * before the turn's own first one, or that one for a turn the agent started by
 * itself (another turn's words come between).
 */
function startOfTurn(messages: ReadonlyArray<CuttableMessage>, turnId: TurnId | null) {
  const first = messages.findIndex((message) => message.turnId === turnId);
  for (let index = first - 1; index >= 0; index -= 1) {
    const message = messages[index]!;
    if (isTurnAside(message)) continue;
    return message.role === "user" ? message : messages[first];
  }
  return messages[first];
}

/** Null when no checkpoint comes after `turnCount`: there is nothing to undo. */
export function resolveRevertCut(input: {
  readonly turns: ReadonlyArray<CuttableTurn>;
  readonly messages: ReadonlyArray<CuttableMessage>;
  /** The checkpoints the revert keeps. */
  readonly turnCount: number;
}): RevertCut | null {
  const turns = input.turns.filter((turn) => turn.turnId !== null);
  const firstUndone = turns
    .filter(
      (turn) => turn.checkpointTurnCount !== null && turn.checkpointTurnCount > input.turnCount,
    )
    .toSorted((left, right) => left.checkpointTurnCount! - right.checkpointTurnCount!)
    .at(0);
  if (firstUndone === undefined) return null;

  const messages = input.messages
    .filter((message) => message.imported !== true)
    .toSorted(compareTranscriptOrder);
  const byId = new Map(messages.map((message) => [message.id, message]));
  const firstOf = (turn: CuttableTurn) =>
    turn.pendingMessageId === null ? undefined : byId.get(turn.pendingMessageId);
  const wordsOf = (turn: CuttableTurn) =>
    messages.find((message) => message.turnId === turn.turnId);
  const from = firstOf(firstUndone) ?? startOfTurn(messages, firstUndone.turnId);
  const undoneWords = wordsOf(firstUndone);

  const isKept = (turn: CuttableTurn): boolean => {
    if (turn.checkpointTurnCount !== null) return turn.checkpointTurnCount <= input.turnCount;
    const first = firstOf(turn);
    // An earlier try of the very message being undone goes with it.
    if (first !== undefined && first.id === from?.id) return false;
    // What the turns wrote says which ran first, whatever the clock said and
    // however long their messages had waited in the queue.
    const words = wordsOf(turn);
    if (words !== undefined && undoneWords !== undefined) {
      return compareTranscriptOrder(words, undoneWords) < 0;
    }
    if (first !== undefined && from !== undefined) return compareTranscriptOrder(first, from) < 0;
    return Date.parse(turn.requestedAt) < Date.parse(firstUndone.requestedAt);
  };
  const kept = turns.filter(isKept);
  const undone = turns.filter((turn) => !kept.includes(turn));

  // A message keeps its place from when it was written, so one that waited in
  // the queue can sit on the other side of the cut from the turn it started.
  const startedKept = new Set(kept.map((turn) => firstOf(turn)?.id));
  const isBeforeCut = (message: CuttableMessage) =>
    from !== undefined && compareTranscriptOrder(message, from) < 0;
  const firstMessages = (of: ReadonlyArray<CuttableTurn>) => [
    ...new Set(of.flatMap((turn) => firstOf(turn) ?? [])),
  ];
  return {
    fromMessageId: from?.id,
    earlierTurnIds: kept.flatMap((turn) =>
      turn.turnId !== null && turn.checkpointTurnCount === null ? [turn.turnId] : [],
    ),
    keptMessageIds: firstMessages(kept)
      .filter((message) => message.id !== from?.id && !isBeforeCut(message))
      .map((message) => message.id),
    removedMessageIds: firstMessages(undone)
      .filter((message) => isBeforeCut(message) && !startedKept.has(message.id))
      .map((message) => message.id),
    undoneTurnCount: undone.length,
  };
}
