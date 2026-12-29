/**
 * Tells an agent here once the user let it read chats, on this computer or a
 * linked one (docs/design/reading-chats.md, "Telling the agent").
 *
 * No tool waits for the user. Each request an agent is waiting on is kept
 * (`chat_read_asks`) and looked up where it was made until it is settled:
 * here as soon as it is answered, on a linked computer every few seconds and
 * then every minute. Only that computer's own reply counts. A yes is steered
 * into the agent's running turn or queued as its next message. What it is told
 * and under which id is saved first, so a restart can't send it twice.
 */
import {
  ChatReadRequestId,
  type ChatReadWaiting,
  CommandId,
  EnvironmentId,
  type PeerChatsRequestsResult,
  ThreadId,
  ThreadParticipantId,
  TurnId,
} from "@threadlines/contracts";
import { chatReadAnswerMessageId } from "@threadlines/shared/chatReads";
import { activeParticipants } from "@threadlines/shared/threadParticipants";
import * as Arr from "effect/Array";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import { ServerEnvironment } from "../environment/Services/ServerEnvironment.ts";
import { ComputerLinkClient } from "../links/ComputerLinkClient.ts";
import { OrchestrationEngineService } from "../orchestration/Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import { readThreadState } from "../orchestration/threadState.ts";
import { ChatReadGate, CHAT_READ_TTL } from "./ChatReadGate.ts";

/** How often a linked computer is asked, while the user is likely still there and after. */
const SOON_EVERY = Duration.seconds(10);
const LATER_EVERY = Duration.minutes(1);
const SOON_FOR = Duration.minutes(10);
const PEER_WAIT = Duration.seconds(10);
/** A yes for several computers comes as one click: heard together, told together. */
const SETTLE = Duration.millis(750);
/** Requests one call of `peer.chats.requests` takes. */
const IDS_PER_LOOK = 200;
/** How often a request may go on as another, so a faulty computer can't keep an agent busy. */
const MOST_CARRIES = 10;

export interface ChatReadAsk {
  readonly environmentId: EnvironmentId;
  readonly requestId: ChatReadRequestId;
  readonly threadId: ThreadId;
  readonly participantId: ThreadParticipantId | null;
  /** The linked computer's name; null: this one. */
  readonly computer: string | null;
}

export interface ChatReadAnswersShape {
  /** An agent here waits on a request made on `environmentId`. */
  readonly await: (ask: ChatReadAsk) => Effect.Effect<void>;
  /** The user answered somewhere: look now instead of at the next poll. */
  readonly nudge: Effect.Effect<void>;
  /** What agents here wait for on linked computers: now, then again whenever it changes. */
  readonly waiting: Stream.Stream<ReadonlyArray<ChatReadWaiting>>;
}

export class ChatReadAnswers extends Context.Service<ChatReadAnswers, ChatReadAnswersShape>()(
  "threadlines/chatReads/ChatReadAnswers",
) {}

interface AskRow {
  readonly environmentId: string;
  readonly requestId: string;
  readonly participantId: string;
  readonly threadId: string;
  readonly computer: string | null;
  readonly createdAt: string;
  /** How many requests it goes on from (`carriedTo`). */
  readonly carries: number;
  /** Once its yes is being told: the message's key, shared by all it tells of, and the chats allowed. */
  readonly toldKey: string | null;
  readonly allowed: number | null;
}

/** Only a yes to at least one chat is worth waking an agent for. */
const saidYes = (state: PeerChatsRequestsResult["requests"][number]) =>
  state.state === "allowed" && state.allowed > 0;

