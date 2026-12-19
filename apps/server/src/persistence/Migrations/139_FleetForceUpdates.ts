import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const columns = yield* sql<{
    readonly name: string;
  }>`SELECT name FROM pragma_table_info('auth_sessions')`;
  if (!columns.some((column) => column.name === "allow_force_app_updates")) {
    yield* sql`ALTER TABLE auth_sessions ADD COLUMN allow_force_app_updates INTEGER NOT NULL DEFAULT 0`;
  }
});
