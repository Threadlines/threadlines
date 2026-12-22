import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/**
 * - `worktree_port_blocks`: the ports each worktree has to itself, by the
 *   worktree's real path. A block stays the worktree's own until it is deleted.
 * - `projection_projects.worktree_variables_json`: the variables that hand
 *   those ports to the project's app. Events rebuild it, like the project's
 *   other fields.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE IF NOT EXISTS worktree_port_blocks (
      worktree_path TEXT PRIMARY KEY,
      first_port INTEGER NOT NULL UNIQUE,
      created_at TEXT NOT NULL
    )
  `;
  const projectColumns = yield* sql<{
    readonly name: string;
  }>`SELECT name FROM pragma_table_info('projection_projects')`;
  if (!projectColumns.some((entry) => entry.name === "worktree_variables_json")) {
    yield* sql`
      ALTER TABLE projection_projects
      ADD COLUMN worktree_variables_json TEXT NOT NULL DEFAULT '[]'
    `;
  }
});
