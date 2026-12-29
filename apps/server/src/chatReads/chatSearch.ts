/**
 * Finding chats by their words or by when they changed, for agents
 * (docs/design/reading-chats.md, "Finding and reading").
 *
 * Every function takes the chats its caller may read and looks at nothing
 * else: who may read what is decided before (ChatReadGate). The first page of
 * a search fixes the last change it counts, and later pages count only that,
 * so a chat that gets a reply between two pages can't jump past the cursor.
 */
import {
  CHAT_PLAN_MESSAGE_PREFIX,
  CHAT_SEARCH_MATCHES_PER_CHAT,
  type ChatSearchMatch,
  type ChatSearchRow,
  type ChatSearchSince,
  EnvironmentId,
  ProjectId,
  ThreadId,
} from "@threadlines/contracts";
import {
  ATTACHMENT_ONLY_PROVIDER_PROMPT,
  LEGACY_IMAGE_ONLY_PROVIDER_PROMPT,
} from "@threadlines/shared/fileAttachments";
import {
  analyzeSearchText,
  buildSearchTextSnippet,
  type ParsedSearchQuery,
  parseSearchQuery,
} from "@threadlines/shared/searchRanking";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";
import type * as Statement from "effect/sql/Statement";

const SNIPPET_LENGTH = 180;
/** A move takes a chat's newest plans, this many; the older ones stay behind. */
const PLANS_A_MOVE_TAKES = 100;

/** A chat on this computer, as deciding who may read it and listing it need it. */
export interface HeldChat {
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  readonly title: string;
  /** Its project's name; null for a General Chat. */
  readonly project: string | null;
  readonly archived: boolean;
  readonly lastActivityAt: string;
  /** Its reply is being written now. */
  readonly writing: boolean;
  /** The linked computer's chat whose agent started it here. */
  readonly startedBy: { readonly deviceId: string; readonly threadId: string } | null;
  readonly movedTo: ChatSearchRow["movedTo"] | undefined;
}

interface HeldChatRow {
  readonly threadId: string;
  readonly projectId: string;
  readonly title: string;
  readonly project: string;
  readonly projectKind: string;
  readonly archivedAt: string | null;
  readonly updatedAt: string;
  readonly writing: number;
  readonly startedByDevice: string | null;
  readonly startedByThread: string | null;
  readonly movedToThread: string | null;
  readonly movedToComputer: string | null;
  readonly movedAt: string | null;
}

/** Every chat on this computer, open or archived; none that was deleted, nor its project. */
export const readHeldChats = (sql: SqlClient.SqlClient, only?: ReadonlyArray<ThreadId>) =>
  sql<HeldChatRow>`
    SELECT
      thread.thread_id AS "threadId",
      thread.project_id AS "projectId",
      thread.title AS "title",
      project.title AS "project",
      project.kind AS "projectKind",
      thread.archived_at AS "archivedAt",
      thread.updated_at AS "updatedAt",
      (session.status = 'running' AND session.active_turn_id IS NOT NULL) AS "writing",
      json_extract(thread.remote_origin_json, '$.linkDeviceId') AS "startedByDevice",
      json_extract(thread.remote_origin_json, '$.threadId') AS "startedByThread",
      json_extract(thread.move_json, '$.movedAway.threadId') AS "movedToThread",
      json_extract(thread.move_json, '$.target.environmentId') AS "movedToComputer",
      json_extract(thread.move_json, '$.movedAway.movedAt') AS "movedAt"
    FROM projection_threads AS thread
    INNER JOIN projection_projects AS project ON project.project_id = thread.project_id
    LEFT JOIN projection_thread_sessions AS session ON session.thread_id = thread.thread_id
    WHERE thread.deleted_at IS NULL AND project.deleted_at IS NULL
      ${only === undefined ? sql`` : sql`AND ${sql.in("thread.thread_id", only)}`}
  `.pipe(
    Effect.map((rows) =>
      rows.map((row): HeldChat => ({
        threadId: ThreadId.make(row.threadId),
        projectId: ProjectId.make(row.projectId),
        title: row.title,
        project: row.projectKind === "general-chat" ? null : row.project,
        archived: row.archivedAt !== null,
        lastActivityAt: row.updatedAt,
        writing: row.writing === 1,
        startedBy:
          row.startedByDevice !== null && row.startedByThread !== null
            ? { deviceId: row.startedByDevice, threadId: row.startedByThread }
            : null,
        movedTo:
          row.movedToThread !== null && row.movedToComputer !== null && row.movedAt !== null
            ? {
                threadId: ThreadId.make(row.movedToThread),
                environmentId: EnvironmentId.make(row.movedToComputer),
                movedAt: row.movedAt,
              }
            : undefined,
      })),
    ),
  );

