/**
 * What the card for reading chats lists and sends
 * (docs/design/reading-chats.md, "Ask first").
 */
import type {
  ChatReadPurpose,
  ChatReadRequestChat,
  ChatReadRespondInput,
  EnvironmentId,
} from "@threadlines/contracts";

import type { OpenChatRead } from "../../environments/chatReads/chatReads.logic";

/**
 * The user's own ticks for a request, by chat id. Undefined until they touch
 * one: then every chat starts as the server suggests. From the first touch on
 * the list is theirs, so a chat that joins later starts unticked.
 */
export type ChatTicks = ReadonlyMap<string, boolean>;

export const isTicked = (ticks: ChatTicks | undefined, chat: ChatReadRequestChat): boolean =>
  ticks === undefined ? chat.suggested : ticks.get(chat.threadId) === true;

/** The ticks after `changed` were all ticked or unticked. `all` is everything listed. */
export function withTicks(
  ticks: ChatTicks | undefined,
  all: readonly ChatReadRequestChat[],
  changed: readonly ChatReadRequestChat[],
  on: boolean,
): ChatTicks {
  const next = new Map(
    ticks ?? all.map((chat): [string, boolean] => [chat.threadId, chat.suggested]),
  );
  for (const chat of changed) next.set(chat.threadId, on);
  return next;
}

/** One request with the chats the card listed for it. */
export interface ListedChatRead extends OpenChatRead {
  readonly chats: readonly ChatReadRequestChat[];
  readonly ticks: ChatTicks | undefined;
}

/** The answer each computer gets: every chat listed for it, and the ticked ones. */
export function chatReadAnswers(
  listed: readonly ListedChatRead[],
  allow: boolean,
): { readonly environmentId: EnvironmentId; readonly input: ChatReadRespondInput }[] {
  return listed.map(({ environmentId, request, chats, ticks }) => ({
    environmentId,
    input: {
      requestId: request.requestId,
      seenIds: chats.map((chat) => chat.threadId),
      allowedIds: allow
        ? chats.filter((chat) => isTicked(ticks, chat)).map((chat) => chat.threadId)
        : [],
    },
  }));
}

export interface ChatReadProject {
  /** Null: the General Chats. */
  readonly name: string | null;
  readonly chats: readonly ChatReadRequestChat[];
}

const wordsOf = (text: string) => text.toLowerCase().split(/\s+/u).filter(Boolean);

/**
 * Chats by project, the newest first in each and the project with the newest
 * chat first. With a filter, only chats whose title or project has all its words.
 */
export function groupByProject(
  chats: readonly ChatReadRequestChat[],
  filter: string,
): ChatReadProject[] {
  const words = wordsOf(filter);
  const byName = new Map<string | null, ChatReadRequestChat[]>();
  for (const chat of chats) {
    if (words.length > 0) {
      const text = `${chat.title} ${chat.project ?? GENERAL_CHATS}`.toLowerCase();
      if (!words.every((word) => text.includes(word))) continue;
    }
    const group = byName.get(chat.project);
    if (group === undefined) byName.set(chat.project, [chat]);
    else group.push(chat);
  }
  const times = new Map(chats.map((chat) => [chat, Date.parse(chat.lastActivityAt)]));
  const newestFirst = (left: ChatReadRequestChat, right: ChatReadRequestChat) =>
    times.get(right)! - times.get(left)!;
  return [...byName]
    .map(([name, members]) => ({ name, chats: members.toSorted(newestFirst) }))
    .toSorted((left, right) => newestFirst(left.chats[0]!, right.chats[0]!));
}

/** The ticked chats a filter leaves out. Allow shares them like the ones that show. */
export function tickedButHidden(
  chats: readonly ChatReadRequestChat[],
  ticks: ChatTicks | undefined,
  shown: readonly ChatReadProject[],
): ChatReadRequestChat[] {
  const inView = new Set(shown.flatMap((project) => project.chats));
  return chats.filter((chat) => isTicked(ticks, chat) && !inView.has(chat));
}

export const GENERAL_CHATS = "General Chats";

/** What the agent wants the chats for, one line each. `quote` is the agent's or a chat's own words. */
export interface PurposeLine {
  readonly key: string;
  readonly lead: string;
  readonly quote: string | null;
  readonly project: string | null;
}

export function purposeLines(
  purposes: readonly ChatReadPurpose[],
  titleOf: (threadId: string) => string | undefined,
): PurposeLine[] {
  const lines = new Map<string, PurposeLine>();
  for (const { kind, threadId, query, project } of purposes) {
    const title = threadId === undefined ? undefined : titleOf(threadId);
    const line: Omit<PurposeLine, "key"> =
      kind === "read"
        ? title === undefined
          ? { lead: "To read a chat", quote: null, project: null }
          : { lead: "To read", quote: title, project: null }
        : query === undefined
          ? { lead: "To look through your chats", quote: null, project: project ?? null }
          : { lead: "To search for", quote: query, project: project ?? null };
    const key = JSON.stringify(line);
    lines.set(key, { key, ...line });
  }
  return [...lines.values()];
}
