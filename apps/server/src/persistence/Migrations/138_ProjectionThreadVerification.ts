import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/**
 * Persisted thread verification check state (`verification_json`), plus two
 * lightweight columns (`verification_status`, `verification_paused`) so sidebar
 * shell queries do not parse verification logs.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const columns = yield* sql<{ readonly name: string }>`
    SELECT name FROM pragma_table_info('projection_threads')
  `;
  const has = (name: string) => columns.some((column) => column.name === name);
  if (!has("verification_json")) {
    yield* sql`ALTER TABLE projection_threads ADD COLUMN verification_json TEXT`;
  }
  if (!has("verification_status")) {
    yield* sql`ALTER TABLE projection_threads ADD COLUMN verification_status TEXT`;
  }
  if (!has("verification_paused")) {
    yield* sql`ALTER TABLE projection_threads ADD COLUMN verification_paused INTEGER NOT NULL DEFAULT 0`;
  }
});
