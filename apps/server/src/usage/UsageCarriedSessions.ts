/**
 * Usage a moved chat brought along from another computer.
 *
 * Moving a chat can carry its agent's own session: a copy of the session's
 * files, everything spent on the other computer included. That computer keeps
 * its files and still counts them, so counted here as well the tokens would
 * show up twice in the total. A record counts on the computer it was spent on.
 *
 * What came along is worked out from the records of the moves that landed here
 * and from the files themselves, on every scan. So nothing extra is kept, and
 * it holds for chats that moved before this existed.
 *
 * @module UsageCarriedSessions
 */
import { ThreadId, type UsageProviderKind } from "@threadlines/contracts";
import { parseSessionKey } from "@threadlines/shared/threadParticipants";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";

import { isSessionUuid } from "../provider/nativeSession.ts";
import type { TranscriptFile } from "./usageTranscriptReader.ts";
import { piSessionIdFromFileName, type UsageRecord } from "./usageTranscripts.ts";

interface AgentSession {
  readonly provider: UsageProviderKind;
  /** The id its files are named with, in lower case. */
  readonly sessionId: string;
}

/** An agent session that came here with a chat, or that the chat went on in. */
export interface CarriedSession extends AgentSession {
  /** When the move was offered. A file older than this was here before it. */
  readonly offeredAtMs: number;
  /** When the chat landed. What the session holds from later was spent here. */
  readonly landedAtMs: number;
  /** When the chat last left this computer, for one that came back. */
  readonly leftAtMs: number | null;
}

export interface UsageCarriedSessionsShape {
  /** The sessions of the chats that landed here at or after `sinceMs`. */
  readonly landedSince: (sinceMs: number) => Effect.Effect<ReadonlyArray<CarriedSession>, SqlError>;
}

export class UsageCarriedSessions extends Context.Service<
  UsageCarriedSessions,
  UsageCarriedSessionsShape
>()("threadlines/usage/UsageCarriedSessions") {}

const Session = Schema.Struct({ driver: Schema.String, cursor: Schema.Unknown });
const decodeSession = Schema.decodeUnknownOption(Schema.fromJsonString(Session));
const decodeParticipants = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Array(Schema.Struct({ session: Schema.optional(Session) }))),
);
const decodeCursor = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

const fileNameOf = (path: string) => path.split(/[\\/]/u).at(-1) ?? "";

/** The session a resume cursor names. Only these agents' sessions travel. */
function sessionOf(driver: string, cursor: unknown): AgentSession | undefined {
  if (typeof cursor !== "object" || cursor === null) return undefined;
  const { resume, sessionId, threadId, sessionFile } = cursor as Record<string, unknown>;
  const named = (provider: UsageProviderKind, id: unknown) =>
    isSessionUuid(id) ? { provider, sessionId: id.toLowerCase() } : undefined;
  switch (driver) {
    case "claudeAgent":
      return named("claude", resume ?? sessionId);
    case "codex":
      return named("codex", threadId);
    case "pi":
      return typeof sessionFile === "string"
        ? named("pi", piSessionIdFromFileName(fileNameOf(sessionFile)))
        : undefined;
    default:
      return undefined;
  }
}

const sessionKey = ({ provider, sessionId }: AgentSession) => `${provider} ${sessionId}`;

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const landedSince: UsageCarriedSessionsShape["landedSince"] = Effect.fn(
    "UsageCarriedSessions.landedSince",
  )(function* (sinceMs) {
    // The thread says when it landed. The move's own row can change later, when
    // the chat's first message goes out, and stands in for a thread that is gone.
    const moves = yield* sql<{
      readonly threadId: string;
      readonly offeredAt: string;
      readonly landedAt: string;
      readonly sourceThreadId: string | null;
      readonly session: string | null;
      readonly participants: string | null;
    }>`
      SELECT link_moves.thread_id AS "threadId", link_moves.created_at AS "offeredAt",
        COALESCE(json_extract(moved_from_json, '$.movedAt'), link_moves.updated_at) AS "landedAt",
        json_extract(manifest_json, '$.source.threadId') AS "sourceThreadId",
        json_extract(manifest_json, '$.session') AS "session",
        json_extract(manifest_json, '$.thread.room.participants') AS "participants"
      FROM link_moves
      LEFT JOIN projection_threads ON projection_threads.thread_id = link_moves.thread_id
      WHERE status = 'committed' AND link_moves.updated_at >= ${new Date(sinceMs).toISOString()}
    `;
    const landed = moves.flatMap((move) => {
      const own = Option.toArray(decodeSession(move.session));
      const room = Option.getOrElse(decodeParticipants(move.participants), () => []);
      const brought = [...own, ...room.flatMap(({ session }) => (session ? [session] : []))]
        .map(({ driver, cursor }) => sessionOf(driver, cursor))
        .filter((session) => session !== undefined);
      return brought.length === 0 ? [] : [{ move, brought }];
    });
    if (landed.length === 0) return [];

    const bindings = yield* sql<{
      readonly key: ThreadId;
      readonly driver: string;
      readonly cursor: string;
    }>`
      SELECT thread_id AS "key", provider_name AS "driver", resume_cursor_json AS "cursor"
      FROM provider_session_runtime
      WHERE resume_cursor_json IS NOT NULL
    `;
    const sessionsByThread = new Map<string, AgentSession[]>();
    for (const { key, driver, cursor } of bindings) {
      const session = sessionOf(driver, Option.getOrNull(decodeCursor(cursor)));
      if (session === undefined) continue;
      const { threadId } = parseSessionKey(key);
      sessionsByThread.set(threadId, [...(sessionsByThread.get(threadId) ?? []), session]);
    }
    const departures = yield* sql<{
      readonly threadId: string;
      readonly wentTo: string;
      readonly leftAt: string;
    }>`
      SELECT thread_id AS "threadId", json_extract(move_json, '$.movedAway.threadId') AS "wentTo",
        json_extract(move_json, '$.startedAt') AS "leftAt"
      FROM projection_threads
      WHERE json_extract(move_json, '$.movedAway.threadId') IS NOT NULL
    `;

    return landed.flatMap(({ move, brought }) => {
      const offeredAtMs = Date.parse(move.offeredAt);
      const broughtKeys = new Set(brought.map(sessionKey));
      // Straight back, it comes from the thread it went to. By way of a third
      // computer, only a session that kept its id tells it was here before.
      const left = departures
        .filter(
          ({ threadId, wentTo }) =>
            wentTo === move.sourceThreadId ||
            sessionsByThread.get(threadId)?.some((session) => broughtKeys.has(sessionKey(session))),
        )
        .map(({ leftAt }) => Date.parse(leftAt))
        .filter((leftAtMs) => leftAtMs < offeredAtMs);
      // The session it went on in repeats the history, and outlives the file
      // that came with the move: Claude deletes files it no longer writes to.
      const wentOnIn = (sessionsByThread.get(move.threadId) ?? []).filter(
        (session) => !broughtKeys.has(sessionKey(session)),
      );
      return [...brought, ...wentOnIn].map((session) => ({
        ...session,
        offeredAtMs,
        landedAtMs: Date.parse(move.landedAt),
        leftAtMs: left.length === 0 ? null : Math.max(...left),
      }));
    });
  });

  return UsageCarriedSessions.of({ landedSince });
});

