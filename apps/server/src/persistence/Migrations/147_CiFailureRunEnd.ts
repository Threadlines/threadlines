import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/**
 * `ci_failure_streams.run_ended_at`: when the run that decided a stream ended,
 * on hosts that start a run again without counting the attempt. Null on GitHub,
 * the only host there was before.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const columns = yield* sql<{
    readonly name: string;
  }>`SELECT name FROM pragma_table_info('ci_failure_streams')`;
  if (!columns.some((entry) => entry.name === "run_ended_at")) {
    yield* sql`ALTER TABLE ci_failure_streams ADD COLUMN run_ended_at TEXT`;
  }
});
