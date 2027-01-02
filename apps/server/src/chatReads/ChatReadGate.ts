/**
 * Who may read a chat on this computer, and the asking when nobody has said
 * yet (docs/design/reading-chats.md). Used the same way for this computer's
 * agents and for a linked one's, over `peer.chats.*`.
 *
 * Everything here is decided from this computer's own settings, links and
 * grants, on every call. What the asking computer says about its agent is
 * shown to the user and matched against a grant, and nothing more. Until the
 * user allows a chat, an answer says only that chats like it exist: search
 * words, a time or a project's name are never tried against it.
 *
 * Reading writes nothing to the chat that is read.
 */
import {
  type AgentThreadReadResult,
  type AgentThreadSummary,
  CHAT_READ_REQUEST_MAX_CHATS,
  CHAT_SEARCH_PAGE_SIZE,
  type ChatReadAccess,
  ChatReadAsker,
  ChatReadError,
  type ChatReadGrant,
  ChatReadGrantId,
  ChatReadPurpose,
  type ChatReadRequest,
  type ChatReadRequestChat,
  ChatReadRequestId,
  type ChatReadRespondInput,
  type ChatReadRestriction,
  type ChatReadsSnapshot,
  type ChatSearchPage,
  type ChatSearchRequest,
  EnvironmentId,
  type PeerChatsReadInput,
  type PeerChatsReadResult,
  type PeerChatsRequestsResult,
  type ProjectId,
  ThreadId,
} from "@threadlines/contracts";
import { agentThreadsMode } from "@threadlines/shared/serverSettings";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import type { PeerLink } from "../links/LinkRequests.ts";
import { type OutsideToolLimit, limitReaches } from "../mcp/outsideToolLimit.ts";
import { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import { SqliteReadWorker } from "../persistence/readWorker.ts";
import { ProviderRegistry } from "../provider/Services/ProviderRegistry.ts";
import { linkReadAccess, RelayDeviceRepository } from "../relay/RelayDeviceRepository.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import {
  modelLabel,
  READ_MESSAGE_NOT_FOUND,
  readThreadPage,
  relatedThreadTitles,
  summarizeThread,
} from "../threads/threadOperations.ts";
import {
  type HeldChat,
  readChatSearchCursor,
  readHeldChats,
  readLastChange,
  searchHeldChats,
} from "./chatSearch.ts";

/** How long a request waits for the user, and how long what they allow lasts. */
export const CHAT_READ_TTL = Duration.hours(24);
/** How long an answered request is kept: declined chats aren't asked about again until then. */
const ANSWERED_KEPT = Duration.days(7);
const PRUNE_EVERY = Duration.minutes(5);
/** What an agent asked for, listed on one card at most. */
const PURPOSES_KEPT = 5;
/** Requests one computer's agents can have open at once. */
const OPEN_REQUESTS_KEPT = 50;
const NAME_LIMIT = 200;

/** The linked computer an agent runs on, as its connection presents it. */
export type ChatReadLink = Pick<PeerLink, "deviceId" | "label" | "readAccess">;

/** An agent that wants to read chats here. */
export interface ChatReader {
  readonly asker: ChatReadAsker;
  /** Null: an agent on this computer. */
  readonly link: ChatReadLink | null;
  /** This computer's agent only. */
  readonly here?:
    | {
        readonly projectId: ProjectId;
        /** What outside work leaves it able to reach (outsideToolLimit.ts); null: no limit. */
        readonly limit: OutsideToolLimit | null;
      }
    | undefined;
}

/** What this computer's user was asked for, and what they allowed. */
export type ChatReadsHeld = Pick<ChatReadsSnapshot, "requests" | "grants">;

export interface ChatReadGateShape {
  readonly search: (
    reader: ChatReader,
    request: ChatSearchRequest,
  ) => Effect.Effect<ChatSearchPage, ChatReadError>;
  readonly read: (
    reader: ChatReader,
    input: Omit<PeerChatsReadInput, "asker">,
  ) => Effect.Effect<PeerChatsReadResult, ChatReadError>;
  /** The messages that ended their turn, of a chat's here. */
  readonly finals: (threadId: ThreadId) => Effect.Effect<ReadonlySet<string>>;
  /** Which of these chats it could read right now. Asks nobody. */
  readonly readable: (
    reader: ChatReader,
    threadIds: ReadonlyArray<ThreadId>,
  ) => Effect.Effect<ReadonlyArray<ThreadId>, ChatReadError>;
  /** Where the requests one computer's agents made stand. */
  readonly requestStates: (
    deviceId: string | null,
    requestIds: ReadonlyArray<ChatReadRequestId>,
  ) => Effect.Effect<PeerChatsRequestsResult["requests"], ChatReadError>;
  readonly snapshot: Effect.Effect<ChatReadsHeld, ChatReadError>;
  /** The snapshot now, then again whenever it changes. */
  readonly changes: Stream.Stream<ChatReadsHeld, ChatReadError>;
  /** A request was asked for or answered. */
  readonly answers: Stream.Stream<void>;
  readonly requestChats: (
    requestId: ChatReadRequestId,
  ) => Effect.Effect<ReadonlyArray<ChatReadRequestChat>, ChatReadError>;
  /** The user's answer. The caller checked that this app may give it. */
  readonly respond: (input: ChatReadRespondInput) => Effect.Effect<void, ChatReadError>;
  readonly revoke: (grantId: ChatReadGrantId) => Effect.Effect<void, ChatReadError>;
  /** A link's reading was turned off, or the link is gone: nothing it had is kept. */
  readonly dropLink: (deviceId: string) => Effect.Effect<void>;
}

