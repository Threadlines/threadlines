import type { ChatReadRequestChat, ScopedThreadRef } from "@threadlines/contracts";
import { type ReactNode, useMemo, useState } from "react";

import {
  markChatReadsAnswered,
  requireChatReadsClient,
  useChatReadsStore,
} from "../../environments/chatReads/chatReads";
import {
  askingChatOf,
  type ChatReadAsk,
  chatReadsAskedBy,
  chatReadsWaitingElsewhere,
  groupChatReadAsks,
  type OpenChatRead,
} from "../../environments/chatReads/chatReads.logic";
import { describeComputerLinkFailure } from "../../environments/links/computerLinks";
import { useComputerLabel } from "../sidebar/linkedComputers";
import { Button } from "../ui/button";
import { chatReadAnswers, isTicked, purposeLines, withTicks } from "./chatReadCard.logic";
import { loadChatReadList, setChatTicks, useChatReadLists } from "./chatReadLists";
import { ChatReadChatList } from "./ChatReadChatList";

const NOWHERE: readonly string[] = [];

/**
 * An agent of this chat wants to read the user's other chats: what for, who
 * gets the text, and the chats to tick, from every connected computer at once
 * (docs/design/reading-chats.md, "Ask first"). Docked above the message box
 * like the other requests.
 */
export default function ChatReadCard({ chat }: { readonly chat: ScopedThreadRef }) {
  const open = useChatReadsStore((state) => state.open);
  const byEnvironmentId = useChatReadsStore((state) => state.byEnvironmentId);
  const requests = useMemo(() => chatReadsAskedBy(open, chat), [open, chat]);
  const elsewhere = useMemo(
    () => chatReadsWaitingElsewhere(byEnvironmentId, chat).map((item) => item.computer),
    [byEnvironmentId, chat],
  );
  if (requests.length === 0) {
    if (elsewhere.length === 0) return null;
    return (
      <div className="space-y-2 px-4 py-3.5 sm:px-5 sm:py-4" data-testid="chat-read-elsewhere">
        <CardHeading>An agent wants to read your chats on {listed(elsewhere)}</CardHeading>
        <WaitingElsewhere computers={elsewhere} />
      </div>
    );
  }
  return (
    <div className="px-4 py-3.5 sm:px-5 sm:py-4">
      <ChatReadAsks requests={requests} elsewhere={elsewhere} />
    </div>
  );
}

const listed = (names: readonly string[]) => new Intl.ListFormat("en").format(names);

function CardHeading({
  inDialog = false,
  children,
}: {
  readonly inDialog?: boolean;
  readonly children: ReactNode;
}) {
  return (
    <div className="flex flex-wrap items-center gap-2">
      {/* A dialog's own title says it there. */}
      {inDialog ? null : <span className="text-sm tracking-[0.2em] uppercase">Agent request</span>}
      <span className="text-sm font-medium" data-testid="chat-read-heading">
        {children}
      </span>
    </div>
  );
}

function WaitingElsewhere({ computers }: { readonly computers: readonly string[] }) {
  return (
    <p className="text-xs text-muted-foreground">
      Open Threadlines on {listed(computers)} to allow chats there.
    </p>
  );
}

/** One chat's requests, one agent at a time. */
export function ChatReadAsks({
  requests,
  elsewhere = NOWHERE,
  inDialog = false,
}: {
  readonly requests: readonly OpenChatRead[];
  readonly elsewhere?: readonly string[];
  readonly inDialog?: boolean;
}) {
  const asks = useMemo(() => groupChatReadAsks(requests), [requests]);
  const ask = asks[0];
  if (ask === undefined) return null;
  return (
    <AskCard key={ask.key} ask={ask} asks={asks.length} elsewhere={elsewhere} inDialog={inDialog} />
  );
}

