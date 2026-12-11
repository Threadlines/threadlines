import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/** Old threads have no peer requests, grants or quiet inbox. */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const columns = yield* sql<{ readonly name: string }>`
    SELECT name FROM pragma_table_info('projection_threads')
  `;
  if (!columns.some((column) => column.name === "peer_messages")) {
    yield* sql`ALTER TABLE projection_threads ADD COLUMN peer_messages TEXT`;
  }
});