export class ChatReadGate extends Context.Service<ChatReadGate, ChatReadGateShape>()(
  "threadlines/chatReads/ChatReadGate",
) {}

const readError = (detail: string) => new ChatReadError({ detail });
const isReadError = Schema.is(ChatReadError);

const RequestRow = Schema.Struct({
  requestId: ChatReadRequestId,
  deviceId: Schema.NullOr(Schema.String),
  asker: Schema.fromJsonString(ChatReadAsker),
  purposes: Schema.fromJsonString(Schema.Array(ChatReadPurpose)),
  threadIds: Schema.fromJsonString(Schema.Array(ThreadId)),
  createdAt: Schema.String,
  expiresAt: Schema.String,
});
type RequestRow = typeof RequestRow.Type;
const decodeRequests = Schema.decodeUnknownEffect(Schema.Array(RequestRow));

const GrantRow = Schema.Struct({
  grantId: ChatReadGrantId,
  deviceId: Schema.NullOr(Schema.String),
  asker: Schema.fromJsonString(ChatReadAsker),
  threadIds: Schema.fromJsonString(Schema.Array(ThreadId)),
  createdAt: Schema.String,
  expiresAt: Schema.String,
});
const decodeGrants = Schema.decodeUnknownEffect(Schema.Array(GrantRow));

const encodeAsker = Schema.encodeSync(Schema.fromJsonString(ChatReadAsker));
const encodePurposes = Schema.encodeSync(Schema.fromJsonString(Schema.Array(ChatReadPurpose)));

/** What a caller may read, and why not the rest. */
interface Standing {
  readonly readable: ReadonlyArray<HeldChat>;
  /** Chats the user could be asked about. */
  readonly askable: ReadonlyArray<HeldChat>;
  /** Why the others can't be read; undefined when every chat can. */
  readonly restricted: ChatReadRestriction | undefined;
}

const NOT_READ = { messages: [], next: null, more: false } as const;

/** `project` as a user would say it, against a project's name. */
const inProject = (chat: Pick<HeldChat, "project">, project: string) =>
  (chat.project ?? "General Chats").toLowerCase().includes(project.trim().toLowerCase());

