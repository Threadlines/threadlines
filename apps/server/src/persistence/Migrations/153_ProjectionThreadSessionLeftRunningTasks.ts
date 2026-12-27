import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/**
 * The commands a session's agent left running, as JSON (see
 * OrchestrationSession.leftRunningTasks), so the sidebar can name them. A
 * constant default from the table definition, so no row is rewritten.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const columns = yield* sql<{ readonly name: string }>`
    PRAGMA table_info(projection_thread_sessions)
  `;
  if (!columns.some((column) => column.name === "left_running_tasks")) {
    yield* sql`
      ALTER TABLE projection_thread_sessions
      ADD COLUMN left_running_tasks TEXT NOT NULL DEFAULT '[]'
    `;
  }
});
