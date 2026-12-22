import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/**
 * The one comment with check results Threadlines keeps on a pull request, and
 * the thread that keeps it current. `status` is `posting` from before the
 * comment is sent until the host confirmed it: after a crash in between, the
 * next attempt looks for it on the pull request before it adds another.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE IF NOT EXISTS pull_request_receipts (
      pull_request_key TEXT PRIMARY KEY,
      pull_request_url TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      status TEXT NOT NULL,
      comment_id TEXT,
      comment_url TEXT,
      result_json TEXT NOT NULL,
      outdated INTEGER NOT NULL,
      body TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `;
});
