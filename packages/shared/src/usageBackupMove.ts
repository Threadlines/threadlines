/**
 * Marks a chat's move to a backup as refused. The app needs this at startup, so it stays apart
 * from usageBackupSelection, which loads the account choice.
 */
import type { OrchestrationMessage, RefusedMove } from "@threadlines/contracts";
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
