/**
 * What the server and the app both know about agents reading other chats
 * (docs/design/reading-chats.md): the links an agent's reply names chats by,
 * and the message that tells it the user answered.
 */
import { EnvironmentId, MessageId, ThreadId } from "@threadlines/contracts";

/** `threadlines-chat:<environmentId>/<threadId>`. */
export const CHAT_HREF_SCHEME = "threadlines-chat:";

export const chatHref = (target: {
  readonly environmentId: string;
  readonly threadId: string;
}): string =>
  `${CHAT_HREF_SCHEME}${encodeURIComponent(target.environmentId)}/${encodeURIComponent(target.threadId)}`;

/** Whether an href is a chat link at all, well formed or not. */
export const isChatLinkHref = (href: string): boolean => href.startsWith(CHAT_HREF_SCHEME);

/** The chat a link names, or null for anything else. */
export function parseChatHref(
  href: string,
): { readonly environmentId: EnvironmentId; readonly threadId: ThreadId } | null {
  const match = /^threadlines-chat:([^/?#]+)\/([^/?#]+)$/u.exec(href);
  if (match === null) return null;
  try {
    const environmentId = decodeURIComponent(match[1]!).trim();
    const threadId = decodeURIComponent(match[2]!).trim();
    return environmentId.length > 0 && threadId.length > 0
      ? { environmentId: EnvironmentId.make(environmentId), threadId: ThreadId.make(threadId) }
      : null;
  } catch {
    return null;
  }
}

const ANSWER_MESSAGE_PREFIX = "chat-read-answer:";

/** The message Threadlines sends an agent once the user let it read chats. */
export const chatReadAnswerMessageId = (key: string): MessageId =>
  MessageId.make(`${ANSWER_MESSAGE_PREFIX}${key}`);

export const isChatReadAnswerMessage = (messageId: string): boolean =>
  messageId.startsWith(ANSWER_MESSAGE_PREFIX);
