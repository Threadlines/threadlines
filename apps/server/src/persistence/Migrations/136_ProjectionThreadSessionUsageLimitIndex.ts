import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/** Only index pending switches. Damaged usage records must not prevent an upgrade. */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_projection_thread_sessions_usage_limit
    ON projection_thread_sessions(thread_id)
    WHERE last_error_at IS NOT NULL
      AND continue_at_reset IS NULL
      AND last_error_usage_limit IS NOT NULL
      AND CASE WHEN json_valid(last_error_usage_limit)
        THEN json_type(last_error_usage_limit, '$.pendingSwitch')
      END = 'text'
  `;
});
