import { scopedThreadKey } from "@threadlines/client-runtime";
import type { MessageId, ScopedThreadRef } from "@threadlines/contracts";
import { create } from "zustand";

import type { ChatMessage } from "./types";

export const EMPTY_OPTIMISTIC_THREAD_MESSAGES: ChatMessage[] = [];
export const EMPTY_ATTACHMENT_PREVIEW_HANDOFFS: Readonly<
  Record<string, ReadonlyArray<string | undefined>>
> = {};

const PREVIEW_HANDOFF_UNMOUNT_GRACE_MS = 250;

export function revokeBlobPreviewUrl(previewUrl: string | undefined): void {
  if (!previewUrl || typeof URL === "undefined" || !previewUrl.startsWith("blob:")) {
    return;
  }
  URL.revokeObjectURL(previewUrl);
}

export function revokeUserMessagePreviewUrls(message: ChatMessage): void {
  if (message.role !== "user" || !message.attachments) {
    return;
  }
  for (const attachment of message.attachments) {
    if (attachment.type !== "image") {
      continue;
    }
    revokeBlobPreviewUrl(attachment.previewUrl);
  }
}

export function collectUserMessageBlobPreviewUrls(message: ChatMessage): string[] {
  if (message.role !== "user" || !message.attachments) {
    return [];
  }
  const previewUrls: string[] = [];
  for (const attachment of message.attachments) {
    if (attachment.type !== "image") continue;
    if (!attachment.previewUrl || !attachment.previewUrl.startsWith("blob:")) continue;
    previewUrls.push(attachment.previewUrl);
  }
  return previewUrls;
}

/**
 * Positional `blob:` preview URLs aligned to each image attachment index so a
 * message mixing `data:` and `blob:` previews never shifts a later image into
 * an earlier slot. Returns an empty array when no image uses a `blob:` URL.
 */
export function collectUserMessageBlobPreviewSlots(
  message: ChatMessage,
): Array<string | undefined> {
  if (message.role !== "user" || !message.attachments) {
    return [];
  }
  const slots: Array<string | undefined> = [];
  let hasBlobUrl = false;
  for (const attachment of message.attachments) {
    if (attachment.type !== "image") continue;
    if (attachment.previewUrl && attachment.previewUrl.startsWith("blob:")) {
      slots.push(attachment.previewUrl);
      hasBlobUrl = true;
    } else {
      slots.push(undefined);
    }
  }
  return hasBlobUrl ? slots : [];
}

export interface OptimisticThreadMessagesState {
  messagesByThreadKey: Record<string, ChatMessage[]>;
  previewHandoffsByThreadKey: Record<string, Record<string, ReadonlyArray<string | undefined>>>;
  addMessage: (threadRef: ScopedThreadRef, message: ChatMessage) => void;
  removeMessages: (threadRef: ScopedThreadRef, messageIds: ReadonlySet<MessageId>) => void;
  /**
   * Atomically removes server-acknowledged optimistic messages and transfers
   * their `blob:` attachment preview URLs to `previewHandoffsByThreadKey` so a
   * route transition (draft -> server) cannot revoke a URL while it is still
   * queued for display.
   */
  acknowledgeMessages: (threadRef: ScopedThreadRef, messageIds: ReadonlySet<MessageId>) => void;
  clearPreviewHandoff: (threadRef: ScopedThreadRef, messageId: MessageId) => void;
  clearPreviewHandoffs: (threadRef: ScopedThreadRef) => void;
  clearThread: (threadRef: ScopedThreadRef) => void;
}

export function selectOptimisticThreadMessages(
  state: Pick<OptimisticThreadMessagesState, "messagesByThreadKey">,
  threadRef: ScopedThreadRef,
): ChatMessage[] {
  return state.messagesByThreadKey[scopedThreadKey(threadRef)] ?? EMPTY_OPTIMISTIC_THREAD_MESSAGES;
}

export function selectAttachmentPreviewHandoffs(
  state: Pick<OptimisticThreadMessagesState, "previewHandoffsByThreadKey">,
  threadRef: ScopedThreadRef,
): Readonly<Record<string, ReadonlyArray<string | undefined>>> {
  return (
    state.previewHandoffsByThreadKey[scopedThreadKey(threadRef)] ??
    EMPTY_ATTACHMENT_PREVIEW_HANDOFFS
  );
}

const previewHandoffRetainCountByThreadKey = new Map<string, number>();
const previewHandoffCleanupTimerByThreadKey = new Map<string, ReturnType<typeof setTimeout>>();

function cancelPendingPreviewHandoffCleanup(threadKey: string): void {
  const pendingTimer = previewHandoffCleanupTimerByThreadKey.get(threadKey);
  if (pendingTimer !== undefined) {
    clearTimeout(pendingTimer);
    previewHandoffCleanupTimerByThreadKey.delete(threadKey);
  }
}

