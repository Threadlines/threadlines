import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/**
 * A short list of the thread action proposals and answers, so startup can
 * find them without reading chat history.
 *
 * The command read model needs the latest turn's proposal and answer for each
 * active thread (`ProjectionSnapshotQuery.listThreadActionReviewRows`), and
 * the window waits for that model. With no index on `kind`, the query read
 * every activity row of every active thread's latest turn to find them. On an
 * install with 818 active threads that was about 200 MB for no rows at all:
 * 60 ms with the file in the page cache, and 3.6 to 5.3 s on the first launch
 * after a reboot.
 *
 * A trigger fills the list, so no code that stores an activity can forget it.
 * There is none for updates, because an activity never changes its thread, turn
 * or kind, and none for deletes, because a leftover entry matches no activity
 * and costs one lookup. Where a thread's activities are deleted, its entries go
 * with them.
 *
 * The backfill covers each thread's latest turn only. A new turn answers or
 * expires the proposal before it, so an older turn has none waiting, and going
 * back to one needs neither row.
 *
 * A partial index on `kind` would do the same, but building one reads the whole
 * activity table: 41 s on a 15 GB install that was not in the page cache.
 * The backfill runs the old query once more, over archived threads too, so the
 * start that applies this is no slower than the ones before it: 2.3 s on that
 * install, not cached. Proposals first shipped on December 13, 2026, and the turn
 * index (migration 099) holds `created_at`, so it skips older activities without
 * reading their rows.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE IF NOT EXISTS projection_thread_action_reviews (
      thread_id TEXT NOT NULL,
      turn_id TEXT NOT NULL,
      activity_id TEXT NOT NULL,
      PRIMARY KEY (thread_id, turn_id, activity_id)
    ) WITHOUT ROWID
  `;

  yield* sql`
    CREATE TRIGGER IF NOT EXISTS projection_thread_action_reviews_after_insert
    AFTER INSERT ON projection_thread_activities
    WHEN new.kind IN ('thread.action-requested', 'thread.action-answered')
      AND new.turn_id IS NOT NULL
    BEGIN
      INSERT INTO projection_thread_action_reviews (thread_id, turn_id, activity_id)
      VALUES (new.thread_id, new.turn_id, new.activity_id)
      ON CONFLICT DO NOTHING;
    END
  `;

  // Archived threads too: one can be restored later.
  yield* sql`
    INSERT INTO projection_thread_action_reviews (thread_id, turn_id, activity_id)
    SELECT a.thread_id, a.turn_id, a.activity_id
    FROM projection_threads AS t
    CROSS JOIN projection_thread_activities AS a
      INDEXED BY idx_projection_thread_activities_turn
    WHERE t.deleted_at IS NULL
      AND t.latest_turn_id IS NOT NULL
      AND a.thread_id = t.thread_id
      AND a.turn_id = t.latest_turn_id
      AND a.created_at >= '2026-12-10'
      AND a.kind IN ('thread.action-requested', 'thread.action-answered')
    ON CONFLICT DO NOTHING
  `;
});
