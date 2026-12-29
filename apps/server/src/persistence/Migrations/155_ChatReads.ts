import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/**
 * Agents reading the user's other chats (docs/design/reading-chats.md).
 *
 * - `relay_devices.link_read_access`: whether a linked computer's agents may
 *   read chats here. Null: the default for that link.
 * - `chat_read_requests`: what an agent asked to read, until the user answers,
 *   and the answer for a while after. `device_id` null: an agent here.
 * - `chat_read_grants`: the exact chats the user allowed one chat's agent.
 * - `chat_read_asks`: requests an agent here is waiting on, on any computer,
 *   so it is told once the user allows one. `told_key` and `allowed` are set
 *   just before it is, so a restart sends the same message or none.
 * - `chat_message_changes`: when each finished message or plan was written or
 *   its text last changed, in order, so an agent can ask what is new since it
 *   last looked. Kept by triggers, like the search index. Messages from before
 *   this table have no row and count as older than all that do.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const columns = yield* sql<{ readonly name: string }>`PRAGMA table_info(relay_devices)`;
  if (!columns.some((column) => column.name === "link_read_access")) {
    yield* sql`ALTER TABLE relay_devices ADD COLUMN link_read_access TEXT`;
  }

  yield* sql`
    CREATE TABLE IF NOT EXISTS chat_read_requests (
      request_id TEXT PRIMARY KEY,
      device_id TEXT,
      asker_thread_id TEXT NOT NULL,
      provider_key TEXT NOT NULL,
      asker_json TEXT NOT NULL,
      purposes_json TEXT NOT NULL,
      thread_ids_json TEXT NOT NULL,
      state TEXT NOT NULL,
      allowed_count INTEGER NOT NULL DEFAULT 0,
      declined_ids_json TEXT NOT NULL DEFAULT '[]',
      carried_to TEXT,
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      answered_at TEXT
    )
  `;
  yield* sql`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_chat_read_requests_open
    ON chat_read_requests(asker_thread_id, provider_key, COALESCE(device_id, ''))
    WHERE state = 'open'
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS chat_read_grants (
      grant_id TEXT PRIMARY KEY,
      device_id TEXT,
      asker_thread_id TEXT NOT NULL,
      provider_key TEXT NOT NULL,
      asker_json TEXT NOT NULL,
      thread_ids_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_chat_read_grants_asker
    ON chat_read_grants(asker_thread_id, provider_key)
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS chat_read_asks (
      environment_id TEXT NOT NULL,
      request_id TEXT NOT NULL,
      participant_id TEXT NOT NULL DEFAULT '',
      thread_id TEXT NOT NULL,
      computer TEXT,
      carries INTEGER NOT NULL DEFAULT 0,
      told_key TEXT,
      allowed INTEGER,
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      PRIMARY KEY (environment_id, request_id, participant_id)
    )
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS chat_message_changes (
      change INTEGER PRIMARY KEY AUTOINCREMENT,
      item_id TEXT NOT NULL UNIQUE,
      changed_at TEXT NOT NULL
    )
  `;

  // A revert writes the messages it keeps again: same id and text, so they
  // keep the change they had.
  yield* sql`
    CREATE TRIGGER IF NOT EXISTS chat_message_changes_after_insert
    AFTER INSERT ON projection_thread_messages
    WHEN new.is_streaming = 0
      AND NOT EXISTS (SELECT 1 FROM chat_message_changes WHERE item_id = new.message_id)
    BEGIN
      INSERT INTO chat_message_changes (item_id, changed_at)
      VALUES (new.message_id, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));
    END
  `;
  yield* sql`
    CREATE TRIGGER IF NOT EXISTS chat_message_changes_after_update
    AFTER UPDATE OF text, is_streaming ON projection_thread_messages
    WHEN new.is_streaming = 0 AND (old.is_streaming != 0 OR old.text IS NOT new.text)
    BEGIN
      DELETE FROM chat_message_changes WHERE item_id = new.message_id;
      INSERT INTO chat_message_changes (item_id, changed_at)
      VALUES (new.message_id, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));
    END
  `;
  yield* sql`
    CREATE TRIGGER IF NOT EXISTS chat_message_changes_after_plan_insert
    AFTER INSERT ON projection_thread_proposed_plans
    WHEN NOT EXISTS (
      SELECT 1 FROM chat_message_changes WHERE item_id = 'plan:' || new.plan_id
    )
    BEGIN
      INSERT INTO chat_message_changes (item_id, changed_at)
      VALUES ('plan:' || new.plan_id, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));
    END
  `;
  yield* sql`
    CREATE TRIGGER IF NOT EXISTS chat_message_changes_after_plan_update
    AFTER UPDATE OF plan_markdown ON projection_thread_proposed_plans
    WHEN old.plan_markdown IS NOT new.plan_markdown
    BEGIN
      DELETE FROM chat_message_changes WHERE item_id = 'plan:' || new.plan_id;
      INSERT INTO chat_message_changes (item_id, changed_at)
      VALUES ('plan:' || new.plan_id, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));
    END
  `;
});
