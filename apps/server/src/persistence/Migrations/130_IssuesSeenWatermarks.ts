import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/**
 * Server-persisted unread watermarks for local workspace repositories so
 * opening Issues on one device clears the unread dot on every other connected
 * device (desktop, phone, browser) and auth resets evict stale state cleanly.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE IF NOT EXISTS issues_seen_watermarks (
      provider TEXT NOT NULL,
      host TEXT NOT NULL,
      container TEXT NOT NULL,
      seen_at TEXT NOT NULL,
      seen_numbers_json TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (provider, host, container)
    )
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS issues_seen_meta (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      auth_epoch INTEGER NOT NULL DEFAULT 0,
      version INTEGER NOT NULL DEFAULT 0
    )
  `;
  yield* sql`
    INSERT OR IGNORE INTO issues_seen_meta (id, auth_epoch, version)
    VALUES (1, 0, 0)
  `;
});
