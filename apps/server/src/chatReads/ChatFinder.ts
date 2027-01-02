/**
 * Finding and reading any chat on this computer and the ones it links to, for
 * an agent here: what thread_search does, and thread_read past the agent's
 * own project (docs/design/reading-chats.md, "Finding and reading").
 *
 * Each computer decides on its own chats (ChatReadGate). This asks them all at
 * once, puts their pages together, counts a moved chat once, and says what
 * each computer could and couldn't answer.
 */
import {
  type AgentThreadReadResult,
  type ChatReadRequestId,
  type ChatSearchPage,
  type ChatSearchRow,
  ChatSearchSince,
  CHAT_SEARCH_MATCHES_PER_CHAT,
  CHAT_SEARCH_PAGE_SIZE,
  CHAT_SEARCH_QUERY_MAX_CHARS,
  EnvironmentId,
  type PeerChatsReadResult,
  type PeerChatsReadInput,
  type PeerRpcError,
  type ThreadId,
} from "@threadlines/contracts";
import { placeMarkdownLink } from "@threadlines/shared/appPlaces";
import { chatHref } from "@threadlines/shared/chatReads";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { RpcClientError } from "effect/rpc";

import { ServerEnvironment } from "../environment/Services/ServerEnvironment.ts";
import { ComputerLinkClient, type PeerClient } from "../links/ComputerLinkClient.ts";
import { ComputerLinkRepository, isUsableLink } from "../links/ComputerLinkRepository.ts";
import { outsideLimitDetail } from "../mcp/outsideToolLimit.ts";
import type { ThreadSearchResult } from "../mcp/threadTools.ts";
import { ChatReadAnswers } from "./ChatReadAnswers.ts";
import { type ChatReader, ChatReadGate, type ChatReadGateShape } from "./ChatReadGate.ts";

/** How long a search or read waits for one computer. */
const COMPUTER_WAIT = Duration.seconds(10);
/** The fewest chats a page takes from each computer, however many there are. */
const LEAST_PER_COMPUTER = 4;

type ComputerStatus = ThreadSearchResult["computers"][number];
type FoundChat = ThreadSearchResult["chats"][number];

export interface ChatFindInput {
  readonly query?: string | undefined;
  readonly computer?: string | undefined;
  readonly project?: string | undefined;
  readonly since?: string | undefined;
  readonly next?: string | undefined;
  /** The user has since asked for chats they said no to. */
  readonly askAgain?: boolean | undefined;
}

export interface ChatFinderShape {
  /** The link that opens a chat on this computer from a reply. */
  readonly linkHere: (threadId: ThreadId) => string;
  /** The messages that ended their turn, of a chat's on this computer. */
  readonly finalsHere: ChatReadGateShape["finals"];
  /** Which of these chats on this computer it could read now. Asks nobody. */
  readonly readableHere: (
    reader: ChatReader,
    threadIds: ReadonlyArray<ThreadId>,
  ) => Effect.Effect<ReadonlySet<string>>;
  readonly search: (reader: ChatReader, input: ChatFindInput) => Effect.Effect<ThreadSearchResult>;
  readonly read: (
    reader: ChatReader,
    input: Omit<PeerChatsReadInput, "asker"> & { readonly computer?: string | undefined },
  ) => Effect.Effect<AgentThreadReadResult>;
}

export class ChatFinder extends Context.Service<ChatFinder, ChatFinderShape>()(
  "threadlines/chatReads/ChatFinder",
) {}

