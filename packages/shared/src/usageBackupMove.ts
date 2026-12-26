/**
 * What a chat's messages and turns say about its move to a backup. The app needs this at
 * startup, so it stays apart from usageBackupSelection, which loads the account choice.
 */
import type {
  MessageAgentModel,
  OrchestrationMessage,
  RefusedMove,
  TurnId,
} from "@threadlines/contracts";
import { roomAgentKey } from "./threadParticipants.ts";

/** The message with its move to a backup still unfinished, when `refused` names it. */
export function withRefusedMove<Message extends Pick<OrchestrationMessage, "id" | "agentModels">>(
  message: Message,
  refused: RefusedMove,
): Message {
  const stamp = message.agentModels?.[roomAgentKey(null)];
  const turns = stamp?.automaticSwitchRefusedTurns ?? [];
  if (
    refused.messageId !== message.id ||
    !stamp?.automaticSwitchFromModel ||
    turns.includes(refused.turnId)
  ) {
    return message;
  }
  // Added to the turn the move followed, which stays the latest if this one was never recorded.
  return {
    ...message,
    agentModels: {
      ...message.agentModels,
      [roomAgentKey(null)]: {
        ...stamp,
        automaticSwitchRefusedTurns: [...turns, refused.turnId],
      },
    },
  };
}

/** Whether the chat's latest turn came after its move to a backup and holds a message. */
export function turnSinceSwitch(
  move: Pick<MessageAgentModel, "automaticSwitchAfterTurn" | "automaticSwitchRefusedTurns">,
  latestTurn: { readonly turnId: TurnId } | null | undefined,
): boolean {
  return (
    latestTurn != null &&
    latestTurn.turnId !== move.automaticSwitchAfterTurn &&
    !move.automaticSwitchRefusedTurns?.includes(latestTurn.turnId)
  );
}
