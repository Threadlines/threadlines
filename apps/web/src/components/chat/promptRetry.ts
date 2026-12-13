/** Keep a lost acknowledgment from turning a second click into a second turn. */
import type { ClientOrchestrationCommand, MessageId } from "@threadlines/contracts";
import { isUncertainDispatchFailure } from "../../rpc/transportError";

type Turn = Extract<ClientOrchestrationCommand, { type: "thread.turn.start" }>;

// Only failed lookups with an unknown outcome need to survive a visit to another
// chat. A newer attempt replaces the entry for that shortcut in that chat.
const uncertain = new Map<string, { replyId: MessageId; command: Turn }>();

export function preparePromptRetry(threadKey: string, replyId: MessageId, next: Turn) {
  const key = JSON.stringify([threadKey, next.message.text]);
  const previous = uncertain.get(key);
  // Reuse the entire command, including its receipt and optimistic message ids,
  // only for this reply and exactly the recipient and settings selected now.
  const command =
    previous?.replyId === replyId &&
    previous.command.participantId === next.participantId &&
    previous.command.runtimeMode === next.runtimeMode &&
    previous.command.interactionMode === next.interactionMode &&
    JSON.stringify(previous.command.modelSelection) === JSON.stringify(next.modelSelection) &&
    JSON.stringify(previous.command.promptReply) === JSON.stringify(next.promptReply)
      ? previous.command
      : next;
  return {
    command,
    async dispatch(send: (command: Turn) => Promise<unknown>) {
      uncertain.delete(key);
      try {
        await send(command);
      } catch (error) {
        if (isUncertainDispatchFailure(error)) uncertain.set(key, { replyId, command });
        throw error;
      }
    },
  };
}