export const UsageCarriedSessionsLive = Layer.effect(UsageCarriedSessions, make);

/** One session file and what was read from it. */
export interface UsageFile extends Pick<TranscriptFile, "path" | "birthtimeMs"> {
  readonly provider: UsageProviderKind;
  readonly records: ReadonlyArray<UsageRecord>;
}

const SESSION_IDS = /[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/gu;

/** Whether the file was here before `ms`. A disk that doesn't keep the time can't say so. */
const isOlder = (file: UsageFile, ms: number) =>
  file.birthtimeMs !== undefined && file.birthtimeMs > 0 && file.birthtimeMs < ms;

/**
 * Tells the records `sessions` brought from another computer apart from the
 * ones spent here. `files` must hold every file of those sessions' agents:
 * Claude and Pi go on in a new file that repeats the carried records, so those
 * are known by their dedupe key, in whichever file they turn up.
 */
export function findCarriedUsage(
  files: ReadonlyArray<UsageFile>,
  sessions: ReadonlyArray<CarriedSession>,
  platform: NodeJS.Platform = process.platform,
): (path: string, record: UsageRecord) => boolean {
  const wanted = new Set(sessions.map(sessionKey));
  const filesBySession = new Map<string, UsageFile[]>();
  for (const file of wanted.size > 0 ? files : []) {
    for (const sessionId of new Set(file.path.toLowerCase().match(SESSION_IDS))) {
      const key = sessionKey({ provider: file.provider, sessionId });
      if (wanted.has(key)) filesBySession.set(key, [...(filesBySession.get(key) ?? []), file]);
    }
  }

  /** For records without a key: the times each file's records came from elsewhere. */
  const carriedTimes = new Map<string, { readonly after: number; readonly until: number }[]>();
  /** Carried records' keys, each with the earliest offer that brought it. */
  const offeredByKey = new Map<string, number>();
  /** Files whose age says nothing, because the move may have replaced them. */
  const replaced = new Set<string>();
  for (const session of sessions) {
    const own = filesBySession.get(sessionKey(session)) ?? [];
    const until = session.landedAtMs;
    for (const file of own) {
      const { path, records } = file;
      const copies = own.filter(
        (other) => other !== file && fileNameOf(other.path) === fileNameOf(path),
      );
      if (isOlder(file, session.offeredAtMs)) {
        // The move didn't write what was already here: two servers can share a
        // folder. But a chat that came back replaces the file it left behind,
        // and Windows can give the new file the old one's age.
        if (platform !== "win32" || session.leftAtMs === null || copies.length > 0) continue;
        replaced.add(path);
      }
      // Back in another of the agent's folders, it repeats what was spent here,
      // which the file it left behind still holds.
      const leftBehind = copies.some((other) => isOlder(other, session.offeredAtMs));
      const after = leftBehind ? -Infinity : (session.leftAtMs ?? -Infinity);
      carriedTimes.set(path, [...(carriedTimes.get(path) ?? []), { after, until }]);
      for (const { dedupeKey, timestampMs } of records) {
        if (dedupeKey === null || timestampMs <= after || timestampMs > until) continue;
        const earliest = offeredByKey.get(dedupeKey) ?? Infinity;
        offeredByKey.set(dedupeKey, Math.min(earliest, session.offeredAtMs));
      }
    }
  }

  // An older file that holds the same record means it was spent here, by a chat
  // that came back by way of a third computer.
  if (offeredByKey.size > 0) {
    for (const file of files) {
      if (replaced.has(file.path)) continue;
      for (const { dedupeKey } of file.records) {
        const offeredAtMs = dedupeKey === null ? undefined : offeredByKey.get(dedupeKey);
        if (offeredAtMs !== undefined && isOlder(file, offeredAtMs)) {
          offeredByKey.delete(dedupeKey!);
        }
      }
    }
  }

  return (path, { dedupeKey, timestampMs }) =>
    dedupeKey === null
      ? (carriedTimes
          .get(path)
          ?.some(({ after, until }) => timestampMs > after && timestampMs <= until) ?? false)
      : offeredByKey.has(dedupeKey);
}