/** How far one computer has been checked: its last counted change and its clock then. */
const Checked = ChatSearchSince;
type Checked = ChatSearchSince;
/** Computers where some chats couldn't be read, so their messages up to then were never seen. */
const Unread = Schema.Array(Schema.String);
const Checkpoint = Schema.Struct({
  kind: Schema.Literal("checkpoint"),
  computers: Schema.Record(Schema.String, Checked),
  unread: Schema.optional(Unread),
});
/** A search part way through: what it looks for, and where each computer's next page starts. */
const NextPage = Schema.Struct({
  kind: Schema.Literal("next"),
  query: Schema.optional(Schema.String),
  project: Schema.optional(Schema.String),
  since: Schema.optional(Schema.String),
  /** Computers with more, by their cursor. */
  more: Schema.Record(Schema.String, Schema.String),
  /** Every computer the search covers and could ask. */
  scope: Schema.Array(Schema.String),
  /** What each computer that is done, or was before, has been checked through. */
  checked: Schema.Record(Schema.String, Checked),
  unread: Schema.optional(Unread),
  /** An earlier page found something. */
  found: Schema.Boolean,
  /** An earlier page couldn't check everything somewhere. */
  short: Schema.Boolean,
});
type NextPage = typeof NextPage.Type;
const decodeCheckpoint = Schema.decodeUnknownOption(Schema.fromJsonString(Checkpoint));
const decodeNext = Schema.decodeUnknownOption(Schema.fromJsonString(NextPage));
const token = (value: typeof Checkpoint.Type | NextPage) =>
  Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
const untoken = (value: string) => Buffer.from(value.trim(), "base64url").toString("utf8");

interface Computer {
  readonly environmentId: EnvironmentId;
  readonly name: string;
  readonly here: boolean;
}

/** One computer's answer to a page of a search, or why there is none. */
type Answer =
  | { readonly page: Extract<ChatSearchPage, { readonly outcome: "ok" }> }
  | { readonly status: "off" | "offline" | "too_old" | "failed"; readonly reason: string };

const sameName = (left: string, right: string) =>
  left.trim().toLowerCase() === right.trim().toLowerCase();

/** Why nothing is read on a computer whose user turned that off, and where they turn it on. */
const turnedOff = (computer: Computer) =>
  computer.here
    ? `The user turned off reading other chats here (${placeMarkdownLink("threads.agentChatReading")}).`
    : `The user turned off reading its chats from here. They can change that in Fleet on ${computer.name}.`;

const WAIT_FOR_USER =
  "The user has a card asking whether you may read them, and you get a message once they allow any. Don't wait or ask again: say what you found so far and that the rest waits for their answer.";

/** Said whenever it applies, also with no such project, so it gives none away. */
const OWN_PROJECT_ONLY =
  " `project` named this chat's own project, so the user isn't asked about any other. Chats in other projects whose names contain it are listed only if you may already read them. If the user wants the rest too, search without `project`.";

