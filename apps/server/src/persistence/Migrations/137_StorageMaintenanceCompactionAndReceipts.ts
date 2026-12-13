import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/**
 * Supports two storage maintenance improvements without touching large tables:
 *
 * - `storage_maintenance_thread_cursors.compacted_through_event_sequence`:
 *   tracks how far oversized `tool.*` payloads in `projection_thread_activities`
 *   have been compacted for each thread, independent of the superseded-row
 *   pruning cursor and `updated_at` historical revisit timestamp.
 * - `deleted_child_report_receipts`: lightweight durable receipt of
 *   `child-report:<requestId>` message IDs that were delivered to a parent
 *   thread before that parent was deleted and its `projection_thread_messages`
 *   rows were pruned, so `RemoteChildReactor.answerWritten` still acknowledges
 *   `delivered: true` on replay after restart.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const columns = yield* sql<{ readonly name: string }>`
    SELECT name FROM pragma_table_info('storage_maintenance_thread_cursors')
  `;
  if (!columns.some((column) => column.name === "compacted_through_event_sequence")) {
    yield* sql`
      ALTER TABLE storage_maintenance_thread_cursors
      ADD COLUMN compacted_through_event_sequence INTEGER
    `;
  }

  yield* sql`
    CREATE TABLE IF NOT EXISTS deleted_child_report_receipts (
      message_id TEXT PRIMARY KEY
    )
  `;
});
