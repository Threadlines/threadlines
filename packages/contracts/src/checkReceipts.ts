import * as Schema from "effect/Schema";

import {
  NonNegativeInt,
  PositiveInt,
  ThreadId,
  TrimmedNonEmptyString,
  VerificationRunId,
} from "./baseSchemas.ts";

/**
 * What is true right now about a thread's last finished checks: whether the
 * code is still the code they ran on, and whether it is what its pull request
 * holds. Worked out by the server from the files and the host, never stored
 * with the run, because either can change at any time.
 */

/** Files, by their path from the repository's root. Only the first ones are named. */
export const CHECK_RECEIPT_FILES_MAX = 20;
export const CheckReceiptFiles = Schema.Struct({
  paths: Schema.Array(Schema.String),
  count: NonNegativeInt,
});
export type CheckReceiptFiles = typeof CheckReceiptFiles.Type;

/** The one comment on a pull request that shows a thread's check results. */
export const CheckReceiptComment = Schema.Struct({
  url: Schema.NullOr(Schema.String),
  /** The run whose results it shows. */
  runId: VerificationRunId,
  /** The pull request moved on since, and the comment says so. */
  outdated: Schema.Boolean,
});
export type CheckReceiptComment = typeof CheckReceiptComment.Type;

export const CheckReceiptPullRequest = Schema.Struct({
  number: PositiveInt,
  url: TrimmedNonEmptyString,
  /** Whether the checked files are exactly those of its newest commit. */
  match: Schema.Literals(["exact", "differs", "unknown"]),
  /** The files that differ. Null unless `match` is `differs`. */
  differing: Schema.NullOr(CheckReceiptFiles),
  /** Null until the user adds the results, and again once the comment is gone. */
  comment: Schema.NullOr(CheckReceiptComment),
  /** The comment is being added or changed right now. */
  writing: Schema.Boolean,
  /** Why the comment could not be kept up to date. */
  problem: Schema.NullOr(Schema.String),
});
export type CheckReceiptPullRequest = typeof CheckReceiptPullRequest.Type;

export const CheckReceipt = Schema.Struct({
  threadId: ThreadId,
  /** The thread's last finished run, which the rest is about. Null: none yet. */
  runId: Schema.NullOr(VerificationRunId),
  /** Whether the files are still the ones that were checked. */
  code: Schema.Literals(["same", "changed", "unknown"]),
  /** The files that changed since. Null unless `code` is `changed`, or where Git can't say. */
  changed: Schema.NullOr(CheckReceiptFiles),
  /** The commit whose files were checked. Null when some of them weren't committed. */
  commit: Schema.NullOr(Schema.String),
  /** Null while the thread has no open pull request this computer knows of. */
  pullRequest: Schema.NullOr(CheckReceiptPullRequest),
});
export type CheckReceipt = typeof CheckReceipt.Type;

export const CheckReceiptInput = Schema.Struct({ threadId: ThreadId });
export type CheckReceiptInput = typeof CheckReceiptInput.Type;

export const CheckReceiptAddInput = Schema.Struct({
  threadId: ThreadId,
  /** The run on the card the user pressed the button on. */
  runId: VerificationRunId,
  /** The pull request that card named. */
  pullRequestUrl: TrimmedNonEmptyString,
});
export type CheckReceiptAddInput = typeof CheckReceiptAddInput.Type;

export class CheckReceiptError extends Schema.TaggedError<CheckReceiptError>()(
  "CheckReceiptError",
  { message: Schema.String },
) {}
