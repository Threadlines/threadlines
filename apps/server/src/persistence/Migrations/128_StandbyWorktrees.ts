import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/**
 * Ownership ledger for standby worktrees pre-created while typing in a new
 * worktree draft. Rows are written before `git worktree add` runs so startup
 * recovery and cleanup only ever touch folders this server instance created.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE IF NOT EXISTS standby_worktrees (
      entry_id TEXT PRIMARY KEY,
      repo_root TEXT NOT NULL,
      project_id TEXT,
      worktree_path TEXT NOT NULL,
      expected_entry_name TEXT NOT NULL,
      base_branch TEXT NOT NULL,
      base_commit_sha TEXT NOT NULL,
      lock_reason TEXT NOT NULL,
      owner_boot_id TEXT NOT NULL,
      dir_identity TEXT,
      index_sha256 TEXT,
      state TEXT NOT NULL,
      claimed_by_branch TEXT,
      folder_existed_before_create INTEGER NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_standby_worktrees_repo_branch
    ON standby_worktrees (repo_root, base_branch)
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_standby_worktrees_path
    ON standby_worktrees (worktree_path)
  `;
});
