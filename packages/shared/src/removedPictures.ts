/**
 * Taking a picture out of a message that was already sent, the same way in
 * the server's two copies of the thread and in the app.
 *
 * @module removedPictures
 */
import type { ChatAttachment } from "@threadlines/contracts";

import { isAttachmentOnlyBootstrapPrompt } from "./fileAttachments.ts";

interface MessageWithPictures {
  readonly text: string;
  readonly attachments?: ReadonlyArray<Pick<ChatAttachment, "id" | "type">> | undefined;
  readonly removedPictures?: number | undefined;
}

/** Whether the message still shows this picture. */
export const hasPicture = (message: MessageWithPictures, attachmentId: string): boolean =>
  (message.attachments ?? []).some(({ id, type }) => type === "image" && id === attachmentId);

/** Whether taking pictures out left nothing in the message: sent again, it would say nothing. */
export const isEmptiedMessage = (message: Partial<MessageWithPictures>): boolean =>
  message.removedPictures !== undefined && !message.text?.trim() && !message.attachments?.length;

/**
 * The message without the picture, counted in `removedPictures`; the message
 * itself when it holds no such picture. The words older builds stored for a
 * message that was only its picture go with the last one: they would show now
 * that nothing is attached.
 */
export function withoutPicture<Message extends MessageWithPictures>(
  message: Message,
  attachmentId: string,
): Message {
  if (!hasPicture(message, attachmentId)) return message;
  // Kept as an empty list, never left out: a saved message with none named keeps the ones it had.
  const attachments = message.attachments!.filter(({ id }) => id !== attachmentId);
  return {
    ...message,
    attachments,
    text:
      attachments.length === 0 && isAttachmentOnlyBootstrapPrompt(message.text) ? "" : message.text,
    removedPictures: (message.removedPictures ?? 0) + 1,
  };
}
