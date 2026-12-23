import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/**
 * Failed CI runs worth an alert (docs/design/ci-page.md).
 *
 * - `ci_failure_streams`: one row per workflow, branch and title followed: the
 *   newest run that decided it and, while it is broken, the failure as JSON,
 *   with the phone alert it still owes.
 * - `ci_failure_repositories`: per repository, whether the account
 *   administers it, where the last complete look ended with the runs it left
 *   unfinished, and the user's own switch.
 * - `push_registrations.opens_ci`: whether the phone's app has a CI page. No
 *   for every phone that registered before it did.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE IF NOT EXISTS ci_failure_streams (
      stream_key TEXT PRIMARY KEY,
      repository_key TEXT NOT NULL,
      run_id TEXT NOT NULL,
      run_attempt INTEGER NOT NULL,
      run_created_at TEXT NOT NULL,
      failure_json TEXT
    )
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS ci_failure_repositories (
      repository_key TEXT PRIMARY KEY,
      administers INTEGER,
      read_from TEXT,
      failed_from TEXT,
      unfinished_json TEXT,
      enabled INTEGER,
      changed_at TEXT
    )
  `;
  const columns = yield* sql<{
    readonly name: string;
  }>`SELECT name FROM pragma_table_info('push_registrations')`;
  if (!columns.some((entry) => entry.name === "opens_ci")) {
    yield* sql`ALTER TABLE push_registrations ADD COLUMN opens_ci INTEGER NOT NULL DEFAULT 0`;
  }
});