export const useOptimisticThreadMessagesStore = create<OptimisticThreadMessagesState>((set) => ({
  messagesByThreadKey: {},
  previewHandoffsByThreadKey: {},
  addMessage: (threadRef, message) =>
    set((state) => {
      const threadKey = scopedThreadKey(threadRef);
      const existingMessages =
        state.messagesByThreadKey[threadKey] ?? EMPTY_OPTIMISTIC_THREAD_MESSAGES;
      if (existingMessages.some((entry) => entry.id === message.id)) {
        return state;
      }

      return {
        messagesByThreadKey: {
          ...state.messagesByThreadKey,
          [threadKey]: [...existingMessages, message],
        },
      };
    }),
  removeMessages: (threadRef, messageIds) =>
    set((state) => {
      if (messageIds.size === 0) {
        return state;
      }

      const threadKey = scopedThreadKey(threadRef);
      const existingMessages = state.messagesByThreadKey[threadKey];
      if (!existingMessages || existingMessages.length === 0) {
        return state;
      }

      const nextMessages = existingMessages.filter((message) => !messageIds.has(message.id));
      if (nextMessages.length === existingMessages.length) {
        return state;
      }

      if (nextMessages.length === 0) {
        const { [threadKey]: _removed, ...messagesByThreadKey } = state.messagesByThreadKey;
        return { messagesByThreadKey };
      }

      return {
        messagesByThreadKey: {
          ...state.messagesByThreadKey,
          [threadKey]: nextMessages,
        },
      };
    }),
  acknowledgeMessages: (threadRef, messageIds) => {
    if (messageIds.size === 0) {
      return;
    }

    const urlsToRevoke: string[] = [];
    set((state) => {
      const threadKey = scopedThreadKey(threadRef);
      const existingMessages = state.messagesByThreadKey[threadKey];
      if (!existingMessages || existingMessages.length === 0) {
        return state;
      }

      const acknowledged: ChatMessage[] = [];
      const remaining: ChatMessage[] = [];
      for (const message of existingMessages) {
        if (messageIds.has(message.id)) {
          acknowledged.push(message);
        } else {
          remaining.push(message);
        }
      }
      if (acknowledged.length === 0) {
        return state;
      }

      let messagesByThreadKey: Record<string, ChatMessage[]>;
      if (remaining.length === 0) {
        const { [threadKey]: _removed, ...rest } = state.messagesByThreadKey;
        messagesByThreadKey = rest;
      } else {
        messagesByThreadKey = {
          ...state.messagesByThreadKey,
          [threadKey]: remaining,
        };
      }

      let nextThreadHandoffs: Record<string, ReadonlyArray<string | undefined>> | null = null;
      const existingThreadHandoffs = state.previewHandoffsByThreadKey[threadKey];
      for (const message of acknowledged) {
        const previewSlots = collectUserMessageBlobPreviewSlots(message);
        if (previewSlots.length === 0) {
          continue;
        }
        const previousSlots = (nextThreadHandoffs ?? existingThreadHandoffs)?.[message.id] ?? [];
        for (const previousUrl of previousSlots) {
          if (previousUrl && !previewSlots.includes(previousUrl)) {
            urlsToRevoke.push(previousUrl);
          }
        }
        if (nextThreadHandoffs === null) {
          nextThreadHandoffs = { ...existingThreadHandoffs };
        }
        nextThreadHandoffs[message.id] = previewSlots;
      }

      if (nextThreadHandoffs === null) {
        return { messagesByThreadKey };
      }

      return {
        messagesByThreadKey,
        previewHandoffsByThreadKey: {
          ...state.previewHandoffsByThreadKey,
          [threadKey]: nextThreadHandoffs,
        },
      };
    });

    for (const previewUrl of urlsToRevoke) {
      revokeBlobPreviewUrl(previewUrl);
    }
  },
  clearPreviewHandoff: (threadRef, messageId) => {
    const urlsToRevoke: Array<string | undefined> = [];
    set((state) => {
      const threadKey = scopedThreadKey(threadRef);
      const existingThreadHandoffs = state.previewHandoffsByThreadKey[threadKey];
      const existingUrls = existingThreadHandoffs?.[messageId];
      if (!existingThreadHandoffs || !existingUrls) {
        return state;
      }

      urlsToRevoke.push(...existingUrls);
      const { [messageId]: _removed, ...remainingThreadHandoffs } = existingThreadHandoffs;
      if (Object.keys(remainingThreadHandoffs).length === 0) {
        const { [threadKey]: _removedThread, ...previewHandoffsByThreadKey } =
          state.previewHandoffsByThreadKey;
        return { previewHandoffsByThreadKey };
      }

      return {
        previewHandoffsByThreadKey: {
          ...state.previewHandoffsByThreadKey,
          [threadKey]: remainingThreadHandoffs,
        },
      };
    });

    for (const previewUrl of urlsToRevoke) {
      revokeBlobPreviewUrl(previewUrl);
    }
  },
  clearPreviewHandoffs: (threadRef) => {
    const urlsToRevoke: Array<string | undefined> = [];
    set((state) => {
      const threadKey = scopedThreadKey(threadRef);
      const existingThreadHandoffs = state.previewHandoffsByThreadKey[threadKey];
      if (!existingThreadHandoffs) {
        return state;
      }

      for (const previewUrls of Object.values(existingThreadHandoffs)) {
        urlsToRevoke.push(...previewUrls);
      }
      const { [threadKey]: _removed, ...previewHandoffsByThreadKey } =
        state.previewHandoffsByThreadKey;
      return { previewHandoffsByThreadKey };
    });

    for (const previewUrl of urlsToRevoke) {
      revokeBlobPreviewUrl(previewUrl);
    }
  },
  clearThread: (threadRef) => {
    const threadKey = scopedThreadKey(threadRef);
    cancelPendingPreviewHandoffCleanup(threadKey);
    const urlsToRevoke: Array<string | undefined> = [];
    set((state) => {
      const existingMessages = state.messagesByThreadKey[threadKey];
      const existingThreadHandoffs = state.previewHandoffsByThreadKey[threadKey];
      if (!existingMessages && !existingThreadHandoffs) {
        return state;
      }

      if (existingMessages) {
        for (const message of existingMessages) {
          urlsToRevoke.push(...collectUserMessageBlobPreviewUrls(message));
        }
      }
      if (existingThreadHandoffs) {
        for (const previewUrls of Object.values(existingThreadHandoffs)) {
          urlsToRevoke.push(...previewUrls);
        }
      }

      const nextState: Partial<OptimisticThreadMessagesState> = {};
      if (existingMessages) {
        const { [threadKey]: _removed, ...messagesByThreadKey } = state.messagesByThreadKey;
        nextState.messagesByThreadKey = messagesByThreadKey;
      }
      if (existingThreadHandoffs) {
        const { [threadKey]: _removed, ...previewHandoffsByThreadKey } =
          state.previewHandoffsByThreadKey;
        nextState.previewHandoffsByThreadKey = previewHandoffsByThreadKey;
      }
      return nextState;
    });

    for (const previewUrl of urlsToRevoke) {
      revokeBlobPreviewUrl(previewUrl);
    }
  },
}));

