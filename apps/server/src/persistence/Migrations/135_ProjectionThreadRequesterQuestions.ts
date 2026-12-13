import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/**
 * Thread detail also keeps questions for the requesting agent. Adding them
 * to the prompt list would prevent SQLite from using migration 070's partial
 * index, which the sidebar still needs. Thread detail only needs row IDs
 * here, so the thread ID alone is enough as the index key.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_projection_thread_activities_requester_questions
    ON projection_thread_activities(thread_id)
    WHERE kind = 'agent.requester-question'
  `;

  yield* sql`ANALYZE idx_projection_thread_activities_requester_questions`;
});
