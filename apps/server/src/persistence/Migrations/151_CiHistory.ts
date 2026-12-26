import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/**
 * What the CI page's Insights are counted from (docs/design/ci-page.md).
 *
 * - `ci_history_days`: the UTC days of each repository whose runs were all
 *   read, as days since 1970, with when that was and how many had not ended.
 * - `ci_history_runs`: those days' runs, times in epoch milliseconds, each
 *   with the jobs of the attempt that was looked into, if any was.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE IF NOT EXISTS ci_history_days (
      repository_key TEXT NOT NULL,
      day INTEGER NOT NULL,
      read_at INTEGER NOT NULL,
      unfinished INTEGER NOT NULL,
      PRIMARY KEY (repository_key, day)
    ) WITHOUT ROWID
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS ci_history_runs (
      repository_key TEXT NOT NULL,
      run_id TEXT NOT NULL,
      day INTEGER NOT NULL,
      workflow_id TEXT NOT NULL,
      workflow_name TEXT NOT NULL,
      kind TEXT NOT NULL,
      event TEXT NOT NULL,
      title TEXT,
      status TEXT NOT NULL,
      attempt INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      started_at INTEGER NOT NULL,
      ended_at INTEGER NOT NULL,
      jobs_json TEXT,
      PRIMARY KEY (repository_key, run_id)
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_ci_history_runs_day ON ci_history_runs (repository_key, day)
  `;
  // Days are dropped for every repository at once.
  yield* sql`CREATE INDEX IF NOT EXISTS idx_ci_history_runs_age ON ci_history_runs (day)`;
});
