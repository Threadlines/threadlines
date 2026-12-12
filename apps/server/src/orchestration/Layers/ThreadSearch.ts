import {
  ArchivedThreadSearchMatch,
  OrchestrationThreadSearchInput,
  OrchestrationThreadSearchMatch,
} from "@threadlines/contracts";
import {
  ATTACHMENT_ONLY_PROVIDER_PROMPT,
  LEGACY_IMAGE_ONLY_PROVIDER_PROMPT,
} from "@threadlines/shared/fileAttachments";
import {
  analyzeSearchText,
  buildSearchTextSnippet,
  parseSearchQuery,
} from "@threadlines/shared/searchRanking";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlSchema from "effect/sql/SqlSchema";
import type * as Statement from "effect/sql/Statement";

import { toPersistenceSqlError } from "../../persistence/Errors.ts";
import { ThreadSearch, type ThreadSearchShape } from "../Services/ThreadSearch.ts";

interface ThreadSearchTokens {
  readonly ftsQuery: string;
  readonly shortTokens: ReadonlyArray<string>;
}

function quoteFtsPhrase(value: string): string {
  return `"${value.replaceAll(`"`, `""`)}"`;
}

export function buildThreadSearchTokens(query: string): ThreadSearchTokens | null {
  const clauses = parseSearchQuery(query).clauses;
  const indexedClauses = clauses.filter((clause) => Array.from(clause.value).length >= 3);
  if (indexedClauses.length === 0) {
    return null;
  }

  return {
    ftsQuery: indexedClauses.map((clause) => quoteFtsPhrase(clause.value)).join(" AND "),
    shortTokens: clauses
      .filter((clause) => Array.from(clause.value).length < 3)
      .map((clause) => clause.value),
  };
}

const THREAD_SEARCH_MESSAGES_PER_THREAD = 8;
const THREAD_SEARCH_CANDIDATE_LIMIT_MULTIPLIER = 8;
const THREAD_SEARCH_MAX_CANDIDATES = 800;
const THREAD_SEARCH_SNIPPET_LENGTH = 180;

export const makeThreadSearch = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const searchRows = (archived: boolean) =>
    SqlSchema.findAll({
      Request: OrchestrationThreadSearchInput,
      Result: OrchestrationThreadSearchMatch,
      execute: (input) => {
        const tokens = buildThreadSearchTokens(input.query);
        const candidateLimit = Math.min(
          THREAD_SEARCH_MAX_CANDIDATES,
          Math.max(input.limit + 1, input.limit * THREAD_SEARCH_CANDIDATE_LIMIT_MULTIPLIER),
        );
        const filters: Statement.Fragment[] = [
          sql`projection_thread_messages_fts MATCH ${tokens?.ftsQuery ?? ``}`,
          sql`thread.deleted_at IS NULL`,
          archived ? sql`thread.archived_at IS NOT NULL` : sql`thread.archived_at IS NULL`,
          sql`NOT (
          message.role = 'user'
          AND message.attachments_json IS NOT NULL
          AND message.attachments_json != '[]'
          AND trim(message.text) IN (${ATTACHMENT_ONLY_PROVIDER_PROMPT}, ${LEGACY_IMAGE_ONLY_PROVIDER_PROMPT})
        )`,
        ];

        if (input.projectIds !== undefined) {
          filters.push(sql.in("project_id", input.projectIds));
        }
        for (const token of tokens?.shortTokens ?? []) {
          filters.push(sql`instr(lower(message.text), ${token}) > 0`);
        }

        // Give exact phrases and early occurrences priority before bounding
        // the scan. Recency only breaks ties between equally relevant hits.
        const phrase = parseSearchQuery(input.query).phrase;
        return sql`
        WITH candidates AS (
          SELECT message.rowid AS message_rowid, message.thread_id AS "threadId",
            thread.updated_at AS thread_updated_at,
            projection_thread_messages_fts.rank AS relevance,
            NULLIF(instr(lower(message.text), ${phrase}), 0) AS phrase_position
          FROM projection_thread_messages_fts
          JOIN projection_thread_messages AS message
            ON message.rowid = projection_thread_messages_fts.rowid
          JOIN projection_threads AS thread
            ON thread.thread_id = message.thread_id
          WHERE ${sql.and(filters)}
        ), ranked_matches AS (
          SELECT
            *,
            ROW_NUMBER() OVER (
              PARTITION BY "threadId"
              ORDER BY phrase_position ASC NULLS LAST, relevance, message_rowid DESC
            ) AS thread_match_rank
          FROM candidates
        )
        SELECT
          "threadId",
          message.message_id AS "messageId",
          message.role,
          message.text AS snippet,
          0 AS score
        FROM ranked_matches
        JOIN projection_thread_messages AS message ON message.rowid = message_rowid
        WHERE thread_match_rank <= ${THREAD_SEARCH_MESSAGES_PER_THREAD}
        ORDER BY
          thread_match_rank ASC,
          phrase_position ASC NULLS LAST,
          relevance,
          thread_updated_at DESC,
          "threadId" DESC,
          message_rowid DESC
        LIMIT ${candidateLimit}
      `;
      },
    });

  const searchMessages = (input: OrchestrationThreadSearchInput, archived: boolean) => {
    if (buildThreadSearchTokens(input.query) === null) {
      return Effect.succeed({ matches: [], truncated: false });
    }

    const parsedQuery = parseSearchQuery(input.query);
    const candidateLimit = Math.min(
      THREAD_SEARCH_MAX_CANDIDATES,
      Math.max(input.limit + 1, input.limit * THREAD_SEARCH_CANDIDATE_LIMIT_MULTIPLIER),
    );

    return searchRows(archived)(input).pipe(
      Effect.mapError(toPersistenceSqlError("ThreadSearch.search:query")),
      Effect.map((rows) => {
        const bestByThread = new Map<
          OrchestrationThreadSearchMatch["threadId"],
          OrchestrationThreadSearchMatch & { readonly candidateIndex: number }
        >();

        rows.forEach((row, candidateIndex) => {
          const analysis = analyzeSearchText(row.snippet, parsedQuery);
          if (!analysis) {
            return;
          }
          const candidate = {
            ...row,
            score: analysis.score,
            snippet: buildSearchTextSnippet(row.snippet, parsedQuery, {
              maxLength: THREAD_SEARCH_SNIPPET_LENGTH,
            }),
            candidateIndex,
          };
          const existing = bestByThread.get(row.threadId);
          if (
            !existing ||
            candidate.score < existing.score ||
            (candidate.score === existing.score && candidateIndex < existing.candidateIndex)
          ) {
            bestByThread.set(row.threadId, candidate);
          }
        });

        const rankedMatches = [...bestByThread.values()].toSorted(
          (left, right) => left.score - right.score || left.candidateIndex - right.candidateIndex,
        );
        return {
          matches: rankedMatches
            .slice(0, input.limit)
            .map(({ threadId, messageId, role, snippet, score }) => ({
              threadId,
              messageId,
              role,
              snippet,
              score,
            })),
          truncated: rankedMatches.length > input.limit || rows.length >= candidateLimit,
        };
      }),
    );
  };

  const archivedRows = SqlSchema.findAll({
    Request: Schema.Struct({
      ...OrchestrationThreadSearchInput.fields,
      messageIds: Schema.Array(Schema.String),
    }),
    Result: ArchivedThreadSearchMatch,
    execute: ({ projectIds, query, messageIds }) => {
      // Filter before decoding titles. SQLite lower() folds only ASCII, so
      // leave Unicode titles to the same matcher the palette uses.
      const words = parseSearchQuery(query)
        .clauses.flatMap((clause) => clause.value.split(" "))
        .filter((word) => /^[ -~]+$/u.test(word))
        .slice(0, 16);
      const metadata = sql`title || ' ' || coalesce(branch, '')`;
      const filters = words.map((word) => sql`instr(lower(${metadata}),${word})>0`);
      return sql`
      SELECT thread_id AS "threadId", project_id AS "projectId", title, branch, archived_at AS "archivedAt"
      FROM projection_threads
      WHERE deleted_at IS NULL AND archived_at IS NOT NULL
        AND ${projectIds ? sql.in("project_id", projectIds) : sql`1`}
        AND (${messageIds.length ? sql.in("thread_id", messageIds) : sql`0`} OR
             ${filters.length ? sql.and(filters) : sql`1`} OR
             length(CAST((${metadata}) AS BLOB)) != length(${metadata}))
      ORDER BY archived_at DESC, thread_id DESC
    `;
    },
  });

  const search: ThreadSearchShape["search"] = Effect.fn("ThreadSearch.search")(function* (input) {
    const active = yield* searchMessages(input, false);
    if (!input.includeArchived) return active;

    const archived = yield* searchMessages(input, true);
    const byThread = new Map(archived.matches.map((match) => [match.threadId, match]));
    const query = parseSearchQuery(input.query);
    const rows = yield* archivedRows({ ...input, messageIds: [...byThread.keys()] }).pipe(
      Effect.mapError(toPersistenceSqlError("ThreadSearch.archivedRows:query")),
    );
    const hits = rows.flatMap((row) => {
      const message = byThread.get(row.threadId);
      const metadata =
        analyzeSearchText(row.title, query) ??
        analyzeSearchText(row.branch ?? "", query) ??
        analyzeSearchText([row.title, row.branch].join(" "), query);
      if (!metadata && !message) return [];
      return [
        {
          match: message ? { ...row, message } : row,
          metadata: metadata?.score ?? Infinity,
          score: message?.score ?? Infinity,
        },
      ];
    });
    hits.sort((a, b) => a.metadata - b.metadata || a.score - b.score);
    return {
      matches: active.matches,
      archivedThreads: hits.slice(0, input.limit).map((hit) => hit.match),
      truncated: active.truncated || archived.truncated || hits.length > input.limit,
    };
  });

  return { search } satisfies ThreadSearchShape;
});

export const ThreadSearchLive = Layer.effect(ThreadSearch, makeThreadSearch);
