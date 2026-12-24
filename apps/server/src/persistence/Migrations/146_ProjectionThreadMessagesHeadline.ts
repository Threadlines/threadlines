import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/**
 * `projection_thread_messages.headline`: see OrchestrationMessage.headline.
 * Nullable with no default, so no row is rewritten: where the last part of an
 * older answer starts was never kept.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const columns = yield* sql<{
    readonly name: string;
  }>`SELECT name FROM pragma_table_info('projection_thread_messages')`;
  if (!columns.some((entry) => entry.name === "headline")) {
    yield* sql`ALTER TABLE projection_thread_messages ADD COLUMN headline TEXT`;
  }
});
