import type { ProjectId } from "@threadlines/contracts";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import type { ProjectionRepositoryError } from "../Errors.ts";

export const StandbyWorktreeState = Schema.Literals(["creating", "ready", "claiming", "retiring"]);
export type StandbyWorktreeState = typeof StandbyWorktreeState.Type;

export interface StandbyWorktreeRecord {
  readonly entryId: string;
  readonly repoRoot: string;
  readonly projectId: ProjectId | null;
  readonly worktreePath: string;
  readonly expectedEntryName: string;
  readonly baseBranch: string;
  readonly baseCommitSha: string;
  readonly lockReason: string;
  readonly ownerBootId: string;
  readonly dirIdentity: string | null;
  readonly indexSha256: string | null;
  readonly state: StandbyWorktreeState;
  readonly claimedByBranch: string | null;
  readonly folderExistedBeforeCreate: boolean;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface StandbyWorktreeRepositoryShape {
  /** Inserts a new ownership record before `git worktree add` runs. */
  readonly insert: (
    record: StandbyWorktreeRecord,
  ) => Effect.Effect<void, ProjectionRepositoryError>;

  /** Transitions a `creating` record to `ready` with captured directory/index fingerprints. */
  readonly markReady: (input: {
    readonly entryId: string;
    readonly dirIdentity: string | null;
    readonly indexSha256: string | null;
    readonly updatedAt: string;
  }) => Effect.Effect<void, ProjectionRepositoryError>;

  /** Persists `claiming` state and target branch before unlocking/switching. */
  readonly markClaiming: (input: {
    readonly entryId: string;
    readonly claimedByBranch: string;
    readonly updatedAt: string;
  }) => Effect.Effect<void, ProjectionRepositoryError>;

  /** Marks an entry as `retiring` before teardown. */
  readonly markRetiring: (input: {
    readonly entryId: string;
    readonly updatedAt: string;
  }) => Effect.Effect<void, ProjectionRepositoryError>;

  /** Deletes an entry once claimed, cleanly removed, or disowned. */
  readonly deleteById: (entryId: string) => Effect.Effect<void, ProjectionRepositoryError>;

  /** Lists all recorded standby entries for startup recovery. */
  readonly listAll: () => Effect.Effect<
    ReadonlyArray<StandbyWorktreeRecord>,
    ProjectionRepositoryError
  >;
}

export class StandbyWorktreeRepository extends Context.Service<
  StandbyWorktreeRepository,
  StandbyWorktreeRepositoryShape
>()("threadlines/persistence/Services/StandbyWorktrees/StandbyWorktreeRepository") {}
