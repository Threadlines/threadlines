import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/** One pending result per agent and PR. Keep the result until its turn commits. */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE IF NOT EXISTS pull_request_watches (
      thread_id TEXT NOT NULL,
      participant TEXT NOT NULL,
      number INTEGER NOT NULL,
      watch_id TEXT NOT NULL UNIQUE,
      record_json TEXT NOT NULL,
      PRIMARY KEY (thread_id, participant, number)
    )
  `;
  const columns = yield* sql<{ name: string }>`
    SELECT name FROM pragma_table_info('projection_thread_messages')
  `;
  if (!columns.some((column) => column.name === "pull_request_watch")) {
    yield* sql`ALTER TABLE projection_thread_messages ADD COLUMN pull_request_watch INTEGER`;
  }
});
