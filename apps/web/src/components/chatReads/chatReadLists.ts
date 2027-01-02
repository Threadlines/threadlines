/**
 * The chats each open request asks for, and the user's ticks on them. Kept
 * here rather than in the card, so the ticks outlive leaving the chat and
 * coming back. Loads with the card.
 */
import type { ChatReadRequestChat } from "@threadlines/contracts";
import { useEffect } from "react";
import { create } from "zustand";

import { requireChatReadsClient, useChatReadsStore } from "../../environments/chatReads/chatReads";
import { chatReadKey, type OpenChatRead } from "../../environments/chatReads/chatReads.logic";
import { describeComputerLinkFailure } from "../../environments/links/computerLinks";
import type { ChatTicks } from "./chatReadCard.logic";

/** How long an answer waits after a list changes, so a click can't cover chats just added. */
const SETTLE_MS = 700;

export interface ChatReadList {
  /** Null until the first load. A reload keeps the last list. */
  readonly chats: readonly ChatReadRequestChat[] | null;
  /** What the request covered when this was last asked for (coverageOf). */
  readonly covers: string;
  readonly loading: boolean;
  readonly settling: boolean;
  readonly error: string | null;
  readonly ticks: ChatTicks | undefined;
}

export const useChatReadListStore = create<Readonly<Record<string, ChatReadList | undefined>>>(
  () => ({}),
);

const EMPTY: ChatReadList = {
  chats: null,
  covers: "",
  loading: false,
  settling: false,
  error: null,
  ticks: undefined,
};

/** A full request keeps its count when a chat asked for by id takes another's place. */
const coverageOf = ({ request }: OpenChatRead): string =>
  JSON.stringify([
    request.chatCount,
    request.purposes.flatMap((purpose) => purpose.threadId ?? []),
  ]);

function patch(key: string, next: Partial<ChatReadList>): void {
  useChatReadListStore.setState((state) => ({ [key]: { ...(state[key] ?? EMPTY), ...next } }));
}

export function setChatTicks(key: string, ticks: ChatTicks): void {
  patch(key, { ticks });
}

/** Lists of requests their computer no longer has open. */
function dropClosed(): void {
  const { byEnvironmentId } = useChatReadsStore.getState();
  const kept = new Set<string>();
  const unknown: string[] = [];
  for (const [environmentId, entry] of Object.entries(byEnvironmentId)) {
    if (entry === undefined) continue;
    if (!entry.live) unknown.push(`${environmentId}:`);
    for (const request of entry.snapshot.requests)
      kept.add(`${environmentId}:${request.requestId}`);
  }
  useChatReadListStore.setState(
    (state) =>
      Object.fromEntries(
        Object.entries(state).filter(
          ([key]) => kept.has(key) || unknown.some((prefix) => key.startsWith(prefix)),
        ),
      ),
    true,
  );
}

export async function loadChatReadList(open: OpenChatRead): Promise<void> {
  const key = chatReadKey(open);
  dropClosed();
  patch(key, { loading: true, error: null, covers: coverageOf(open) });
  try {
    const { chats } = await requireChatReadsClient(open.environmentId).chats({
      requestId: open.request.requestId,
    });
    patch(key, { chats, loading: false, settling: true });
    setTimeout(() => {
      if (useChatReadListStore.getState()[key]?.chats === chats) patch(key, { settling: false });
    }, SETTLE_MS);
  } catch (error) {
    patch(key, {
      loading: false,
      error: describeComputerLinkFailure(error, "Couldn't load these chats."),
    });
  }
}

/** Loads each request's chats, and again when chats join it. */
export function useChatReadLists(
  requests: readonly OpenChatRead[],
): readonly { readonly open: OpenChatRead; readonly key: string; readonly list: ChatReadList }[] {
  const lists = useChatReadListStore();
  useEffect(() => {
    for (const open of requests) {
      const list = lists[chatReadKey(open)];
      if (list?.loading === true || list?.covers === coverageOf(open)) continue;
      void loadChatReadList(open);
    }
  }, [lists, requests]);
  return requests.map((open) => {
    const key = chatReadKey(open);
    return { open, key, list: lists[key] ?? { ...EMPTY, loading: true } };
  });
}
