import { ProjectId } from "@threadlines/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlSchema from "effect/sql/SqlSchema";

import { toPersistenceSqlError } from "../Errors.ts";
import {
  StandbyWorktreeRepository,
  StandbyWorktreeState,
  type StandbyWorktreeRecord,
  type StandbyWorktreeRepositoryShape,
} from "../Services/StandbyWorktrees.ts";

const StandbyWorktreeRow = Schema.Struct({
  entryId: Schema.String,
  repoRoot: Schema.String,
  projectId: Schema.NullOr(Schema.String),
  worktreePath: Schema.String,
  expectedEntryName: Schema.String,
  baseBranch: Schema.String,
  baseCommitSha: Schema.String,
  lockReason: Schema.String,
  ownerBootId: Schema.String,
  dirIdentity: Schema.NullOr(Schema.String),
  indexSha256: Schema.NullOr(Schema.String),
  state: Schema.String,
  claimedByBranch: Schema.NullOr(Schema.String),
  folderExistedBeforeCreate: Schema.Number,
  createdAt: Schema.String,
  updatedAt: Schema.String,
});

const decodeProjectId = Schema.decodeUnknownOption(ProjectId);
const decodeState = Schema.decodeUnknownOption(StandbyWorktreeState);

function decodeRow(row: typeof StandbyWorktreeRow.Type): Option.Option<StandbyWorktreeRecord> {
  const state = decodeState(row.state);
  if (Option.isNone(state)) {
    return Option.none();
  }
  return Option.some({
    entryId: row.entryId,
    repoRoot: row.repoRoot,
    projectId: row.projectId === null ? null : Option.getOrNull(decodeProjectId(row.projectId)),
    worktreePath: row.worktreePath,
    expectedEntryName: row.expectedEntryName,
    baseBranch: row.baseBranch,
    baseCommitSha: row.baseCommitSha,
    lockReason: row.lockReason,
    ownerBootId: row.ownerBootId,
    dirIdentity: row.dirIdentity,
    indexSha256: row.indexSha256,
    state: state.value,
    claimedByBranch: row.claimedByBranch,
    folderExistedBeforeCreate: row.folderExistedBeforeCreate !== 0,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  });
}

const makeStandbyWorktreeRepository = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const listAllRows = SqlSchema.findAll({
    Request: Schema.Void,
    Result: StandbyWorktreeRow,
    execute: () => sql`
      SELECT
        entry_id AS "entryId",
        repo_root AS "repoRoot",
        project_id AS "projectId",
        worktree_path AS "worktreePath",
        expected_entry_name AS "expectedEntryName",
        base_branch AS "baseBranch",
        base_commit_sha AS "baseCommitSha",
        lock_reason AS "lockReason",
        owner_boot_id AS "ownerBootId",
        dir_identity AS "dirIdentity",
        index_sha256 AS "indexSha256",
        state AS "state",
        claimed_by_branch AS "claimedByBranch",
        folder_existed_before_create AS "folderExistedBeforeCreate",
        created_at AS "createdAt",
        updated_at AS "updatedAt"
      FROM standby_worktrees
      ORDER BY created_at ASC
    `,
  });

  const insert: StandbyWorktreeRepositoryShape["insert"] = (record) =>
    sql`
      INSERT INTO standby_worktrees (
        entry_id, repo_root, project_id, worktree_path, expected_entry_name,
        base_branch, base_commit_sha, lock_reason, owner_boot_id,
        dir_identity, index_sha256, state, claimed_by_branch,
        folder_existed_before_create, created_at, updated_at
      )
      VALUES (
        ${record.entryId}, ${record.repoRoot}, ${record.projectId},
        ${record.worktreePath}, ${record.expectedEntryName},
        ${record.baseBranch}, ${record.baseCommitSha}, ${record.lockReason},
        ${record.ownerBootId}, ${record.dirIdentity}, ${record.indexSha256},
        ${record.state}, ${record.claimedByBranch},
        ${record.folderExistedBeforeCreate ? 1 : 0},
        ${record.createdAt}, ${record.updatedAt}
      )
    `.pipe(
      Effect.asVoid,
      Effect.mapError(toPersistenceSqlError("StandbyWorktreeRepository.insert:query")),
    );

  const markReady: StandbyWorktreeRepositoryShape["markReady"] = (input) =>
    sql`
      UPDATE standby_worktrees
      SET state = 'ready',
          dir_identity = ${input.dirIdentity},
          index_sha256 = ${input.indexSha256},
          updated_at = ${input.updatedAt}
      WHERE entry_id = ${input.entryId}
    `.pipe(
      Effect.asVoid,
      Effect.mapError(toPersistenceSqlError("StandbyWorktreeRepository.markReady:query")),
    );

  const markClaiming: StandbyWorktreeRepositoryShape["markClaiming"] = (input) =>
    sql`
      UPDATE standby_worktrees
      SET state = 'claiming',
          claimed_by_branch = ${input.claimedByBranch},
          updated_at = ${input.updatedAt}
      WHERE entry_id = ${input.entryId}
    `.pipe(
      Effect.asVoid,
      Effect.mapError(toPersistenceSqlError("StandbyWorktreeRepository.markClaiming:query")),
    );

  const markRetiring: StandbyWorktreeRepositoryShape["markRetiring"] = (input) =>
    sql`
      UPDATE standby_worktrees
      SET state = 'retiring',
          updated_at = ${input.updatedAt}
      WHERE entry_id = ${input.entryId}
    `.pipe(
      Effect.asVoid,
      Effect.mapError(toPersistenceSqlError("StandbyWorktreeRepository.markRetiring:query")),
    );

  const deleteById: StandbyWorktreeRepositoryShape["deleteById"] = (entryId) =>
    sql`DELETE FROM standby_worktrees WHERE entry_id = ${entryId}`.pipe(
      Effect.asVoid,
      Effect.mapError(toPersistenceSqlError("StandbyWorktreeRepository.deleteById:query")),
    );

  const listAll: StandbyWorktreeRepositoryShape["listAll"] = () =>
    listAllRows(undefined).pipe(
      Effect.map((rows) =>
        rows.flatMap((row) =>
          Option.match(decodeRow(row), {
            onNone: () => [],
            onSome: (record) => [record],
          }),
        ),
      ),
      Effect.mapError(toPersistenceSqlError("StandbyWorktreeRepository.listAll:query")),
    );

  return {
    insert,
    markReady,
    markClaiming,
    markRetiring,
    deleteById,
    listAll,
  } satisfies StandbyWorktreeRepositoryShape;
});

export const StandbyWorktreeRepositoryLive = Layer.effect(
  StandbyWorktreeRepository,
  makeStandbyWorktreeRepository,
);
