/** The clean-checkout observer and its SQLite read share the same checkout boundary. */
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import type { OrchestrationCommand } from "@threadlines/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import { SqlitePersistenceMemory } from "../../persistence/Layers/Sqlite.ts";
import { RepositoryIdentityResolverLive } from "../../project/Layers/RepositoryIdentityResolver.ts";
import {
  VcsStatusBroadcaster,
  type VcsLocalStatusObservation,
} from "../../vcs/VcsStatusBroadcaster.ts";
import { OrchestrationEngineService } from "../Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../Services/ProjectionSnapshotQuery.ts";
import { OrchestrationProjectionSnapshotQueryLive } from "./ProjectionSnapshotQuery.ts";
import { make } from "./ThreadDiffStatBaselineReactor.ts";

const projections = OrchestrationProjectionSnapshotQueryLive.pipe(
  Layer.provideMerge(RepositoryIdentityResolverLive),
  Layer.provideMerge(SqlitePersistenceMemory),
  Layer.provideMerge(NodeServices.layer),
);

const clean: VcsLocalStatusObservation = {
  cwd: "c:\\code\\main\\",
  local: {
    isRepo: true,
    hasPrimaryRemote: false,
    isDefaultRef: true,
    refName: "main",
    hasWorkingTreeChanges: false,
    workingTree: { files: [], insertions: 0, deletions: 0 },
  },
};

// The two worktree threads moved in opposite directions during their sessions.
const seed = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    INSERT INTO projection_projects (
      project_id, title, workspace_root, scripts_json, created_at, updated_at
    )
    VALUES ('p', 'Project', 'C:/Code/Main', '[]', '2025-01-01', '2025-01-01')
  `;
  yield* sql`
    WITH cases (id, worktree, cwd, baseline, archived, deleted) AS (VALUES
      ('archived', NULL, NULL, 0, '2025-01-02', NULL),
      ('current', NULL, NULL, 1, NULL, NULL),
      ('deleted', NULL, NULL, 0, NULL, '2025-01-02'),
      ('entered', 'C:/Other', 'C:/Code/Main', 0, NULL, NULL),
      ('left', 'C:/Code/Main', 'C:/Other', 0, NULL, NULL),
      ('worktree', 'C:/Other', NULL, 0, NULL, NULL)
    )
    INSERT INTO projection_threads (
      thread_id, project_id, title, model_selection_json, created_at, updated_at,
      worktree_path, effective_cwd, diff_stat_baseline_turn_count, archived_at, deleted_at
    )
    SELECT id, 'p', id, '{}', '2025-01-01', '2025-01-01', worktree, cwd, baseline, archived, deleted
    FROM cases
  `;
  yield* sql`
    INSERT INTO projection_turns (
      thread_id, turn_id, state, requested_at, completed_at,
      checkpoint_turn_count, checkpoint_files_json
    )
    SELECT thread_id, 'done', 'completed', '2025-01-01', '2025-01-02', 1, '[]'
    FROM projection_threads
    UNION ALL
    SELECT 'entered', 'active', 'running', '2025-01-03', NULL, 2, '[]'
  `;
});

it.effect("a clean checkout never reads checkpoints in another checkout", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const query = yield* ProjectionSnapshotQuery;
    yield* seed;
    // Fail inside SQLite if an unrelated checkpoint is evaluated, even if later filtered out.
    yield* sql`
      CREATE TEMP VIEW projection_turns AS
      SELECT thread_id, completed_at,
        CASE WHEN thread_id IN ('left', 'worktree') THEN json('unrelated checkpoint')
             ELSE checkpoint_turn_count END AS checkpoint_turn_count
      FROM main.projection_turns
    `;

    const rows = yield* query.listThreadDiffStatBaselines(clean.cwd);

    expect(rows.map((row) => row.threadId)).toEqual(["archived", "current", "entered"]);
  }).pipe(Effect.provide(projections)),
);

it.effect("a clean status advances only stale baselines through the last finished turn", () =>
  Effect.gen(function* () {
    yield* seed;
    const commands: OrchestrationCommand[] = [];
    const observed = yield* Deferred.make<void>();
    const reactor = yield* make.pipe(
      Effect.provide(
        Layer.mergeAll(
          Layer.mock(VcsStatusBroadcaster)({
            observeLocalStatus: () =>
              Stream.make(clean).pipe(Stream.ensuring(Deferred.succeed(observed, undefined))),
          }),
          Layer.mock(OrchestrationEngineService)({
            dispatch: (command: OrchestrationCommand) =>
              Effect.sync(() => ({ sequence: commands.push(command) })),
          }),
        ),
      ),
    );

    yield* reactor.start();
    // Drain only after the finite status stream has enqueued its observation.
    yield* Deferred.await(observed);
    yield* reactor.drain;

    expect(commands).toMatchObject([
      { type: "thread.diffstat.rebase", threadId: "archived", baselineTurnCount: 1 },
      { type: "thread.diffstat.rebase", threadId: "entered", baselineTurnCount: 1 },
    ]);
  }).pipe(Effect.provide(projections)),
);