const samePurpose = (left: ChatReadPurpose, right: ChatReadPurpose) =>
  left.kind === right.kind &&
  left.threadId === right.threadId &&
  left.query === right.query &&
  left.project === right.project;

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const readWorker = yield* Effect.serviceOption(SqliteReadWorker);
  const snapshots = yield* ProjectionSnapshotQuery;
  const settings = yield* ServerSettingsService;
  const devices = yield* RelayDeviceRepository;
  const providers = yield* ProviderRegistry;
  const changed = yield* PubSub.sliding<void>(1);
  const answered = yield* PubSub.sliding<void>(1);
  /** One change to requests and grants at a time: each reads what is open before it writes. */
  const lock = yield* Semaphore.make(1);

  const now = Effect.map(DateTime.now, (at) => ({
    iso: DateTime.formatIso(at),
    expires: DateTime.formatIso(DateTime.addDuration(at, CHAT_READ_TTL)),
    kept: DateTime.formatIso(DateTime.subtractDuration(at, ANSWERED_KEPT)),
  }));
  const wrap =
    (what: string) =>
    <A, E>(effect: Effect.Effect<A, E>): Effect.Effect<A, ChatReadError> =>
      effect.pipe(
        Effect.catch((error) =>
          isReadError(error)
            ? Effect.fail(error)
            : Effect.logWarning("chat-reads.failed", { what, error }).pipe(
                Effect.andThen(Effect.fail(readError("This computer's chats couldn't be read."))),
              ),
        ),
      );

  /** Runs a read on the worker's connection, or on the main one when it can't answer. */
  const offThread = <A, E>(read: (on: SqlClient.SqlClient) => Effect.Effect<A, E>) =>
    Effect.gen(function* () {
      if (Option.isNone(readWorker) || !(yield* readWorker.value.isUsable)) return yield* read(sql);
      return yield* read(readWorker.value.sql).pipe(
        Effect.catch((error) =>
          Effect.logWarning("chat-reads.off-thread-failed", { error }).pipe(
            Effect.andThen(read(sql)),
          ),
        ),
      );
    });

  /** The setting that decides, read afresh; a link's row too, so one removed since reads nothing. */
  const accessOf = (link: { readonly deviceId: string } | null): Effect.Effect<ChatReadAccess> =>
    link === null
      ? settings.getSettings.pipe(
          Effect.map((current) => current.agentChatReading),
          Effect.orElseSucceed(() => "off" as const),
        )
      : devices.getDevice(link.deviceId).pipe(
          Effect.map((row) =>
            Option.isSome(row) && row.value.state === "active" && row.value.grant === "peer"
              ? linkReadAccess(row.value)
              : ("off" as const),
          ),
          Effect.orElseSucceed(() => "off" as const),
        );

  const mine = (reader: ChatReader) => sql`
    asker_thread_id = ${reader.asker.threadId} AND provider_key = ${reader.asker.providerKey}
      AND device_id IS ${reader.link?.deviceId ?? null}
  `;

  /** The ids in a JSON column of every row that applies. */
  const idsIn = (rows: ReadonlyArray<{ readonly ids: string }>) =>
    new Set(rows.flatMap((row) => JSON.parse(row.ids) as ReadonlyArray<string>));

  /**
   * What the reader may read of `chats`. Same-project chats on this computer
   * need no asking while agents' threads are on, as thread_read always had it;
   * nor does a chat the asking chat itself started here over its link.
   *
   * Chats the user declined are left alone until they write in the asking chat
   * again, and with `askAgain` false also after that.
   */
  const standingOf = (reader: ChatReader, chats: ReadonlyArray<HeldChat>, askAgain = true) =>
    Effect.gen(function* () {
      const at = yield* now;
      const access = yield* accessOf(reader.link);
      // Any of several chats could be asking: what one of them may read isn't
      // known to be this one's.
      const shared = reader.asker.shared === true;
      const sameProject =
        reader.here !== undefined &&
        (yield* settings.getSettings.pipe(
          Effect.map((current) => agentThreadsMode(current) !== "off"),
          Effect.orElseSucceed(() => false),
        ));
      const free = (chat: HeldChat) =>
        reader.link === null
          ? sameProject && chat.projectId === reader.here?.projectId
          : access !== "off" &&
            !shared &&
            chat.startedBy?.deviceId === reader.link.deviceId &&
            chat.startedBy.threadId === reader.asker.threadId;
      const limit = reader.here?.limit ?? null;
      // General Chats are never an outside agent's to see, whatever its grant.
      const reachable =
        limit === null
          ? chats
          : chats.filter((chat) => chat.project !== null && limitReaches(limit, chat.projectId));
      if (access === "allowed") {
        return { readable: reachable, askable: [], restricted: undefined } satisfies Standing;
      }
      const granted =
        access === "off" || shared
          ? new Set<string>()
          : idsIn(
              yield* sql<{ readonly ids: string }>`
                SELECT thread_ids_json AS "ids" FROM chat_read_grants
                WHERE ${mine(reader)} AND expires_at > ${at.iso}
              `,
            );
      const readable = reachable.filter((chat) => free(chat) || granted.has(chat.threadId));
      const allowed = new Set(readable.map((chat) => chat.threadId));
      const rest = reachable.filter((chat) => !allowed.has(chat.threadId));
      if (rest.length === 0) {
        return { readable, askable: [], restricted: undefined } satisfies Standing;
      }
      if (access === "off") {
        return { readable, askable: [], restricted: "off" } satisfies Standing;
      }
      if (shared) {
        return { readable, askable: [], restricted: "cannot_ask" } satisfies Standing;
      }
      const declined = idsIn(
        yield* sql<{ readonly ids: string }>`
          SELECT declined_ids_json AS "ids" FROM chat_read_requests
          WHERE ${mine(reader)} AND answered_at IS NOT NULL
            AND answered_at > ${askAgain ? (reader.asker.lastUserMessageAt ?? "") : ""}
        `,
      );
      // On the card already, so the user is deciding about them again.
      const asked = idsIn(
        yield* sql<{ readonly ids: string }>`
          SELECT thread_ids_json AS "ids" FROM chat_read_requests
          WHERE ${mine(reader)} AND state = 'open' AND expires_at > ${at.iso}
        `,
      );
      const askable = rest.filter(
        (chat) => !declined.has(chat.threadId) || asked.has(chat.threadId),
      );
      return {
        readable,
        askable,
        restricted: askable.length > 0 ? "waiting" : "declined",
      } satisfies Standing;
    });

  const selectRequests = sql`
    SELECT request_id AS "requestId", device_id AS "deviceId", asker_json AS "asker",
      purposes_json AS "purposes", thread_ids_json AS "threadIds",
      created_at AS "createdAt", expires_at AS "expiresAt"
    FROM chat_read_requests
  `;

  const insertRequest = (input: {
    readonly deviceId: string | null;
    readonly asker: ChatReadAsker;
    readonly purposes: ReadonlyArray<ChatReadPurpose>;
    readonly threadIds: ReadonlyArray<ThreadId>;
  }) =>
    Effect.gen(function* () {
      const at = yield* now;
      const requestId = ChatReadRequestId.make(crypto.randomUUID());
      yield* sql`
        INSERT INTO chat_read_requests (
          request_id, device_id, asker_thread_id, provider_key, asker_json, purposes_json,
          thread_ids_json, state, created_at, expires_at
        ) VALUES (
          ${requestId}, ${input.deviceId}, ${input.asker.threadId}, ${input.asker.providerKey},
          ${encodeAsker(input.asker)}, ${encodePurposes(input.purposes)},
          ${JSON.stringify(input.threadIds)}, 'open', ${at.iso}, ${at.expires}
        )
      `;
      return requestId;
    });

  /** Ends requests nobody answered in time, so a new one can be asked. */
  const expireRequests = Effect.gen(function* () {
    const at = yield* now;
    const ended = yield* sql`
      UPDATE chat_read_requests SET state = 'expired'
      WHERE state = 'open' AND expires_at <= ${at.iso}
      RETURNING request_id
    `;
    return ended.length > 0;
  });

  /**
   * Puts `chats` on the reader's open request, or opens one. Undefined when
   * there is nothing to ask anymore: the user answered or turned reading off
   * since the caller looked.
   */
  const askUser = (
    reader: ChatReader,
    chats: ReadonlyArray<HeldChat>,
    purpose: ChatReadPurpose,
    askAgain?: boolean,
  ): Effect.Effect<ChatReadRequestId | undefined, ChatReadError> =>
    lock.withPermit(
      Effect.gen(function* () {
        const { askable } = yield* standingOf(reader, chats, askAgain);
        if (askable.length === 0) return undefined;
        yield* expireRequests;
        const asker: ChatReadAsker = {
          ...reader.asker,
          threadTitle: reader.asker.threadTitle.slice(0, NAME_LIMIT),
          agentName: reader.asker.agentName.slice(0, NAME_LIMIT),
          providerName: reader.asker.providerName.slice(0, NAME_LIMIT),
        };
        const wanted = askable
          .toSorted((left, right) => right.lastActivityAt.localeCompare(left.lastActivityAt))
          .map((chat) => chat.threadId);
        const [open] = yield* decodeRequests(
          yield* sql`${selectRequests} WHERE ${mine(reader)} AND state = 'open'`,
        );
        if (open === undefined) {
          const [others] = yield* sql<{ readonly open: number }>`
            SELECT COUNT(*) AS "open" FROM chat_read_requests
            WHERE state = 'open' AND device_id IS ${reader.link?.deviceId ?? null}
          `;
          if ((others?.open ?? 0) >= OPEN_REQUESTS_KEPT) {
            return yield* readError("Too many requests to read chats are waiting for the user.");
          }
          const requestId = yield* insertRequest({
            deviceId: reader.link?.deviceId ?? null,
            asker,
            purposes: [purpose],
            threadIds: wanted.slice(0, CHAT_READ_REQUEST_MAX_CHATS),
          });
          yield* PubSub.publish(changed, undefined);
          return requestId;
        }
        const listed = new Set<string>(open.threadIds);
        const added = wanted.filter((id) => !listed.has(id));
        // A chat asked for by id goes first, so a full request still has room for it.
        const threadIds = (
          purpose.kind === "read" ? [...added, ...open.threadIds] : [...open.threadIds, ...added]
        ).slice(0, CHAT_READ_REQUEST_MAX_CHATS);
        const known = open.purposes.some((entry) => samePurpose(entry, purpose));
        if (known && threadIds.every((id) => listed.has(id))) return open.requestId;
        yield* sql`
          UPDATE chat_read_requests SET
            asker_json = ${encodeAsker(asker)},
            purposes_json = ${encodePurposes(
              known ? open.purposes : [...open.purposes, purpose].slice(-PURPOSES_KEPT),
            )},
            thread_ids_json = ${JSON.stringify(threadIds)}
          WHERE request_id = ${open.requestId}
        `;
        yield* PubSub.publish(changed, undefined);
        return open.requestId;
      }).pipe(wrap("ask")),
    );

  const heldChats = (only?: ReadonlyArray<ThreadId>) =>
    offThread((on) => readHeldChats(on, only)).pipe(wrap("chats"));

  const search: ChatReadGateShape["search"] = (reader, request) =>
    Effect.gen(function* () {
      if (reader.link !== null && (yield* accessOf(reader.link)) === "off") {
        return { outcome: "off" } as const;
      }
      const cursor =
        request.cursor === undefined ? undefined : readChatSearchCursor(request.cursor);
      if (cursor !== undefined && Option.isNone(cursor)) {
        return yield* readError("That page can't be read anymore. Search again.");
      }
      // Before the chats are listed: one that starts meanwhile is past this
      // point, so the next look at what's new finds it.
      const at = yield* now;
      const change =
        cursor === undefined ? yield* offThread(readLastChange) : Option.getOrThrow(cursor).change;
      const held = yield* heldChats();
      const here = reader.here;
      const project = request.project;
      const ownProject =
        here === undefined ? undefined : held.find((chat) => chat.projectId === here.projectId);
      // An agent that names its own project is asking about that one, so the
      // user isn't asked about the rest. Any other name can't narrow what they
      // are asked about: that would say whether a project by that name is here.
      const onlyOwn =
        project !== undefined &&
        ownProject !== undefined &&
        (ownProject.project ?? "General Chats").toLowerCase() === project.trim().toLowerCase();
      const others = held.filter(
        (chat) => reader.link !== null || chat.threadId !== reader.asker.threadId,
      );
      const about = onlyOwn ? others.filter((chat) => chat.projectId === here?.projectId) : others;
      const ownProjectOnly = onlyOwn && (yield* accessOf(reader.link)) !== "allowed";
      let standing = yield* standingOf(reader, about, request.askAgain);
      const requestId =
        standing.askable.length > 0 && cursor === undefined
          ? yield* askUser(
              reader,
              standing.askable,
              {
                kind: "search",
                ...(request.query !== undefined ? { query: request.query } : {}),
                ...(project !== undefined ? { project } : {}),
              },
              request.askAgain,
            )
          : undefined;
      if (standing.askable.length > 0 && cursor === undefined && requestId === undefined) {
        standing = yield* standingOf(reader, about, request.askAgain);
      }
      const { readable: readableNow } = onlyOwn ? yield* standingOf(reader, others) : standing;
      const chats =
        project === undefined
          ? readableNow
          : readableNow.filter((chat) => inProject(chat, project));
      const page = yield* offThread((on) =>
        on.withTransaction(
          searchHeldChats(on, {
            chats,
            query: request.query,
            since: request.since,
            cursor: cursor === undefined ? undefined : Option.getOrUndefined(cursor),
            limit: Math.min(CHAT_SEARCH_PAGE_SIZE, request.limit ?? CHAT_SEARCH_PAGE_SIZE),
            change,
            now: at.iso,
          }),
        ),
      );
      return {
        outcome: "ok" as const,
        ...page,
        ...(standing.restricted !== undefined ? { restricted: standing.restricted } : {}),
        ...(ownProjectOnly ? { ownProjectOnly: true as const } : {}),
        ...(requestId !== undefined ? { requestId } : {}),
        stillWriting: chats.filter((chat) => chat.writing).length,
      };
    }).pipe(wrap("search"));

  const readable: ChatReadGateShape["readable"] = (reader, threadIds) =>
    Effect.gen(function* () {
      if (threadIds.length === 0) return [];
      const standing = yield* standingOf(reader, yield* heldChats(threadIds));
      return standing.readable.map((chat) => chat.threadId);
    }).pipe(wrap("readable"));

  const finalsOf = (threadId: ThreadId) =>
    offThread(
      (on) => on<{ readonly messageId: string }>`
        SELECT assistant_message_id AS "messageId" FROM projection_turns
        WHERE thread_id = ${threadId} AND state = 'completed' AND assistant_message_id IS NOT NULL
      `,
    ).pipe(Effect.map((rows) => new Set(rows.map((row) => row.messageId))));

  const open = (reader: ChatReader, chat: HeldChat, input: Omit<PeerChatsReadInput, "asker">) =>
    Effect.gen(function* () {
      const detail = Option.getOrUndefined(
        yield* snapshots.getThreadDetailById(
          chat.threadId,
          chat.archived ? { includeArchived: true } : { offThread: true },
        ),
      );
      if (detail === undefined) return undefined;
      const all = yield* providers.getProviders;
      const shellOf = (threadId: ThreadId) =>
        snapshots.getThreadShellById(threadId).pipe(
          Effect.map(Option.getOrUndefined),
          Effect.orElseSucceed(() => undefined),
        );
      // Chats named inside it (its parent, one that wrote to it) are named
      // only when the reader may read them too.
      const related = new Set<ThreadId>(
        detail.messages.flatMap((message) =>
          message.fromThread === undefined ? [] : [message.fromThread.threadId],
        ),
      );
      if (detail.parentThreadId !== null) related.add(detail.parentThreadId);
      const nameable = new Set<string>(yield* readable(reader, [...related]));
      const titles = yield* relatedThreadTitles(detail, (threadId) =>
        nameable.has(threadId) ? shellOf(threadId) : Effect.succeed(undefined),
      );
      if (reader.link === null) titles.set(reader.asker.threadId, reader.asker.threadTitle);
      const origin = detail.remoteOrigin ?? null;
      const ownOrigin =
        reader.link !== null &&
        origin?.linkDeviceId === reader.link.deviceId &&
        origin.threadId === reader.asker.threadId;
      const unnamed =
        origin === null || ownOrigin
          ? {}
          : { remoteOrigin: { ...origin, threadTitle: "another chat" } };
      const { missing, ...page } = readThreadPage(
        { ...detail, ...unnamed },
        {
          providers: all,
          titles,
          from: input.from,
          after: input.after,
          limit: input.limit,
          messageId: input.messageId,
          offset: input.offset,
          withGaps: true,
          finals: yield* finalsOf(chat.threadId),
        },
      );
      if (missing === true) {
        return {
          outcome: "refused",
          detail: READ_MESSAGE_NOT_FOUND,
          ...NOT_READ,
        } satisfies AgentThreadReadResult;
      }
      const shell = chat.archived ? undefined : yield* shellOf(chat.threadId);
      const summary: AgentThreadSummary =
        shell !== undefined
          ? summarizeThread(
              { ...shell, ...unnamed },
              {
                ...(reader.link === null ? { caller: { id: reader.asker.threadId } } : {}),
                providers: all,
                titleOf: (threadId) => titles.get(threadId) ?? "another chat",
              },
            )
          : {
              threadId: detail.id,
              title: detail.title,
              status: "idle",
              branch: detail.branch,
              model: modelLabel(detail.modelSelection, all),
              attached: false,
              startedBy: null,
              archived: true,
              lastActivityAt: chat.lastActivityAt,
            };
      return {
        outcome: "ok",
        thread: { ...summary, project: chat.project ?? "General Chats" },
        ...page,
      } satisfies AgentThreadReadResult;
    });

  const read: ChatReadGateShape["read"] = (reader, input) =>
    Effect.gen(function* () {
      const [chat] = yield* heldChats([input.threadId]);
      if (chat !== undefined) {
        const standing = yield* standingOf(reader, [chat]);
        const page = standing.readable.length > 0 ? yield* open(reader, chat, input) : undefined;
        if (page !== undefined) return { found: true as const, read: page };
        if (standing.askable.length > 0) {
          const requestId = yield* askUser(reader, standing.askable, {
            kind: "read",
            threadId: chat.threadId,
          });
          if (requestId === undefined) return yield* read(reader, input);
          return {
            found: true as const,
            read: { outcome: "asked_user" as const, ...NOT_READ },
            requestId,
          };
        }
        if (standing.restricted === "declined") {
          return {
            found: true as const,
            read: {
              outcome: "not_allowed" as const,
              detail:
                "The user said no to reading that chat. Don't ask again unless they bring it up.",
              ...NOT_READ,
            },
          };
        }
      }
      // Not here, or not to be read and nobody to ask: the same answer for
      // both, so trying ids tells nothing about the chats here.
      const access = yield* accessOf(reader.link);
      return {
        found: false as const,
        ...(access === "off"
          ? { restricted: "off" as const }
          : access === "ask" && reader.asker.shared === true
            ? { restricted: "cannot_ask" as const }
            : {}),
      };
    }).pipe(wrap("read"));

  const requestStates: ChatReadGateShape["requestStates"] = (deviceId, requestIds) =>
    Effect.gen(function* () {
      if (requestIds.length === 0) return [];
      const at = yield* now;
      const rows = yield* sql<{
        readonly requestId: string;
        readonly state: "open" | "allowed" | "declined" | "expired";
        readonly allowed: number;
        readonly carriedTo: string | null;
      }>`
        SELECT request_id AS "requestId",
          CASE WHEN state = 'open' AND expires_at <= ${at.iso} THEN 'expired' ELSE state END AS "state",
          allowed_count AS "allowed", carried_to AS "carriedTo"
        FROM chat_read_requests
        WHERE ${sql.in("request_id", requestIds)} AND device_id IS ${deviceId}
      `;
      const byId = new Map(rows.map((row) => [row.requestId, row]));
      return requestIds.map((requestId) => {
        const row = byId.get(requestId);
        return row === undefined
          ? { requestId, state: "gone" as const, allowed: 0 }
          : {
              requestId,
              state: row.state,
              allowed: row.allowed,
              ...(row.carriedTo !== null
                ? { carriedTo: ChatReadRequestId.make(row.carriedTo) }
                : {}),
            };
      });
    }).pipe(wrap("request-states"));

  /**
   * What shows for the user: open requests and live grants, without those of
   * a link that was removed or of a chat here that was archived or deleted.
   */
  const snapshot: ChatReadGateShape["snapshot"] = Effect.gen(function* () {
    const at = yield* now;
    const requests = yield* decodeRequests(
      yield* sql`${selectRequests}
        WHERE state = 'open' AND expires_at > ${at.iso} ORDER BY created_at`,
    );
    const grants = yield* decodeGrants(
      yield* sql`
        SELECT grant_id AS "grantId", device_id AS "deviceId", asker_json AS "asker",
          thread_ids_json AS "threadIds", created_at AS "createdAt", expires_at AS "expiresAt"
        FROM chat_read_grants WHERE expires_at > ${at.iso} ORDER BY created_at DESC
      `,
    );
    if (requests.length === 0 && grants.length === 0) return { requests: [], grants: [] };
    const links = new Map(
      (yield* devices.listDevices)
        .filter((row) => row.state === "active" && row.grant === "peer")
        .map((row) => [row.deviceId, row]),
    );
    const here = [...requests, ...grants].flatMap((row) =>
      row.deviceId === null ? [row.asker.threadId as string] : [],
    );
    const titles = new Map(
      (yield* sql<{ readonly threadId: string; readonly title: string }>`
        SELECT thread_id AS "threadId", title AS "title" FROM projection_threads
        WHERE thread_id IN (SELECT value FROM json_each(${JSON.stringify(here)}))
          AND deleted_at IS NULL AND archived_at IS NULL
      `).map((row) => [row.threadId, row.title]),
    );
    const partyOf = (row: Pick<RequestRow, "deviceId" | "asker">) => {
      const link = row.deviceId === null ? undefined : links.get(row.deviceId);
      const title = row.deviceId === null ? titles.get(row.asker.threadId) : row.asker.threadTitle;
      if ((row.deviceId !== null && link === undefined) || title === undefined) return undefined;
      return {
        from:
          link === undefined
            ? null
            : {
                deviceId: link.deviceId,
                environmentId:
                  link.linkEnvironmentId === null
                    ? null
                    : EnvironmentId.make(link.linkEnvironmentId),
                label: link.label,
              },
        askerThreadId: row.asker.threadId,
        askerThreadTitle: title,
        agentName: row.asker.agentName,
        providerName: row.asker.providerName,
      };
    };
    return {
      requests: requests.flatMap((row): ChatReadRequest[] => {
        const party = partyOf(row);
        return party === undefined || row.threadIds.length === 0
          ? []
          : [
              {
                requestId: row.requestId,
                ...party,
                purposes: row.purposes,
                chatCount: row.threadIds.length,
                createdAt: row.createdAt,
                expiresAt: row.expiresAt,
              },
            ];
      }),
      grants: grants.flatMap((row): ChatReadGrant[] => {
        const party = partyOf(row);
        return party === undefined || row.threadIds.length === 0
          ? []
          : [
              {
                grantId: row.grantId,
                ...party,
                chatCount: row.threadIds.length,
                createdAt: row.createdAt,
                expiresAt: row.expiresAt,
              },
            ];
      }),
    };
  }).pipe(wrap("snapshot"));

  const openRequest = (requestId: ChatReadRequestId) =>
    Effect.gen(function* () {
      const at = yield* now;
      const [row] = yield* decodeRequests(
        yield* sql`${selectRequests}
          WHERE request_id = ${requestId} AND state = 'open' AND expires_at > ${at.iso}`,
      );
      return row ?? (yield* readError("That request was already answered or has expired."));
    });

  const requestChats: ChatReadGateShape["requestChats"] = (requestId) =>
    Effect.gen(function* () {
      const request = yield* openRequest(requestId);
      const suggested = (chat: HeldChat) =>
        request.purposes.some((purpose) =>
          purpose.kind === "read"
            ? purpose.threadId === chat.threadId
            : purpose.project === undefined || inProject(chat, purpose.project),
        );
      const wanted = new Set<string>(request.threadIds);
      return (yield* heldChats())
        .filter((chat) => wanted.has(chat.threadId))
        .toSorted((left, right) => right.lastActivityAt.localeCompare(left.lastActivityAt))
        .map((chat): ChatReadRequestChat => ({
          threadId: chat.threadId,
          title: chat.title,
          project: chat.project,
          ...(chat.archived ? { archived: true as const } : {}),
          lastActivityAt: chat.lastActivityAt,
          suggested: suggested(chat),
        }));
    }).pipe(wrap("request-chats"));

  const respond: ChatReadGateShape["respond"] = (input) =>
    lock.withPermit(
      sql
        .withTransaction(
          Effect.gen(function* () {
            const at = yield* now;
            const request = yield* openRequest(input.requestId);
            const seen = new Set<string>(input.seenIds);
            const ticked = new Set<string>(input.allowedIds);
            const there = new Set<string>((yield* readHeldChats(sql)).map((chat) => chat.threadId));
            const allowed = request.threadIds.filter(
              (id) => seen.has(id) && ticked.has(id) && there.has(id),
            );
            const granted = new Set<string>(allowed);
            const declined = request.threadIds.filter((id) => seen.has(id) && !granted.has(id));
            const unseen = request.threadIds.filter((id) => !seen.has(id) && there.has(id));
            if (allowed.length > 0) {
              const access = yield* accessOf(
                request.deviceId === null ? null : { deviceId: request.deviceId },
              );
              if (access === "off") {
                return yield* readError("Reading chats was turned off, so nothing was allowed.");
              }
              yield* sql`
                INSERT INTO chat_read_grants (
                  grant_id, device_id, asker_thread_id, provider_key, asker_json, thread_ids_json,
                  created_at, expires_at
                ) VALUES (
                  ${crypto.randomUUID()}, ${request.deviceId}, ${request.asker.threadId},
                  ${request.asker.providerKey}, ${encodeAsker(request.asker)},
                  ${JSON.stringify(allowed)}, ${at.iso}, ${at.expires}
                )
              `;
              // Their newest answer counts, also once this permission has ended.
              yield* sql`
                UPDATE chat_read_requests SET declined_ids_json = (
                  SELECT json_group_array(value) FROM json_each(declined_ids_json)
                  WHERE value NOT IN (SELECT value FROM json_each(${JSON.stringify(allowed)}))
                )
                WHERE asker_thread_id = ${request.asker.threadId}
                  AND provider_key = ${request.asker.providerKey}
                  AND device_id IS ${request.deviceId} AND declined_ids_json != '[]'
              `;
            }
            yield* sql`
              UPDATE chat_read_requests SET
                state = ${allowed.length > 0 ? "allowed" : "declined"},
                allowed_count = ${allowed.length},
                declined_ids_json = ${JSON.stringify(declined)},
                answered_at = ${at.iso}
              WHERE request_id = ${request.requestId}
            `;
            // Chats that joined after the card was drawn: the user never saw them.
            if (unseen.length > 0) {
              const next = yield* insertRequest({
                deviceId: request.deviceId,
                asker: request.asker,
                purposes: request.purposes,
                threadIds: unseen,
              });
              yield* sql`
                UPDATE chat_read_requests SET carried_to = ${next}
                WHERE request_id = ${request.requestId}
              `;
            }
          }),
        )
        .pipe(
          wrap("respond"),
          Effect.andThen(PubSub.publish(changed, undefined)),
          Effect.andThen(PubSub.publish(answered, undefined)),
          Effect.asVoid,
        ),
    );

  const revoke: ChatReadGateShape["revoke"] = (grantId) =>
    sql`DELETE FROM chat_read_grants WHERE grant_id = ${grantId}`.pipe(
      wrap("revoke"),
      Effect.andThen(PubSub.publish(changed, undefined)),
      Effect.asVoid,
    );

  /** Ends all one asking computer has here (null: this one): its grants, and its open requests as a no. */
  const drop = (deviceId: string | null) =>
    lock
      .withPermit(
        sql.withTransaction(
          Effect.gen(function* () {
            const at = yield* now;
            const grants = yield* sql`
              DELETE FROM chat_read_grants WHERE device_id IS ${deviceId} RETURNING grant_id
            `;
            const requests = yield* sql`
              UPDATE chat_read_requests SET state = 'declined', answered_at = ${at.iso}
              WHERE device_id IS ${deviceId} AND state = 'open'
              RETURNING request_id
            `;
            return grants.length > 0 || requests.length > 0;
          }),
        ),
      )
      .pipe(
        Effect.tap((any) =>
          any
            ? Effect.andThen(
                PubSub.publish(changed, undefined),
                PubSub.publish(answered, undefined),
              )
            : Effect.void,
        ),
        Effect.catch((error) =>
          Effect.logWarning("chat-reads.drop-failed", { deviceId, error }).pipe(Effect.as(false)),
        ),
        Effect.asVoid,
      );

  // Turned off: what was allowed before doesn't come back when it's on again,
  // also when the server stopped between the two.
  yield* sql<{ readonly deviceId: string | null }>`
    SELECT device_id AS "deviceId" FROM chat_read_grants
    UNION SELECT device_id FROM chat_read_requests WHERE state = 'open'
  `.pipe(
    Effect.flatMap(
      Effect.forEach(
        ({ deviceId }) =>
          Effect.flatMap(accessOf(deviceId === null ? null : { deviceId }), (access) =>
            access === "off" ? drop(deviceId) : Effect.void,
          ),
        { discard: true },
      ),
    ),
    Effect.catch((error) => Effect.logWarning("chat-reads.not-reconciled", { error })),
  );
  yield* settings.streamChanges.pipe(
    Stream.map((current) => current.agentChatReading),
    Stream.changes,
    Stream.runForEach((access) => (access === "off" ? drop(null) : Effect.void)),
    Effect.forkScoped,
  );

  yield* lock
    .withPermit(
      Effect.gen(function* () {
        const at = yield* now;
        const expired = yield* expireRequests;
        const grants = yield* sql`
          DELETE FROM chat_read_grants WHERE expires_at <= ${at.iso} RETURNING grant_id
        `;
        yield* sql`
          DELETE FROM chat_read_requests
          WHERE state != 'open' AND COALESCE(answered_at, expires_at) <= ${at.kept}
        `;
        if (expired || grants.length > 0) yield* PubSub.publish(changed, undefined);
      }),
    )
    .pipe(
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.failCause(cause)
          : Effect.logWarning("chat-reads.prune-failed", { cause: Cause.pretty(cause) }),
      ),
      Effect.repeat(Schedule.spaced(PRUNE_EVERY)),
      Effect.forkScoped,
    );

  return ChatReadGate.of({
    search,
    read,
    finals: (threadId) => finalsOf(threadId).pipe(Effect.orElseSucceed(() => new Set<string>())),
    readable,
    requestStates,
    snapshot,
    // Subscribed before the first read, so nothing changes unseen between the two.
    changes: Stream.unwrap(
      Effect.map(PubSub.subscribe(changed), (later) =>
        Stream.concat(Stream.make(undefined), Stream.fromSubscription(later)),
      ),
    ).pipe(Stream.mapEffect(() => snapshot)),
    answers: Stream.fromPubSub(answered),
    requestChats,
    respond,
    revoke,
    dropLink: drop,
  });
});

export const ChatReadGateLive = Layer.effect(ChatReadGate, make);
