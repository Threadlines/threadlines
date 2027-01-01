/**
 * CheckpointStore - Repository interface for filesystem-backed workspace checkpoints.
 *
 * Owns hidden Git-ref checkpoint capture/restore and diff computation for a
 * workspace thread timeline. It does not store user-facing checkpoint metadata
 * and does not coordinate provider conversation rollback.
 *
 * Uses Effect `Context.Service` for dependency injection and exposes typed
 * domain errors for checkpoint storage operations.
 *
 * @module CheckpointStore
 */
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";

import type { CheckpointStoreError } from "../Errors.ts";
import type {
  VcsCheckpointAsOf,
  VcsCheckpointCheckout,
  VcsReadRevisionFileInput,
  VcsRevisionFile,
  VcsStagedCheckpoint,
  VcsUnstagedPaths,
  VcsUnstageRevertedPathsInput,
} from "../../vcs/VcsDriver.ts";
import { CheckpointRef } from "@threadlines/contracts";

export interface CaptureCheckpointInput {
  readonly cwd: string;
  readonly checkpointRef: CheckpointRef;
  /**
   * Other refs for the same snapshot, written with `checkpointRef`: a single
   * capture when two points in the timeline are the same moment.
   */
  readonly alsoCheckpointRefs?: ReadonlyArray<CheckpointRef>;
  /** Refs that must only be created if absent so an existing baseline is never overwritten. */
  readonly createOnlyRefs?: ReadonlyArray<CheckpointRef>;
}

export interface RestoreCheckpointInput {
  readonly cwd: string;
  readonly checkpointRef: CheckpointRef;
  readonly fallbackToHead?: boolean;
}

export interface DiffCheckpointsInput {
  readonly cwd: string;
  readonly fromCheckpointRef: CheckpointRef;
  readonly toCheckpointRef: CheckpointRef;
  readonly fallbackFromToHead?: boolean;
  readonly ignoreWhitespace: boolean;
  /** Repository-root-relative paths to include. Undefined includes every path. */
  readonly filePaths?: ReadonlyArray<string>;
}

export interface CheckpointRangeInput {
  readonly cwd: string;
  readonly fromCheckpointRef: CheckpointRef;
  readonly toCheckpointRef: CheckpointRef;
}

export interface CheckpointRefInput {
  readonly cwd: string;
  readonly checkpointRef: CheckpointRef;
}

export interface CheckpointCheckoutsInput {
  readonly cwd: string;
  readonly checkpointRefs: ReadonlyArray<CheckpointRef>;
}

/** Line counts for one repository-root-relative path. */
export interface CheckpointFileStat {
  readonly path: string;
  /** The path's name before a rename, when git detected one. */
  readonly previousPath?: string;
  readonly additions: number;
  readonly deletions: number;
}

export interface DeleteCheckpointRefsInput {
  readonly cwd: string;
  readonly checkpointRefs: ReadonlyArray<CheckpointRef>;
}

export interface ResolveCheckpointCommitInput {
  readonly cwd: string;
  readonly checkpointRef: CheckpointRef;
  readonly fallbackToHead?: boolean;
}

export interface DiffCheckpointEntriesInput {
  readonly cwd: string;
  /** Resolved commit oid for the "from" side (e.g. the revert target snapshot). */
  readonly fromCommit: string;
  /** Resolved commit oid for the "to" side (e.g. the thread's latest snapshot). */
  readonly toCommit: string;
}

export interface CheckpointEntry {
  /** Repository-root-relative path. */
  readonly path: string;
  /** Blob oid on the "from" side, or null when the path does not exist there. */
  readonly fromOid: string | null;
  /** Blob oid on the "to" side, or null when the path does not exist there. */
  readonly toOid: string | null;
  /** True when either side is not a regular file blob (symlink, submodule, ...). */
  readonly hasUnsupportedMode: boolean;
  /** Git's file modes, which say whether a file is executable. */
  readonly fromMode?: string;
  readonly toMode?: string;
}

export interface CheckpointRename {
  readonly path: string;
  readonly previousPath: string;
}

export interface HashWorktreePathsInput {
  readonly cwd: string;
  /** Repository-root-relative paths. */
  readonly paths: ReadonlyArray<string>;
}

export type WorktreePathKind = "file" | "missing" | "other";

export interface WorktreePathState {
  readonly path: string;
  readonly kind: WorktreePathKind;
  /** Blob oid of the current worktree content; null unless kind is "file". */
  readonly oid: string | null;
  /** Which file is there, when kind is "file": the same for two names of one file. */
  readonly fileId?: string;
}

