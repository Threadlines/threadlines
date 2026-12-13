import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/**
 * Local to this computer. Unlike message events, unfinished fields must never
 * be replayed into another thread, a transfer, an export or a provider.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE thread_input_devices (
      session_id TEXT PRIMARY KEY REFERENCES auth_sessions(session_id) ON DELETE CASCADE,
      access_id TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE TABLE thread_input_drafts (
      thread_id TEXT NOT NULL,
      request_id TEXT NOT NULL,
      activity_id TEXT NOT NULL,
      revision INTEGER NOT NULL DEFAULT 0,
      fields_json TEXT,
      claim_id TEXT,
      interrupted INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (thread_id, request_id)
    )
  `;
});