function AskCard({
  ask,
  asks,
  elsewhere,
  inDialog,
}: {
  readonly ask: ChatReadAsk;
  readonly asks: number;
  readonly elsewhere: readonly string[];
  readonly inDialog: boolean;
}) {
  const computerLabel = useComputerLabel();
  const lists = useChatReadLists(ask.requests);
  const [sending, setSending] = useState(false);
  const [refusals, setRefusals] = useState<Readonly<Record<string, string>>>({});

  const loaded = lists.flatMap(({ open, key, list }) =>
    list.chats === null
      ? []
      : [{ ...open, key, chats: list.chats, ticks: list.ticks, computer: computerOf(open) }],
  );
  const ready =
    loaded.length > 0 && !sending && lists.every(({ list }) => !list.loading && !list.settling);
  const ticked = loaded.reduce(
    (sum, item) => sum + item.chats.filter((chat) => isTicked(item.ticks, chat)).length,
    0,
  );
  const several = ask.requests.length > 1;
  const only = several ? null : ask.requests[0]!;
  const purposes = useMemo(() => {
    const titles = new Map(
      lists.flatMap(({ list }) => (list.chats ?? []).map((chat) => [chat.threadId, chat.title])),
    );
    return purposeLines(
      ask.requests.flatMap(({ request }) => request.purposes),
      (threadId) => titles.get(threadId as ChatReadRequestChat["threadId"]),
    );
  }, [ask.requests, lists]);

  function computerOf({ environmentId }: OpenChatRead): string {
    return computerLabel(environmentId, "another computer");
  }

  const respond = async (allow: boolean) => {
    setSending(true);
    setRefusals({});
    const answers = chatReadAnswers(loaded, allow);
    const results = await Promise.allSettled(
      answers.map(async ({ environmentId, input }) =>
        requireChatReadsClient(environmentId).respond(input),
      ),
    );
    const answered: string[] = [];
    const refused: Record<string, string> = {};
    const nudged = new Map<string, ScopedThreadRef>();
    for (const [index, result] of results.entries()) {
      const item = loaded[index]!;
      if (result.status === "rejected") {
        refused[item.key] = describeComputerLinkFailure(
          result.reason,
          "Couldn't send your answer. Try again.",
        );
        continue;
      }
      answered.push(item.key);
      const chat = askingChatOf(item);
      if (chat !== null && chat.environmentId !== item.environmentId) {
        nudged.set(chat.environmentId, chat);
      }
    }
    // The asking computer looks for answers on its own too; this saves the wait.
    for (const chat of nudged.values()) {
      try {
        void requireChatReadsClient(chat.environmentId)
          .nudge({ threadId: chat.threadId })
          .catch(() => undefined);
      } catch {
        // This app isn't connected to it.
      }
    }
    setRefusals(refused);
    setSending(false);
    markChatReadsAnswered(answered);
  };

  return (
    <div data-testid="chat-read-card">
      <div className="space-y-2">
        <CardHeading inDialog={inDialog}>
          <bdi>{ask.agentName}</bdi>{" "}
          {only !== null && only.request.from !== null
            ? `wants to read your chats on ${computerOf(only)}`
            : "wants to read your other chats"}
          {asks > 1 ? (
            <span className="ms-2 text-xs font-normal text-muted-foreground tabular-nums">
              1 of {asks}
            </span>
          ) : null}
        </CardHeading>
        {purposes.length > 0 ? (
          <ul
            className="space-y-0.5 text-sm text-muted-foreground"
            data-testid="chat-read-purposes"
          >
            {purposes.map(({ key, lead, quote, project }) => (
              <li key={key} className="line-clamp-2 wrap-anywhere">
                {lead}
                {quote !== null ? (
                  <>
                    {" "}
                    <bdi className="text-foreground">"{quote}"</bdi>
                  </>
                ) : null}
                {project !== null ? (
                  <>
                    {" "}
                    in <bdi>{project}</bdi>
                  </>
                ) : null}
              </li>
            ))}
          </ul>
        ) : null}
        {loaded.length > 0 ? (
          <ChatReadChatList
            groups={loaded}
            disabled={sending}
            onTick={(key, chats, on) => {
              const item = loaded.find((candidate) => candidate.key === key);
              if (item) setChatTicks(key, withTicks(item.ticks, item.chats, chats, on));
            }}
          />
        ) : null}
        {lists.map(({ open, key, list }) =>
          list.error !== null ? (
            <p key={key} role="alert" className="text-xs text-destructive-foreground">
              {several ? `${computerOf(open)}: ` : null}
              {list.error}{" "}
              <button
                type="button"
                className="cursor-pointer underline underline-offset-2"
                onClick={() => void loadChatReadList(open)}
              >
                Try again
              </button>
            </p>
          ) : list.chats === null ? (
            <p key={key} className="py-1 text-xs text-muted-foreground" role="status">
              {several ? `Loading chats on ${computerOf(open)}` : "Loading chats"}
            </p>
          ) : null,
        )}
        <p className="text-xs text-muted-foreground" data-testid="chat-read-terms">
          What it reads goes to {ask.providerName}. Allowing lasts 24 hours, covers new messages in
          the chats you pick, and only lets it read.
        </p>
        {elsewhere.length > 0 ? <WaitingElsewhere computers={elsewhere} /> : null}
        {lists.map(({ open, key }) =>
          refusals[key] !== undefined ? (
            <p key={key} role="alert" className="text-xs text-destructive-foreground">
              {several ? `${computerOf(open)}: ` : null}
              {refusals[key]}
            </p>
          ) : null,
        )}
      </div>
      <div className="mt-3 flex flex-wrap items-center justify-end gap-2">
        <Button size="sm" variant="ghost" disabled={!ready} onClick={() => void respond(false)}>
          Don't allow
        </Button>
        <Button
          size="sm"
          variant="default"
          disabled={!ready || ticked === 0}
          onClick={() => void respond(true)}
          data-testid="chat-read-allow"
        >
          {ticked === 0 ? "Allow" : `Allow ${ticked} ${ticked === 1 ? "chat" : "chats"}`}
        </Button>
      </div>
    </div>
  );
}