export interface RestoreCheckpointPathsInput {
  readonly cwd: string;
  /** Resolved commit oid of the snapshot to restore path contents from. */
  readonly checkpointCommit: string;
  /** Repository-root-relative paths that exist in the snapshot. */
  readonly restorePaths: ReadonlyArray<string>;
  /** Repository-root-relative paths absent from the snapshot (deleted on restore). */
  readonly deletePaths: ReadonlyArray<string>;
}

/** One snapshot transition to undo: the file's change from fromCommit to toCommit. */
export interface CheckpointFileEditStep {
  /** Resolved commit oid of the later snapshot (e.g. a turn's post-state). */
  readonly fromCommit: string;
  /** Resolved commit oid of the earlier snapshot (e.g. that turn's pre-state). */
  readonly toCommit: string;
}

export interface RestoreCheckpointFileEditsInput {
  readonly cwd: string;
  /** Repository-root-relative path to patch. */
  readonly path: string;
  /**
   * Transitions to undo in order (newest first for turn-by-turn rollback).
   * All steps are composed in memory and written atomically, or not at all.
   */
  readonly steps: ReadonlyArray<CheckpointFileEditStep>;
  /** When true, verify the merge without writing anything to the worktree. */
  readonly dryRun?: boolean;
  /**
   * With `dryRun`: a commit to take the file from, for one that is only put back
   * from there afterwards.
   */
  readonly startFrom?: string;
}

/**
 * CheckpointStoreShape - Service API for checkpoint capture/restore and diff access.
 */
export interface CheckpointStoreShape {
  /**
   * Check whether cwd is inside a Git worktree.
   */
  readonly isGitRepository: (cwd: string) => Effect.Effect<boolean, CheckpointStoreError>;

  /**
   * Capture a checkpoint commit and store it at the provided checkpoint ref.
   *
   * Uses an isolated temporary Git index and writes a hidden ref.
   */
  readonly captureCheckpoint: (
    input: CaptureCheckpointInput,
  ) => Effect.Effect<void, CheckpointStoreError>;

  /**
   * Stage a checkpoint commit in the repository without publishing its ref yet.
   * Optional so test stubs and non-Git drivers keep working unchanged.
   * With `asOf`, only what changed in the checkout during that turn is added.
   */
  readonly stageCheckpoint?: (input: {
    readonly cwd: string;
    readonly checkpointRef: CheckpointRef;
    readonly asOf?: VcsCheckpointAsOf;
  }) => Effect.Effect<VcsStagedCheckpoint, CheckpointStoreError>;

  /**
   * Resolve the current HEAD commit oid without writing any refs, or null for an unborn repo.
   */
  readonly resolveHeadCommit?: (cwd: string) => Effect.Effect<string | null, CheckpointStoreError>;

  /**
   * Publish a previously staged checkpoint commit oid to its checkpoint ref(s).
   */
  readonly publishCheckpointRefs?: (input: {
    readonly cwd: string;
    readonly commitOid: string;
    readonly checkpointRef: CheckpointRef;
    readonly alsoCheckpointRefs?: ReadonlyArray<CheckpointRef>;
    /** Refs that must be created only if absent so an existing baseline is never overwritten. */
    readonly createOnlyRefs?: ReadonlyArray<CheckpointRef>;
  }) => Effect.Effect<void, CheckpointStoreError>;

  /**
   * Best-effort pre-warming of the checkout's scratch-index cache without writing refs.
   */
  readonly warmScratchIndex?: (input: {
    readonly cwd: string;
  }) => Effect.Effect<void, CheckpointStoreError>;

  /**
   * Check whether a checkpoint ref exists.
   */
  readonly hasCheckpointRef: (
    input: Omit<RestoreCheckpointInput, "fallbackToHead">,
  ) => Effect.Effect<boolean, CheckpointStoreError>;

  /**
   * Check multiple checkpoint refs in one VCS call when the driver supports it.
   */
  readonly hasCheckpointRefs?: (input: {
    readonly cwd: string;
    readonly checkpointRefs: ReadonlyArray<CheckpointRef>;
  }) => Effect.Effect<ReadonlyMap<CheckpointRef, boolean>, CheckpointStoreError>;

  /**
   * Restore workspace/staging state to a checkpoint.
   *
   * Optionally falls back to current `HEAD` when the checkpoint ref is missing.
   */
  readonly restoreCheckpoint: (
    input: RestoreCheckpointInput,
  ) => Effect.Effect<boolean, CheckpointStoreError>;

  /**
   * Resolve a checkpoint ref to its commit oid.
   *
   * Optionally falls back to current `HEAD` when the checkpoint ref is missing.
   * Returns null when neither resolves.
   */
  readonly resolveCheckpointCommit: (
    input: ResolveCheckpointCommitInput,
  ) => Effect.Effect<string | null, CheckpointStoreError>;

