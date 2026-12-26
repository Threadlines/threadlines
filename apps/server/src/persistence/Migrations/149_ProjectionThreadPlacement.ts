import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/**
 * Threads the user put under another one in the sidebar:
 * - `projection_threads.placed_under_thread_id`: the thread this one was put
 *   under (`OrchestrationThread.placedUnderThreadId`).
 * - `child_order` (JSON array of thread ids): on a parent, the user's order
 *   for the threads under it (`OrchestrationThread.childOrder`).
 *
 * Nullable columns with no defaults; no row is rewritten.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const columns = yield* sql<{ readonly name: string }>`
    SELECT name FROM pragma_table_info('projection_threads')
  `;
  if (!columns.some((column) => column.name === "placed_under_thread_id")) {
    yield* sql`ALTER TABLE projection_threads ADD COLUMN placed_under_thread_id TEXT`;
  }
  if (!columns.some((column) => column.name === "child_order")) {
    yield* sql`ALTER TABLE projection_threads ADD COLUMN child_order TEXT`;
  }
});
