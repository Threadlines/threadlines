/**
 * PullRequestReceiptRepository: `pull_request_receipts`, the one comment with
 * check results Threadlines keeps on each pull request.
 */
import { IsoDateTime, ThreadId } from "@threadlines/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlSchema from "effect/sql/SqlSchema";

import { type PersistenceSqlError, toPersistenceSqlError } from "../persistence/Errors.ts";
import { ReceiptResult } from "./receiptComment.ts";

export const PullRequestReceipt = Schema.Struct({
  /** pullRequestIdentityKey */
  key: Schema.String,
  pullRequestUrl: Schema.String,
  /** The thread that keeps the comment current: the last one the user added it from. */
  threadId: ThreadId,
  /** `posting`: sent, or about to be, and not confirmed. */
  status: Schema.Literals(["posting", "posted"]),
  /** Null where the host didn't say; the comment is then found by its words. */
  commentId: Schema.NullOr(Schema.String),
  commentUrl: Schema.NullOr(Schema.String),
  result: Schema.fromJsonString(ReceiptResult),
  outdated: Schema.BooleanFromBit,
  body: Schema.String,
  updatedAt: IsoDateTime,
});
export type PullRequestReceipt = typeof PullRequestReceipt.Type;

export interface PullRequestReceiptRepositoryShape {
  readonly list: Effect.Effect<ReadonlyArray<PullRequestReceipt>, PersistenceSqlError>;
  readonly get: (
    key: string,
  ) => Effect.Effect<Option.Option<PullRequestReceipt>, PersistenceSqlError>;
  readonly save: (receipt: PullRequestReceipt) => Effect.Effect<void, PersistenceSqlError>;
  /** Forgets the comment; it stays on the pull request. */
  readonly remove: (key: string) => Effect.Effect<void, PersistenceSqlError>;
}

export class PullRequestReceiptRepository extends Context.Service<
  PullRequestReceiptRepository,
  PullRequestReceiptRepositoryShape
>()("threadlines/verification/PullRequestReceiptRepository") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const failure = (operation: string) =>
    toPersistenceSqlError(`PullRequestReceiptRepository.${operation}`);

  const columns = sql`
    pull_request_key AS "key",
    pull_request_url AS "pullRequestUrl",
    thread_id AS "threadId",
    status,
    comment_id AS "commentId",
    comment_url AS "commentUrl",
    result_json AS "result",
    outdated,
    body,
    updated_at AS "updatedAt"
  `;
  const listRows = SqlSchema.findAll({
    Request: Schema.Void,
    Result: PullRequestReceipt,
    execute: () => sql`SELECT ${columns} FROM pull_request_receipts`,
  });
  const getRow = SqlSchema.findOneOption({
    Request: Schema.String,
    Result: PullRequestReceipt,
    execute: (key) => sql`
      SELECT ${columns} FROM pull_request_receipts WHERE pull_request_key = ${key}
    `,
  });
  const saveRow = SqlSchema.void({
    Request: PullRequestReceipt,
    execute: (row) => sql`
      INSERT INTO pull_request_receipts (
        pull_request_key, pull_request_url, thread_id, status, comment_id, comment_url,
        result_json, outdated, body, updated_at
      ) VALUES (
        ${row.key}, ${row.pullRequestUrl}, ${row.threadId}, ${row.status}, ${row.commentId},
        ${row.commentUrl}, ${row.result}, ${row.outdated}, ${row.body}, ${row.updatedAt}
      )
      ON CONFLICT (pull_request_key) DO UPDATE SET
        pull_request_url = excluded.pull_request_url,
        thread_id = excluded.thread_id,
        status = excluded.status,
        comment_id = excluded.comment_id,
        comment_url = excluded.comment_url,
        result_json = excluded.result_json,
        outdated = excluded.outdated,
        body = excluded.body,
        updated_at = excluded.updated_at
    `,
  });

  return {
    list: listRows(undefined).pipe(Effect.mapError(failure("list"))),
    get: (key) => getRow(key).pipe(Effect.mapError(failure("get"))),
    save: (receipt) => saveRow(receipt).pipe(Effect.mapError(failure("save"))),
    remove: (key) =>
      sql`DELETE FROM pull_request_receipts WHERE pull_request_key = ${key}`.pipe(
        Effect.asVoid,
        Effect.mapError(failure("remove")),
      ),
  } satisfies PullRequestReceiptRepositoryShape;
});

export const PullRequestReceiptRepositoryLive = Layer.effect(PullRequestReceiptRepository, make);
