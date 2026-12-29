/**
 * Agents asking to read the user's other chats, as this app sees them
 * (docs/design/reading-chats.md). Every connected computer whose server
 * reports `chatReads` streams its open requests and what it allowed. Answers go
 * to the computer that holds the chats, over this app's own connection to it.
 *
 * Loads at startup, for the sidebar. What the card needs is in
 * components/chatReads, loaded with it.
 */
import { scopedThreadKey } from "@threadlines/client-runtime";
import type { ChatReadsSnapshot, EnvironmentId, ScopedThreadRef } from "@threadlines/contracts";
import { useMemo } from "react";
import { create } from "zustand";
import { useShallow } from "zustand/react/shallow";

import type { WsRpcClient } from "../../rpc/wsRpcClient";
import { selectSidebarThreadSummaryByRef, useStore } from "../../store";
import { startComputerStreams, withoutForgotten } from "../computerStreams";
import { readEnvironmentConnection } from "../runtime";
import {
  askingChatKeys,
  askingChatOf,
  chatReadKey,
  type ChatReadsByComputer,
  groupChatReadsByChat,
  listOpenChatReads,
  type OpenChatRead,
} from "./chatReads.logic";

interface ChatReadsState {
  readonly byEnvironmentId: ChatReadsByComputer;
  /** Requests answered here, hidden until their computer's next snapshot drops them. */
  readonly answered: ReadonlySet<string>;
  /** Every request this app can answer now, oldest first. */
  readonly open: readonly OpenChatRead[];
  /** Scoped keys of the chats that ask. The same set until it changes. */
  readonly askingKeys: ReadonlySet<string>;
}

const NO_KEYS: ReadonlySet<string> = new Set();
const NOTHING: ChatReadsState = {
  byEnvironmentId: {},
  answered: NO_KEYS,
  open: [],
  askingKeys: NO_KEYS,
};

export const useChatReadsStore = create<ChatReadsState>(() => NOTHING);

function update(next: Partial<Pick<ChatReadsState, "byEnvironmentId" | "answered">>): void {
  useChatReadsStore.setState((state) => {
    const byEnvironmentId = next.byEnvironmentId ?? state.byEnvironmentId;
    const answered = next.answered ?? state.answered;
    const open = listOpenChatReads(byEnvironmentId, answered);
    const keys = askingChatKeys(byEnvironmentId, open);
    const same =
      keys.size === state.askingKeys.size && [...keys].every((key) => state.askingKeys.has(key));
    return { byEnvironmentId, answered, open, askingKeys: same ? state.askingKeys : keys };
  });
}

export function receiveChatReads(environmentId: EnvironmentId, snapshot: ChatReadsSnapshot): void {
  const { byEnvironmentId, answered } = useChatReadsStore.getState();
  const listed = new Set(
    snapshot.requests.map((request) => chatReadKey({ environmentId, request })),
  );
  const done = [...answered].filter(
    (key) => key.startsWith(`${environmentId}:`) && !listed.has(key),
  );
  update({
    byEnvironmentId: { ...byEnvironmentId, [environmentId]: { snapshot, live: true } },
    ...(done.length > 0
      ? { answered: new Set([...answered].filter((key) => !done.includes(key))) }
      : {}),
  });
}

export function markChatReadsStale(environmentId: EnvironmentId): void {
  const { byEnvironmentId } = useChatReadsStore.getState();
  const entry = byEnvironmentId[environmentId];
  if (entry?.live !== true) return;
  update({ byEnvironmentId: { ...byEnvironmentId, [environmentId]: { ...entry, live: false } } });
}

/** Their computers took these answers: the card and the sidebar drop them now. */
export function markChatReadsAnswered(keys: readonly string[]): void {
  if (keys.length === 0) return;
  update({ answered: new Set([...useChatReadsStore.getState().answered, ...keys]) });
}

export type ChatReadsClient = WsRpcClient["chatReads"];

const clientOverridesForTests = new Map<EnvironmentId, ChatReadsClient>();

/** Browser tests stand in for a computer's server: its chat read calls go to `client`. */
export function __setChatReadsClientForTests(
  environmentId: EnvironmentId,
  client: ChatReadsClient,
): void {
  clientOverridesForTests.set(environmentId, client);
}

export function __resetChatReadsForTests(): void {
  clientOverridesForTests.clear();
  useChatReadsStore.setState(NOTHING);
}

/** The chat read calls of this app's connection to a computer. Throws without one. */
export function requireChatReadsClient(environmentId: EnvironmentId): ChatReadsClient {
  const client =
    clientOverridesForTests.get(environmentId) ??
    readEnvironmentConnection(environmentId)?.client.chatReads;
  if (client === undefined) throw new Error("This app isn't connected to that computer.");
  return client;
}

/** Keeps a `chatReads.subscribe` stream open to every connected computer that has it. */
export function startChatReadsSync(): () => void {
  return startComputerStreams({
    capability: "chatReads",
    open: (environmentId, client) => {
      const stale = () => markChatReadsStale(environmentId);
      const stop = client.chatReads.subscribe(
        (snapshot) => receiveChatReads(environmentId, snapshot),
        { onRetry: stale, onResubscribe: stale },
      );
      return () => {
        stop();
        stale();
      };
    },
    keepOnly: (known) => {
      const { byEnvironmentId } = useChatReadsStore.getState();
      const kept = withoutForgotten(byEnvironmentId, known);
      if (kept !== byEnvironmentId) update({ byEnvironmentId: kept });
    },
  });
}

/** Whether a chat has a card to show: a request to answer, or one open only elsewhere. */
export function useHasChatReadCard(chat: ScopedThreadRef): boolean {
  return useChatReadsStore((state) => state.askingKeys.has(scopedThreadKey(chat)));
}

/**
 * Requests whose asking chat isn't one of this app's rows (its computer isn't
 * connected here, or it is archived), by chat. Every other asking chat reads
 * as needing the user on its own row.
 */
export function useUnlistedChatReads(): ReturnType<typeof groupChatReadsByChat> {
  const open = useChatReadsStore((state) => state.open);
  const unlisted = useStore(
    useShallow((state) =>
      open.filter((item) => {
        const chat = askingChatOf(item);
        const row = chat === null ? undefined : selectSidebarThreadSummaryByRef(state, chat);
        return row === undefined || row.archivedAt !== null;
      }),
    ),
  );
  return useMemo(() => groupChatReadsByChat(unlisted), [unlisted]);
}
