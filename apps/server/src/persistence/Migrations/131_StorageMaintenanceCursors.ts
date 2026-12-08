import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/**
 * Tracks how far `StorageMaintenance` has pruned superseded rows in
 * `projection_thread_activities` per thread so periodic passes only scan
 * newly settled turns and side turns.
 *
 * New table only; no existing rows are read or rewritten.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE IF NOT EXISTS storage_maintenance_thread_cursors (
      thread_id TEXT PRIMARY KEY,
      pruned_through_event_sequence INTEGER NOT NULL,
      updated_at TEXT NOT NULL
    )
  `;
});
