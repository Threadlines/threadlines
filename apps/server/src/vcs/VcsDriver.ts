import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";

import type {
  VcsDriverCapabilities,
  VcsError,
  VcsInitInput,
  VcsListRemotesResult,
  VcsListWorkspaceFilesResult,
  VcsRepositoryIdentity,
} from "@threadlines/contracts";
import { CheckpointRef } from "@threadlines/contracts";
import * as VcsProcess from "./VcsProcess.ts";

export interface VcsCaptureCheckpointInput {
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

export interface VcsRestoreCheckpointInput {
  readonly cwd: string;
  readonly checkpointRef: CheckpointRef;
  readonly fallbackToHead?: boolean;
}

export interface VcsDiffCheckpointsInput {
  readonly cwd: string;
  readonly fromCheckpointRef: CheckpointRef;
  readonly toCheckpointRef: CheckpointRef;
  readonly fallbackFromToHead?: boolean;
  readonly ignoreWhitespace: boolean;
  /** Repository-root-relative paths to include. Undefined includes every path. */
  readonly filePaths?: ReadonlyArray<string>;
}

export interface VcsDeleteCheckpointRefsInput {
  readonly cwd: string;
  readonly checkpointRefs: ReadonlyArray<CheckpointRef>;
}

export interface VcsResolveCheckpointCommitInput {
  readonly cwd: string;
  readonly checkpointRef: CheckpointRef;
  readonly fallbackToHead?: boolean;
}

export interface VcsDiffCheckpointEntriesInput {
  readonly cwd: string;
  /** Resolved commit oid for the "from" side (e.g. the revert target snapshot). */
  readonly fromCommit: string;
  /** Resolved commit oid for the "to" side (e.g. the thread's latest snapshot). */
  readonly toCommit: string;
}

export interface VcsCheckpointEntry {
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

export interface VcsCheckpointRename {
  readonly path: string;
  readonly previousPath: string;
}

export interface VcsHashWorktreePathsInput {
  readonly cwd: string;
  /** Repository-root-relative paths. */
  readonly paths: ReadonlyArray<string>;
}

export type VcsWorktreePathKind = "file" | "missing" | "other";

export interface VcsWorktreePathState {
  readonly path: string;
  readonly kind: VcsWorktreePathKind;
  /** Blob oid of the current worktree content; null unless kind is "file". */
  readonly oid: string | null;
  /** Which file is there, when kind is "file": the same for two names of one file. */
  readonly fileId?: string;
}

export interface VcsUnstageRevertedPathsInput {
  readonly cwd: string;
  /** The snapshot from before the undone turns. */
  readonly before: string;
  /** Each undone turn's final snapshot, with only the paths that turn changed. */
  readonly turns: ReadonlyArray<{
    readonly revision: string;
    readonly paths: ReadonlyArray<string>;
  }>;
  /** Paths an undone turn created. */
  readonly created: ReadonlyArray<string>;
  /** Only find the paths, and leave them staged. */
  readonly dryRun?: boolean;
}

export interface VcsUnstagedPaths {
  readonly unstaged: ReadonlyArray<string>;
  /** Every path that was staged otherwise than in HEAD, as a deletion too. */
  readonly staged: ReadonlyArray<string>;
}

export interface VcsRestoreCheckpointPathsInput {
  readonly cwd: string;
  /** Resolved commit oid of the snapshot to restore path contents from. */
  readonly checkpointCommit: string;
  /** Repository-root-relative paths that exist in the snapshot. */
  readonly restorePaths: ReadonlyArray<string>;
  /** Repository-root-relative paths absent from the snapshot (deleted on restore). */
  readonly deletePaths: ReadonlyArray<string>;
}

/** One snapshot transition to undo: the file's change from fromCommit to toCommit. */
export interface VcsCheckpointFileEditStep {
  /** Resolved commit oid of the later snapshot (e.g. a turn's post-state). */
  readonly fromCommit: string;
  /** Resolved commit oid of the earlier snapshot (e.g. that turn's pre-state). */
  readonly toCommit: string;
}

export interface VcsRestoreCheckpointFileEditsInput {
  readonly cwd: string;
  /** Repository-root-relative path to patch. */
  readonly path: string;
  /**
   * Transitions to undo in order (newest first for turn-by-turn rollback).
   * All steps are composed in memory and written atomically, or not at all.
   */
  readonly steps: ReadonlyArray<VcsCheckpointFileEditStep>;
  /** When true, verify the merge without writing anything to the worktree. */
  readonly dryRun?: boolean;
  /**
   * With `dryRun`: a commit to take the file from, for one that is only put back
   * from there afterwards.
   */
  readonly startFrom?: string;
}

export interface VcsCheckpointRangeInput {
  readonly cwd: string;
  readonly fromCheckpointRef: CheckpointRef;
  readonly toCheckpointRef: CheckpointRef;
}

export interface VcsCheckpointRefInput {
  readonly cwd: string;
  readonly checkpointRef: CheckpointRef;
}

export interface VcsCheckpointCheckoutsInput {
  readonly cwd: string;
  readonly checkpointRefs: ReadonlyArray<CheckpointRef>;
}

/**
 * Where a snapshot was taken, seen from the checkout that asks: this one,
 * another checkout of the repository, or not recorded (a snapshot from before
 * snapshots recorded it, or a ref that is gone).
 */
export type VcsCheckpointCheckout = "here" | "elsewhere" | "unknown";

/** Line counts for one repository-root-relative path. */
export interface VcsCheckpointFileStat {
  readonly path: string;
  /** The path's name before a rename, when git detected one. */
  readonly previousPath?: string;
  readonly additions: number;
  readonly deletions: number;
}

export interface VcsReadRevisionFileInput {
  readonly cwd: string;
  /** A checkpoint ref, or `HEAD` for the last commit. */
  readonly revision: CheckpointRef | "HEAD";
  /** Repository-root-relative path. */
  readonly path: string;
  /** A larger file comes back as `too-large`, without its bytes. */
  readonly maxBytes: number;
}

/** A file's bytes as one revision holds them. */
export type VcsRevisionFile =
  | { readonly kind: "file"; readonly base64: string; readonly size: number }
  | { readonly kind: "too-large"; readonly size: number }
  /** The revision has no file at that path (or no such revision). */
  | { readonly kind: "missing" };

export interface VcsStagedCheckpoint {
  readonly commitOid: string;
  readonly headCommit: string | null;
}

/** Asks for a snapshot of the checkout as a turn left it at `timeMs` (epoch ms). */
export interface VcsCheckpointAsOf {
  /** When the turn began (epoch ms). */
  readonly sinceMs: number;
  readonly timeMs: number;
  /** An earlier snapshot's commit: a file not changed between the two stays as it has it. */
  readonly earlierCommit: string;
}

export interface VcsCheckpointOps {
  readonly captureCheckpoint: (input: VcsCaptureCheckpointInput) => Effect.Effect<void, VcsError>;
  /** Builds a checkpoint commit object without updating refs yet, for two-phase publish. */
  readonly stageCheckpoint?: (input: {
    readonly cwd: string;
    readonly checkpointRef: CheckpointRef;
    readonly asOf?: VcsCheckpointAsOf;
  }) => Effect.Effect<VcsStagedCheckpoint, VcsError>;
  /** Resolves the current HEAD commit oid, or null for an unborn repository. */
  readonly resolveHeadCommit?: (cwd: string) => Effect.Effect<string | null, VcsError>;
  /** Publishes a staged checkpoint commit oid to one or more checkpoint refs. */
  readonly publishCheckpointRefs?: (input: {
    readonly cwd: string;
    readonly commitOid: string;
    readonly checkpointRef: CheckpointRef;
    readonly alsoCheckpointRefs?: ReadonlyArray<CheckpointRef>;
    /** Refs that must be created only if absent so an existing baseline is never overwritten. */
    readonly createOnlyRefs?: ReadonlyArray<CheckpointRef>;
  }) => Effect.Effect<void, VcsError>;
  readonly hasCheckpointRef: (
    input: Omit<VcsRestoreCheckpointInput, "fallbackToHead">,
  ) => Effect.Effect<boolean, VcsError>;
  /** Checks multiple checkpoint refs in one VCS probe. */
  readonly hasCheckpointRefs?: (input: {
    readonly cwd: string;
    readonly checkpointRefs: ReadonlyArray<CheckpointRef>;
  }) => Effect.Effect<ReadonlyMap<CheckpointRef, boolean>, VcsError>;
  /** Best-effort pre-warming of the checkout's scratch-index cache without writing refs. */
  readonly warmScratchIndex?: (input: { readonly cwd: string }) => Effect.Effect<void, VcsError>;
  readonly restoreCheckpoint: (
    input: VcsRestoreCheckpointInput,
  ) => Effect.Effect<boolean, VcsError>;
  readonly resolveCheckpointCommit: (
    input: VcsResolveCheckpointCommitInput,
  ) => Effect.Effect<string | null, VcsError>;
  /** One answer per ref, in order: see VcsCheckpointCheckout. */
  readonly checkpointCheckouts: (
    input: VcsCheckpointCheckoutsInput,
  ) => Effect.Effect<ReadonlyArray<VcsCheckpointCheckout>, VcsError>;
  readonly diffCheckpoints: (input: VcsDiffCheckpointsInput) => Effect.Effect<string, VcsError>;
  readonly listHeadMovementPaths: (
    input: VcsCheckpointRangeInput,
  ) => Effect.Effect<ReadonlyArray<string>, VcsError>;
  readonly diffCheckpointAgainstHead: (
    input: VcsCheckpointRefInput,
  ) => Effect.Effect<ReadonlyArray<VcsCheckpointFileStat> | null, VcsError>;
  readonly diffCheckpointEntries: (
    input: VcsDiffCheckpointEntriesInput,
  ) => Effect.Effect<ReadonlyArray<VcsCheckpointEntry>, VcsError>;
  /** Files git takes for renamed between two commits, going by their content. */
  readonly listCheckpointRenames: (
    input: VcsDiffCheckpointEntriesInput,
  ) => Effect.Effect<ReadonlyArray<VcsCheckpointRename>, VcsError>;
  readonly hashWorktreePaths: (
    input: VcsHashWorktreePathsInput,
  ) => Effect.Effect<ReadonlyArray<VcsWorktreePathState>, VcsError>;
  readonly unstageRevertedPaths?: (
    input: VcsUnstageRevertedPathsInput,
  ) => Effect.Effect<VcsUnstagedPaths, VcsError>;
  readonly restoreCheckpointPaths: (
    input: VcsRestoreCheckpointPathsInput,
  ) => Effect.Effect<void, VcsError>;
  readonly restoreCheckpointFileEdits: (
    input: VcsRestoreCheckpointFileEditsInput,
  ) => Effect.Effect<boolean, VcsError>;
  readonly deleteCheckpointRefs: (
    input: VcsDeleteCheckpointRefsInput,
  ) => Effect.Effect<void, VcsError>;
  /** One file's bytes at a snapshot or HEAD, for showing an earlier picture. */
  readonly readRevisionFile: (
    input: VcsReadRevisionFileInput,
  ) => Effect.Effect<VcsRevisionFile, VcsError>;
}

export interface VcsDriverShape {
  readonly capabilities: VcsDriverCapabilities;
  readonly execute: (
    input: Omit<VcsProcess.VcsProcessInput, "command">,
  ) => Effect.Effect<VcsProcess.VcsProcessOutput, VcsError>;
  readonly checkpoints?: VcsCheckpointOps;
  readonly detectRepository: (cwd: string) => Effect.Effect<VcsRepositoryIdentity | null, VcsError>;
  readonly isInsideWorkTree: (cwd: string) => Effect.Effect<boolean, VcsError>;
  readonly listWorkspaceFiles: (
    cwd: string,
  ) => Effect.Effect<VcsListWorkspaceFilesResult, VcsError>;
  /**
   * Tracked paths that still match ignore rules (optional fast path for drivers
   * whose `listWorkspaceFiles` already excludes ignored untracked files).
   */
  readonly listIgnoredTrackedPaths?: (
    cwd: string,
  ) => Effect.Effect<ReadonlyArray<string>, VcsError>;
  readonly listRemotes: (cwd: string) => Effect.Effect<VcsListRemotesResult, VcsError>;
  readonly filterIgnoredPaths: (
    cwd: string,
    relativePaths: ReadonlyArray<string>,
  ) => Effect.Effect<ReadonlyArray<string>, VcsError>;
  readonly initRepository: (input: VcsInitInput) => Effect.Effect<void, VcsError>;
}

export class VcsDriver extends Context.Service<VcsDriver, VcsDriverShape>()(
  "threadlines/vcs/VcsDriver",
) {}