/**
 * Keeps handed-off attachment preview blob URLs alive across same-thread
 * remounts (draft -> server promotion and React StrictMode) and revokes them
 * shortly after the last view for that thread unmounts.
 */
export function retainAttachmentPreviewHandoffs(threadRef: ScopedThreadRef): () => void {
  const threadKey = scopedThreadKey(threadRef);
  cancelPendingPreviewHandoffCleanup(threadKey);
  previewHandoffRetainCountByThreadKey.set(
    threadKey,
    (previewHandoffRetainCountByThreadKey.get(threadKey) ?? 0) + 1,
  );

  let released = false;
  return () => {
    if (released) {
      return;
    }
    released = true;

    const nextCount = (previewHandoffRetainCountByThreadKey.get(threadKey) ?? 1) - 1;
    if (nextCount > 0) {
      previewHandoffRetainCountByThreadKey.set(threadKey, nextCount);
      return;
    }
    previewHandoffRetainCountByThreadKey.delete(threadKey);
    cancelPendingPreviewHandoffCleanup(threadKey);

    const timer = setTimeout(() => {
      previewHandoffCleanupTimerByThreadKey.delete(threadKey);
      if ((previewHandoffRetainCountByThreadKey.get(threadKey) ?? 0) > 0) {
        return;
      }
      useOptimisticThreadMessagesStore.getState().clearPreviewHandoffs(threadRef);
    }, PREVIEW_HANDOFF_UNMOUNT_GRACE_MS);
    previewHandoffCleanupTimerByThreadKey.set(threadKey, timer);
  };
}

export function resetOptimisticThreadMessagesStoreForTests(): void {
  for (const timer of previewHandoffCleanupTimerByThreadKey.values()) {
    clearTimeout(timer);
  }
  previewHandoffCleanupTimerByThreadKey.clear();
  previewHandoffRetainCountByThreadKey.clear();
  useOptimisticThreadMessagesStore.setState({
    messagesByThreadKey: {},
    previewHandoffsByThreadKey: {},
  });
}
