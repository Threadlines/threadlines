import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/**
 * `projection_thread_messages.removed_pictures`: how many of a message's
 * pictures the user took out of the chat after sending it
 * (`OrchestrationMessage.removedPictures`). Nullable; no row is rewritten.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const columns = yield* sql<{ readonly name: string }>`
    SELECT name FROM pragma_table_info('projection_thread_messages')
  `;
  if (!columns.some((column) => column.name === "removed_pictures")) {
    yield* sql`ALTER TABLE projection_thread_messages ADD COLUMN removed_pictures INTEGER`;
  }
});
