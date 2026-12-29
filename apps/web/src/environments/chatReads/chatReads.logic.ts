/**
 * Which open requests to read chats belong to which chat
 * (docs/design/reading-chats.md). A request lives on the computer that holds
 * the chats; the card sits in the chat that asks, which may be on another one.
 */
import { scopedThreadKey, scopeThreadRef } from "@threadlines/client-runtime";
import type {
  ChatReadRequest,
  ChatReadsSnapshot,
  EnvironmentId,
  ScopedThreadRef,
} from "@threadlines/contracts";

/** One computer's requests and grants, as last heard from it. */
export interface ChatReadsEntry {
  readonly snapshot: ChatReadsSnapshot;
  /** The stream is up, so this is current and the computer takes answers. */
  readonly live: boolean;
}

export type ChatReadsByComputer = Readonly<Partial<Record<EnvironmentId, ChatReadsEntry>>>;

/** A request this app can answer, and the computer that holds its chats. */
export interface OpenChatRead {
  readonly environmentId: EnvironmentId;
  readonly request: ChatReadRequest;
}

export const chatReadKey = ({ environmentId, request }: OpenChatRead): string =>
  `${environmentId}:${request.requestId}`;

/** The chat that asks. Null while its computer hasn't said which one it is. */
export function askingChatOf({ environmentId, request }: OpenChatRead): ScopedThreadRef | null {
  const asker = request.from === null ? environmentId : request.from.environmentId;
  return asker === null ? null : scopeThreadRef(asker, request.askerThreadId);
}

/** Every request this app can answer now, oldest first. One already answered here is left out. */
export function listOpenChatReads(
  byEnvironmentId: ChatReadsByComputer,
  answered: ReadonlySet<string>,
): OpenChatRead[] {
  return (Object.entries(byEnvironmentId) as [EnvironmentId, ChatReadsEntry][])
    .flatMap(([environmentId, entry]) =>
      entry.live ? entry.snapshot.requests.map((request) => ({ environmentId, request })) : [],
    )
    .filter((open) => !answered.has(chatReadKey(open)))
    .toSorted(
      (left, right) =>
        Date.parse(left.request.createdAt) - Date.parse(right.request.createdAt) ||
        chatReadKey(left).localeCompare(chatReadKey(right)),
    );
}

function groupBy<Item>(
  items: readonly Item[],
  keyOf: (item: Item) => string,
): [key: string, members: Item[]][] {
  const groups = new Map<string, Item[]>();
  for (const item of items) {
    const key = keyOf(item);
    const members = groups.get(key);
    if (members === undefined) groups.set(key, [item]);
    else members.push(item);
  }
  return [...groups];
}

/** What one agent asks for: one request on each computer whose chats it wants. */
export interface ChatReadAsk {
  readonly key: string;
  readonly agentName: string;
  readonly providerName: string;
  readonly requests: readonly OpenChatRead[];
}

/** One chat's requests, joined over the computers they are on, one ask for each agent. */
export function groupChatReadAsks(requests: readonly OpenChatRead[]): ChatReadAsk[] {
  return groupBy(requests, ({ request }) =>
    JSON.stringify([request.agentName, request.providerName]),
  ).map(([key, members]) => ({
    key,
    agentName: members[0]!.request.agentName,
    providerName: members[0]!.request.providerName,
    requests: members,
  }));
}

/** Requests of the chats on `environmentId` that only a computer this app can't reach can answer. */
const waitingElsewhere = (byEnvironmentId: ChatReadsByComputer, environmentId: EnvironmentId) => {
  const own = byEnvironmentId[environmentId];
  return own?.live === true
    ? own.snapshot.waiting.filter((item) => byEnvironmentId[item.environmentId]?.live !== true)
    : [];
};

const isChat = (ref: ScopedThreadRef | null, chat: ScopedThreadRef) =>
  ref !== null && ref.environmentId === chat.environmentId && ref.threadId === chat.threadId;

export const chatReadsAskedBy = (open: readonly OpenChatRead[], chat: ScopedThreadRef) =>
  open.filter((item) => isChat(askingChatOf(item), chat));

/** Computers with a request of this chat that this app can't reach, so only they can answer it. */
export function chatReadsWaitingElsewhere(
  byEnvironmentId: ChatReadsByComputer,
  chat: ScopedThreadRef,
): { readonly environmentId: EnvironmentId; readonly computer: string }[] {
  const computers = new Map<EnvironmentId, string>();
  for (const waiting of waitingElsewhere(byEnvironmentId, chat.environmentId)) {
    if (waiting.threadId === chat.threadId) computers.set(waiting.environmentId, waiting.computer);
  }
  return [...computers].map(([environmentId, computer]) => ({ environmentId, computer }));
}

/** Scoped keys of the chats with a request open, here or only where this app can't answer it. */
export function askingChatKeys(
  byEnvironmentId: ChatReadsByComputer,
  open: readonly OpenChatRead[],
): ReadonlySet<string> {
  const elsewhere = (Object.keys(byEnvironmentId) as EnvironmentId[]).flatMap((environmentId) =>
    waitingElsewhere(byEnvironmentId, environmentId).map((item) =>
      scopeThreadRef(environmentId, item.threadId),
    ),
  );
  return new Set(
    [...open.map(askingChatOf), ...elsewhere].flatMap((chat) =>
      chat === null ? [] : [scopedThreadKey(chat)],
    ),
  );
}

/** Requests grouped by the chat that asks, wherever it is. */
export function groupChatReadsByChat(
  open: readonly OpenChatRead[],
): { readonly key: string; readonly requests: readonly OpenChatRead[] }[] {
  return groupBy(open, (item) => {
    const chat = askingChatOf(item);
    return chat !== null
      ? scopedThreadKey(chat)
      : `${item.environmentId}:${item.request.from!.deviceId}:${item.request.askerThreadId}`;
  }).map(([key, requests]) => ({ key, requests }));
}