/** What the agent is told, for the computers whose chats it may read now. */
export const chatReadAnswerText = (
  allowed: ReadonlyArray<{ readonly computer: string | null; readonly chats: number }>,
): string => {
  const parts = allowed.map(
    ({ computer, chats }) =>
      `${chats} ${chats === 1 ? "chat" : "chats"} on ${computer ?? "this computer"}`,
  );
  const listed =
    parts.length === 1 ? parts[0]! : `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)!}`;
  return `The user said yes: you can read ${listed} now. Search or read again to pick up where you left off. Chats they left out stay private.`;
};

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const gate = yield* ChatReadGate;
  const engine = yield* OrchestrationEngineService;
  const snapshots = yield* ProjectionSnapshotQuery;
  const client = yield* Effect.serviceOption(ComputerLinkClient);
  const { environmentId: here } = yield* (yield* ServerEnvironment).getDescriptor;
  const wake = yield* PubSub.sliding<void>(1);
  const moved = yield* PubSub.sliding<void>(1);
  const lock = yield* Semaphore.make(1);
  /** When each linked computer was last asked. */
  const askedAt = new Map<string, number>();

  const nowMs = Effect.map(DateTime.now, DateTime.toEpochMillis);
  const isoOf = (ms: number) => new Date(ms).toISOString();

  const insert = (
    ask: Pick<AskRow, "environmentId" | "requestId" | "participantId" | "threadId" | "computer">,
    carries: number,
  ) =>
    Effect.gen(function* () {
      const at = yield* nowMs;
      yield* sql`
        INSERT OR IGNORE INTO chat_read_asks (
          environment_id, request_id, participant_id, thread_id, computer, carries,
          created_at, expires_at
        ) VALUES (
          ${ask.environmentId}, ${ask.requestId}, ${ask.participantId}, ${ask.threadId},
          ${ask.computer}, ${carries},
          ${isoOf(at)}, ${isoOf(at + Duration.toMillis(CHAT_READ_TTL) + 3_600_000)}
        )
      `;
    });

  const sameAsk = (row: AskRow) => sql`
    environment_id = ${row.environmentId} AND request_id = ${row.requestId}
      AND participant_id = ${row.participantId}
  `;

  const statesFrom = (
    environmentId: string,
    requestIds: ReadonlyArray<ChatReadRequestId>,
  ): Effect.Effect<PeerChatsRequestsResult["requests"] | null> =>
    environmentId === here
      ? gate.requestStates(null, requestIds).pipe(Effect.orElseSucceed(() => null))
      : Option.isNone(client)
        ? Effect.succeed(null)
        : client.value
            .withPeer(
              EnvironmentId.make(environmentId),
              (peer) => peer["peer.chats.requests"]({ requestIds }),
              { timeout: PEER_WAIT },
            )
            .pipe(
              Effect.map((result) => result.requests),
              // Unlinked: nothing there will answer. Anything else may, later.
              Effect.catch((error) =>
                Effect.succeed(
                  error._tag === "ComputerLinkUnavailableError" && error.revoked
                    ? requestIds.map((requestId) => ({
                        requestId,
                        state: "gone" as const,
                        allowed: 0,
                      }))
                    : null,
                ),
              ),
            );

  /**
   * Tells one agent what it may read now. True once there is nothing left to
   * tell: it was told, or it can't be (its chat was archived, is moving or is
   * gone, or it left the room).
   */
  const tell = (
    row: AskRow,
    key: string,
    allowed: ReadonlyArray<{ readonly computer: string | null; readonly chats: number }>,
  ) =>
    Effect.gen(function* () {
      const thread = Option.getOrUndefined(
        yield* readThreadState(snapshots, ThreadId.make(row.threadId)),
      );
      const participantId =
        row.participantId === "" ? null : ThreadParticipantId.make(row.participantId);
      if (
        thread === undefined ||
        thread.deletedAt !== null ||
        thread.archivedAt !== null ||
        (thread.move ?? null) !== null ||
        (participantId !== null &&
          !activeParticipants(thread).some((participant) => participant.id === participantId))
      ) {
        return true;
      }
      return yield* engine
        .dispatch({
          type: "thread.follow-up.submit",
          commandId: CommandId.make(`chat-read-answer:${key}`),
          threadId: thread.id,
          turnId:
            thread.session?.activeTurnId ?? thread.latestTurn?.turnId ?? TurnId.make("no-turn"),
          message: {
            messageId: chatReadAnswerMessageId(key),
            role: "user",
            text: chatReadAnswerText(allowed),
            attachments: [],
          },
          delivery: "steer",
          participantId,
          createdAt: isoOf(yield* nowMs),
        })
        .pipe(
          Effect.as(true),
          Effect.catch((error) =>
            // Refused: it was sent before a restart, or the chat can't take it.
            error._tag === "OrchestrationCommandInvariantError" ||
            error._tag === "OrchestrationCommandPreviouslyRejectedError"
              ? Effect.succeed(true)
              : Effect.logWarning("chat-reads.answer-not-sent", {
                  threadId: row.threadId,
                  error,
                }).pipe(Effect.as(false)),
          ),
        );
    });

  /** Sends what is marked as being told, and forgets it once sent; the rest is tried again later. */
  const tellMarked = (rows: ReadonlyArray<AskRow>) =>
    Effect.forEach(
      Map.groupBy(
        rows.flatMap((row) => (row.toldKey === null ? [] : [{ ...row, toldKey: row.toldKey }])),
        (row) => row.toldKey,
      ),
      ([key, told]) =>
        Effect.gen(function* () {
          const done = yield* tell(
            told[0]!,
            key,
            told.map((row) => ({ computer: row.computer, chats: row.allowed ?? 0 })),
          );
          if (done) yield* sql`DELETE FROM chat_read_asks WHERE told_key = ${key}`;
        }),
      { discard: true },
    );

  /** Looks up what is still waited on; `all` skips the wait between looks at a linked computer. */
  const check = (all: boolean) =>
    lock.withPermit(
      Effect.gen(function* () {
        const at = yield* nowMs;
        yield* sql`DELETE FROM chat_read_asks WHERE expires_at <= ${isoOf(at)}`;
        const rows = yield* sql<AskRow>`
          SELECT environment_id AS "environmentId", request_id AS "requestId",
            participant_id AS "participantId", thread_id AS "threadId", computer AS "computer",
            created_at AS "createdAt", carries AS "carries",
            told_key AS "toldKey", allowed AS "allowed"
          FROM chat_read_asks ORDER BY request_id
        `;
        yield* tellMarked(rows);
        const waiting = rows.filter((row) => row.toldKey === null);
        const due = [...Map.groupBy(waiting, (row) => row.environmentId)].filter(
          ([environmentId, asks]) => {
            if (all || environmentId === here) return true;
            const newest = Math.max(...asks.map((row) => Date.parse(row.createdAt)));
            const every = at - newest < Duration.toMillis(SOON_FOR) ? SOON_EVERY : LATER_EVERY;
            return at - (askedAt.get(environmentId) ?? 0) >= Duration.toMillis(every) - 500;
          },
        );
        const settled = yield* Effect.forEach(
          due,
          ([environmentId, asks]) =>
            Effect.gen(function* () {
              askedAt.set(environmentId, at);
              const ids = [...new Set(asks.map((row) => row.requestId))].map((id) =>
                ChatReadRequestId.make(id),
              );
              const states = yield* Effect.forEach(Arr.chunksOf(ids, IDS_PER_LOOK), (some) =>
                statesFrom(environmentId, some),
              );
              const byId = new Map(
                states.flatMap((some) =>
                  (some ?? []).map((state) => [state.requestId as string, state] as const),
                ),
              );
              return asks.flatMap((row) => {
                const state = byId.get(row.requestId);
                return state === undefined || state.state === "open" ? [] : [{ row, state }];
              });
            }),
          { concurrency: "unbounded" },
        );
        const ended = settled.flat();
        if (ended.length === 0) return rows.length > 0;
        // One message tells an agent of every yes it got. Its key and what it
        // says are saved with them before it goes out.
        const marked: Array<AskRow> = [];
        yield* Effect.gen(function* () {
          for (const { row, state } of ended) {
            // Chats that joined a request after it was shown are asked about on their own.
            if (state.carriedTo !== undefined && row.carries < MOST_CARRIES) {
              yield* insert({ ...row, requestId: state.carriedTo }, row.carries + 1);
            }
            if (!saidYes(state)) {
              yield* sql`DELETE FROM chat_read_asks WHERE ${sameAsk(row)}`;
            }
          }
          const byAgent = Map.groupBy(
            ended.filter(({ state }) => saidYes(state)),
            ({ row }) => `${row.threadId}\u0000${row.participantId}`,
          );
          for (const answers of byAgent.values()) {
            const { row: first } = answers[0]!;
            const toldKey = `${first.environmentId}:${first.requestId}:${first.participantId}`;
            for (const { row, state } of answers) {
              yield* sql`
                UPDATE chat_read_asks SET told_key = ${toldKey}, allowed = ${state.allowed}
                WHERE ${sameAsk(row)}
              `;
              marked.push({ ...row, toldKey, allowed: state.allowed });
            }
          }
        }).pipe(sql.withTransaction);
        yield* PubSub.publish(moved, undefined);
        yield* tellMarked(marked);
        return true;
      }).pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.failCause(cause)
            : Effect.logWarning("chat-reads.answers-failed", { cause: Cause.pretty(cause) }).pipe(
                Effect.as(true),
              ),
        ),
      ),
    );

  const waitingNow = sql<{
    readonly threadId: string;
    readonly requestId: string;
    readonly environmentId: string;
    readonly computer: string;
  }>`
    SELECT DISTINCT thread_id AS "threadId", request_id AS "requestId",
      environment_id AS "environmentId", computer AS "computer"
    FROM chat_read_asks
    WHERE environment_id <> ${here} AND computer IS NOT NULL AND told_key IS NULL
    ORDER BY request_id
  `.pipe(
    Effect.map((rows) =>
      rows.map((row): ChatReadWaiting => ({
        threadId: ThreadId.make(row.threadId),
        requestId: ChatReadRequestId.make(row.requestId),
        environmentId: EnvironmentId.make(row.environmentId),
        computer: row.computer,
      })),
    ),
    Effect.catch((error) =>
      Effect.as(Effect.logWarning("chat-reads.waiting-not-read", { error }), []),
    ),
  );

  const wakes = yield* PubSub.subscribe(wake);
  yield* gate.answers.pipe(
    Stream.runForEach(() => PubSub.publish(wake, undefined)),
    Effect.forkScoped,
  );
  yield* Effect.gen(function* () {
    let answered = true;
    for (;;) {
      const waits: boolean = yield* check(answered);
      // Nothing waited on: sleep until an agent asks.
      const woken = PubSub.take(wakes).pipe(Effect.andThen(Effect.sleep(SETTLE)), Effect.as(true));
      answered = yield* waits
        ? Effect.raceFirst(woken, Effect.sleep(SOON_EVERY).pipe(Effect.as(false)))
        : woken;
    }
  }).pipe(Effect.forkScoped);

  return ChatReadAnswers.of({
    await: (ask) =>
      insert({ ...ask, participantId: ask.participantId ?? "" }, 0).pipe(
        Effect.andThen(PubSub.publish(moved, undefined)),
        Effect.andThen(PubSub.publish(wake, undefined)),
        Effect.asVoid,
        Effect.catch((error) => Effect.logWarning("chat-reads.ask-not-kept", { error })),
      ),
    nudge: PubSub.publish(wake, undefined).pipe(Effect.asVoid),
    // Subscribed before the first read, so nothing changes unseen between the two.
    waiting: Stream.unwrap(
      Effect.map(PubSub.subscribe(moved), (later) =>
        Stream.concat(Stream.make(undefined), Stream.fromSubscription(later)),
      ),
    ).pipe(Stream.mapEffect(() => waitingNow)),
  });
});

export const ChatReadAnswersLive = Layer.effect(ChatReadAnswers, make);
