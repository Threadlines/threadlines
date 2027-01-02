import * as Schema from "effect/Schema";
import * as Rpc from "effect/rpc/Rpc";
import * as RpcGroup from "effect/rpc/RpcGroup";

import {
  EnvironmentId,
  IsoDateTime,
  NonNegativeInt,
  PositiveInt,
  ThreadId,
  ThreadParticipantId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";

/**
 * Agents reading the user's other chats (docs/design/reading-chats.md).
 *
 * The computer that holds a chat decides who reads it: for its own agents by
 * the `agentChatReading` setting, for a linked computer's by that link's
 * `readAccess`. Under `ask` it keeps a request until its user answers, and a
 * grant for the exact chats they allowed.
 */

/** `off`: no reads. `ask`: the user allows chats first. `allowed`: every chat. */
export const ChatReadAccess = Schema.Literals(["off", "ask", "allowed"]);
export type ChatReadAccess = typeof ChatReadAccess.Type;
export const DEFAULT_CHAT_READ_ACCESS: ChatReadAccess = "ask";

export const ChatReadRequestId = TrimmedNonEmptyString.pipe(Schema.brand("ChatReadRequestId"));
export type ChatReadRequestId = typeof ChatReadRequestId.Type;
export const ChatReadGrantId = TrimmedNonEmptyString.pipe(Schema.brand("ChatReadGrantId"));
export type ChatReadGrantId = typeof ChatReadGrantId.Type;

/** At most this many chats on one request; the newest ones when there are more. */
export const CHAT_READ_REQUEST_MAX_CHATS = 5_000;
export const CHAT_SEARCH_QUERY_MAX_CHARS = 256;
/** What a linked computer may send as an asker's ids, which a request keeps. */
const CHAT_ASKER_KEY_MAX_CHARS = 512;
/** Chats a search page lists. */
export const CHAT_SEARCH_PAGE_SIZE = 20;
/** Matches listed for each chat. */
export const CHAT_SEARCH_MATCHES_PER_CHAT = 3;

/** A plan's id where a message id goes (`plan:<planId>`). */
export const CHAT_PLAN_MESSAGE_PREFIX = "plan:";

// ----- who asks -----------------------------------------------------------------------

/**
 * The agent that wants to read, as its own computer describes it. For a linked
 * computer every name here is a claim: shown to the user as that computer's
 * words, and never what a permission is decided on besides matching a grant.
 */
export const ChatReadAsker = Schema.Struct({
  threadId: ThreadId.check(Schema.isMaxLength(CHAT_ASKER_KEY_MAX_CHARS)),
  threadTitle: Schema.String,
  /** The asking agent in a room; null for the chat's own agent. */
  participantId: Schema.NullOr(ThreadParticipantId),
  agentName: TrimmedNonEmptyString,
  /** The provider instance and the company behind its model: what a grant is for. */
  providerKey: TrimmedNonEmptyString.check(Schema.isMaxLength(CHAT_ASKER_KEY_MAX_CHARS)),
  /** Who would receive the text, for the card ("OpenAI"). */
  providerName: TrimmedNonEmptyString,
  /**
   * When the user last wrote in the asking chat. Chats declined after it are
   * not asked about again. Affects only repeat cards, never access.
   */
  lastUserMessageAt: Schema.NullOr(IsoDateTime),
  /**
   * Its provider keeps one tool connection for several chats, so this could be
   * any of them. Nobody is asked then, and what the user allowed one of them
   * doesn't count: only chats that need no asking can be read.
   */
  shared: Schema.optional(Schema.Literal(true)),
});
export type ChatReadAsker = typeof ChatReadAsker.Type;

// ----- searching ----------------------------------------------------------------------

/** Only what changed after an earlier check, or after a time the user named. */
export const ChatSearchSince = Schema.Union([
  Schema.Struct({ change: NonNegativeInt, at: IsoDateTime }),
  Schema.Struct({ at: IsoDateTime }),
]);
export type ChatSearchSince = typeof ChatSearchSince.Type;

export const ChatSearchRequest = Schema.Struct({
  /** Absent: list chats by last activity. */
  query: Schema.optional(
    TrimmedNonEmptyString.check(Schema.isMaxLength(CHAT_SEARCH_QUERY_MAX_CHARS)),
  ),
  /** Part of a project's name. */
  project: Schema.optional(
    TrimmedNonEmptyString.check(Schema.isMaxLength(CHAT_SEARCH_QUERY_MAX_CHARS)),
  ),
  since: Schema.optional(ChatSearchSince),
  /** Chats on the page; CHAT_SEARCH_PAGE_SIZE at most and when absent. */
  limit: Schema.optional(PositiveInt),
  /** The page after this one, as this computer gave it. */
  cursor: Schema.optional(TrimmedNonEmptyString),
  /**
   * The user has since asked for chats they said no to, so they may be asked
   * about again. Absent: from a version that asks again once the user writes.
   */
  askAgain: Schema.optional(Schema.Boolean),
});
export type ChatSearchRequest = typeof ChatSearchRequest.Type;

export const ChatSearchMatch = Schema.Struct({
  /** A message's id, or `plan:<planId>` for a proposed plan. */
  messageId: TrimmedNonEmptyString,
  at: IsoDateTime,
  role: Schema.Literals(["user", "assistant"]),
  snippet: Schema.String,
  /** The last message of a turn that ended: the answer the chat shows. */
  final: Schema.optional(Schema.Literal(true)),
  /** It arrived with a move, so the chat it moved from holds it too. */
  imported: Schema.optional(Schema.Literal(true)),
  /** A move leaves this one behind (a side answer or a plan). */
  staysBehind: Schema.optional(Schema.Literal(true)),
});
export type ChatSearchMatch = typeof ChatSearchMatch.Type;

/** The other copy of a chat that moved. */
export const ChatCopyRef = Schema.Struct({
  environmentId: EnvironmentId,
  threadId: ThreadId,
  movedAt: IsoDateTime,
});
export type ChatCopyRef = typeof ChatCopyRef.Type;

export const ChatSearchRow = Schema.Struct({
  threadId: ThreadId,
  title: Schema.String,
  /** Its project's name; null for a General Chat. */
  project: Schema.NullOr(Schema.String),
  archived: Schema.optional(Schema.Literal(true)),
  lastActivityAt: IsoDateTime,
  /** The title has the words, whether or not a message does. */
  titleMatch: Schema.optional(Schema.Literal(true)),
  /** Its reply is still being written, so that part isn't searched yet. */
  stillWriting: Schema.optional(Schema.Literal(true)),
  /** The chat went on there; this is the read-only copy it left. */
  movedTo: Schema.optional(ChatCopyRef),
  /** Newest first. With `movedTo`, the newest that stay behind are listed besides. */
  matches: Schema.Array(ChatSearchMatch),
});
export type ChatSearchRow = typeof ChatSearchRow.Type;

/**
 * Chats on this computer the asker may not read, if any: `waiting` for the
 * user's answer, `declined` by them, `off` in its settings, or `cannot_ask`
 * when the asker can't be told apart from another chat (`ChatReadAsker.shared`). Never depends on the
 * search's words.
 */
export const ChatReadRestriction = Schema.Literals(["waiting", "declined", "off", "cannot_ask"]);
export type ChatReadRestriction = typeof ChatReadRestriction.Type;

export const ChatSearchPage = Schema.Union([
  Schema.Struct({ outcome: Schema.Literal("off") }),
  Schema.Struct({
    outcome: Schema.Literal("ok"),
    /** This computer's clock when the search was fixed. */
    through: IsoDateTime,
    /** The last change it counted (chat_message_changes). */
    change: NonNegativeInt,
    rows: Schema.Array(ChatSearchRow),
    next: Schema.optional(TrimmedNonEmptyString),
    restricted: Schema.optional(ChatReadRestriction),
    /**
     * The search named the asker's own project, so nobody was asked about other
     * projects. Says nothing about whether there are any by that name.
     */
    ownProjectOnly: Schema.optional(Schema.Literal(true)),
    requestId: Schema.optional(ChatReadRequestId),
    /** Readable chats whose reply is still being written. */
    stillWriting: NonNegativeInt,
  }),
]);
export type ChatSearchPage = typeof ChatSearchPage.Type;

// ----- the user's side ----------------------------------------------------------------

/** What an agent asked to read for. The words are the agent's. */
export const ChatReadPurpose = Schema.Struct({
  kind: Schema.Literals(["search", "read"]),
  /** `read`: the one chat it named. */
  threadId: Schema.optional(ThreadId),
  query: Schema.optional(Schema.String),
  project: Schema.optional(Schema.String),
});
export type ChatReadPurpose = typeof ChatReadPurpose.Type;

/** The linked computer an asker runs on; null in a request: this computer. */
export const ChatReadFrom = Schema.Struct({
  deviceId: TrimmedNonEmptyString,
  environmentId: Schema.NullOr(EnvironmentId),
  label: TrimmedNonEmptyString,
});
export type ChatReadFrom = typeof ChatReadFrom.Type;

const ChatReadParty = {
  from: Schema.NullOr(ChatReadFrom),
  askerThreadId: ThreadId,
  askerThreadTitle: Schema.String,
  agentName: TrimmedNonEmptyString,
  providerName: TrimmedNonEmptyString,
};

/** A request waiting for this computer's user. */
export const ChatReadRequest = Schema.Struct({
  requestId: ChatReadRequestId,
  ...ChatReadParty,
  purposes: Schema.Array(ChatReadPurpose),
  chatCount: PositiveInt,
  createdAt: IsoDateTime,
  expiresAt: IsoDateTime,
});
export type ChatReadRequest = typeof ChatReadRequest.Type;

/** Chats an agent can read now because the user allowed them. */
export const ChatReadGrant = Schema.Struct({
  grantId: ChatReadGrantId,
  ...ChatReadParty,
  chatCount: PositiveInt,
  createdAt: IsoDateTime,
  expiresAt: IsoDateTime,
});
export type ChatReadGrant = typeof ChatReadGrant.Type;

/**
 * A request an agent here made on a linked computer, still waiting for the
 * user there. An app connected to that computer shows the request itself;
 * any other can only say where to answer it.
 */
export const ChatReadWaiting = Schema.Struct({
  /** The asking chat, on this computer. */
  threadId: ThreadId,
  requestId: ChatReadRequestId,
  environmentId: EnvironmentId,
  computer: Schema.String,
});
export type ChatReadWaiting = typeof ChatReadWaiting.Type;

export const ChatReadsSnapshot = Schema.Struct({
  requests: Schema.Array(ChatReadRequest),
  grants: Schema.Array(ChatReadGrant),
  waiting: Schema.Array(ChatReadWaiting),
});
export type ChatReadsSnapshot = typeof ChatReadsSnapshot.Type;

/** One chat on a request's card. */
export const ChatReadRequestChat = Schema.Struct({
  threadId: ThreadId,
  title: Schema.String,
  /** Null for a General Chat. */
  project: Schema.NullOr(Schema.String),
  archived: Schema.optional(Schema.Literal(true)),
  lastActivityAt: IsoDateTime,
  /** In a project the agent named, or no project was named: ticked at first. */
  suggested: Schema.Boolean,
});
export type ChatReadRequestChat = typeof ChatReadRequestChat.Type;

export const ChatReadRequestInput = Schema.Struct({ requestId: ChatReadRequestId });
export type ChatReadRequestInput = typeof ChatReadRequestInput.Type;
export const ChatReadRequestChats = Schema.Struct({ chats: Schema.Array(ChatReadRequestChat) });
export type ChatReadRequestChats = typeof ChatReadRequestChats.Type;

/**
 * The user's answer. `seenIds` are the chats the card showed: those not in
 * `allowedIds` are declined, and any the request gained since are asked about
 * on their own. An empty `allowedIds` declines them all.
 */
export const ChatReadRespondInput = Schema.Struct({
  requestId: ChatReadRequestId,
  seenIds: Schema.Array(ThreadId),
  allowedIds: Schema.Array(ThreadId),
});
export type ChatReadRespondInput = typeof ChatReadRespondInput.Type;

export const ChatReadRevokeInput = Schema.Struct({ grantId: ChatReadGrantId });
export type ChatReadRevokeInput = typeof ChatReadRevokeInput.Type;

/** Sent to the asking computer after an answer elsewhere, so it checks right away. */
export const ChatReadNudgeInput = Schema.Struct({ threadId: ThreadId });
export type ChatReadNudgeInput = typeof ChatReadNudgeInput.Type;

/** Where a request stands, for the computer that asked. `gone`: not known here. */
export const ChatReadRequestState = Schema.Literals([
  "open",
  "allowed",
  "declined",
  "expired",
  "gone",
]);
export type ChatReadRequestState = typeof ChatReadRequestState.Type;

export class ChatReadError extends Schema.TaggedError<ChatReadError>()("ChatReadError", {
  detail: TrimmedNonEmptyString,
}) {
  override get message(): string {
    return this.detail;
  }
}

export const CHAT_READS_WS_METHODS = {
  subscribe: "chatReads.subscribe",
  chats: "chatReads.chats",
  respond: "chatReads.respond",
  revoke: "chatReads.revoke",
  nudge: "chatReads.nudge",
} as const;

/** This computer's open requests and grants, now and whenever they change. */
export const WsChatReadsSubscribeRpc = Rpc.make(CHAT_READS_WS_METHODS.subscribe, {
  payload: Schema.Struct({}),
  success: ChatReadsSnapshot,
  error: ChatReadError,
  stream: true,
});

export const WsChatReadsChatsRpc = Rpc.make(CHAT_READS_WS_METHODS.chats, {
  payload: ChatReadRequestInput,
  success: ChatReadRequestChats,
  error: ChatReadError,
});

/** Allowing any chat needs an app the user trusts to answer (docs/design/reading-chats.md). */
export const WsChatReadsRespondRpc = Rpc.make(CHAT_READS_WS_METHODS.respond, {
  payload: ChatReadRespondInput,
  error: ChatReadError,
});

export const WsChatReadsRevokeRpc = Rpc.make(CHAT_READS_WS_METHODS.revoke, {
  payload: ChatReadRevokeInput,
  error: ChatReadError,
});

export const WsChatReadsNudgeRpc = Rpc.make(CHAT_READS_WS_METHODS.nudge, {
  payload: ChatReadNudgeInput,
  error: ChatReadError,
});

/** A group of its own, for the same reason as WsLinkedThreadsRpcGroup. */
export const WsChatReadsRpcGroup = RpcGroup.make(
  WsChatReadsSubscribeRpc,
  WsChatReadsChatsRpc,
  WsChatReadsRespondRpc,
  WsChatReadsRevokeRpc,
  WsChatReadsNudgeRpc,
);