const Cursor = Schema.Struct({
  /** The last change the search counts, and this computer's clock then. */
  change: Schema.Int,
  through: Schema.String,
  /** Where the page before ended. */
  at: Schema.String,
  id: Schema.String,
});
type Cursor = typeof Cursor.Type;
const decodeCursor = Schema.decodeUnknownOption(Schema.fromJsonString(Cursor));

const writeCursor = (cursor: Cursor) =>
  Buffer.from(JSON.stringify(cursor), "utf8").toString("base64url");

/** Where a page left off; none for a cursor this computer didn't give out. */
export const readChatSearchCursor = (cursor: string): Option.Option<Cursor> =>
  decodeCursor(Buffer.from(cursor, "base64url").toString("utf8"));

const quoteFtsPhrase = (value: string) => `"${value.replaceAll(`"`, `""`)}"`;

/** Whether a title has all the words. */
const titleHas = (title: string, query: ParsedSearchQuery) =>
  analyzeSearchText(title, query) !== null;

export interface ChatSearchPageInput {
  /** The chats the asker may read. */
  readonly chats: ReadonlyArray<HeldChat>;
  readonly query: string | undefined;
  readonly since: ChatSearchSince | undefined;
  readonly cursor: Cursor | undefined;
  readonly limit: number;
  /** The last change it counts (readLastChange), read before the chats were listed. */
  readonly change: number;
  readonly now: string;
}

/** The newest change there is, which a search starting now counts up to. */
export const readLastChange = (sql: SqlClient.SqlClient) =>
  sql<{ readonly change: number }>`
    SELECT COALESCE(
      (SELECT seq FROM sqlite_sequence WHERE name = 'chat_message_changes'), 0
    ) AS "change"
  `.pipe(Effect.map((rows) => rows[0]!.change));

/** One page of the chats that match, newest match first, and what comes next. */
export const searchHeldChats = (sql: SqlClient.SqlClient, input: ChatSearchPageInput) =>
  Effect.gen(function* () {
    const parsed = input.query === undefined ? undefined : parseSearchQuery(input.query);
    const query = parsed !== undefined && parsed.clauses.length > 0 ? parsed : undefined;
    const byId = new Map(input.chats.map((chat) => [chat.threadId as string, chat]));
    const change = input.change;
    const through = input.cursor?.through ?? input.now;
    const since = input.since;

    /** What was finished by the search's start, and new enough when it asks for that. */
    const counted = (item: Statement.Fragment, createdAt: Statement.Fragment) => {
      const notLater = sql`${item} NOT IN (
        SELECT item_id FROM chat_message_changes WHERE change > ${change}
      )`;
      if (since === undefined) return notLater;
      return "change" in since
        ? sql`${notLater} AND ${item} IN (
            SELECT item_id FROM chat_message_changes WHERE change > ${since.change}
          )`
        : // One from before changes were numbered counts from when it was written.
          sql`${notLater} AND (
            ${item} IN (SELECT item_id FROM chat_message_changes WHERE changed_at > ${since.at})
            OR (
              ${createdAt} > ${since.at}
              AND ${item} NOT IN (SELECT item_id FROM chat_message_changes)
            )
          )`;
    };
    const planId = sql`(${CHAT_PLAN_MESSAGE_PREFIX} || plan.plan_id)`;
    const countedMessage = counted(sql`message.message_id`, sql`message.created_at`);
    const countedPlan = counted(planId, sql`plan.created_at`);

    // The index holds runs of three letters, so shorter words are looked for
    // in the text itself.
    const indexed = (query?.clauses ?? []).filter((clause) => Array.from(clause.value).length >= 3);
    const scanned = (query?.clauses ?? []).filter((clause) => Array.from(clause.value).length < 3);
    const has = (text: Statement.Fragment, words: ReadonlyArray<{ readonly value: string }>) =>
      words.map((word) => sql`instr(lower(${text}), ${word.value}) > 0`);
    const messageWords: ReadonlyArray<Statement.Fragment> =
      query === undefined
        ? []
        : [
            ...(indexed.length > 0
              ? [
                  sql`message.rowid IN (
                    SELECT rowid FROM projection_thread_messages_fts
                    WHERE projection_thread_messages_fts
                      MATCH ${indexed.map((clause) => quoteFtsPhrase(clause.value)).join(" AND ")}
                  )`,
                ]
              : []),
            ...has(sql`message.text`, scanned),
          ];
    /** The finished messages and plans that match, in `threadIds`. */
    const items = (threadIds: ReadonlyArray<string>) => {
      const ids = JSON.stringify(threadIds);
      return sql`
        SELECT message.thread_id AS thread_id, message.message_id AS item_id,
          message.created_at AS at
        FROM projection_thread_messages AS message
        WHERE ${sql.and([
          sql`message.thread_id IN (SELECT value FROM json_each(${ids}))`,
          sql`message.is_streaming = 0`,
          sql`message.role IN ('user', 'assistant')`,
          sql`trim(message.text) NOT IN (
            '', ${ATTACHMENT_ONLY_PROVIDER_PROMPT}, ${LEGACY_IMAGE_ONLY_PROVIDER_PROMPT}
          )`,
          countedMessage,
          ...messageWords,
        ])}
        UNION ALL
        SELECT plan.thread_id, ${planId}, plan.created_at
        FROM projection_thread_proposed_plans AS plan
        WHERE ${sql.and([
          sql`plan.thread_id IN (SELECT value FROM json_each(${ids}))`,
          countedPlan,
          ...has(sql`plan.plan_markdown`, query?.clauses ?? []),
        ])}
      `;
    };

    const titled = new Set(
      query === undefined
        ? []
        : input.chats.filter((chat) => titleHas(chat.title, query)).map((chat) => chat.threadId),
    );
    // Without words every readable chat is listed, by its last message; with
    // them, so is one whose title has them.
    const listed = query === undefined ? [...byId.keys()] : [...titled];
    const listedIds = JSON.stringify(listed);
    // Finished ones only: a reply still being written gets its place once it
    // is done, so it can't move its chat between two pages.
    const lastFinished = sql`NULLIF(MAX(
      COALESCE((
        SELECT MAX(message.created_at) FROM projection_thread_messages AS message
        WHERE message.thread_id = thread.thread_id AND message.is_streaming = 0
          AND ${countedMessage}
      ), ''),
      COALESCE((
        SELECT MAX(plan.created_at) FROM projection_thread_proposed_plans AS plan
        WHERE plan.thread_id = thread.thread_id AND ${countedPlan}
      ), '')
    ), '')`;
    const lastOfListed = sql`
      SELECT thread.thread_id AS thread_id,
        ${
          since === undefined ? sql`COALESCE(${lastFinished}, thread.created_at)` : lastFinished
        } AS at
      FROM projection_threads AS thread
      WHERE thread.thread_id IN (SELECT value FROM json_each(${listedIds}))
    `;
    const found = yield* sql<{ readonly threadId: string; readonly at: string }>`
      WITH ranked AS (
        SELECT thread_id, MAX(at) AS at
        FROM (
          ${
            query === undefined
              ? lastOfListed
              : sql`SELECT thread_id, at FROM (${items([...byId.keys()])})
                  UNION ALL SELECT thread_id, at FROM (${lastOfListed})`
          }
        )
        WHERE at IS NOT NULL
        GROUP BY thread_id
      )
      SELECT thread_id AS "threadId", at AS "at"
      FROM ranked
      ${
        input.cursor === undefined
          ? sql``
          : sql`WHERE at < ${input.cursor.at}
              OR (at = ${input.cursor.at} AND thread_id > ${input.cursor.id})`
      }
      ORDER BY at DESC, thread_id ASC
      LIMIT ${input.limit + 1}
    `;
    const page = found.slice(0, input.limit);
    const pageIds = page.map((row) => row.threadId);
    // Just the last message when nothing was looked for: what the chat came to.
    const perChat = query === undefined && since === undefined ? 1 : CHAT_SEARCH_MATCHES_PER_CHAT;
    const newerPlans = sql`(
      SELECT COUNT(*) FROM projection_thread_proposed_plans AS newer
      WHERE newer.thread_id = plan.thread_id AND newer.created_at > plan.created_at
    )`;
    /** The newest matches of each chat in `threadIds`, or of just what `of` keeps. */
    const newestOf = (threadIds: ReadonlyArray<string>, of: Statement.Fragment = sql`1 = 1`) =>
      threadIds.length === 0
        ? Effect.succeed([])
        : sql<{
            readonly threadId: string;
            readonly itemId: string;
            readonly at: string;
            readonly text: string;
            readonly role: "user" | "assistant" | null;
            readonly sideTurnId: string | null;
            readonly imported: number | null;
            readonly final: number;
            readonly newerPlans: number;
          }>`
            WITH ranked AS (
              SELECT thread_id, item_id, at,
                ROW_NUMBER() OVER (PARTITION BY thread_id ORDER BY at DESC, item_id DESC) AS place
              FROM (${items(threadIds)})
              WHERE ${of}
            )
            SELECT ranked.thread_id AS "threadId", ranked.item_id AS "itemId", ranked.at AS "at",
              COALESCE(message.text, plan.plan_markdown) AS "text",
              message.role AS "role", message.side_turn_id AS "sideTurnId",
              message.imported AS "imported",
              EXISTS (
                SELECT 1 FROM projection_turns AS turn
                WHERE turn.thread_id = message.thread_id AND turn.turn_id = message.turn_id
                  AND turn.assistant_message_id = message.message_id AND turn.state = 'completed'
              ) AS "final",
              CASE WHEN plan.plan_id IS NULL THEN 0 ELSE ${newerPlans} END AS "newerPlans"
            FROM ranked
            LEFT JOIN projection_thread_messages AS message ON message.message_id = ranked.item_id
            LEFT JOIN projection_thread_proposed_plans AS plan
              ON message.message_id IS NULL AND ${planId} = ranked.item_id
                AND plan.thread_id = ranked.thread_id
            WHERE ranked.place <= ${perChat}
          `;
    // What a chat that moved left behind is looked for on its own: newer
    // matches that went along are on the other computer too, and dropped
    // there or here (ChatFinder), so they can't take its place.
    const movedIds = pageIds.filter((id) => byId.get(id)?.movedTo !== undefined);
    const moved = JSON.stringify(movedIds);
    const staysBehind = sql`item_id IN (
      SELECT message.message_id FROM projection_thread_messages AS message
      WHERE message.thread_id IN (SELECT value FROM json_each(${moved}))
        AND message.side_turn_id IS NOT NULL
      UNION ALL
      SELECT ${planId} FROM projection_thread_proposed_plans AS plan
      WHERE plan.thread_id IN (SELECT value FROM json_each(${moved}))
        AND ${newerPlans} >= ${PLANS_A_MOVE_TAKES}
    )`;
    const matches = [
      ...new Map(
        [...(yield* newestOf(pageIds)), ...(yield* newestOf(movedIds, staysBehind))].map(
          (match) => [match.itemId, match] as const,
        ),
      ).values(),
    ].toSorted(
      (left, right) => right.at.localeCompare(left.at) || right.itemId.localeCompare(left.itemId),
    );
    const byChat = Map.groupBy(matches, (match) => match.threadId);
    const rows = page.flatMap((row): ChatSearchRow[] => {
      const chat = byId.get(row.threadId);
      if (chat === undefined) return [];
      return [
        {
          threadId: chat.threadId,
          title: chat.title,
          project: chat.project,
          ...(chat.archived ? { archived: true as const } : {}),
          lastActivityAt: row.at,
          ...(titled.has(chat.threadId) ? { titleMatch: true as const } : {}),
          ...(chat.writing ? { stillWriting: true as const } : {}),
          ...(chat.movedTo !== undefined ? { movedTo: chat.movedTo } : {}),
          matches: (byChat.get(row.threadId) ?? []).map((match): ChatSearchMatch => ({
            messageId: match.itemId,
            at: match.at,
            role: match.role ?? "assistant",
            snippet: buildSearchTextSnippet(match.text, query ?? "", {
              maxLength: SNIPPET_LENGTH,
            }),
            ...(match.final === 1 ? { final: true as const } : {}),
            ...(match.imported === 1 ? { imported: true as const } : {}),
            ...(match.sideTurnId !== null || match.newerPlans >= PLANS_A_MOVE_TAKES
              ? { staysBehind: true as const }
              : {}),
          })),
        },
      ];
    });
    const last = page.at(-1);
    return {
      change,
      through,
      rows,
      ...(found.length > page.length && last !== undefined
        ? { next: writeCursor({ change, through, at: last.at, id: last.threadId }) }
        : {}),
    };
  });
