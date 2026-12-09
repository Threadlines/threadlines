import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/**
 * Marks turns the provider started on its own (a check-back, a goal,
 * background work finishing) with no message bound to them, so stopping one
 * never offers Retry on an earlier completed message.
 *
 * A new nullable column; no row is rewritten.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const columns = yield* sql<{ readonly name: string }>`
    PRAGMA table_info(projection_turns)
  `;
  if (!columns.some((column) => column.name === "provider_initiated")) {
    yield* sql`ALTER TABLE projection_turns ADD COLUMN provider_initiated INTEGER`;
  }
});
