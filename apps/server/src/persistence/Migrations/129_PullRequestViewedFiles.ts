import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/**
 * Per-file viewed state for pull requests on hosting providers that do not sync
 * viewed checkboxes remotely (GitLab, Bitbucket, Azure DevOps). Keyed by
 * provider, host-scoped repository key, pull request number, and file path,
 * storing the diff digest at the time the reviewer marked the file viewed so
 * later pushes automatically reopen modified files.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE IF NOT EXISTS pull_request_viewed_files (
      provider TEXT NOT NULL,
      scope_key TEXT NOT NULL,
      pull_request_number INTEGER NOT NULL,
      file_path TEXT NOT NULL,
      patch_digest TEXT NOT NULL,
      viewed_at TEXT NOT NULL,
      PRIMARY KEY (provider, scope_key, pull_request_number, file_path)
    )
  `;
});
