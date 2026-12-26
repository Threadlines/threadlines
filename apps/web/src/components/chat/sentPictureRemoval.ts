/** Taking a picture out of a message the user already sent, from its menu. */
import type { EnvironmentId, MessageId, ScopedThreadRef } from "@threadlines/contracts";
import { isAgentOrigin } from "@threadlines/shared/roomAgentRequests";
import { hasLiveSideTurn } from "@threadlines/shared/sideTurns";

import { ensureEnvironmentApi } from "../../environmentApi";
import { readEnvironmentDescriptor } from "../../environments/runtime";
import { newCommandId } from "../../lib/utils";
import { readComputerConfig } from "../../newThreadDefaults";
import { roomAgentKey } from "../../rooms";
import { selectThreadByRef, useStore } from "../../store";
import type { ChatMessage } from "../../types";
import type { PictureMenuRemoval } from "./usePictureMenu";

/** What the agent the message went to is called; the thread may be on another one by now. */
function recipientNameOf(environmentId: EnvironmentId, message: ChatMessage): string {
  const model = message.agentModels?.[roomAgentKey(message.participantId ?? null)]?.modelSelection;
  const provider = readComputerConfig(environmentId)?.providers.find(
    ({ instanceId }) => instanceId === model?.instanceId,
  );
  return provider?.displayName ?? "The agent";
}

/**
 * How the picture leaves its message; undefined where it can't: not the
 * user's own message, one still in the queue, or a computer on an older
 * version. While an agent works, or answers on the side, it has to wait, as it
 * may still be reading it.
 */
export function sentPictureRemoval(input: {
  readonly threadRef: ScopedThreadRef;
  readonly message: ChatMessage;
  readonly attachmentId: string;
  readonly inRoom: boolean;
  readonly isWorking: boolean;
  readonly isQueued: boolean;
}): PictureMenuRemoval | undefined {
  const { threadRef, message, attachmentId, inRoom } = input;
  const { environmentId, threadId } = threadRef;
  if (
    message.role !== "user" ||
    isAgentOrigin(message) ||
    input.isQueued ||
    readEnvironmentDescriptor(environmentId)?.capabilities.messagePictureRemoval !== true
  ) {
    return undefined;
  }
  const thread = selectThreadByRef(useStore.getState(), threadRef);
  if (
    input.isWorking ||
    (thread !== undefined && hasLiveSideTurn(thread)) ||
    (thread?.agentRequests?.open.length ?? 0) > 0
  ) {
    return { waits: "Available once the agent finishes" };
  }
  return {
    seenBy: inRoom ? "The agents" : recipientNameOf(environmentId, message),
    severalAgents: inRoom,
    remove: async () => {
      await ensureEnvironmentApi(environmentId).orchestration.dispatchCommand({
        type: "thread.message.picture.remove",
        commandId: newCommandId(),
        threadId,
        messageId: message.id as MessageId,
        attachmentId,
        createdAt: new Date().toISOString(),
      });
    },
  };
}
