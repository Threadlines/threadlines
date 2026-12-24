import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/**
 * `restart_continues`: the turns a server restart cut off that startup has
 * not continued or noted as stopped yet. A row is written before its session
 * is marked interrupted and removed once the turn was dealt with, so a server
 * that stops again in between still picks it up next time. One turn per
 * thread; `record_json` is a `RestartContinueRecord`.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE IF NOT EXISTS restart_continues (
      thread_id TEXT PRIMARY KEY,
      record_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    )
  `;
});