const make = Effect.gen(function* () {
  const gate = yield* ChatReadGate;
  const answers = yield* ChatReadAnswers;
  const client = yield* Effect.serviceOption(ComputerLinkClient);
  const repo = yield* Effect.serviceOption(ComputerLinkRepository);
  const environment = yield* ServerEnvironment;
  const { environmentId: hereId } = yield* environment.getDescriptor;

  /** This computer, then every one it links to. */
  const allComputers = Effect.gen(function* () {
    const here: Computer = {
      environmentId: hereId,
      name: environment.currentLabel(),
      here: true,
    };
    if (Option.isNone(repo) || Option.isNone(client)) return [here];
    const rows = yield* repo.value.list.pipe(Effect.orElseSucceed(() => []));
    const linked = new Map<string, Computer>();
    for (const row of rows) {
      if (!isUsableLink(row) || linked.has(row.remoteEnvironmentId)) continue;
      linked.set(row.remoteEnvironmentId, {
        environmentId: row.remoteEnvironmentId,
        name: row.remoteLabel,
        here: false,
      });
    }
    return [here, ...linked.values()];
  });

  /** The computers a call covers: those named, or all of them; none past here while outside work limits it. */
  const computersFor = (reader: ChatReader, named: string | undefined) =>
    Effect.map(allComputers, (all): ReadonlyArray<Computer> | { readonly refused: string } => {
      const limit = reader.here?.limit ?? null;
      const reachable = limit === null ? all : all.slice(0, 1);
      if (named === undefined || named.trim() === "") return reachable;
      const chosen = reachable.filter(
        (computer) =>
          computer.environmentId === named.trim() ||
          sameName(computer.name, named) ||
          (computer.here && sameName(named, "this computer")),
      );
      return chosen.length > 0
        ? chosen
        : {
            refused:
              limit === null
                ? `No computer called "${named}" is linked here. There ${all.length === 1 ? "is" : "are"}: ${all.map((computer) => computer.name).join(", ")}.`
                : outsideLimitDetail(limit),
          };
    });

  /** Calls a linked computer that can be asked; says why when it can't be. */
  const callPeer = <A>(
    computer: Computer,
    use: (peer: PeerClient) => Effect.Effect<A, PeerRpcError | RpcClientError.RpcClientError>,
  ): Effect.Effect<
    | { readonly ok: A }
    | { readonly status: "offline" | "too_old" | "failed"; readonly reason: string }
  > =>
    Effect.gen(function* () {
      if (Option.isNone(client)) return { status: "failed" as const, reason: "It isn't linked." };
      // Asked only once it says it can answer: an older one would drop the call.
      const described = client.value.cachedDescribe(computer.environmentId);
      const descriptor =
        described?.chatReads === true
          ? described
          : yield* client.value.describe(computer.environmentId, { fresh: described !== null });
      if (descriptor.chatReads !== true) {
        return {
          status: "too_old" as const,
          reason: "Its Threadlines is too old for this. Updating it there fixes that.",
        };
      }
      return {
        ok: yield* client.value.withPeer(computer.environmentId, use, { timeout: COMPUTER_WAIT }),
      };
    }).pipe(
      Effect.timeoutOrElse({
        duration: COMPUTER_WAIT,
        orElse: () =>
          Effect.succeed({
            status: "offline" as const,
            reason: "It didn't answer in time.",
          }),
      }),
      Effect.catch((error) =>
        Effect.succeed(
          error._tag === "PeerRpcError"
            ? { status: "failed" as const, reason: error.detail }
            : { status: "offline" as const, reason: "It can't be reached right now." },
        ),
      ),
    );
  const awaitAnswer = (
    reader: ChatReader,
    computer: Computer,
    requestId: ChatReadRequestId | undefined,
  ) =>
    requestId === undefined
      ? Effect.void
      : answers.await({
          environmentId: computer.environmentId,
          requestId,
          threadId: reader.asker.threadId,
          participantId: reader.asker.participantId,
          computer: computer.here ? null : computer.name,
        });

  const ask = (
    reader: ChatReader,
    computer: Computer,
    request: Parameters<typeof gate.search>[1],
  ): Effect.Effect<Answer> =>
    Effect.gen(function* () {
      const answer = computer.here
        ? yield* gate.search(reader, request).pipe(
            Effect.map((ok) => ({ ok })),
            Effect.catch((error) =>
              Effect.succeed({ status: "failed" as const, reason: error.detail }),
            ),
          )
        : yield* callPeer(computer, (peer) =>
            peer["peer.chats.search"]({ asker: reader.asker, ...request }),
          );
      if ("status" in answer) return answer;
      if (answer.ok.outcome === "off") return { status: "off", reason: turnedOff(computer) };
      yield* awaitAnswer(reader, computer, answer.ok.requestId);
      return { page: answer.ok };
    });

  /** Which chats, by computer, the reader could open there now. */
  const readableAt = (reader: ChatReader, computer: Computer, threadIds: ReadonlyArray<ThreadId>) =>
    (computer.here
      ? gate.readable(reader, threadIds).pipe(Effect.orElseSucceed(() => []))
      : callPeer(computer, (peer) =>
          peer["peer.chats.readable"]({ asker: reader.asker, threadIds: threadIds.slice(0, 200) }),
        ).pipe(Effect.map((answer) => ("ok" in answer ? answer.ok.threadIds : [])))
    ).pipe(Effect.map((ids) => new Set<string>(ids)));

  /**
   * A chat that moved is on both computers: the copy it left, and the one that
   * went on, with the same history and all that came later. The copy's share is
   * dropped when the other can be read in this same search, so nothing counts
   * twice; what a move leaves behind stays, and so does the whole copy when the
   * other can't be read.
   */
  const withoutMovedCopies = (
    reader: ChatReader,
    all: ReadonlyArray<Computer>,
    covered: {
      /** The computers this search asks, and those of them that answered. */
      readonly scope: ReadonlySet<string>;
      readonly answered: ReadonlySet<string>;
      /** It looks in one project, whose name can differ between computers. */
      readonly oneProject: boolean;
    },
    found: ReadonlyArray<{ readonly computer: Computer; readonly row: ChatSearchRow }>,
  ) =>
    Effect.gen(function* () {
      const targets = Map.groupBy(
        found.flatMap(({ row }) => (row.movedTo === undefined ? [] : [row.movedTo])),
        (moved) => moved.environmentId as string,
      );
      const readable = new Map(
        yield* Effect.forEach(
          targets,
          ([environmentId, moved]) => {
            const computer = all.find((entry) => entry.environmentId === environmentId);
            return (
              computer === undefined || !covered.answered.has(environmentId)
                ? Effect.succeed(new Set<string>())
                : readableAt(
                    reader,
                    computer,
                    moved.map((entry) => entry.threadId),
                  )
            ).pipe(Effect.map((ids) => [environmentId, ids] as const));
          },
          { concurrency: "unbounded" },
        ),
      );
      return found.flatMap(({ computer, row }): FoundChat[] => {
        const base: FoundChat = {
          threadId: row.threadId,
          title: row.title,
          link: chatHref({ environmentId: computer.environmentId, threadId: row.threadId }),
          computer: computer.name,
          project: row.project ?? "General Chats",
          lastActivityAt: row.lastActivityAt,
          ...(row.archived === true ? { archived: true } : {}),
          ...(row.stillWriting === true ? { stillWriting: true } : {}),
          matches: row.matches
            .slice(0, CHAT_SEARCH_MATCHES_PER_CHAT)
            .map(({ imported: _imported, staysBehind: _stays, ...match }) => match),
        };
        if (row.movedTo === undefined) return [base];
        const target = all.find((entry) => entry.environmentId === row.movedTo!.environmentId);
        const name = target?.name ?? "another computer";
        if (readable.get(row.movedTo.environmentId)?.has(row.movedTo.threadId) !== true) {
          return [
            {
              ...base,
              note:
                target === undefined || covered.scope.has(target.environmentId)
                  ? `Continued on ${name}, which I couldn't check.`
                  : `Continued on ${name}, which this search didn't cover.`,
            },
          ];
        }
        if (covered.oneProject) {
          return [{ ...base, note: `Continued on ${name}, so it can be listed from there too.` }];
        }
        const left = row.matches.filter((match) => match.staysBehind === true);
        return left.length === 0
          ? []
          : [
              {
                ...base,
                matches: left.map(
                  ({ imported: _imported, staysBehind: _stays, ...match }) => match,
                ),
                note: `This chat moved to ${name}. Only what stayed behind is listed here.`,
              },
            ];
      });
    });

  const statusOf = (
    reader: ChatReader,
    computer: Computer,
    answer: Answer,
    before: "unseen" | "unread" | undefined,
  ): ComputerStatus => {
    const name = { computer: computer.name };
    // "What's new" on a computer the checkpoint says nothing about, or not all.
    const first =
      before === "unseen"
        ? " It wasn't checked before, so all its chats count as new."
        : before === "unread"
          ? " The check before couldn't read every chat here, so older messages in the rest aren't listed."
          : "";
    if ("status" in answer) return { ...name, status: answer.status, reason: answer.reason };
    const { page } = answer;
    const through = { through: page.through };
    const notes = `${first}${page.ownProjectOnly === true ? OWN_PROJECT_ONLY : ""}`;
    const more = `${page.next !== undefined ? " It also has more pages." : ""}${notes}`;
    switch (page.restricted) {
      case "waiting":
        return {
          ...name,
          status: "waiting_for_user",
          ...through,
          reason: `Only chats you may already read were checked.${more}`,
        };
      case "declined":
        return {
          ...name,
          status: "declined",
          ...through,
          reason: `The user said no to some chats, so those weren't checked. Only if their newest message asks for them, search again with \`askAgain: true\`.${more}`,
        };
      case "off":
        return {
          ...name,
          status: "off",
          ...through,
          reason: `The user turned off reading other chats here (${placeMarkdownLink("threads.agentChatReading")}), so only the ones this chat may always read were checked.${more}`,
        };
      case "cannot_ask":
        return {
          ...name,
          status: "partly",
          ...through,
          reason: `Another chat uses this agent in the same folder, so the user can't be asked about the rest.${more}`,
        };
      default:
        if ((reader.here?.limit ?? null) !== null) {
          return {
            ...name,
            status: "partly",
            ...through,
            reason: `Only the projects outside work leaves this agent were checked.${more}`,
          };
        }
        return page.next !== undefined
          ? { ...name, status: "partly", ...through, reason: `It has more pages.${notes}` }
          : {
              ...name,
              status: page.ownProjectOnly === true ? "partly" : "checked",
              ...through,
              ...(notes === "" ? {} : { reason: notes.trim() }),
            };
    }
  };

  /** `since` as an earlier search's checkpoint or a time; null when it is neither. */
  const readSince = (since: string) => {
    const checkpoint = decodeCheckpoint(untoken(since));
    if (Option.isSome(checkpoint)) {
      const { computers, unread = [] } = checkpoint.value;
      return { computers, unread };
    }
    const at = Date.parse(since);
    return Number.isNaN(at) ? null : { at: new Date(at).toISOString() };
  };

  const refused = (detail: string): ThreadSearchResult => ({
    outcome: "refused",
    detail,
    chats: [],
    computers: [],
  });

  const search: ChatFinderShape["search"] = (reader, input) =>
    Effect.gen(function* () {
      const continued = input.next === undefined ? undefined : decodeNext(untoken(input.next));
      if (continued !== undefined && Option.isNone(continued)) {
        return refused("`next` isn't one an earlier search returned. Search again without it.");
      }
      const page = continued === undefined ? undefined : Option.getOrThrow(continued);
      const query = (page === undefined ? input.query : page.query)?.trim() || undefined;
      const project = (page === undefined ? input.project : page.project)?.trim() || undefined;
      const sinceText = (page === undefined ? input.since : page.since)?.trim() || undefined;
      if (Math.max(query?.length ?? 0, project?.length ?? 0) > CHAT_SEARCH_QUERY_MAX_CHARS) {
        return refused(`Search with at most ${CHAT_SEARCH_QUERY_MAX_CHARS} characters.`);
      }
      const since = sinceText === undefined ? undefined : readSince(sinceText);
      if (since === null) {
        return refused(
          "`since` takes the `checkpoint` of an earlier search or a time such as 2026-12-29T08:00:00Z.",
        );
      }
      const all = yield* allComputers;
      const covered = yield* computersFor(reader, page === undefined ? input.computer : undefined);
      if ("refused" in covered) return refused(covered.refused);
      const computers =
        page === undefined
          ? covered
          : covered.filter((computer) => page.more[computer.environmentId] !== undefined);
      const limit = Math.max(
        LEAST_PER_COMPUTER,
        Math.floor(CHAT_SEARCH_PAGE_SIZE / Math.max(1, computers.length)),
      );
      const sinceOn = (environmentId: string): ChatSearchSince | undefined =>
        since === undefined
          ? undefined
          : "at" in since
            ? { at: since.at }
            : since.computers[environmentId];
      // Chats the user said no to stay out of a follow-up that isn't about them.
      const asking: ChatReader =
        input.askAgain === true
          ? reader
          : { ...reader, asker: { ...reader.asker, lastUserMessageAt: null } };
      const answered = yield* Effect.forEach(
        computers,
        (computer) =>
          Effect.gen(function* () {
            const from = sinceOn(computer.environmentId);
            const cursor = page?.more[computer.environmentId];
            const answer = yield* ask(asking, computer, {
              limit,
              ...(query !== undefined ? { query } : {}),
              ...(project !== undefined ? { project } : {}),
              ...(from !== undefined ? { since: from } : {}),
              ...(cursor !== undefined ? { cursor } : {}),
            });
            const before =
              since === undefined || "at" in since
                ? undefined
                : from === undefined
                  ? ("unseen" as const)
                  : since.unread.includes(computer.environmentId)
                    ? ("unread" as const)
                    : undefined;
            return { computer, answer, before };
          }),
        { concurrency: "unbounded" },
      );

      const asked = page?.scope ?? computers.map((computer) => computer.environmentId as string);
      const failed = new Set(
        answered.flatMap(({ computer, answer }) =>
          "status" in answer ? [computer.environmentId as string] : [],
        ),
      );
      const scope = asked.filter((environmentId) => !failed.has(environmentId));
      const chats = yield* withoutMovedCopies(
        reader,
        all,
        { scope: new Set(asked), answered: new Set(scope), oneProject: project !== undefined },
        answered.flatMap(({ computer, answer }) =>
          "page" in answer ? answer.page.rows.map((row) => ({ computer, row })) : [],
        ),
      );
      chats.sort((left, right) => right.lastActivityAt.localeCompare(left.lastActivityAt));

      // A computer counts as checked up to now once every page of what may be
      // read there was, and nothing waits for the user. Any other keeps the
      // place it had, so the next look at what's new misses nothing.
      const checked: Record<string, Checked> = {
        ...(since === undefined
          ? {}
          : "computers" in since
            ? since.computers
            : Object.fromEntries(
                computers.map((computer) => [computer.environmentId, { at: since.at }]),
              )),
        ...page?.checked,
      };
      const unread = new Set(
        page?.unread ?? (since === undefined || "at" in since ? [] : since.unread),
      );
      const outside = reader.here?.limit ?? null;
      /** Every chat there could be read or asked about, apart from pages still to come. */
      const coversAll = (found: Extract<ChatSearchPage, { readonly outcome: "ok" }>) =>
        found.restricted === undefined && found.ownProjectOnly !== true && outside === null;
      const more: Record<string, string> = {};
      for (const { computer, answer } of answered) {
        if ("status" in answer) continue;
        if (answer.page.next !== undefined) more[computer.environmentId] = answer.page.next;
        else if (answer.page.restricted !== "waiting") {
          checked[computer.environmentId] = { change: answer.page.change, at: answer.page.through };
          if (coversAll(answer.page)) {
            unread.delete(computer.environmentId);
          } else unread.add(computer.environmentId);
        }
      }
      const statuses = answered.map(({ computer, answer, before }) =>
        statusOf(reader, computer, answer, before),
      );
      const gaps = unread.size > 0 ? { unread: [...unread] } : {};
      const waiting = statuses.some((status) => status.status === "waiting_for_user");
      const hasMore = Object.keys(more).length > 0;
      // A computer with more pages is only part way through, not short of anything.
      const short =
        page?.short === true ||
        answered.some(
          ({ answer }, index) =>
            statuses[index]!.status !== "checked" && !("page" in answer && coversAll(answer.page)),
        );
      const detail = [
        chats.length > 0
          ? undefined
          : hasMore
            ? "No matches on this page. There are more pages."
            : page?.found === true
              ? "No more matches."
              : short
                ? "No matches in the chats I could check."
                : since === undefined
                  ? "No chats match."
                  : "Nothing new since then.",
        waiting ? WAIT_FOR_USER : undefined,
        outside === null ? undefined : outsideLimitDetail(outside),
      ].filter((line) => line !== undefined);
      return {
        outcome: "ok" as const,
        ...(detail.length > 0 ? { detail: detail.join(" ") } : {}),
        chats,
        computers: statuses,
        ...(hasMore
          ? {
              next: token({
                kind: "next",
                ...(query !== undefined ? { query } : {}),
                ...(project !== undefined ? { project } : {}),
                ...(sinceText !== undefined ? { since: sinceText } : {}),
                more,
                scope,
                checked,
                ...gaps,
                found: page?.found === true || chats.length > 0,
                short,
              }),
            }
          : {
              checkpoint: token({
                kind: "checkpoint",
                computers: checked,
                ...gaps,
              }),
            }),
      } satisfies ThreadSearchResult;
    });

  const read: ChatFinderShape["read"] = (reader, { computer: named, ...input }) =>
    Effect.gen(function* () {
      const none = { messages: [], next: null, more: false } as const;
      const computers = yield* computersFor(reader, named);
      if ("refused" in computers) {
        return { outcome: "refused", detail: computers.refused, ...none } as const;
      }
      const readOn = (computer: Computer) =>
        (computer.here
          ? gate.read(reader, input).pipe(
              Effect.map((ok) => ({ ok })),
              Effect.catch((error) =>
                Effect.succeed({ status: "failed" as const, reason: error.detail }),
              ),
            )
          : callPeer(computer, (peer) => peer["peer.chats.read"]({ asker: reader.asker, ...input }))
        ).pipe(Effect.map((answer) => ({ computer, answer })));
      const shown = (computer: Computer, found: Extract<PeerChatsReadResult, { found: true }>) =>
        Effect.gen(function* () {
          yield* awaitAnswer(reader, computer, found.requestId);
          const result = found.read;
          if (result.outcome === "asked_user") {
            return {
              ...result,
              detail: `The user decides whether you may read that chat${computer.here ? "" : ` on ${computer.name}`}. You get a message if they allow it. Don't wait or ask again.`,
            };
          }
          return {
            ...result,
            ...(result.thread === undefined
              ? {}
              : {
                  thread: {
                    ...result.thread,
                    link: chatHref({
                      environmentId: computer.environmentId,
                      threadId: result.thread.threadId,
                    }),
                    ...(computer.here ? {} : { computer: computer.name }),
                  },
                }),
          };
        });
      // This computer first: most chats are here, and it answers at once.
      const [here, ...linked] = [
        ...computers.filter((computer) => computer.here),
        ...computers.filter((computer) => !computer.here),
      ];
      const first = here === undefined ? undefined : yield* readOn(here);
      if (first !== undefined && "ok" in first.answer && first.answer.ok.found) {
        return yield* shown(first.computer, first.answer.ok);
      }
      const others = yield* Effect.forEach(linked, readOn, { concurrency: "unbounded" });
      const everyone = first === undefined ? others : [first, ...others];
      for (const { computer, answer } of others) {
        if ("ok" in answer && answer.ok.found) return yield* shown(computer, answer.ok);
      }
      const restrictedOn = (answer: (typeof everyone)[number]["answer"]) =>
        "ok" in answer && !answer.ok.found ? answer.ok.restricted : undefined;
      const unchecked = everyone.flatMap(({ computer, answer }) => {
        if ("status" in answer) return [`${computer.name}: ${answer.reason}`];
        const restricted = restrictedOn(answer);
        return restricted === undefined
          ? []
          : [
              `${computer.name}: ${restricted === "off" ? turnedOff(computer) : "Another chat uses this agent in the same folder, so the user can't be asked."}`,
            ];
      });
      const outside = reader.here?.limit ?? null;
      const detail =
        unchecked.length === 0
          ? "No chat with that id is on this computer or one linked to it. thread_search finds chats."
          : `No chat with that id was found, but not everything could be checked. ${unchecked.join(" ")}`;
      return {
        outcome: everyone.every(({ answer }) => restrictedOn(answer) === "off")
          ? "off"
          : outside !== null || everyone.some(({ answer }) => restrictedOn(answer) !== undefined)
            ? "not_allowed"
            : "refused",
        detail: outside === null ? detail : `${detail} ${outsideLimitDetail(outside)}`,
        ...none,
      } as const;
    });

  return ChatFinder.of({
    linkHere: (threadId) => chatHref({ environmentId: hereId, threadId }),
    finalsHere: gate.finals,
    readableHere: (reader, threadIds) =>
      gate.readable(reader, threadIds).pipe(
        Effect.orElseSucceed(() => []),
        Effect.map((ids) => new Set<string>(ids)),
      ),
    search,
    read,
  });
});

export const ChatFinderLive = Layer.effect(ChatFinder, make);
