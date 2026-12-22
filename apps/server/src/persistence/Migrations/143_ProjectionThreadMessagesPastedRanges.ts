import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/**
 * `projection_thread_messages.pasted_ranges`: see
 * OrchestrationMessage.pastedRanges, the ranges as JSON. Nullable with no
 * default, so no row is rewritten: nothing is known about older messages.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const columns = yield* sql<{
    readonly name: string;
  }>`SELECT name FROM pragma_table_info('projection_thread_messages')`;
  if (!columns.some((entry) => entry.name === "pasted_ranges")) {
    yield* sql`ALTER TABLE projection_thread_messages ADD COLUMN pasted_ranges TEXT`;
  }
});