  /**
   * Where each snapshot was taken, seen from the checkout `cwd` is in, one
   * answer per ref in order: `here`, `elsewhere` (another checkout of the
   * repository: a thread that moved since), or `unknown` (a snapshot from
   * before they recorded it, or a ref that is gone). A revert never applies
   * a snapshot from elsewhere to this checkout.
   */
  readonly checkpointCheckouts: (
    input: CheckpointCheckoutsInput,
  ) => Effect.Effect<ReadonlyArray<VcsCheckpointCheckout>, CheckpointStoreError>;

  /**
   * Compute patch diff between two checkpoint refs.
   *
   * Can optionally treat missing "from" ref as `HEAD`.
   */
  readonly diffCheckpoints: (
    input: DiffCheckpointsInput,
  ) => Effect.Effect<string, CheckpointStoreError>;

  /**
   * List paths whose whole change between two snapshots came from HEAD moving
   * (a merge, pull, rebase, checkout, or reset) rather than from edits in the
   * checkout. Paths touched by commits the checkout itself made in between
   * are edits and are not listed. Empty when the snapshots do not record
   * their head or HEAD did not move.
   */
  readonly listHeadMovementPaths: (
    input: CheckpointRangeInput,
  ) => Effect.Effect<ReadonlyArray<string>, CheckpointStoreError>;

  /**
   * Per-path line counts between a snapshot and the HEAD it was taken on: what
   * was uncommitted at that moment, untracked files included. Null when the
   * snapshot does not record its head.
   */
  readonly diffCheckpointAgainstHead: (
    input: CheckpointRefInput,
  ) => Effect.Effect<ReadonlyArray<CheckpointFileStat> | null, CheckpointStoreError>;

  /**
   * List per-path blob transitions between two checkpoint commits.
   */
  readonly diffCheckpointEntries: (
    input: DiffCheckpointEntriesInput,
  ) => Effect.Effect<ReadonlyArray<CheckpointEntry>, CheckpointStoreError>;

  /**
   * List the files git takes for renamed between two checkpoint commits. It goes
   * by their content, so a pair is a likely rename and not a certain one.
   */
  readonly listCheckpointRenames: (
    input: DiffCheckpointEntriesInput,
  ) => Effect.Effect<ReadonlyArray<CheckpointRename>, CheckpointStoreError>;

  /**
   * Report the current worktree state (kind and blob oid) for the given paths.
   */
  readonly hashWorktreePaths: (
    input: HashWorktreePathsInput,
  ) => Effect.Effect<ReadonlyArray<WorktreePathState>, CheckpointStoreError>;

  /**
   * Unstage files the undone turns created, and versions those turns left in the
   * index. Any other staged version stays: it may be the user's only copy.
   */
  readonly unstageRevertedPaths: (
    input: VcsUnstageRevertedPathsInput,
  ) => Effect.Effect<VcsUnstagedPaths, CheckpointStoreError>;

  /**
   * Restore only the given paths to a checkpoint's state, leaving all other
   * workspace files untouched. Used by shared-checkout selective revert.
   */
  readonly restoreCheckpointPaths: (
    input: RestoreCheckpointPathsInput,
  ) => Effect.Effect<void, CheckpointStoreError>;

  /**
   * Undo one or more of a file's snapshot transitions on the current worktree
   * file, preserving non-overlapping edits by other actors. Multi-step inputs
   * roll a thread's turns back one at a time so edits made between the turns
   * survive.
   *
   * Returns false (leaving the file untouched) when any step does not merge
   * cleanly.
   */
  readonly restoreCheckpointFileEdits: (
    input: RestoreCheckpointFileEditsInput,
  ) => Effect.Effect<boolean, CheckpointStoreError>;

  /**
   * Delete the provided checkpoint refs.
   *
   * Best-effort delete: missing refs are tolerated.
   */
  readonly deleteCheckpointRefs: (
    input: DeleteCheckpointRefsInput,
  ) => Effect.Effect<void, CheckpointStoreError>;

  /**
   * One file's bytes as a checkpoint (or HEAD) holds them, without touching
   * the worktree: the earlier side of a picture's Before/After.
   */
  readonly readRevisionFile: (
    input: VcsReadRevisionFileInput,
  ) => Effect.Effect<VcsRevisionFile, CheckpointStoreError>;
}

/**
 * CheckpointStore - Service tag for checkpoint persistence and restore operations.
 */
export class CheckpointStore extends Context.Service<CheckpointStore, CheckpointStoreShape>()(
  "threadlines/checkpointing/Services/CheckpointStore",
) {}
