/** When a picture can be taken out of a message that was already sent. */
import type { MessageId, OrchestrationThread } from "@threadlines/contracts";
import { hasPicture } from "@threadlines/shared/removedPictures";
import { isAgentOrigin } from "@threadlines/shared/roomAgentRequests";
import { hasLiveSideTurn } from "@threadlines/shared/sideTurns";

import { outsideTurnWorking } from "./outsideTurns.ts";

/**
 * Why the picture has to stay for now, or null. Its file goes with it, so it
 * stays while an agent may still be reading it from disk.
 */
export function pictureRemovalRefusal(
  thread: OrchestrationThread,
  picture: { readonly messageId: MessageId; readonly attachmentId: string },
): string | null {
  const message = thread.messages.find((entry) => entry.id === picture.messageId);
  if (message === undefined) {
    // Only a very long thread's newest messages are at hand here.
    return "This message is too far back in the thread to change.";
  }
  if (message.role !== "user" || isAgentOrigin(message)) {
    return "You can only remove pictures you sent.";
  }
  if ((thread.queuedFollowUps ?? []).some((queued) => queued.messageId === message.id)) {
    return "This message hasn't been sent yet. Edit or remove it in the queue instead.";
  }
  if (
    outsideTurnWorking(thread, true) ||
    hasLiveSideTurn(thread) ||
    thread.agentRequests.open.length > 0
  ) {
    return "An agent is working in this thread. Remove the picture once it finishes.";
  }
  if (thread.pendingMove != null) {
    return "This thread is moving to another computer. Remove the picture once it's there.";
  }
  // A second window asking for one that just went is fine; one that was never there isn't.
  if (!hasPicture(message, picture.attachmentId) && message.removedPictures === undefined) {
    return "That picture isn't in this message.";
  }
  return null;
}
