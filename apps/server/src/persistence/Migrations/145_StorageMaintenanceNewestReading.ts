import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/**
 * `storage_maintenance_thread_cursors.newest_rate_limit_activity_id`: the one
 * rate-limit reading a thread kept when `StorageMaintenance` last pruned it.
 * The next pass deletes it once a newer one arrives, instead of looking for
 * it through the whole thread.
 *
 * NULL for existing rows, so a thread can keep one extra old reading until
 * its idle revisit. An index on the readings would avoid that, but building
 * it reads every row of `projection_thread_activities` at startup.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const columns = yield* sql<{ readonly name: string }>`
    SELECT name FROM pragma_table_info('storage_maintenance_thread_cursors')
  `;
  if (!columns.some((column) => column.name === "newest_rate_limit_activity_id")) {
    yield* sql`
      ALTER TABLE storage_maintenance_thread_cursors
      ADD COLUMN newest_rate_limit_activity_id TEXT
    `;
  }
});
