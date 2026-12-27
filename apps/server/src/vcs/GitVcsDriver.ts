import type {
  RestoredWorktree,
  RestoreStoredWorktreeInput,
  StoredWorktreeOwner,
} from "./storedWorktrees.ts";
import { checkoutPresence } from "./CheckoutPresence.ts";
import { withoutChangesOutside } from "./checkpointAsOf.ts";
import * as nodeOs from "node:os";
import * as nodePath from "node:path";

import { writeFileStringAtomically } from "../atomicWrite.ts";

import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import { ChildProcessSpawner } from "effect/process";

import {
  type CheckpointRef,
  GitCommandError,
  type GitForceWithLeaseInput,
  type GitInspectForcePushResult,
  type VcsDriverKind,
  type VcsError,
  type VcsJujutsuStatusSummary,
  VcsProcessExitError,
  type VcsSwitchRefInput,
  type VcsSwitchRefResult,
  type VcsCommitDetailsInput,
  type VcsCommitDetailsResult,
  type VcsCommitGraphInput,
  type VcsCommitGraphResult,
  type VcsDiscardChangesInput,
  type VcsDiscardChangesResult,
  type VcsStageChangesInput,
  type VcsStageChangesResult,
  type VcsUnstageChangesInput,
  type VcsUnstageChangesResult,
  type VcsWorkingTreeDiffInput,
  type VcsWorkingTreeDiffResult,
  type VcsCreateRefInput,
  type VcsCreateRefResult,
  type VcsCreateTagInput,
  type VcsCreateTagResult,
  type VcsDeleteBranchInput,
  type VcsDeleteBranchResult,
  type VcsCreateWorktreeInput,
  type VcsCreateWorktreeResult,
  type VcsListWorktreesInput,
  type VcsListWorktreesResult,
  type VcsInitInput,
  type VcsListRefsInput,
  type VcsListRefsResult,
  type VcsMergeRefInput,
  type VcsMergeRefResult,
  type VcsApplyStashInput,
  type VcsApplyStashResult,
  type VcsCreateStashInput,
  type VcsCreateStashResult,
  type VcsDropStashInput,
  type VcsDropStashResult,
  type VcsListStashesInput,
  type VcsListStashesResult,
  type VcsPullInput,
  type VcsPullResult,
  type VcsRemoveWorktreeInput,
  type VcsListWorktreeSnapshotsInput,
  type VcsListWorktreeSnapshotsResult,
  type VcsRestoreWorktreeSnapshotInput,
  type VcsRestoreWorktreeSnapshotResult,
  type VcsDeleteWorktreeSnapshotInput,
  type VcsHandoffCheckoutInput,
  type VcsHandoffCheckoutResult,
  type VcsStatusInput,
  type VcsStatusResult,
} from "@threadlines/contracts";
import { ServerSettingsService } from "../serverSettings.ts";
import { CHECKPOINT_REFS_PREFIX, LEGACY_CHECKPOINT_REFS_PREFIX } from "./checkpointRefs.ts";
import { batchCheckGitObjects, batchReadGitObjects } from "./gitBatchReader.ts";
import type { GitConfigSnapshot } from "./gitConfigSnapshot.ts";
import { makeGitFastRefs } from "./gitFastRefs.ts";
import { GIT_NOT_SET_UP_ON_MAC, GIT_SETUP_OPENED_ON_MAC } from "./gitLaunch.ts";
import * as GitVcsDriverCore from "./GitVcsDriverCore.ts";
import { mergeRegionEditsIntoCurrent, parseUnifiedDiffRegions } from "./LineRegionMerge.ts";
import {
  checkpointRenameArgs,
  lookAtWorktreePaths,
  parseCheckpointRenames,
  removeRevertedFile,
} from "./revertedFiles.ts";
import { makeScratchIndexes } from "./scratchIndex.ts";
import * as VcsDriver from "./VcsDriver.ts";
import * as VcsProcess from "./VcsProcess.ts";

/**
 * The reason git locks a worktree with while `git worktree add` makes it
 * (untranslated: the add runs with `LC_ALL=C`). One still locked that way is an
 * add that was cut short.
 */
export const GIT_ADDING_LOCK_REASON = "initializing";

/** Prefix of Git worktree lock reasons placed on standby pool checkouts. */
export const STANDBY_WORKTREE_LOCK_PREFIX = "threadlines-standby:";

export interface ExecuteGitInput {
  readonly operation: string;
  readonly cwd: string;
  readonly args: ReadonlyArray<string>;
  readonly stdin?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly allowNonZeroExit?: boolean;
  readonly timeoutMs?: number;
  readonly maxOutputBytes?: number;
  readonly appendTruncationMarker?: boolean;
  readonly progress?: ExecuteGitProgress;
}

export interface ExecuteGitResult {
  readonly exitCode: ChildProcessSpawner.ExitCode;
  readonly stdout: string;
  readonly stderr: string;
  readonly stdoutTruncated: boolean;
  readonly stderrTruncated: boolean;
}

/** The working tree and branch identity, without divergence from the upstream or default branch. */
export interface GitLocalStatusDetails {
  isRepo: boolean;
  vcsKind?: VcsDriverKind;
  jj?: VcsJujutsuStatusSummary;
  sourceControlProvider?: VcsStatusResult["sourceControlProvider"];
  hasOriginRemote: boolean;
  isDefaultBranch: boolean;
  branch: string | null;
  headSha: string | null;
  upstreamRef: string | null;
  hasWorkingTreeChanges: boolean;
  workingTree: VcsStatusResult["workingTree"];
  configSnapshot?: GitConfigSnapshot;
}

export interface GitStatusDetails extends GitLocalStatusDetails {
  hasUpstream: boolean;
  /**
   * Remote-tracking ref where pushes land once published (e.g. `fork/feat` in
   * a triangular workflow, or `upstreamRef` otherwise). Null when unpublished.
   */
  pushRef?: string | null;
  /** Remote name where pushes go (e.g. `branch.<name>.pushRemote` or `remote.pushDefault`). */
  pushRemoteName?: string | null;
  /** Commit SHA of `refs/remotes/${pushRef}` when that tracking ref exists locally. */
  pushHeadSha?: string | null;
  /** Commits ahead of `pushRef` when pushing to a distinct triangular remote. */
  pushAheadCount?: number;
  /** Commits behind `pushRef` when pushing to a distinct triangular remote. */
  pushBehindCount?: number;
  aheadCount: number;
  behindCount: number;
  aheadOfDefaultCount: number;
}

export interface GitRemoteStatusDetails {
  isRepo: boolean;
  isDefaultBranch: boolean;
  branch: string | null;
  upstreamRef: string | null;
  hasUpstream: boolean;
  /** The commit the upstream branch is at; null without one. */
  upstreamHeadSha: string | null;
  /**
   * Remote-tracking ref where pushes land once published (e.g. `fork/feat` in
   * a triangular workflow, or `upstreamRef` otherwise). Null when unpublished.
   */
  pushRef?: string | null;
  /** Remote name where pushes go (e.g. `branch.<name>.pushRemote` or `remote.pushDefault`). */
  pushRemoteName?: string | null;
  /** Commit SHA of `refs/remotes/${pushRef}` when that tracking ref exists locally. */
  pushHeadSha?: string | null;
  /** Commits ahead of `pushRef` when pushing to a distinct triangular remote. */
  pushAheadCount?: number;
  /** Commits behind `pushRef` when pushing to a distinct triangular remote. */
  pushBehindCount?: number;
  aheadCount: number;
  behindCount: number;
  aheadOfDefaultCount: number;
  configSnapshot?: GitConfigSnapshot;
}

/** Start point for a new worktree: a local branch or a remote-tracking ref. */
export interface GitWorktreeBaseRef {
  readonly refName: string;
  readonly isRemote: boolean;
}

/** `GitWorktreeBaseRef` paired with its resolved commit SHA when available. */
export interface GitWorktreeBaseCommitRef extends GitWorktreeBaseRef {
  readonly commitSha: string | null;
}

export interface GitRemoveWorktreeInput extends VcsRemoveWorktreeInput {
  readonly storeForThread?: StoredWorktreeOwner;
  /**
   * Optional server-internal verification hook run inside the repository
   * mutation permit right before removal so automatic cleanup cannot race with
   * concurrent worktree attachment or mutations.
   */
  readonly beforeRemove?: () => Effect.Effect<void, GitCommandError>;
  /**
   * Server-internal: runs when a worktree with its folder in place is about to
   * be deleted and nothing is left to check that would refuse it. Failing here
   * leaves the worktree as it was.
   */
  readonly beforeDelete?: () => Effect.Effect<void, GitCommandError>;
  /**
   * When true, refuse removal unless a strict re-check inside the repository
   * mutation permit confirms a clean working tree (including untracked,
   * submodule, and gitignored files), clean index flags, and a shipped branch.
   */
  readonly requireCleanIncludingIgnored?: boolean;
  /** With `requireCleanIncludingIgnored`: installed packages, build output and tool caches may go too. */
  readonly allowRebuildable?: boolean;
}

export interface GitListWorktreeStatusesInput extends VcsListWorktreesInput {
  readonly includePaths?: ReadonlySet<string>;
  /** Canonical real paths to omit (e.g. active standby checkouts owned by this server). */
  readonly excludeRealPaths?: ReadonlySet<string>;
}

export interface GitRemoteStatusOptions {
  readonly forceRefresh?: boolean;
  /**
   * Fetches the upstream unless it was fetched within this long, instead of
   * the usual two minutes: for a surface about to show how far behind the
   * remote the checkout is. A fetch that failed recently still waits out its
   * cooldown.
   */
  readonly upstreamMaxAgeMs?: number;
  /**
   * Recomputes branch, upstream, and divergence against already-local refs
   * without triggering a network fetch. Used for git-dir watcher refreshes
   * so local metadata updates cannot cascade into repeated `git fetch` loops.
   */
  readonly skipUpstreamFetch?: boolean;
}

export interface GitPreparedCommitContext {
  stagedSummary: string;
  stagedPatch: string;
}

export interface ExecuteGitProgress {
  readonly onStdoutLine?: (line: string) => Effect.Effect<void, never>;
  readonly onStderrLine?: (line: string) => Effect.Effect<void, never>;
  readonly onHookStarted?: (hookName: string) => Effect.Effect<void, never>;
  readonly onHookFinished?: (input: {
    hookName: string;
    exitCode: number | null;
    durationMs: number | null;
  }) => Effect.Effect<void, never>;
}

export interface GitCommitProgress {
  readonly onOutputLine?: (input: {
    stream: "stdout" | "stderr";
    text: string;
  }) => Effect.Effect<void, never>;
  readonly onHookStarted?: (hookName: string) => Effect.Effect<void, never>;
  readonly onHookFinished?: (input: {
    hookName: string;
    exitCode: number | null;
    durationMs: number | null;
  }) => Effect.Effect<void, never>;
}

export interface GitCommitExpectedCheckout {
  readonly branch?: string | null;
  readonly headSha?: string | null;
  readonly treeSha?: string;
}

export interface GitCommitOptions {
  readonly timeoutMs?: number;
  readonly progress?: GitCommitProgress;
  /**
   * When non-empty, commits only these working-tree paths via a scratch index
   * and synchronizes only the committed paths back into the real index so
   * unrelated staged files and partial hunks stay untouched.
   */
  readonly filePaths?: readonly string[];
  /** Bypass `pre-commit` and `commit-msg` hooks (`git commit --no-verify`). */
  readonly noVerify?: boolean;
  /** Verified atomically inside the commit mutation permit immediately before `git commit`. */
  readonly expectedCheckout?: GitCommitExpectedCheckout;
  /** Receives the exact prepared index tree SHA (`git write-tree`) right before `git commit` runs. */
  readonly onPreparedTree?: (treeSha: string) => void;
}

export interface GitPushOptions {
  readonly remoteName?: string | null;
  readonly forceWithLease?: GitForceWithLeaseInput;
  /**
   * Refuse pushing when the current branch or its resolved remote push
   * destination targets the repository's default branch.
   */
  readonly disallowDefaultBranchPush?: boolean;
}

export interface GitPushResult {
  status: "pushed" | "skipped_up_to_date";
  branch: string;
  upstreamBranch?: string | undefined;
  setUpstream?: boolean | undefined;
}

export interface GitRangeContext {
  commitSummary: string;
  diffSummary: string;
  diffPatch: string;
}

export interface GitRenameBranchInput {
  cwd: string;
  oldBranch: string;
  newBranch: string;
}

export interface GitRenameBranchResult {
  branch: string;
}

export interface GitFetchPullRequestBranchInput {
  cwd: string;
  prNumber: number;
  branch: string;
  /** Optional explicit remote name to fetch `refs/pull/<n>/head` from (defaults to primary remote). */
  remoteName?: string;
}

export interface GitEnsureRemoteInput {
  cwd: string;
  preferredName: string;
  url: string;
}

export interface GitFetchRemoteBranchInput {
  cwd: string;
  remoteName: string;
  remoteBranch: string;
  localBranch: string;
}

export interface GitFetchRemoteTrackingBranchInput {
  cwd: string;
  remoteName: string;
  remoteBranch: string;
}

export interface GitSetBranchUpstreamInput {
  cwd: string;
  branch: string;
  remoteName: string;
  remoteBranch: string;
}

/**
 * One checkout of a repository, as reported by `git worktree list`. Only
 * entries whose directory still exists are surfaced.
 */
export interface GitWorktreeEntry {
  /** Absolute path to the checkout, exactly as git reported it. */
  readonly path: string;
  /** Short branch name, or null for a detached or bare checkout. */
  readonly branch: string | null;
  /**
   * Why git holds the checkout locked (empty when no reason was given);
   * absent when it isn't. Git locks a checkout as `initializing` while
   * `git worktree add` makes it, so one still locked that way is an add that
   * was cut short.
   */
  readonly lockReason?: string;
  /** True for the repository's main working tree or a bare repository entry. */
  readonly isMain?: boolean;
  /** True when git marks the worktree registration as prunable. */
  readonly prunable?: boolean;
}

export interface GitVcsDriverShape {
  readonly execute: (input: ExecuteGitInput) => Effect.Effect<ExecuteGitResult, GitCommandError>;
  readonly status: (input: VcsStatusInput) => Effect.Effect<VcsStatusResult, GitCommandError>;
  readonly statusDetails: (cwd: string) => Effect.Effect<GitStatusDetails, GitCommandError>;
  readonly statusDetailsLocal: (
    cwd: string,
  ) => Effect.Effect<GitLocalStatusDetails, GitCommandError>;
  /**
   * The branch `branch` would merge into, by git alone (no host lookup): its
   * recorded merge base, else the remote's default, else main or master.
   * Null when none of them exists here.
   */
  readonly resolveBaseBranchName: (
    cwd: string,
    branch: string,
  ) => Effect.Effect<string | null, GitCommandError>;
  readonly statusDetailsRemote: (
    cwd: string,
    options?: GitRemoteStatusOptions,
  ) => Effect.Effect<GitRemoteStatusDetails, GitCommandError>;
  readonly prepareCommitContext: (
    cwd: string,
    filePaths?: readonly string[],
  ) => Effect.Effect<GitPreparedCommitContext | null, GitCommandError>;
  readonly previewCommitContext: (
    cwd: string,
    filePaths?: readonly string[],
  ) => Effect.Effect<GitPreparedCommitContext | null, GitCommandError>;
  readonly commit: (
    cwd: string,
    subject: string,
    body: string,
    options?: GitCommitOptions,
  ) => Effect.Effect<{ commitSha: string }, GitCommandError>;
  readonly pushCurrentBranch: (
    cwd: string,
    fallbackBranch: string | null,
    options?: GitPushOptions,
  ) => Effect.Effect<GitPushResult, GitCommandError>;
  /**
   * Whether pushing `cwd`'s current branch would update the repository's
   * default branch (either because the local branch is default or its push
   * destination resolves to the remote's default branch).
   */
  readonly isPushTargetingDefaultBranch: (
    cwd: string,
    options?: { readonly remoteName?: string | null },
  ) => Effect.Effect<boolean, GitCommandError>;
  /**
   * Inspects whether the current non-default branch is eligible for a safe
   * `--force-with-lease` push against the live push destination. Read-only.
   */
  readonly inspectForcePush: (
    cwd: string,
  ) => Effect.Effect<GitInspectForcePushResult, GitCommandError>;
  readonly readRangeContext: (
    cwd: string,
    baseRef: string,
  ) => Effect.Effect<GitRangeContext, GitCommandError>;
  readonly readConfigValue: (
    cwd: string,
    key: string,
  ) => Effect.Effect<string | null, GitCommandError>;
  /** The checkout's whole effective config in one read, for callers that need several keys. */
  readonly readConfigSnapshot: (cwd: string) => Effect.Effect<GitConfigSnapshot, GitCommandError>;
  readonly listRefs: (input: VcsListRefsInput) => Effect.Effect<VcsListRefsResult, GitCommandError>;
  /**
   * True when `refs/heads/<branchName>` exists as an exact, non-symbolic local
   * branch (matching `listRefs`'s local-branch predicate without enumerating
   * every ref or triggering a background remote fetch).
   */
  readonly branchExists: (input: {
    readonly cwd: string;
    readonly branchName: string;
  }) => Effect.Effect<boolean, GitCommandError>;
  /**
   * Enumerate the repository's checkouts. Returns an empty list when `cwd` is
   * not a git repository rather than failing, so best-effort callers do not
   * need their own guard.
   */
  readonly listWorktrees: (input: {
    readonly cwd: string;
  }) => Effect.Effect<ReadonlyArray<GitWorktreeEntry>, GitCommandError>;
  /**
   * Look up a single worktree checked out on `branchName`, or `null` when none
   * matches (including non-repository cwds).
   */
  readonly findWorktreeByBranch: (input: {
    readonly cwd: string;
    readonly branchName: string;
  }) => Effect.Effect<GitWorktreeEntry | null, GitCommandError>;
  /**
   * The same enumeration plus the state a cleanup decision needs: uncommitted
   * changes and commits the default branch cannot reach. One extra pair of git
   * calls per checkout, run sequentially -- a repository has a handful of
   * checkouts, not thousands.
   */
  readonly listWorktreeStatuses: (
    input: GitListWorktreeStatusesInput,
  ) => Effect.Effect<VcsListWorktreesResult, GitCommandError>;
  readonly commitGraph: (
    input: VcsCommitGraphInput,
  ) => Effect.Effect<VcsCommitGraphResult, GitCommandError>;
  readonly commitDetails: (
    input: VcsCommitDetailsInput,
  ) => Effect.Effect<VcsCommitDetailsResult, GitCommandError>;
  readonly workingTreeDiff: (
    input: VcsWorkingTreeDiffInput,
  ) => Effect.Effect<VcsWorkingTreeDiffResult, GitCommandError>;
  readonly discardChanges: (
    input: VcsDiscardChangesInput,
  ) => Effect.Effect<VcsDiscardChangesResult, GitCommandError>;
  readonly stageChanges: (
    input: VcsStageChangesInput,
  ) => Effect.Effect<VcsStageChangesResult, GitCommandError>;
  readonly unstageChanges: (
    input: VcsUnstageChangesInput,
  ) => Effect.Effect<VcsUnstageChangesResult, GitCommandError>;
  readonly pullCurrentBranch: (
    input: VcsPullInput,
  ) => Effect.Effect<VcsPullResult, GitCommandError>;
  readonly listStashes: (
    input: VcsListStashesInput,
  ) => Effect.Effect<VcsListStashesResult, GitCommandError>;
  readonly createStash: (
    input: VcsCreateStashInput,
  ) => Effect.Effect<VcsCreateStashResult, GitCommandError>;
  readonly applyStash: (
    input: VcsApplyStashInput,
  ) => Effect.Effect<VcsApplyStashResult, GitCommandError>;
  readonly dropStash: (
    input: VcsDropStashInput,
  ) => Effect.Effect<VcsDropStashResult, GitCommandError>;
  readonly createWorktree: (
    input: VcsCreateWorktreeInput,
  ) => Effect.Effect<VcsCreateWorktreeResult, GitCommandError>;
  /**
   * Where a worktree cut "from `branch`" should start. Fetches the branch's
   * upstream (best effort, bounded) and answers with the upstream ref when it
   * is strictly ahead of the local branch, so a thread started from `main`
   * begins at the latest `main` rather than at a stale local copy. The local
   * branch wins whenever it has commits of its own or has no upstream.
   */
  readonly resolveFreshWorktreeBase: (input: {
    readonly cwd: string;
    readonly branch: string;
    readonly consumePrefetch?: boolean;
  }) => Effect.Effect<GitWorktreeBaseRef, GitCommandError>;
  /**
   * Same as `resolveFreshWorktreeBase`, also returning the resolved commit SHA
   * without an extra git call when the base ref was already read.
   */
  readonly resolveFreshWorktreeBaseCommit?: (input: {
    readonly cwd: string;
    readonly branch: string;
    readonly consumePrefetch?: boolean;
  }) => Effect.Effect<GitWorktreeBaseCommitRef, GitCommandError>;
  /** Resolve an arbitrary git ref to its full commit SHA, or `null` if invalid/missing. */
  readonly resolveCommitSha?: (input: {
    readonly cwd: string;
    readonly ref: string;
  }) => Effect.Effect<string | null, GitCommandError>;
  /** Drop cached `listRefs` entries for `cwd` after out-of-band branch creation. */
  readonly invalidateListRefsCache?: (cwd: string) => Effect.Effect<void>;
  /**
   * Best-effort background `git fetch` for the upstream of `branch` so an
   * upcoming `resolveFreshWorktreeBase` skips the network round-trip while
   * still running its local ancestry check.
   */
  readonly prefetchWorktreeBase?: (input: {
    readonly cwd: string;
    readonly branch: string;
  }) => Effect.Effect<void>;
  readonly fetchPullRequestBranch: (
    input: GitFetchPullRequestBranchInput,
  ) => Effect.Effect<void, GitCommandError>;
  readonly ensureRemote: (input: GitEnsureRemoteInput) => Effect.Effect<string, GitCommandError>;
  readonly resolvePrimaryRemoteName: (cwd: string) => Effect.Effect<string, GitCommandError>;
  readonly fetchRemoteBranch: (
    input: GitFetchRemoteBranchInput,
  ) => Effect.Effect<void, GitCommandError>;
  readonly fetchRemoteTrackingBranch: (
    input: GitFetchRemoteTrackingBranchInput,
  ) => Effect.Effect<void, GitCommandError>;
  readonly setBranchUpstream: (
    input: GitSetBranchUpstreamInput,
  ) => Effect.Effect<void, GitCommandError>;
  readonly releaseUnusedStoredWorktrees?: (
    inUse: (target: string) => Effect.Effect<boolean>,
  ) => Effect.Effect<void>;
  readonly storedWorktreeOwner?: (target: string) => Effect.Effect<string | null>;
  readonly restoreStoredWorktree?: (
    input: RestoreStoredWorktreeInput,
  ) => Effect.Effect<RestoredWorktree | null, GitCommandError>;
  readonly removeWorktree: (input: GitRemoveWorktreeInput) => Effect.Effect<void, GitCommandError>;
  /**
   * Strict cleanliness check proving zero modified, staged, untracked,
   * submodule, or gitignored files and zero hidden index flags. Fails closed
   * (`false`) on any inspection error. `allowRebuildable` accepts ignored
   * packages, build output and tool caches (`isRebuildableIgnoredPath`).
   */
  readonly isWorktreeCleanIncludingIgnored?: (input: {
    readonly allowRebuildable?: boolean;
    readonly cwd: string;
    readonly path: string;
  }) => Effect.Effect<boolean>;
  /**
   * What git ignores in a worktree, as git prints it, and when its commit was
   * made. Null unless nothing is uncommitted, untracked or hidden in the index.
   */
  readonly readCleanWorktree?: (path: string) => Effect.Effect<{
    readonly ignored: ReadonlyArray<string>;
    readonly lastCommitAt: string | null;
  } | null>;
  /** The same list for a checkout that may have changes. Null when git can't read it. */
  readonly readIgnoredPaths?: (path: string) => Effect.Effect<ReadonlyArray<string> | null>;
  /**
   * Runs `effect` holding the repository permit that removing, moving and
   * restoring a worktree take. It is not reentrant.
   */
  readonly withWorktreeMutationPermit?: <A, E, R>(
    cwd: string,
    effect: Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E | GitCommandError, R>;
  readonly listWorktreeSnapshots: (
    input: VcsListWorktreeSnapshotsInput,
  ) => Effect.Effect<VcsListWorktreeSnapshotsResult, GitCommandError>;
  readonly restoreWorktreeSnapshot: (
    input: VcsRestoreWorktreeSnapshotInput,
  ) => Effect.Effect<VcsRestoreWorktreeSnapshotResult, GitCommandError>;
  readonly deleteWorktreeSnapshot: (
    input: VcsDeleteWorktreeSnapshotInput,
  ) => Effect.Effect<void, GitCommandError>;
  readonly handoffCheckout: (
    input: VcsHandoffCheckoutInput,
  ) => Effect.Effect<VcsHandoffCheckoutResult, GitCommandError>;
  readonly renameBranch: (
    input: GitRenameBranchInput,
  ) => Effect.Effect<GitRenameBranchResult, GitCommandError>;
  readonly createRef: (
    input: VcsCreateRefInput,
  ) => Effect.Effect<VcsCreateRefResult, GitCommandError>;
  readonly createTag: (
    input: VcsCreateTagInput,
  ) => Effect.Effect<VcsCreateTagResult, GitCommandError>;
  readonly deleteBranch: (
    input: VcsDeleteBranchInput,
  ) => Effect.Effect<VcsDeleteBranchResult, GitCommandError>;
  readonly switchRef: (
    input: VcsSwitchRefInput,
  ) => Effect.Effect<VcsSwitchRefResult, GitCommandError>;
  readonly mergeRef: (input: VcsMergeRefInput) => Effect.Effect<VcsMergeRefResult, GitCommandError>;
  readonly initRepo: (input: VcsInitInput) => Effect.Effect<void, GitCommandError>;
  readonly listLocalBranchNames: (cwd: string) => Effect.Effect<string[], GitCommandError>;
}

export class GitVcsDriver extends Context.Service<GitVcsDriver, GitVcsDriverShape>()(
  "threadlines/vcs/GitVcsDriver",
) {}

const WORKSPACE_FILES_MAX_OUTPUT_BYTES = 16 * 1024 * 1024;
const GIT_CHECK_IGNORE_MAX_STDIN_BYTES = 256 * 1024;
// Windows caps CreateProcessW command lines at 32,767 characters; stay well
// under that ceiling (accounting for `:(literal)` wrapper overhead).
const GIT_PATH_ARGS_MAX_BYTES = process.platform === "win32" ? 16 * 1024 : 256 * 1024;
const CHECKPOINT_DIFF_MAX_OUTPUT_BYTES = 10_000_000;
// Enough HEAD moves to cover any one turn; a window with more is not trusted.
const CHECKPOINT_REFLOG_MAX_ENTRIES = 1_000;
// Windows caps a whole command line at 32,767 characters.
const CHECKPOINT_DIFF_PATHSPEC_MAX_BYTES = 16 * 1024;
const CHECKPOINT_ENTRIES_MAX_OUTPUT_BYTES = 16_000_000;
const CHECKPOINT_MIGRATION_MAX_OUTPUT_BYTES = 16_000_000;
// Disable external fsmonitor processes, but keep Git's pure-data
// core.untrackedCache so NTFS directory mtime caching stays intact.
const WORKSPACE_GIT_HARDENED_CONFIG_ARGS = ["-c", "core.fsmonitor=false"] as const;

const nowFreshness = Effect.fn("GitVcsDriver.nowFreshness")(function* () {
  const now = yield* DateTime.now;
  return {
    source: "live-local" as const,
    observedAt: now,
    expiresAt: Option.none(),
  };
});

function splitNullSeparatedPaths(input: string, truncated: boolean): string[] {
  const parts = input.split("\0");
  if (parts.length === 0) return [];

  if (truncated && parts[parts.length - 1]?.length) {
    parts.pop();
  }

  return parts.filter((value) => value.length > 0);
}

function chunkPathsByByteBudget(
  relativePaths: ReadonlyArray<string>,
  maxChunkBytes: number,
): string[][] {
  const chunks: string[][] = [];
  let chunk: string[] = [];
  let chunkBytes = 0;

  for (const relativePath of relativePaths) {
    const relativePathBytes = Buffer.byteLength(relativePath) + 1;
    if (chunk.length > 0 && chunkBytes + relativePathBytes > maxChunkBytes) {
      chunks.push(chunk);
      chunk = [];
      chunkBytes = 0;
    }

    chunk.push(relativePath);
    chunkBytes += relativePathBytes;

    if (chunkBytes >= maxChunkBytes) {
      chunks.push(chunk);
      chunk = [];
      chunkBytes = 0;
    }
  }

  if (chunk.length > 0) {
    chunks.push(chunk);
  }

  return chunks;
}

// Like chunkPathsByByteBudget, but never splits a group across chunks.
function chunkPathGroupsByByteBudget(
  groups: ReadonlyArray<ReadonlyArray<string>>,
  maxChunkBytes: number,
): string[][] {
  const chunks: string[][] = [];
  let chunk: string[] = [];
  let chunkBytes = 0;
  for (const group of groups) {
    const groupBytes = group.reduce((total, path) => total + Buffer.byteLength(path) + 1, 0);
    if (chunk.length > 0 && chunkBytes + groupBytes > maxChunkBytes) {
      chunks.push(chunk);
      chunk = [];
      chunkBytes = 0;
    }
    chunk.push(...group);
    chunkBytes += groupBytes;
  }
  if (chunk.length > 0) {
    chunks.push(chunk);
  }
  return chunks;
}

function chunkPathsForGitCheckIgnore(relativePaths: ReadonlyArray<string>): string[][] {
  return chunkPathsByByteBudget(relativePaths, GIT_CHECK_IGNORE_MAX_STDIN_BYTES);
}

function parseGitRemoteVerboseOutput(
  output: string,
): Map<string, { url?: string; pushUrl?: string }> {
  const remotes = new Map<string, { url?: string; pushUrl?: string }>();
  for (const line of output.split("\n")) {
    const trimmed = line.trim();
    if (trimmed.length === 0) {
      continue;
    }

    const match = /^(\S+)\s+(\S+)\s+\((fetch|push)\)$/.exec(trimmed);
    if (!match) {
      continue;
    }

    const name = match[1];
    const url = match[2];
    const direction = match[3];
    if (!name || !url || !direction) {
      continue;
    }
    const remote = remotes.get(name) ?? {};
    if (direction === "fetch") {
      remote.url = url;
    } else {
      remote.pushUrl = url;
    }
    remotes.set(name, remote);
  }
  return remotes;
}

const ZERO_OID_PATTERN = /^0+$/u;
// Regular file blobs only; symlinks (120000) and gitlinks (160000) are flagged
// so selective revert refuses to touch them.
const SUPPORTED_CHECKPOINT_ENTRY_MODES = new Set(["000000", "100644", "100755"]);

interface RawCheckpointEntry {
  readonly path: string;
  readonly fromOid: string | null;
  readonly toOid: string | null;
  readonly hasUnsupportedMode: boolean;
  readonly fromMode: string;
  readonly toMode: string;
}

// Parses `git diff-tree -r -z --no-renames` output: NUL-separated pairs of
// ":<srcmode> <dstmode> <srcoid> <dstoid> <status>" followed by the path.
function parseDiffTreeEntries(stdout: string): RawCheckpointEntry[] {
  const tokens = stdout.split("\0").filter((token) => token.length > 0);
  const entries: RawCheckpointEntry[] = [];

  for (let index = 0; index + 1 < tokens.length; index += 2) {
    const meta = tokens[index];
    const entryPath = tokens[index + 1];
    if (!meta?.startsWith(":") || !entryPath) {
      continue;
    }
    const [srcMode = "", dstMode = "", srcOid = "", dstOid = ""] = meta.slice(1).split(" ");
    if (srcOid.length < 40 || dstOid.length < 40) {
      continue;
    }
    entries.push({
      path: entryPath,
      fromOid: ZERO_OID_PATTERN.test(srcOid) ? null : srcOid,
      toOid: ZERO_OID_PATTERN.test(dstOid) ? null : dstOid,
      hasUnsupportedMode:
        !SUPPORTED_CHECKPOINT_ENTRY_MODES.has(srcMode) ||
        !SUPPORTED_CHECKPOINT_ENTRY_MODES.has(dstMode),
      fromMode: srcMode,
      toMode: dstMode,
    });
  }

  return entries;
}

// Snapshot commits are parentless, so the commit HEAD pointed at when the
// snapshot was taken rides along as a trailer. Diffs use it to tell edits made
// in the checkout apart from history that moved HEAD (a merge, a checkout).
const CHECKPOINT_HEAD_TRAILER = "threadlines-head";
// A repository's checkouts share its refs, so a snapshot says which one it
// was taken in (checkoutId). A thread can move to another checkout between
// turns, and a revert must never apply one checkout's snapshots to another
// (checkpointCheckouts).
const CHECKPOINT_CHECKOUT_TRAILER = "threadlines-checkout";

function checkpointCommitMessage(
  checkpointRef: string,
  headCommit: string | null,
  checkoutId: string | null,
): string {
  const subject = `threadlines checkpoint ref=${checkpointRef}`;
  const trailers = [
    ...(headCommit === null ? [] : [`${CHECKPOINT_HEAD_TRAILER}: ${headCommit}`]),
    // A trailer is one line: a worktree whose name can't be one goes unrecorded.
    ...(checkoutId === null || /[\r\n]/u.test(checkoutId)
      ? []
      : [`${CHECKPOINT_CHECKOUT_TRAILER}: ${checkoutId}`]),
  ];
  return trailers.length === 0 ? subject : `${subject}\n\n${trailers.join("\n")}`;
}

interface CheckpointCommitMetadata {
  /** HEAD when the snapshot was taken; null on an unborn branch or for older snapshots. */
  readonly head: string | null;
  /** The checkout the snapshot was taken in (checkoutId); null for older snapshots. */
  readonly checkout: string | null;
  /** Committer time of the snapshot commit, in epoch seconds. */
  readonly capturedAtSeconds: number | null;
}

// Parses `git cat-file commit` output for a snapshot commit.
function parseCheckpointCommitMetadata(raw: string): CheckpointCommitMetadata {
  const separator = raw.indexOf("\n\n");
  const headers = separator === -1 ? raw : raw.slice(0, separator);
  const body = separator === -1 ? "" : raw.slice(separator + 2);
  const committer = /^committer .* (\d+) [+-]\d{4}$/mu.exec(headers);
  const trailer = new RegExp(`^${CHECKPOINT_HEAD_TRAILER}: ([0-9a-f]{40,64})$`, "mu").exec(body);
  const checkout = new RegExp(`^${CHECKPOINT_CHECKOUT_TRAILER}: (.+)$`, "mu").exec(body);
  return {
    head: trailer?.[1] ?? null,
    checkout: checkout?.[1] ?? null,
    capturedAtSeconds: committer?.[1] === undefined ? null : Number(committer[1]),
  };
}

// Parses `git diff --numstat -z`: "<add>\t<del>\t<path>\0", or for a rename
// "<add>\t<del>\t\0<old>\0<new>\0". Binary files report "-" and count as zero.
// A rename is keyed by its new path, as the patch parser names it, and keeps
// its old one in `previousPath`.
function parseNumstatEntries(stdout: string): VcsDriver.VcsCheckpointFileStat[] {
  const tokens = stdout.split("\0");
  const entries: VcsDriver.VcsCheckpointFileStat[] = [];
  let index = 0;
  while (index < tokens.length) {
    const match = /^(-|\d+)\t(-|\d+)\t(.*)$/su.exec(tokens[index] ?? "");
    index += 1;
    if (!match) {
      continue;
    }
    let entryPath = match[3] ?? "";
    let previousPath: string | undefined;
    if (entryPath.length === 0) {
      previousPath = tokens[index];
      entryPath = tokens[index + 1] ?? "";
      index += 2;
    }
    if (entryPath.length === 0) {
      continue;
    }
    entries.push({
      path: entryPath,
      ...(previousPath ? { previousPath } : {}),
      additions: match[1] === "-" ? 0 : Number(match[1]),
      deletions: match[2] === "-" ? 0 : Number(match[2]),
    });
  }
  return entries;
}

// Wraps a repo-relative path so git treats it verbatim (no glob expansion).
function literalPathspec(relativePath: string): string {
  return `:(literal)${relativePath}`;
}

const gitCommand = (
  process: VcsProcess.VcsProcessShape,
  operation: string,
  cwd: string,
  args: ReadonlyArray<string>,
  options?: {
    readonly stdin?: string;
    readonly env?: NodeJS.ProcessEnv;
    readonly allowNonZeroExit?: boolean;
    readonly timeoutMs?: number;
    readonly maxOutputBytes?: number;
    readonly appendTruncationMarker?: boolean;
    readonly stdoutEncoding?: "utf8" | "base64";
  },
) =>
  process.run({
    operation,
    command: "git",
    args: ["-C", cwd, ...args],
    cwd,
    spawnCwd: globalThis.process.cwd(),
    ...(options?.stdin !== undefined ? { stdin: options.stdin } : {}),
    // Merged onto the parent env by the process runner; git must fail fast
    // instead of prompting for credentials on a terminal we do not have, and
    // read-only queries must not contend on .git/index.lock.
    env: { GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0", ...options?.env },
    ...(options?.allowNonZeroExit !== undefined
      ? { allowNonZeroExit: options.allowNonZeroExit }
      : {}),
    ...(options?.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    ...(options?.maxOutputBytes !== undefined ? { maxOutputBytes: options.maxOutputBytes } : {}),
    ...(options?.appendTruncationMarker !== undefined
      ? { appendTruncationMarker: options.appendTruncationMarker }
      : {}),
    ...(options?.stdoutEncoding !== undefined ? { stdoutEncoding: options.stdoutEncoding } : {}),
  });

const WINDOWS_NO_LAZY_FETCH: ReadonlyArray<string> =
  process.platform === "win32" ? ["--no-lazy-fetch"] : [];
const MAX_IGNORED_TRACKED_CACHE = 16;
const MAX_LATEST_GITIGNORE_CACHE = 32;
const IGNORED_TRACKED_RACY_WINDOW_MS = 2_000;
const GIT_CUSTOM_EXCLUDES_PATTERN = /\bexcludesfile\b|\[include(?:If)?\b/iu;

const normalizeDirCacheKey = (dir: string): string => {
  const slashes = dir.replaceAll("\\", "/");
  const trimmed =
    slashes.length > 1 && !/^[A-Za-z]:\/$/u.test(slashes) ? slashes.replace(/\/+$/u, "") : slashes;
  return /^[A-Za-z]:\//u.test(trimmed)
    ? `${trimmed[0]!.toLowerCase()}${trimmed.slice(1)}`
    : trimmed;
};

const hasGitConfigOrIndexEnvOverrides = (): boolean =>
  Boolean(
    process.env.GIT_INDEX_FILE ||
    process.env.GIT_CONFIG_GLOBAL ||
    process.env.GIT_CONFIG_SYSTEM ||
    process.env.GIT_CONFIG_PARAMETERS ||
    process.env.GIT_CONFIG_COUNT ||
    process.env.GIT_CONFIG_NOSYSTEM,
  );

interface CachedIgnoredTrackedEntry {
  readonly fingerprint: string;
  readonly paths: ReadonlyArray<string>;
}

export const makeVcsDriverShape = Effect.fn("makeGitVcsDriverShape")(function* (options?: {
  readonly speculativeCommitTree?: boolean;
}) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const vcsProcess = yield* VcsProcess.VcsProcess;
  const serverSettings = yield* Effect.serviceOption(ServerSettingsService);
  const scratchIndexes = yield* makeScratchIndexes;
  const fastRefs = yield* makeGitFastRefs;
  const latestGitignorePathsByDir = new Map<string, ReadonlyArray<string>>();
  const ignoredTrackedCache = new Map<string, CachedIgnoredTrackedEntry>();

  const rememberLatestGitignores = (
    gitDirKey: string,
    gitignorePaths: ReadonlyArray<string> | null,
  ): void => {
    if (gitignorePaths === null) {
      latestGitignorePathsByDir.delete(gitDirKey);
      return;
    }
    if (latestGitignorePathsByDir.has(gitDirKey)) {
      latestGitignorePathsByDir.delete(gitDirKey);
    } else if (latestGitignorePathsByDir.size >= MAX_LATEST_GITIGNORE_CACHE) {
      const oldest = latestGitignorePathsByDir.keys().next().value;
      if (oldest !== undefined) latestGitignorePathsByDir.delete(oldest);
    }
    latestGitignorePathsByDir.set(gitDirKey, gitignorePaths);
  };

  const rememberIgnoredTracked = (gitDirKey: string, entry: CachedIgnoredTrackedEntry): void => {
    if (ignoredTrackedCache.has(gitDirKey)) {
      ignoredTrackedCache.delete(gitDirKey);
    } else if (ignoredTrackedCache.size >= MAX_IGNORED_TRACKED_CACHE) {
      const oldest = ignoredTrackedCache.keys().next().value;
      if (oldest !== undefined) ignoredTrackedCache.delete(oldest);
    }
    ignoredTrackedCache.set(gitDirKey, entry);
  };

  const statFingerprintToken = (
    filePath: string,
    required: boolean,
    nowMs: number,
  ): Effect.Effect<{ readonly token: string; readonly racy: boolean } | null> =>
    fileSystem.stat(filePath).pipe(
      Effect.map((info) => {
        const mtimeMs = Option.map(info.mtime, (date) => date.getTime()).pipe(
          Option.getOrElse(() => 0),
        );
        const ino = Option.getOrUndefined(info.ino);
        return {
          token: `p:${mtimeMs}:${info.size}:${ino ?? ""}`,
          racy: nowMs - mtimeMs <= IGNORED_TRACKED_RACY_WINDOW_MS,
        };
      }),
      Effect.catch((error) =>
        Effect.succeed(
          !required && error.reason._tag === "NotFound" ? { token: "m", racy: false } : null,
        ),
      ),
    );

  const computeIgnoredTrackedFingerprint = (
    dirs: { readonly toplevel: string; readonly gitDir: string; readonly gitCommonDir: string },
    gitignorePaths: ReadonlyArray<string>,
  ) =>
    Effect.gen(function* () {
      const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
      const homeDir = nodeOs.homedir();
      const xdgConfigHome =
        process.env.XDG_CONFIG_HOME && process.env.XDG_CONFIG_HOME.trim().length > 0
          ? process.env.XDG_CONFIG_HOME
          : path.join(homeDir, ".config");
      const targets: ReadonlyArray<{ readonly filePath: string; readonly required: boolean }> = [
        { filePath: path.join(dirs.gitDir, "index"), required: true },
        { filePath: path.join(dirs.gitCommonDir, "info", "exclude"), required: false },
        { filePath: path.join(dirs.gitCommonDir, "config"), required: false },
        { filePath: path.join(dirs.gitDir, "config.worktree"), required: false },
        { filePath: path.join(homeDir, ".gitconfig"), required: false },
        { filePath: path.join(xdgConfigHome, "git", "config"), required: false },
        { filePath: path.join(xdgConfigHome, "git", "ignore"), required: false },
        ...gitignorePaths.map((rel) => ({
          filePath: path.join(dirs.toplevel, ...rel.split("/")),
          required: true,
        })),
      ];
      const stats = yield* Effect.forEach(
        targets,
        (target) => statFingerprintToken(target.filePath, target.required, nowMs),
        { concurrency: "unbounded" },
      );
      if (stats.some((entry) => entry === null)) {
        return null;
      }
      const tokens = stats.map((entry) => entry!.token);
      const anyRacy = stats.some((entry) => entry!.racy);
      return {
        fingerprint: `${gitignorePaths.join("\0")}\x1f${tokens.join("|")}`,
        anyRacy,
        configPaths: [
          path.join(dirs.gitCommonDir, "config"),
          path.join(dirs.gitDir, "config.worktree"),
          path.join(homeDir, ".gitconfig"),
          path.join(xdgConfigHome, "git", "config"),
        ] as const,
      };
    });

  const hasCustomExcludesDirective = (configPaths: ReadonlyArray<string>): Effect.Effect<boolean> =>
    Effect.forEach(
      configPaths,
      (configPath) =>
        fileSystem.readFileString(configPath).pipe(
          Effect.map((text) => GIT_CUSTOM_EXCLUDES_PATTERN.test(text)),
          Effect.catch((error) => Effect.succeed(error.reason._tag !== "NotFound")),
        ),
      { concurrency: "unbounded" },
    ).pipe(Effect.map((flags) => flags.some(Boolean)));

  const canUseBatchReader: Effect.Effect<boolean> = Option.match(serverSettings, {
    onNone: () => Effect.succeed(true),
    onSome: (service) =>
      service.readStored.pipe(
        Effect.map((settings) => {
          const configured = settings.gitBinaryPath.trim();
          return configured.length === 0 || configured === "git";
        }),
        Effect.orElseSucceed(() => false),
      ),
  });
  const capabilities = {
    kind: "git" as const,
    supportsWorktrees: true,
    supportsBookmarks: false,
    supportsAtomicSnapshot: false,
    supportsPushDefaultRemote: true,
    ignoreClassifier: "native" as const,
  };

  const isInsideWorkTree: VcsDriver.VcsDriverShape["isInsideWorkTree"] = (cwd) =>
    gitCommand(
      vcsProcess,
      "GitVcsDriver.isInsideWorkTree",
      cwd,
      ["rev-parse", "--is-inside-work-tree"],
      {
        allowNonZeroExit: true,
        timeoutMs: 5_000,
        maxOutputBytes: 4_096,
      },
    ).pipe(Effect.map((result) => result.exitCode === 0 && result.stdout.trim() === "true"));

  const execute: VcsDriver.VcsDriverShape["execute"] = (input) =>
    gitCommand(vcsProcess, input.operation, input.cwd, input.args, {
      ...(input.stdin !== undefined ? { stdin: input.stdin } : {}),
      ...(input.env !== undefined ? { env: input.env } : {}),
      ...(input.allowNonZeroExit !== undefined ? { allowNonZeroExit: input.allowNonZeroExit } : {}),
      ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
      ...(input.maxOutputBytes !== undefined ? { maxOutputBytes: input.maxOutputBytes } : {}),
      ...(input.appendTruncationMarker !== undefined
        ? { appendTruncationMarker: input.appendTruncationMarker }
        : {}),
    });

  const detectRepository: VcsDriver.VcsDriverShape["detectRepository"] = Effect.fn(
    "detectRepository",
  )(function* (cwd) {
    if (
      (yield* checkoutPresence(cwd).pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem),
      )) === "missing"
    ) {
      return null;
    }
    // One process answers all three. Git exits non-zero inside `.git`, in a
    // bare repository and outside any repository: none is a work tree.
    const result = yield* gitCommand(
      vcsProcess,
      "GitVcsDriver.detectRepository",
      cwd,
      ["rev-parse", "--is-inside-work-tree", "--show-toplevel", "--git-common-dir"],
      {
        allowNonZeroExit: true,
        timeoutMs: 5_000,
        maxOutputBytes: 16_384,
      },
    );
    const [insideWorkTree, root, gitCommonDir] = result.stdout.split(/\r?\n/);
    const rootPath = root?.trim() ?? "";
    if (result.exitCode !== 0 || insideWorkTree?.trim() !== "true" || rootPath.length === 0) {
      return null;
    }

    return {
      kind: "git" as const,
      rootPath,
      metadataPath: gitCommonDir?.trim() || null,
      freshness: yield* nowFreshness(),
    };
  });

  const listWorkspaceFiles: VcsDriver.VcsDriverShape["listWorkspaceFiles"] = (cwd) =>
    gitCommand(
      vcsProcess,
      "GitVcsDriver.listWorkspaceFiles",
      cwd,
      [
        ...WINDOWS_NO_LAZY_FETCH,
        ...WORKSPACE_GIT_HARDENED_CONFIG_ARGS,
        "ls-files",
        "--cached",
        "--others",
        "--exclude-standard",
        "-z",
      ],
      {
        allowNonZeroExit: true,
        timeoutMs: 20_000,
        maxOutputBytes: WORKSPACE_FILES_MAX_OUTPUT_BYTES,
        appendTruncationMarker: true,
      },
    ).pipe(
      Effect.flatMap((result) =>
        result.exitCode === 0
          ? Effect.gen(function* () {
              const freshness = yield* nowFreshness();
              const paths = splitNullSeparatedPaths(result.stdout, result.stdoutTruncated);
              const dirs = yield* fastRefs.resolveGitDirsFast(cwd);
              if (dirs !== null) {
                const dirKey = normalizeDirCacheKey(dirs.gitDir);
                if (result.stdoutTruncated) {
                  rememberLatestGitignores(dirKey, null);
                } else {
                  const gitignorePaths = paths
                    .filter((entry) => entry === ".gitignore" || entry.endsWith("/.gitignore"))
                    .toSorted();
                  rememberLatestGitignores(dirKey, gitignorePaths);
                }
              }
              return {
                paths,
                truncated: result.stdoutTruncated,
                freshness,
              };
            })
          : Effect.fail(
              new VcsProcessExitError({
                operation: "GitVcsDriver.listWorkspaceFiles",
                command: "git ls-files",
                cwd,
                exitCode: result.exitCode,
                detail: result.stderr.trim() || "git ls-files failed",
              }),
            ),
      ),
    );

  const listIgnoredTrackedPaths: NonNullable<
    VcsDriver.VcsDriverShape["listIgnoredTrackedPaths"]
  > = (cwd) =>
    Effect.gen(function* () {
      const dirs = hasGitConfigOrIndexEnvOverrides()
        ? null
        : yield* fastRefs.resolveGitDirsFast(cwd);
      const dirKey = dirs !== null ? normalizeDirCacheKey(dirs.gitDir) : null;
      if (dirs !== null && dirKey !== null) {
        const cached = ignoredTrackedCache.get(dirKey);
        const knownGitignores = latestGitignorePathsByDir.get(dirKey);
        if (cached !== undefined && knownGitignores !== undefined) {
          const check = yield* computeIgnoredTrackedFingerprint(dirs, knownGitignores);
          if (check !== null && !check.anyRacy && check.fingerprint === cached.fingerprint) {
            return cached.paths;
          }
        }
      }

      const result = yield* gitCommand(
        vcsProcess,
        "GitVcsDriver.listIgnoredTrackedPaths",
        cwd,
        [
          ...WINDOWS_NO_LAZY_FETCH,
          ...WORKSPACE_GIT_HARDENED_CONFIG_ARGS,
          "ls-files",
          "--cached",
          "--ignored",
          "--exclude-standard",
          "-z",
        ],
        {
          allowNonZeroExit: true,
          timeoutMs: 20_000,
          maxOutputBytes: WORKSPACE_FILES_MAX_OUTPUT_BYTES,
          appendTruncationMarker: true,
        },
      );

      if (result.exitCode !== 0 || result.stdoutTruncated) {
        return yield* new VcsProcessExitError({
          operation: "GitVcsDriver.listIgnoredTrackedPaths",
          command: "git ls-files --cached --ignored",
          cwd,
          exitCode: result.exitCode,
          detail: result.stdoutTruncated
            ? "git ls-files --cached --ignored output truncated"
            : result.stderr.trim() || "git ls-files --cached --ignored failed",
        });
      }

      const ignoredPaths = splitNullSeparatedPaths(result.stdout, false);
      if (dirs !== null && dirKey !== null) {
        const latestGitignores = latestGitignorePathsByDir.get(dirKey);
        const ignoresAGitignore = ignoredPaths.some(
          (entry) => entry === ".gitignore" || entry.endsWith("/.gitignore"),
        );
        if (latestGitignores !== undefined && !ignoresAGitignore) {
          const snapshot = yield* computeIgnoredTrackedFingerprint(dirs, latestGitignores);
          if (snapshot !== null && !(yield* hasCustomExcludesDirective(snapshot.configPaths))) {
            rememberIgnoredTracked(dirKey, {
              fingerprint: snapshot.fingerprint,
              paths: ignoredPaths,
            });
          }
        }
      }
      return ignoredPaths;
    });

  const listRemotes: VcsDriver.VcsDriverShape["listRemotes"] = Effect.fn("listRemotes")(
    function* (cwd) {
      const result = yield* gitCommand(
        vcsProcess,
        "GitVcsDriver.listRemotes",
        cwd,
        ["remote", "-v"],
        {
          allowNonZeroExit: true,
          timeoutMs: 5_000,
          maxOutputBytes: 64 * 1024,
        },
      );

      if (result.exitCode !== 0) {
        return yield* new VcsProcessExitError({
          operation: "GitVcsDriver.listRemotes",
          command: "git remote -v",
          cwd,
          exitCode: result.exitCode,
          detail: result.stderr.trim() || "git remote -v failed",
        });
      }

      const parsed = parseGitRemoteVerboseOutput(result.stdout);
      const remotes = Array.from(parsed.entries()).flatMap(([name, remote]) => {
        if (!remote.url) {
          return [];
        }
        return [
          {
            name,
            url: remote.url,
            pushUrl: remote.pushUrl ? Option.some(remote.pushUrl) : Option.none(),
            isPrimary: name === "origin",
          },
        ];
      });

      return {
        remotes,
        freshness: yield* nowFreshness(),
      };
    },
  );

  const filterIgnoredPaths: VcsDriver.VcsDriverShape["filterIgnoredPaths"] = Effect.fn(
    "filterIgnoredPaths",
  )(function* (cwd, relativePaths) {
    if (relativePaths.length === 0) {
      return relativePaths;
    }

    const ignoredPaths = new Set<string>();
    const chunks = chunkPathsForGitCheckIgnore(relativePaths);

    for (const chunk of chunks) {
      const result = yield* gitCommand(
        vcsProcess,
        "GitVcsDriver.filterIgnoredPaths",
        cwd,
        [...WORKSPACE_GIT_HARDENED_CONFIG_ARGS, "check-ignore", "--no-index", "-z", "--stdin"],
        {
          stdin: `${chunk.join("\0")}\0`,
          allowNonZeroExit: true,
          timeoutMs: 20_000,
          maxOutputBytes: WORKSPACE_FILES_MAX_OUTPUT_BYTES,
          appendTruncationMarker: true,
        },
      );

      if (result.exitCode !== 0 && result.exitCode !== 1) {
        return yield* new VcsProcessExitError({
          operation: "GitVcsDriver.filterIgnoredPaths",
          command: "git check-ignore",
          cwd,
          exitCode: result.exitCode,
          detail: result.stderr.trim() || "git check-ignore failed",
        });
      }

      for (const ignoredPath of splitNullSeparatedPaths(result.stdout, result.stdoutTruncated)) {
        ignoredPaths.add(ignoredPath);
      }
    }

    if (ignoredPaths.size === 0) {
      return relativePaths;
    }

    return relativePaths.filter((relativePath) => !ignoredPaths.has(relativePath));
  });

  const initRepository: VcsDriver.VcsDriverShape["initRepository"] = (input) =>
    gitCommand(vcsProcess, "GitVcsDriver.initRepository", input.cwd, ["init"], {
      timeoutMs: 10_000,
      maxOutputBytes: 64 * 1024,
    }).pipe(
      Effect.asVoid,
      Effect.catchTag("VcsProcessExitError", (error) =>
        input.offerGitSetup === true && error.detail === GIT_NOT_SET_UP_ON_MAC
          ? vcsProcess
              .run({
                operation: error.operation,
                command: "/usr/bin/xcode-select",
                args: ["--install"],
                cwd: input.cwd,
                timeoutMs: 10_000,
              })
              .pipe(
                Effect.matchEffect({
                  onFailure: () => Effect.fail(error),
                  onSuccess: () =>
                    Effect.fail(
                      new VcsProcessExitError({
                        operation: error.operation,
                        command: error.command,
                        cwd: error.cwd,
                        exitCode: error.exitCode,
                        detail: GIT_SETUP_OPENED_ON_MAC,
                      }),
                    ),
                }),
              )
          : Effect.fail(error),
      ),
    );

  const resolveHeadCommit = (cwd: string) =>
    Effect.gen(function* () {
      const fast = yield* fastRefs.resolveHeadCommitFast(cwd);
      if (fast !== undefined) {
        return fast.headCommit;
      }
      const result = yield* execute({
        operation: "GitVcsDriver.checkpoints.resolveHeadCommit",
        cwd,
        args: ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"],
        allowNonZeroExit: true,
      });
      if (result.exitCode !== 0) {
        return null;
      }
      const commit = result.stdout.trim();
      if (commit.length === 0) {
        return null;
      }
      const dirs = yield* fastRefs.resolveGitDirsFast(cwd);
      if (dirs !== null) {
        fastRefs.rememberKnownCommit(dirs.gitCommonDir, commit);
      }
      return commit;
    });

  const hasHeadCommit = (cwd: string) =>
    execute({
      operation: "GitVcsDriver.checkpoints.hasHeadCommit",
      cwd,
      args: ["rev-parse", "--verify", "HEAD"],
      allowNonZeroExit: true,
    }).pipe(Effect.map((result) => result.exitCode === 0));

  const resolveCheckpointCommit = (cwd: string, checkpointRef: string) =>
    execute({
      operation: "GitVcsDriver.checkpoints.resolveCheckpointCommit",
      cwd,
      args: ["rev-parse", "--verify", "--quiet", `${checkpointRef}^{commit}`],
      allowNonZeroExit: true,
    }).pipe(
      Effect.map((result) => {
        if (result.exitCode !== 0) {
          return null;
        }
        const commit = result.stdout.trim();
        return commit.length > 0 ? commit : null;
      }),
    );

  // Which checkout of its repository `cwd` is in: `.` for the main one, else
  // its worktree's place under the repository's git folder
  // (`worktrees/<name>`). Unlike its path, that survives the folder being
  // renamed or moved, and reads the same through a symlink. Null when git
  // can't say (a folder that is gone, a git too old for `--path-format`):
  // the snapshot then records nothing, as older ones do.
  const resolveCheckoutId = (cwd: string) =>
    Effect.gen(function* () {
      const fastDirs = yield* fastRefs.resolveGitDirsFast(cwd);
      if (fastDirs !== null) {
        return fastDirs.checkoutId;
      }
      const result = yield* execute({
        operation: "GitVcsDriver.checkpoints.resolveCheckoutId",
        cwd,
        args: ["rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir"],
        allowNonZeroExit: true,
      });
      const [gitDir, commonDir] = result.exitCode === 0 ? result.stdout.split(/\r?\n/u) : [];
      if (!gitDir || !commonDir) {
        return null;
      }
      const place = nodePath.relative(commonDir, gitDir).replaceAll("\\", "/");
      return place.length === 0 ? "." : place;
    });

  const readCheckpointMetadata = (cwd: string, checkpointRef: string) =>
    Effect.gen(function* () {
      const fastDirs = yield* fastRefs.resolveGitDirsFast(cwd);
      if (fastDirs !== null && (yield* canUseBatchReader)) {
        const oid = yield* fastRefs.resolveRefOidFast(fastDirs, checkpointRef);
        if (oid === null) {
          return null;
        }
        if (typeof oid === "string") {
          const batch = yield* Effect.promise(() =>
            batchReadGitObjects({
              gitCommonDir: fastDirs.gitCommonDir,
              specs: [`${oid}^{commit}`],
              maxBytesPerObject: 64 * 1024,
            }),
          );
          const entry = batch?.[0];
          if (entry !== undefined) {
            if (entry.kind === "found" && entry.type === "commit") {
              return parseCheckpointCommitMetadata(entry.body.toString("utf8"));
            }
            if (entry.kind === "missing") {
              return null;
            }
          }
        }
      }
      const result = yield* execute({
        operation: "GitVcsDriver.checkpoints.readCheckpointMetadata",
        cwd,
        args: [...WINDOWS_NO_LAZY_FETCH, "cat-file", "commit", `${checkpointRef}^{commit}`],
        allowNonZeroExit: true,
        maxOutputBytes: 64 * 1024,
      });
      return result.exitCode === 0 ? parseCheckpointCommitMetadata(result.stdout) : null;
    });

  // Paths whose content differs between two tree-ish revisions, renames split
  // into their two sides.
  const listChangedPaths = (cwd: string, fromRevision: string, toRevision: string) =>
    execute({
      operation: "GitVcsDriver.checkpoints.listChangedPaths",
      cwd,
      args: [
        ...(process.platform === "win32" ? ["--no-lazy-fetch"] : []),
        "diff-tree",
        "--no-ext-diff",
        "--no-textconv",
        "-r",
        "-z",
        "--no-renames",
        "--name-only",
        fromRevision,
        toRevision,
      ],
      maxOutputBytes: CHECKPOINT_ENTRIES_MAX_OUTPUT_BYTES,
    }).pipe(
      Effect.map((result) =>
        result.stdoutTruncated ? null : new Set(splitNullSeparatedPaths(result.stdout, false)),
      ),
    );

  // Pairs each path with its rename partner between two revisions (as plain
  // `git diff` detects renames), so a diff scoped to the path still sees the
  // rename instead of an added file.
  const groupPathsWithRenamePartners = Effect.fn(
    "GitVcsDriver.checkpoints.groupPathsWithRenamePartners",
  )(function* (
    cwd: string,
    fromRevision: string,
    toRevision: string,
    paths: ReadonlyArray<string>,
  ) {
    const result = yield* execute({
      operation: "GitVcsDriver.checkpoints.groupPathsWithRenamePartners",
      cwd,
      args: ["diff", "--name-status", "-z", "--no-ext-diff", fromRevision, toRevision],
      maxOutputBytes: CHECKPOINT_ENTRIES_MAX_OUTPUT_BYTES,
    });
    const partners = new Map<string, string>();
    if (!result.stdoutTruncated) {
      const tokens = result.stdout.split("\0");
      let index = 0;
      while (index < tokens.length) {
        const status = tokens[index] ?? "";
        if (status.startsWith("R") || status.startsWith("C")) {
          const source = tokens[index + 1] ?? "";
          const target = tokens[index + 2] ?? "";
          if (status.startsWith("R") && source.length > 0 && target.length > 0) {
            partners.set(source, target);
            partners.set(target, source);
          }
          index += 3;
        } else {
          index += 2;
        }
      }
    }
    const grouped = new Set<string>();
    const groups: string[][] = [];
    for (const path of paths) {
      if (grouped.has(path)) {
        continue;
      }
      const partner = partners.get(path);
      const group = partner === undefined || grouped.has(partner) ? [path] : [path, partner];
      for (const member of group) {
        grouped.add(member);
      }
      groups.push(group);
    }
    return groups;
  });

  // Paths touched by commits made in this checkout since `sinceSeconds`, read
  // from HEAD's reflog, which only this checkout writes. `commit` entries
  // (amend and a hand-finished merge included) and `revert` create new work
  // here; merges, pulls, rebases, cherry-picks, checkouts and resets only move
  // HEAD through history that already existed. Merge commits contribute just
  // the paths their resolution changed (`--cc`). Null when the reflog cannot
  // vouch for the window -- logging disabled, no entry since the snapshot even
  // though HEAD moved, or more entries than we read -- or the answer is too
  // large to trust.
  const listPathsCommittedSince = Effect.fn("GitVcsDriver.checkpoints.listPathsCommittedSince")(
    function* (cwd: string, sinceSeconds: number) {
      const operation = "GitVcsDriver.checkpoints.listPathsCommittedSince";
      const reflogResult = yield* execute({
        operation,
        cwd,
        args: [
          "log",
          "--walk-reflogs",
          "--format=%H%x09%gd%x09%gs",
          "--date=unix",
          `--max-count=${CHECKPOINT_REFLOG_MAX_ENTRIES}`,
          "HEAD",
        ],
        allowNonZeroExit: true,
        maxOutputBytes: CHECKPOINT_ENTRIES_MAX_OUTPUT_BYTES,
      });
      if (reflogResult.exitCode !== 0 || reflogResult.stdoutTruncated) {
        return null;
      }

      // Newest first. Each entry's older neighbor is the HEAD it replaced.
      const entries = reflogResult.stdout.split("\n").flatMap((line) => {
        const [commit = "", selector = "", ...subjectParts] = line.split("\t");
        const movedAt = Number(/@\{(\d+)\}$/u.exec(selector)?.[1]);
        return commit.length > 0 && Number.isFinite(movedAt)
          ? [{ commit, movedAt, subject: subjectParts.join("\t") }]
          : [];
      });
      const windowEnd = entries.findIndex((entry) => entry.movedAt < sinceSeconds);
      const inWindow = windowEnd === -1 ? entries : entries.slice(0, windowEnd);
      if (
        inWindow.length === 0 ||
        (windowEnd === -1 && entries.length >= CHECKPOINT_REFLOG_MAX_ENTRIES)
      ) {
        return null;
      }

      // One `diff-tree --stdin` line per commit made here. An amend is
      // compared with the commit it replaced rather than its parent, so an
      // amend that takes a change back out still counts that file.
      const diffLines: string[] = [];
      inWindow.forEach((entry, index) => {
        if (!/^(?:commit(?: \([a-z]+\))?|revert): /u.test(entry.subject)) {
          return;
        }
        const replaced = entries[index + 1]?.commit;
        diffLines.push(
          entry.subject.startsWith("commit (amend): ") && replaced !== undefined
            ? `${entry.commit} ${replaced}`
            : entry.commit,
        );
      });
      if (diffLines.length === 0) {
        return new Set<string>();
      }

      const pathsResult = yield* execute({
        operation,
        cwd,
        args: [
          "diff-tree",
          "--stdin",
          "-r",
          "-z",
          "--no-renames",
          "--name-only",
          "--no-commit-id",
          "--cc",
          "--root",
        ],
        stdin: `${diffLines.join("\n")}\n`,
        maxOutputBytes: CHECKPOINT_ENTRIES_MAX_OUTPUT_BYTES,
      });
      return pathsResult.stdoutTruncated
        ? null
        : new Set(splitNullSeparatedPaths(pathsResult.stdout, false));
    },
  );

  // Checkpoint snapshots store repository-root-relative paths; selective
  // restore operations anchor path arguments at the worktree toplevel so a
  // session cwd inside a subdirectory still addresses the right files.
  const resolveWorktreeToplevel = (cwd: string) =>
    execute({
      operation: "GitVcsDriver.checkpoints.resolveWorktreeToplevel",
      cwd,
      args: ["rev-parse", "--show-toplevel"],
    }).pipe(Effect.map((result) => result.stdout.trim()));

  const isInsideToplevel = (toplevel: string, absolutePath: string) => {
    const relativePath = nodePath.relative(toplevel, absolutePath);
    return (
      relativePath === "" || (!relativePath.startsWith("..") && !nodePath.isAbsolute(relativePath))
    );
  };

  const parseRefListing = (stdout: string): ReadonlyArray<string> =>
    stdout
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.length > 0);

  const migrateLegacyCheckpointRefs = Effect.fn(
    "GitVcsDriver.checkpoints.migrateLegacyCheckpointRefs",
  )(function* (cwd: string) {
    const operation = "GitVcsDriver.checkpoints.migrateLegacyCheckpointRefs";
    const legacyListing = yield* execute({
      operation,
      cwd,
      args: [
        ...WINDOWS_NO_LAZY_FETCH,
        "for-each-ref",
        "--format=%(refname) %(objectname)",
        LEGACY_CHECKPOINT_REFS_PREFIX,
      ],
      allowNonZeroExit: true,
      maxOutputBytes: CHECKPOINT_MIGRATION_MAX_OUTPUT_BYTES,
    });
    if (legacyListing.exitCode !== 0) {
      return;
    }
    const legacyRefs = parseRefListing(legacyListing.stdout).flatMap((line) => {
      const [refName = "", objectId = ""] = line.split(" ");
      return refName.startsWith(`${LEGACY_CHECKPOINT_REFS_PREFIX}/`) && objectId.length >= 40
        ? [{ refName, objectId }]
        : [];
    });
    if (legacyRefs.length === 0) {
      return;
    }

    const currentListing = yield* execute({
      operation,
      cwd,
      args: [
        ...WINDOWS_NO_LAZY_FETCH,
        "for-each-ref",
        "--format=%(refname)",
        CHECKPOINT_REFS_PREFIX,
      ],
      maxOutputBytes: CHECKPOINT_MIGRATION_MAX_OUTPUT_BYTES,
    });
    const currentRefs = new Set(parseRefListing(currentListing.stdout));

    // Single atomic transaction: rename every legacy ref, but never clobber a
    // ref the current namespace already has (post-rename captures win).
    const commands: string[] = [];
    let migratedCount = 0;
    for (const { refName, objectId } of legacyRefs) {
      const targetRef = `${CHECKPOINT_REFS_PREFIX}${refName.slice(LEGACY_CHECKPOINT_REFS_PREFIX.length)}`;
      if (!currentRefs.has(targetRef)) {
        commands.push(`create ${targetRef} ${objectId}`);
        migratedCount += 1;
      }
      commands.push(`delete ${refName} ${objectId}`);
    }
    yield* execute({
      operation,
      cwd,
      args: ["update-ref", "--stdin"],
      stdin: `${commands.join("\n")}\n`,
      timeoutMs: 30_000,
    });
    yield* Effect.logInfo("migrated legacy checkpoint refs to the threadlines namespace", {
      cwd,
      migrated: migratedCount,
      supersededByCurrentRefs: legacyRefs.length - migratedCount,
    });
  });

  const attemptedLegacyCheckpointMigrations = new Set<string>();

  const ensureLegacyCheckpointRefsMigrated = (cwd: string): Effect.Effect<void> => {
    if (attemptedLegacyCheckpointMigrations.has(cwd)) {
      return Effect.void;
    }
    attemptedLegacyCheckpointMigrations.add(cwd);
    return fastRefs.hasNoLegacyT3CheckpointsFast(cwd).pipe(
      Effect.flatMap((noLegacy) => (noLegacy ? Effect.void : migrateLegacyCheckpointRefs(cwd))),
      Effect.catch((error) =>
        Effect.logWarning("legacy checkpoint ref migration failed; will retry on restart", {
          cwd,
          error: String(error),
        }),
      ),
    );
  };

  const resolveHeadCommitAndTree = (cwd: string) =>
    execute({
      operation: "GitVcsDriver.checkpoints.resolveHeadCommitAndTree",
      cwd,
      args: [
        ...(process.platform === "win32" ? ["--no-lazy-fetch"] : []),
        "rev-parse",
        "--quiet",
        "HEAD^{commit}",
        "HEAD^{tree}",
      ],
      allowNonZeroExit: true,
    }).pipe(
      Effect.map((result) => {
        if (result.exitCode !== 0) {
          return { headCommit: null, headTree: null } as const;
        }
        const [commit, tree] = result.stdout
          .split(/\r?\n/u)
          .map((line) => line.trim())
          .filter((line) => line.length > 0);
        return {
          headCommit: commit && commit.length > 0 ? commit : null,
          headTree: tree && tree.length > 0 ? tree : null,
        } as const;
      }),
    );

  type ResolvedCheckoutDirs = {
    readonly toplevel: string | undefined;
    readonly gitDir: string | undefined;
    readonly gitCommonDir: string | undefined;
    readonly showPrefix: string | undefined;
    readonly checkoutId: string | null;
  };

  const resolveCheckoutDirs = (cwd: string) =>
    execute({
      operation: "GitVcsDriver.checkpoints.resolveCheckoutDirs",
      cwd,
      args: [
        "rev-parse",
        "--path-format=absolute",
        "--show-toplevel",
        "--git-dir",
        "--git-common-dir",
        "--show-prefix",
      ],
      allowNonZeroExit: true,
    }).pipe(
      Effect.flatMap((result): Effect.Effect<ResolvedCheckoutDirs, VcsError> => {
        if (result.exitCode === 0) {
          const lines = result.stdout.split("\n").map((line) => line.replace(/\r$/, ""));
          const [toplevel, gitDir, gitCommonDir] = lines.slice(0, 3);
          if (
            toplevel &&
            gitDir &&
            gitCommonDir &&
            !toplevel.startsWith("--") &&
            nodePath.isAbsolute(toplevel) &&
            nodePath.isAbsolute(gitDir) &&
            nodePath.isAbsolute(gitCommonDir)
          ) {
            const normalizedToplevel = nodePath.normalize(toplevel);
            const normalizedGitDir = nodePath.normalize(gitDir);
            const normalizedGitCommonDir = nodePath.normalize(gitCommonDir);
            const place = nodePath
              .relative(normalizedGitCommonDir, normalizedGitDir)
              .replaceAll("\\", "/");
            return Effect.succeed({
              toplevel: normalizedToplevel,
              gitDir: normalizedGitDir,
              gitCommonDir: normalizedGitCommonDir,
              showPrefix: lines[3] ?? "",
              checkoutId: place.length === 0 ? "." : place,
            });
          }
        }
        // Fallback for git older than 2.31 (no `--path-format=absolute`).
        return resolveCheckoutId(cwd).pipe(
          Effect.map((checkoutId) => ({
            toplevel: undefined,
            gitDir: undefined,
            gitCommonDir: undefined,
            showPrefix: undefined,
            checkoutId,
          })),
        );
      }),
    );

  const HEX_OID_PATTERN = /^[0-9a-f]{40,64}$/i;

  const resolveHeadAndCheckoutDirs = (cwd: string) =>
    Effect.gen(function* () {
      const fastHead = yield* fastRefs.resolveHeadCommitFast(cwd);
      if (fastHead !== undefined) {
        const knownTree = yield* fastRefs.resolveKnownCommitTreeFast(
          fastHead.dirs,
          fastHead.headCommit,
        );
        if (knownTree !== undefined) {
          return {
            head: { headCommit: fastHead.headCommit, headTree: knownTree } as const,
            dirs: {
              toplevel: fastHead.dirs.toplevel,
              gitDir: fastHead.dirs.gitDir,
              gitCommonDir: fastHead.dirs.gitCommonDir,
              showPrefix: "",
              checkoutId: fastHead.dirs.checkoutId,
            } satisfies ResolvedCheckoutDirs,
          };
        }
      }
      const result = yield* execute({
        operation: "GitVcsDriver.checkpoints.resolveHeadAndCheckoutDirs",
        cwd,
        args: [
          ...(process.platform === "win32" ? ["--no-lazy-fetch"] : []),
          "rev-parse",
          "--path-format=absolute",
          "--show-toplevel",
          "--git-dir",
          "--git-common-dir",
          "--show-prefix",
          "HEAD^{commit}",
          "HEAD^{tree}",
        ],
        allowNonZeroExit: true,
      });
      if (result.exitCode === 0) {
        const lines = result.stdout.split("\n").map((line) => line.replace(/\r$/, ""));
        const [toplevel, gitDir, gitCommonDir, showPrefix, headCommit, headTree] = lines;
        if (
          lines.length >= 6 &&
          toplevel &&
          gitDir &&
          gitCommonDir &&
          headCommit &&
          headTree &&
          !toplevel.startsWith("--") &&
          nodePath.isAbsolute(toplevel) &&
          nodePath.isAbsolute(gitDir) &&
          nodePath.isAbsolute(gitCommonDir) &&
          HEX_OID_PATTERN.test(headCommit) &&
          HEX_OID_PATTERN.test(headTree)
        ) {
          const normalizedToplevel = nodePath.normalize(toplevel);
          const normalizedGitDir = nodePath.normalize(gitDir);
          const normalizedGitCommonDir = nodePath.normalize(gitCommonDir);
          fastRefs.rememberCommitTree(normalizedGitCommonDir, headCommit, headTree);
          const place = nodePath
            .relative(normalizedGitCommonDir, normalizedGitDir)
            .replaceAll("\\", "/");
          return {
            head: { headCommit, headTree } as const,
            dirs: {
              toplevel: normalizedToplevel,
              gitDir: normalizedGitDir,
              gitCommonDir: normalizedGitCommonDir,
              showPrefix: showPrefix ?? "",
              checkoutId: place.length === 0 ? "." : place,
            } satisfies ResolvedCheckoutDirs,
          };
        }
      }
      // Fallback for unborn repositories (no HEAD yet) or git older than 2.31.
      const [head, dirs] = yield* Effect.all(
        [resolveHeadCommitAndTree(cwd), resolveCheckoutDirs(cwd)],
        { concurrency: 2 },
      );
      if (dirs.gitCommonDir && head.headCommit && head.headTree) {
        fastRefs.rememberCommitTree(dirs.gitCommonDir, head.headCommit, head.headTree);
      }
      return { head, dirs };
    });

  // A previous dirty snapshot often still matches at the next turn boundary.
  // This only predicts which loose object to write. Scratch validates the tree.
  const recentDirtyTrees = new Map<string, { head: string; tree: string }>();
  const commitEnv: NodeJS.ProcessEnv = {
    GIT_AUTHOR_NAME: "Threadlines",
    GIT_AUTHOR_EMAIL: "threadlines@users.noreply.github.com",
    GIT_COMMITTER_NAME: "Threadlines",
    GIT_COMMITTER_EMAIL: "threadlines@users.noreply.github.com",
    LC_ALL: "C",
    LANGUAGE: "C",
  };
  const stageCheckpointCommit = Effect.fn("GitVcsDriver.checkpoints.stageCheckpoint")(
    function* (input: { readonly cwd: string; readonly checkpointRef: CheckpointRef }) {
      const operation = "GitVcsDriver.checkpoints.stageCheckpoint";
      yield* ensureLegacyCheckpointRefsMigrated(input.cwd);
      // Read HEAD commit + tree OID and checkout dirs in one `rev-parse` call
      // so scratchIndex skips its own `rev-parse` and caches `ls-tree` by tree OID.
      const { head, dirs } = yield* resolveHeadAndCheckoutDirs(input.cwd);
      const headCommit = head.headCommit;
      const precomputedDirs =
        dirs.toplevel !== undefined && dirs.gitDir !== undefined && dirs.gitCommonDir !== undefined
          ? {
              toplevel: dirs.toplevel,
              gitDir: dirs.gitDir,
              gitCommonDir: dirs.gitCommonDir,
              showPrefix: dirs.showPrefix ?? "",
              treeId: headCommit !== null ? head.headTree : null,
            }
          : undefined;

      const commitTree = (treeOid: string, env: NodeJS.ProcessEnv) =>
        Effect.gen(function* () {
          const message = checkpointCommitMessage(input.checkpointRef, headCommit, dirs.checkoutId);
          const commitTreeResult = yield* execute({
            operation,
            cwd: input.cwd,
            args: ["commit-tree", treeOid, "-m", message],
            env,
          });
          const commitOid = commitTreeResult.stdout.trim();
          if (commitOid.length === 0) {
            return yield* new VcsProcessExitError({
              operation,
              command: "git commit-tree",
              cwd: input.cwd,
              exitCode: 0,
              detail: "git commit-tree returned an empty commit oid.",
            });
          }
          return { commitOid, headCommit } satisfies VcsDriver.VcsStagedCheckpoint;
        });

      // Windows can spend seconds finalizing a loose object after checkout.
      // Only write an object here. Validation still owns the choice of tree.
      const headTree = head.headTree;
      const speculate =
        (options?.speculativeCommitTree ?? process.platform === "win32") &&
        headCommit !== null &&
        headTree !== null;
      const previous = recentDirtyTrees.get(input.cwd);
      const predictedTree = previous?.head === headCommit ? previous.tree : headTree;
      let usedDirtyPrediction = false;
      let speculative =
        speculate && predictedTree !== null
          ? yield* commitTree(predictedTree, commitEnv).pipe(Effect.result, Effect.forkScoped)
          : undefined;
      const commitActualTree = (treeOid: string, env: NodeJS.ProcessEnv) =>
        Effect.gen(function* () {
          if (!speculative) return yield* commitTree(treeOid, env);
          if (treeOid === predictedTree) {
            const pending = speculative;
            speculative = undefined;
            const result = yield* Fiber.join(pending);
            if (Result.isSuccess(result)) {
              usedDirtyPrediction = true;
              return result.success;
            }
            return yield* commitTree(treeOid, env);
          }
          // Wait for process cleanup without delaying the real commit on Windows.
          const discarded = speculative;
          speculative = undefined;
          const [, staged] = yield* Effect.all(
            [Fiber.interrupt(discarded), commitTree(treeOid, env)],
            { concurrency: 2 },
          );
          return staged;
        });

      type StageOutcome =
        | {
            readonly kind: "committed";
            readonly treeOid: string;
            readonly staged: VcsDriver.VcsStagedCheckpoint;
          }
        | { readonly kind: "tree"; readonly treeOid: string };

      const outcome = yield* scratchIndexes.withScratchIndex<
        StageOutcome,
        VcsError,
        never,
        VcsError
      >({
        cwd: input.cwd,
        purpose: "checkpoint",
        tree: headCommit,
        treeIsHead: headCommit !== null,
        env: commitEnv,
        git: (args, env, options) => execute({ operation, cwd: input.cwd, args, env, ...options }),
        stageCheckout: true,
        ...(precomputedDirs !== undefined ? { precomputedDirs } : {}),
        onCleanTree: (treeOid, env) => {
          if (speculative && treeOid === predictedTree && treeOid === headTree) {
            return Effect.succeed({ kind: "tree" as const, treeOid });
          }
          // Commit a reused dirty tree inside the callback so scratch can
          // rebuild it if Git has already pruned the unreachable tree.
          return commitActualTree(treeOid, env).pipe(
            Effect.map((staged): StageOutcome => ({ kind: "committed", treeOid, staged })),
          );
        },
        extractStagedTreeOid: (value) => (value.kind === "tree" ? value.treeOid : undefined),
        // Keep `commit-tree` outside `use` so warm-index cold-rebuild retries
        // only run when `write-tree` fails on the scratch index, not when
        // writing a commit object fails.
        use: (env) =>
          Effect.gen(function* () {
            const writeTreeResult = yield* execute({
              operation,
              cwd: input.cwd,
              args: ["write-tree"],
              env,
            });
            const treeOid = writeTreeResult.stdout.trim();
            if (treeOid.length === 0) {
              return yield* new VcsProcessExitError({
                operation,
                command: "git write-tree",
                cwd: input.cwd,
                exitCode: 0,
                detail: "git write-tree returned an empty tree oid.",
              });
            }
            return { kind: "tree" as const, treeOid };
          }),
      });
      const accept = (staged: VcsDriver.VcsStagedCheckpoint) => {
        if (speculate) {
          recentDirtyTrees.delete(input.cwd);
          if (outcome.treeOid !== headTree) {
            if (recentDirtyTrees.size >= 32) {
              const oldest = recentDirtyTrees.keys().next();
              if (!oldest.done) recentDirtyTrees.delete(oldest.value);
            }
            recentDirtyTrees.set(input.cwd, { head: headCommit, tree: outcome.treeOid });
          }
        }
        if (dirs.gitCommonDir) fastRefs.rememberKnownCommit(dirs.gitCommonDir, staged.commitOid);
        return staged;
      };
      if (speculative && outcome.kind === "tree" && outcome.treeOid === predictedTree) {
        const result = yield* Fiber.join(speculative);
        if (Result.isSuccess(result)) {
          yield* Effect.annotateCurrentSpan("checkpoint.speculative_commit_tree", "hit");
          return accept(result.success);
        }
        yield* Effect.annotateCurrentSpan("checkpoint.speculative_commit_tree", "fallback_error");
        speculative = undefined;
      } else {
        yield* Effect.annotateCurrentSpan(
          "checkpoint.speculative_commit_tree",
          usedDirtyPrediction && outcome.kind === "committed"
            ? "hit_dirty"
            : speculate
              ? "miss_dirty"
              : "disabled",
        );
      }
      return accept(
        outcome.kind === "committed"
          ? outcome.staged
          : yield* commitActualTree(outcome.treeOid, commitEnv),
      );
    },
    Effect.scoped,
  );

  const REF_LOCK_RETRY_DELAYS = [
    Duration.millis(100),
    Duration.millis(200),
    Duration.millis(400),
    Duration.millis(600),
    Duration.millis(800),
  ] as const;

  const isTransientRefLockError = (error: VcsError): boolean => {
    if (error._tag !== "VcsProcessExitError") {
      return false;
    }
    const detail = error.detail.toLowerCase();
    const mentionsLock =
      detail.includes("cannot lock ref") ||
      detail.includes("packed-refs.lock") ||
      detail.includes(".lock");
    const isContention =
      detail.includes("file exists") ||
      detail.includes("permission denied") ||
      detail.includes("resource temporarily unavailable");
    return mentionsLock && isContention;
  };

  const isRefAlreadyExistsError = (error: VcsError): boolean =>
    error._tag === "VcsProcessExitError" &&
    error.detail.toLowerCase().includes("reference already exists");

  const publishCheckpointCommitRefs = Effect.fn("GitVcsDriver.checkpoints.publishCheckpointRefs")(
    function* (input: {
      readonly cwd: string;
      readonly commitOid: string;
      readonly checkpointRef: CheckpointRef;
      readonly alsoCheckpointRefs?: ReadonlyArray<CheckpointRef>;
      readonly createOnlyRefs?: ReadonlyArray<CheckpointRef>;
    }) {
      const operation = "GitVcsDriver.checkpoints.publishCheckpointRefs";
      const createOnly = new Set<string>(input.createOnlyRefs ?? []);
      const allRefs = Array.from(
        new Set<CheckpointRef>([input.checkpointRef, ...(input.alsoCheckpointRefs ?? [])]),
      );
      const runUpdateRef = (
        refs: ReadonlyArray<CheckpointRef>,
        useCreateOnly: boolean,
      ): Effect.Effect<void, VcsError> =>
        Effect.gen(function* () {
          if (refs.length === 0) {
            return;
          }
          const stdin = `${refs
            .map(
              (ref) =>
                `${useCreateOnly && createOnly.has(ref) ? "create" : "update"} ${ref} ${input.commitOid}`,
            )
            .join("\n")}\n`;
          const runOnce = execute({
            operation,
            cwd: input.cwd,
            args: ["update-ref", "--stdin"],
            stdin,
            env: { LC_ALL: "C", LANGUAGE: "C" },
          });
          let attempt = yield* Effect.result(runOnce);
          for (const delay of REF_LOCK_RETRY_DELAYS) {
            if (Result.isSuccess(attempt) || !isTransientRefLockError(attempt.failure)) {
              break;
            }
            yield* Effect.sleep(delay);
            attempt = yield* Effect.result(runOnce);
          }
          if (Result.isFailure(attempt)) {
            return yield* Effect.fail(attempt.failure);
          }
        });

      const createOnlyList = allRefs.filter((ref) => createOnly.has(ref));
      const updateRefs = allRefs.filter((ref) => !createOnly.has(ref));
      if (createOnlyList.length === 0) {
        yield* runUpdateRef(allRefs, false);
        return;
      }
      yield* runUpdateRef(allRefs, true).pipe(
        Effect.catch((error) => {
          if (!isRefAlreadyExistsError(error)) {
            return Effect.fail(error);
          }
          // Preserve already-existing create-only refs while still creating any
          // missing create-only refs and updating mutable pre-turn refs.
          return Effect.gen(function* () {
            if (createOnlyList.length > 1) {
              for (const ref of createOnlyList) {
                yield* runUpdateRef([ref], true).pipe(
                  Effect.catch((singleError) =>
                    isRefAlreadyExistsError(singleError) ? Effect.void : Effect.fail(singleError),
                  ),
                );
              }
            }
            yield* runUpdateRef(updateRefs, false);
          });
        }),
      );
    },
  );

  const checkpoints: VcsDriver.VcsCheckpointOps = {
    captureCheckpoint: Effect.fn("GitVcsDriver.checkpoints.captureCheckpoint")(function* (input) {
      const { commitOid } = yield* stageCheckpointCommit({
        cwd: input.cwd,
        checkpointRef: input.checkpointRef,
      });
      yield* publishCheckpointCommitRefs({
        cwd: input.cwd,
        commitOid,
        checkpointRef: input.checkpointRef,
        ...(input.alsoCheckpointRefs !== undefined
          ? { alsoCheckpointRefs: input.alsoCheckpointRefs }
          : {}),
        ...(input.createOnlyRefs !== undefined ? { createOnlyRefs: input.createOnlyRefs } : {}),
      });
    }),

    stageCheckpoint: ({ asOf, ...input }) =>
      asOf === undefined
        ? stageCheckpointCommit(input)
        : Effect.gen(function* () {
            const staged = yield* stageCheckpointCommit(input);
            return yield* withoutChangesOutside({
              cwd: input.cwd,
              toplevel: yield* resolveWorktreeToplevel(input.cwd),
              staged,
              asOf,
              git: (args, options) =>
                execute({
                  operation: "GitVcsDriver.checkpoints.stageCheckpointAsOf",
                  cwd: input.cwd,
                  args,
                  ...options,
                  env: { ...commitEnv, ...options?.env },
                }),
            });
          }),

    resolveHeadCommit,

    publishCheckpointRefs: publishCheckpointCommitRefs,

    warmScratchIndex: Effect.fn("GitVcsDriver.checkpoints.warmScratchIndex")(function* (input) {
      const operation = "GitVcsDriver.checkpoints.warmScratchIndex";
      const { head, dirs } = yield* resolveHeadAndCheckoutDirs(input.cwd);
      if (head.headCommit === null || head.headTree === null) {
        return;
      }
      const precomputedDirs =
        dirs.toplevel !== undefined && dirs.gitDir !== undefined && dirs.gitCommonDir !== undefined
          ? {
              toplevel: dirs.toplevel,
              gitDir: dirs.gitDir,
              gitCommonDir: dirs.gitCommonDir,
              showPrefix: dirs.showPrefix ?? "",
              treeId: head.headTree,
            }
          : undefined;
      yield* scratchIndexes.warmScratchIndex({
        cwd: input.cwd,
        tree: head.headCommit,
        treeIsHead: true,
        git: (args, env, options) => execute({ operation, cwd: input.cwd, args, env, ...options }),
        ...(precomputedDirs !== undefined ? { precomputedDirs } : {}),
      });
    }),

    hasCheckpointRef: Effect.fn("GitVcsDriver.checkpoints.hasCheckpointRef")(function* (input) {
      yield* ensureLegacyCheckpointRefsMigrated(input.cwd);
      const fast = yield* fastRefs.hasCheckpointRefsFast(input.cwd, [input.checkpointRef]);
      if (fast !== undefined) {
        return fast.get(input.checkpointRef) === true;
      }
      const commitOid = yield* resolveCheckpointCommit(input.cwd, input.checkpointRef);
      if (commitOid !== null) {
        const dirs = yield* fastRefs.resolveGitDirsFast(input.cwd);
        if (dirs !== null) {
          fastRefs.rememberKnownCommit(dirs.gitCommonDir, commitOid);
        }
      }
      return commitOid !== null;
    }),

    hasCheckpointRefs: Effect.fn("GitVcsDriver.checkpoints.hasCheckpointRefs")(function* (input) {
      yield* ensureLegacyCheckpointRefsMigrated(input.cwd);
      const uniqueRefs = Array.from(new Set(input.checkpointRefs));
      const result = new Map<CheckpointRef, boolean>();
      for (const ref of uniqueRefs) {
        result.set(ref, false);
      }
      if (uniqueRefs.length === 0) {
        return result;
      }
      const fast = yield* fastRefs.hasCheckpointRefsFast(input.cwd, uniqueRefs);
      if (fast !== undefined) {
        return fast;
      }
      const listed = yield* execute({
        operation: "GitVcsDriver.checkpoints.hasCheckpointRefs",
        cwd: input.cwd,
        args: [
          ...WINDOWS_NO_LAZY_FETCH,
          "for-each-ref",
          "--format=%(refname) %(objecttype) %(*objecttype) %(objectname)",
          ...uniqueRefs,
        ],
      });
      const dirs = yield* fastRefs.resolveGitDirsFast(input.cwd);
      const wanted = new Set<string>(uniqueRefs);
      for (const line of listed.stdout.split(/\r?\n/u)) {
        if (!line) continue;
        const [refName, objectType, peeledType, objectName] = line.split(" ");
        if (
          refName &&
          wanted.has(refName) &&
          (objectType === "commit" || peeledType === "commit")
        ) {
          result.set(refName as CheckpointRef, true);
          if (dirs !== null && objectType === "commit" && objectName) {
            fastRefs.rememberKnownCommit(dirs.gitCommonDir, objectName);
          }
        }
      }
      return result;
    }),

    restoreCheckpoint: Effect.fn("GitVcsDriver.checkpoints.restoreCheckpoint")(function* (input) {
      const operation = "GitVcsDriver.checkpoints.restoreCheckpoint";
      yield* ensureLegacyCheckpointRefsMigrated(input.cwd);

      let commitOid = yield* resolveCheckpointCommit(input.cwd, input.checkpointRef);

      if (!commitOid && input.fallbackToHead === true) {
        commitOid = yield* resolveHeadCommit(input.cwd);
      }

      if (!commitOid) {
        return false;
      }

      yield* execute({
        operation,
        cwd: input.cwd,
        args: ["restore", "--source", commitOid, "--worktree", "--staged", "--", "."],
      });
      yield* execute({
        operation,
        cwd: input.cwd,
        args: ["clean", "-fd", "--", "."],
      });

      const headExists = yield* hasHeadCommit(input.cwd);
      if (headExists) {
        yield* execute({
          operation,
          cwd: input.cwd,
          args: ["reset", "--quiet", "--", "."],
        });
      }

      return true;
    }),

    checkpointCheckouts: Effect.fn("GitVcsDriver.checkpoints.checkpointCheckouts")(
      function* (input) {
        yield* ensureLegacyCheckpointRefsMigrated(input.cwd);
        if (input.checkpointRefs.length === 0) {
          return [];
        }
        const classify = (
          here: string | null,
          metadata: CheckpointCommitMetadata | null,
        ): "here" | "elsewhere" | "unknown" =>
          here === null || metadata === null || metadata.checkout === null
            ? "unknown"
            : metadata.checkout === here
              ? "here"
              : "elsewhere";

        const fastDirs = yield* fastRefs.resolveGitDirsFast(input.cwd);
        if (fastDirs !== null && (yield* canUseBatchReader)) {
          const here = fastDirs.checkoutId;
          const resolvedOids = yield* fastRefs.resolveRefOidsFast(fastDirs, input.checkpointRefs);
          const batchIndices: number[] = [];
          const batchSpecs: string[] = [];
          for (let i = 0; i < resolvedOids.length; i += 1) {
            const oid = resolvedOids[i];
            if (typeof oid === "string") {
              batchIndices.push(i);
              batchSpecs.push(`${oid}^{commit}`);
            }
          }
          const batchEntries =
            batchSpecs.length === 0
              ? []
              : yield* Effect.promise(() =>
                  batchReadGitObjects({
                    gitCommonDir: fastDirs.gitCommonDir,
                    specs: batchSpecs,
                    maxBytesPerObject: 64 * 1024,
                  }),
                );
          if (batchEntries !== null) {
            const out = Array.from<"here" | "elsewhere" | "unknown" | undefined>({
              length: input.checkpointRefs.length,
            });
            for (let i = 0; i < resolvedOids.length; i += 1) {
              if (resolvedOids[i] === null) {
                out[i] = "unknown";
              }
            }
            for (let j = 0; j < batchIndices.length; j += 1) {
              const idx = batchIndices[j]!;
              const entry = batchEntries[j];
              if (entry?.kind === "found" && entry.type === "commit") {
                out[idx] = classify(
                  here,
                  parseCheckpointCommitMetadata(entry.body.toString("utf8")),
                );
              } else if (entry?.kind === "missing") {
                out[idx] = "unknown";
              }
            }
            const unresolved = out
              .map((value, idx) => (value === undefined ? idx : -1))
              .filter((idx) => idx !== -1);
            if (unresolved.length === 0) {
              return out as Array<"here" | "elsewhere" | "unknown">;
            }
            const fallbackValues = yield* Effect.forEach(
              unresolved,
              (idx) =>
                Effect.map(
                  readCheckpointMetadata(input.cwd, input.checkpointRefs[idx]!),
                  (metadata) => classify(here, metadata),
                ),
              { concurrency: 4 },
            );
            unresolved.forEach((idx, pos) => {
              out[idx] = fallbackValues[pos]!;
            });
            return out as Array<"here" | "elsewhere" | "unknown">;
          }
        }

        const here = yield* resolveCheckoutId(input.cwd);
        return yield* Effect.forEach(
          input.checkpointRefs,
          (checkpointRef) =>
            Effect.map(readCheckpointMetadata(input.cwd, checkpointRef), (metadata) =>
              classify(here, metadata),
            ),
          { concurrency: 4 },
        );
      },
    ),

    resolveCheckpointCommit: Effect.fn("GitVcsDriver.checkpoints.resolveCheckpointCommit")(
      function* (input) {
        yield* ensureLegacyCheckpointRefsMigrated(input.cwd);
        const commitOid = yield* resolveCheckpointCommit(input.cwd, input.checkpointRef);
        if (commitOid) {
          return commitOid;
        }
        if (input.fallbackToHead === true) {
          return yield* resolveHeadCommit(input.cwd);
        }
        return null;
      },
    ),

    diffCheckpointEntries: Effect.fn("GitVcsDriver.checkpoints.diffCheckpointEntries")(
      function* (input) {
        const operation = "GitVcsDriver.checkpoints.diffCheckpointEntries";
        const result = yield* execute({
          operation,
          cwd: input.cwd,
          args: [
            ...(process.platform === "win32" ? ["--no-lazy-fetch"] : []),
            "diff-tree",
            "--no-ext-diff",
            "--no-textconv",
            "-r",
            "-z",
            "--no-renames",
            input.fromCommit,
            input.toCommit,
          ],
          maxOutputBytes: CHECKPOINT_ENTRIES_MAX_OUTPUT_BYTES,
        });
        if (result.stdoutTruncated) {
          return yield* new VcsProcessExitError({
            operation,
            command: "git diff-tree",
            cwd: input.cwd,
            exitCode: 0,
            detail: "Checkpoint entry listing exceeded the output limit.",
          });
        }
        return parseDiffTreeEntries(result.stdout);
      },
    ),

    listCheckpointRenames: Effect.fn("GitVcsDriver.checkpoints.listCheckpointRenames")(
      function* (input) {
        const operation = "GitVcsDriver.checkpoints.listCheckpointRenames";
        const result = yield* execute({
          operation,
          cwd: input.cwd,
          args: checkpointRenameArgs(input.fromCommit, input.toCommit),
          maxOutputBytes: CHECKPOINT_ENTRIES_MAX_OUTPUT_BYTES,
        });
        if (result.stdoutTruncated) {
          return yield* new VcsProcessExitError({
            operation,
            command: "git diff-tree",
            cwd: input.cwd,
            exitCode: 0,
            detail: "Checkpoint rename listing exceeded the output limit.",
          });
        }
        return parseCheckpointRenames(result.stdout);
      },
    ),

    hashWorktreePaths: Effect.fn("GitVcsDriver.checkpoints.hashWorktreePaths")(function* (input) {
      const operation = "GitVcsDriver.checkpoints.hashWorktreePaths";
      if (input.paths.length === 0) {
        return [];
      }
      const toplevel = yield* resolveWorktreeToplevel(input.cwd);

      const found = yield* lookAtWorktreePaths(toplevel, input.paths);
      const hashablePaths = input.paths.filter((_, index) => found[index]?.kind === "file");

      const oids = new Map<string, string>();
      for (const chunk of chunkPathsByByteBudget(hashablePaths, GIT_PATH_ARGS_MAX_BYTES)) {
        const result = yield* execute({
          operation,
          cwd: toplevel,
          args: ["hash-object", "--stdin-paths"],
          stdin: `${chunk.join("\n")}\n`,
          maxOutputBytes: WORKSPACE_FILES_MAX_OUTPUT_BYTES,
        });
        const lines = result.stdout
          .split("\n")
          .map((line) => line.trim())
          .filter((line) => line.length > 0);
        if (lines.length !== chunk.length) {
          return yield* new VcsProcessExitError({
            operation,
            command: "git hash-object",
            cwd: input.cwd,
            exitCode: 0,
            detail: `Expected ${chunk.length} hashes but received ${lines.length}.`,
          });
        }
        chunk.forEach((relativePath, index) => {
          oids.set(relativePath, lines[index] ?? "");
        });
      }

      return input.paths.map((relativePath, index) => ({
        path: relativePath,
        oid: oids.get(relativePath) ?? null,
        ...(found[index] ?? { kind: "missing" as const }),
      }));
    }),

    restoreCheckpointPaths: Effect.fn("GitVcsDriver.checkpoints.restoreCheckpointPaths")(
      function* (input) {
        const operation = "GitVcsDriver.checkpoints.restoreCheckpointPaths";
        if (input.restorePaths.length === 0 && input.deletePaths.length === 0) {
          return;
        }
        const toplevel = yield* resolveWorktreeToplevel(input.cwd);

        for (const chunk of chunkPathsByByteBudget(input.restorePaths, GIT_PATH_ARGS_MAX_BYTES)) {
          yield* execute({
            operation,
            cwd: toplevel,
            args: [
              "restore",
              "--source",
              input.checkpointCommit,
              "--worktree",
              "--staged",
              "--",
              ...chunk.map(literalPathspec),
            ],
          });
        }

        const restoredPaths = new Map(
          input.restorePaths.map((restored) => {
            const restoredPath = nodePath.resolve(toplevel, restored);
            return [restoredPath.toLowerCase(), restoredPath];
          }),
        );
        for (const relativePath of input.deletePaths) {
          const absolutePath = nodePath.resolve(toplevel, relativePath);
          if (!isInsideToplevel(toplevel, absolutePath)) {
            return yield* new VcsProcessExitError({
              operation,
              command: "rm",
              cwd: input.cwd,
              exitCode: 1,
              detail: `Refusing to delete a path outside the worktree: ${relativePath}`,
            });
          }
          yield* removeRevertedFile(fileSystem, absolutePath, restoredPaths).pipe(
            Effect.mapError(
              (error) =>
                new VcsProcessExitError({
                  operation,
                  command: "rm",
                  cwd: input.cwd,
                  exitCode: 1,
                  detail: `Failed to delete '${relativePath}': ${error.message}`,
                }),
            ),
          );
        }

        // Mirror whole-checkout restore semantics: the index ends up matching
        // HEAD for the touched paths, leaving the revert as unstaged changes.
        const headExists = yield* hasHeadCommit(toplevel);
        if (headExists) {
          const touchedPaths = [...input.restorePaths, ...input.deletePaths];
          for (const chunk of chunkPathsByByteBudget(touchedPaths, GIT_PATH_ARGS_MAX_BYTES)) {
            yield* execute({
              operation,
              cwd: toplevel,
              args: ["reset", "--quiet", "--", ...chunk.map(literalPathspec)],
              allowNonZeroExit: true,
            });
          }
        }
      },
    ),

    // Undoes one or more of a file's snapshot transitions on the current
    // worktree file via exact coordinate merges. Each step's change
    // (fromCommit -> toCommit) and the drift between that step's base and
    // the evolving content are expressed against the same base, so disjoint
    // regions merge deterministically — including edits that merely touch,
    // like two sessions appending consecutive blocks at the end of a file,
    // which `git apply` and 3-way merges reject. Multi-step inputs roll a
    // thread's turns back one at a time so foreign edits made between turns
    // survive. All steps compose in memory and are written once; on any
    // overlap, verification mismatch, or content the parser cannot interpret
    // exactly (binary, missing-newline markers) the file is left untouched
    // and false is returned.
    restoreCheckpointFileEdits: Effect.fn("GitVcsDriver.checkpoints.restoreCheckpointFileEdits")(
      function* (input) {
        const operation = "GitVcsDriver.checkpoints.restoreCheckpointFileEdits";
        if (input.steps.length === 0) {
          return false;
        }
        const toplevel = yield* resolveWorktreeToplevel(input.cwd);

        // -U0 keeps regions minimal so nearby-but-separate edits stay
        // mergeable instead of fusing into one conflicting hunk.
        const diffArgs = (fromRevision: string, toRevision: string, pathspecs: string[]) => [
          "diff",
          "-U0",
          "--no-color",
          "--no-ext-diff",
          "--no-textconv",
          fromRevision,
          toRevision,
          ...pathspecs,
        ];

        // The merged result is written back as UTF-8 text; refuse anything
        // that does not round-trip so untouched bytes can never be mangled.
        const absolutePath = path.join(toplevel, input.path);
        let contentBytes: Uint8Array | null;
        if (input.startFrom === undefined) {
          contentBytes = yield* fileSystem
            .readFile(absolutePath)
            .pipe(Effect.catch(() => Effect.succeed(null)));
        } else {
          const blob = yield* gitCommand(
            vcsProcess,
            operation,
            toplevel,
            ["cat-file", "blob", `${input.startFrom}:${input.path}`],
            {
              allowNonZeroExit: true,
              maxOutputBytes: CHECKPOINT_DIFF_MAX_OUTPUT_BYTES,
              stdoutEncoding: "base64",
            },
          );
          contentBytes =
            blob.exitCode === 0 && !blob.stdoutTruncated
              ? Buffer.from(blob.stdout, "base64")
              : null;
        }
        if (contentBytes === null) {
          return false;
        }
        let content: string;
        try {
          content = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(contentBytes);
        } catch {
          return false;
        }
        // Preserve Windows CRLF line endings when Git's blobs are LF
        // (`core.autocrlf=true` / `.gitattributes text=auto`) without mangling
        // repos where CRLF is stored verbatim in Git (`core.autocrlf=false`).
        const diskIsPureCrlf = content.includes("\r\n") && !/(?:^|[^\r])\n/u.test(content);
        const endsWithNewline = content.endsWith("\n");

        let currentLines = content.split("\n");
        if (endsWithNewline) {
          currentLines.pop();
        }
        let normalizedCrlfToLf = false;
        let appliedStepCount = 0;

        for (const step of input.steps) {
          const inversePatch = yield* execute({
            operation,
            cwd: toplevel,
            args: diffArgs(step.fromCommit, step.toCommit, ["--", literalPathspec(input.path)]),
            maxOutputBytes: CHECKPOINT_DIFF_MAX_OUTPUT_BYTES,
          });
          if (inversePatch.stdoutTruncated) {
            return false;
          }
          const editRegions = parseUnifiedDiffRegions(inversePatch.stdout);
          if (editRegions === null) {
            return false;
          }
          if (editRegions.length === 0) {
            // The snapshots are identical for this path; nothing to undo.
            continue;
          }

          if (diskIsPureCrlf && !normalizedCrlfToLf) {
            const blobUsesCrlf = editRegions.some(
              (region) =>
                region.baseLines.some((line) => line.endsWith("\r")) ||
                region.newLines.some((line) => line.endsWith("\r")),
            );
            if (!blobUsesCrlf) {
              currentLines = currentLines.map((line) =>
                line.endsWith("\r") ? line.slice(0, -1) : line,
              );
              normalizedCrlfToLf = true;
            }
          }

          // Drift is diffed blob-to-blob: comparing the snapshot commit
          // against the worktree would consult the index and misreport files
          // that are not tracked there (e.g. created by an agent and never
          // staged) as deleted.
          const baseBlobResult = yield* execute({
            operation,
            cwd: toplevel,
            args: ["rev-parse", "--verify", "--quiet", `${step.fromCommit}:${input.path}`],
            allowNonZeroExit: true,
          });
          const baseBlobOid = baseBlobResult.exitCode === 0 ? baseBlobResult.stdout.trim() : "";
          if (baseBlobOid.length === 0) {
            return false;
          }
          const evolvingContent =
            currentLines.length === 0
              ? ""
              : currentLines.join("\n") + (endsWithNewline ? "\n" : "");
          const currentBlobResult = yield* execute({
            operation,
            cwd: toplevel,
            args: ["hash-object", "-w", "--stdin"],
            stdin: evolvingContent,
          });
          const currentBlobOid = currentBlobResult.stdout.trim();
          if (currentBlobOid.length === 0) {
            return false;
          }

          let driftRegions: ReturnType<typeof parseUnifiedDiffRegions> = [];
          if (currentBlobOid !== baseBlobOid) {
            const driftPatch = yield* execute({
              operation,
              cwd: toplevel,
              args: diffArgs(baseBlobOid, currentBlobOid, []),
              maxOutputBytes: CHECKPOINT_DIFF_MAX_OUTPUT_BYTES,
            });
            if (driftPatch.stdoutTruncated) {
              return false;
            }
            driftRegions = parseUnifiedDiffRegions(driftPatch.stdout);
          }
          if (driftRegions === null) {
            return false;
          }

          const mergedLines = mergeRegionEditsIntoCurrent({
            editRegions,
            driftRegions,
            currentLines,
          });
          if (mergedLines === null) {
            return false;
          }
          currentLines = mergedLines;
          appliedStepCount += 1;
        }

        if (appliedStepCount === 0) {
          return false;
        }
        if (input.dryRun === true) {
          return true;
        }

        const eol = normalizedCrlfToLf ? "\r\n" : "\n";
        const nextContent =
          currentLines.length === 0 ? "" : currentLines.join(eol) + (endsWithNewline ? eol : "");
        const mode = yield* fileSystem.stat(absolutePath).pipe(
          Effect.map((info) => info.mode & 0o777),
          Effect.orElseSucceed(() => undefined),
        );
        yield* writeFileStringAtomically({
          filePath: absolutePath,
          contents: nextContent,
          ...(mode !== undefined ? { mode } : {}),
        }).pipe(
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(Path.Path, path),
          Effect.mapError(
            (error) =>
              new VcsProcessExitError({
                operation,
                command: "write",
                cwd: input.cwd,
                exitCode: 1,
                detail: `Failed to write merged content for '${input.path}': ${error.message}`,
              }),
          ),
        );

        // Mirror whole-checkout restore semantics for the touched path.
        const headExists = yield* hasHeadCommit(toplevel);
        if (headExists) {
          yield* execute({
            operation,
            cwd: toplevel,
            args: ["reset", "--quiet", "--", literalPathspec(input.path)],
            allowNonZeroExit: true,
          });
        }

        return true;
      },
    ),

    diffCheckpoints: Effect.fn("GitVcsDriver.checkpoints.diffCheckpoints")(function* (input) {
      const operation = "GitVcsDriver.checkpoints.diffCheckpoints";
      yield* ensureLegacyCheckpointRefsMigrated(input.cwd);
      yield* Effect.annotateCurrentSpan({
        "checkpoint.cwd": input.cwd,
        "checkpoint.from_ref": input.fromCheckpointRef,
        "checkpoint.to_ref": input.toCheckpointRef,
        "checkpoint.ignore_whitespace": input.ignoreWhitespace,
        "checkpoint.fallback_from_to_head": input.fallbackFromToHead,
        "checkpoint.file_path_count": input.filePaths?.length,
      });

      let fromRevision: string = input.fromCheckpointRef;
      if (input.fallbackFromToHead === true) {
        const resolvedFromCommit = yield* resolveCheckpointCommit(
          input.cwd,
          input.fromCheckpointRef,
        );
        if (resolvedFromCommit) {
          fromRevision = resolvedFromCommit;
        } else {
          const headCommit = yield* resolveHeadCommit(input.cwd);
          if (!headCommit) {
            return yield* new VcsProcessExitError({
              operation,
              command: "git diff",
              cwd: input.cwd,
              exitCode: 1,
              detail: "Checkpoint ref is unavailable for diff operation.",
            });
          }
          fromRevision = headCommit;
        }
      }

      // Patches are per file, so a long path list can run as several diffs
      // whose output concatenates cleanly; that keeps each command line under
      // Windows' limit. A rename only reads as one when both of its paths are
      // in the same diff, so each requested path travels with its partner.
      const pathspecChunks =
        input.filePaths === undefined
          ? [undefined]
          : chunkPathGroupsByByteBudget(
              yield* groupPathsWithRenamePartners(
                input.cwd,
                `${fromRevision}^{commit}`,
                `${input.toCheckpointRef}^{commit}`,
                input.filePaths,
              ),
              CHECKPOINT_DIFF_PATHSPEC_MAX_BYTES,
            ).map((chunk) => chunk.map(literalPathspec));
      const patches: string[] = [];
      for (const pathspecs of pathspecChunks) {
        const result = yield* execute({
          operation,
          cwd: input.cwd,
          args: [
            "diff",
            "--patch",
            "--no-color",
            "--no-ext-diff",
            "--no-textconv",
            ...(input.ignoreWhitespace ? ["--ignore-all-space"] : []),
            `${fromRevision}^{commit}`,
            `${input.toCheckpointRef}^{commit}`,
            ...(pathspecs === undefined ? [] : ["--", ...pathspecs]),
          ],
          allowNonZeroExit: true,
          maxOutputBytes: CHECKPOINT_DIFF_MAX_OUTPUT_BYTES,
        });

        if (result.exitCode !== 0) {
          return yield* new VcsProcessExitError({
            operation,
            command: "git diff",
            cwd: input.cwd,
            exitCode: result.exitCode,
            detail: result.stderr.trim() || "Checkpoint ref is unavailable for diff operation.",
          });
        }
        patches.push(result.stdout);
      }

      return patches.join("");
    }),

    // A path counts as head movement when HEAD changed it between the two
    // snapshots and the checkout matched HEAD for it on both sides, so the
    // whole change is history (a merge, pull, rebase, cherry-pick, checkout,
    // or reset), not an edit. Paths touched by commits made in the checkout in
    // between stay edits. Any uncertainty (older snapshots without a recorded
    // head, an unusable reflog, oversized output) answers with no paths, which
    // keeps the plain snapshot diff.
    listHeadMovementPaths: Effect.fn("GitVcsDriver.checkpoints.listHeadMovementPaths")(
      function* (input) {
        yield* ensureLegacyCheckpointRefsMigrated(input.cwd);
        const from = yield* readCheckpointMetadata(input.cwd, input.fromCheckpointRef);
        const to = yield* readCheckpointMetadata(input.cwd, input.toCheckpointRef);
        if (!from?.head || !to?.head || from.head === to.head || from.capturedAtSeconds === null) {
          return [];
        }

        const moved = yield* listChangedPaths(input.cwd, from.head, to.head);
        if (moved === null || moved.size === 0) {
          return [];
        }
        const editedBefore = yield* listChangedPaths(
          input.cwd,
          from.head,
          `${input.fromCheckpointRef}^{commit}`,
        );
        const editedAfter = yield* listChangedPaths(
          input.cwd,
          to.head,
          `${input.toCheckpointRef}^{commit}`,
        );
        if (editedBefore === null || editedAfter === null) {
          return [];
        }
        const candidates = [...moved].filter(
          (candidate) => !editedBefore.has(candidate) && !editedAfter.has(candidate),
        );
        if (candidates.length === 0) {
          return [];
        }

        const committedHere = yield* listPathsCommittedSince(input.cwd, from.capturedAtSeconds);
        if (committedHere === null) {
          return [];
        }
        return candidates.filter((candidate) => !committedHere.has(candidate));
      },
    ),

    // Per-path line counts between a snapshot and the HEAD it was layered on:
    // what was uncommitted in the checkout at that moment, untracked files
    // included. Null for snapshots without a recorded head.
    diffCheckpointAgainstHead: Effect.fn("GitVcsDriver.checkpoints.diffCheckpointAgainstHead")(
      function* (input) {
        const operation = "GitVcsDriver.checkpoints.diffCheckpointAgainstHead";
        yield* ensureLegacyCheckpointRefsMigrated(input.cwd);
        const metadata = yield* readCheckpointMetadata(input.cwd, input.checkpointRef);
        if (!metadata?.head) {
          return null;
        }
        const result = yield* execute({
          operation,
          cwd: input.cwd,
          args: [
            "diff",
            "--numstat",
            "-z",
            "--no-color",
            "--no-ext-diff",
            "--no-textconv",
            metadata.head,
            `${input.checkpointRef}^{commit}`,
          ],
          maxOutputBytes: CHECKPOINT_ENTRIES_MAX_OUTPUT_BYTES,
        });
        return result.stdoutTruncated ? null : parseNumstatEntries(result.stdout);
      },
    ),

    deleteCheckpointRefs: Effect.fn("GitVcsDriver.checkpoints.deleteCheckpointRefs")(
      function* (input) {
        if (input.checkpointRefs.length === 0) {
          return;
        }
        yield* ensureLegacyCheckpointRefsMigrated(input.cwd);
        // Batch deletions into a single `git update-ref --stdin` call instead
        // of spawning one git.exe per checkpoint ref.
        const stdin = `${input.checkpointRefs.map((ref) => `delete ${ref}`).join("\n")}\n`;
        const batched = yield* execute({
          operation: "GitVcsDriver.checkpoints.deleteCheckpointRefs",
          cwd: input.cwd,
          args: ["update-ref", "--stdin"],
          stdin,
          allowNonZeroExit: true,
        });
        if (batched.exitCode === 0) {
          return;
        }
        // Fallback per-ref if the batch failed (e.g. one invalid ref name).
        yield* Effect.forEach(
          input.checkpointRefs,
          (checkpointRef) =>
            execute({
              operation: "GitVcsDriver.checkpoints.deleteCheckpointRefs",
              cwd: input.cwd,
              args: ["update-ref", "-d", checkpointRef],
              allowNonZeroExit: true,
            }),
          { discard: true },
        );
      },
    ),

    // Two reads: `cat-file --batch-check` says whether the revision holds a
    // file there and how big it is, so an oversized one is never read; then
    // the blob itself, as base64 so its bytes survive the trip through text.
    readRevisionFile: Effect.fn("GitVcsDriver.checkpoints.readRevisionFile")(function* (input) {
      const operation = "GitVcsDriver.checkpoints.readRevisionFile";
      const path = input.path.replaceAll("\\", "/").replace(/^\/+/u, "");
      // batch-check reads one object name per line.
      if (path.length === 0 || /[\r\n]/u.test(path)) {
        return { kind: "missing" as const };
      }
      if (input.revision !== "HEAD") {
        yield* ensureLegacyCheckpointRefsMigrated(input.cwd);
      }
      const fastDirs = yield* fastRefs.resolveGitDirsFast(input.cwd);
      if (fastDirs !== null && (yield* canUseBatchReader)) {
        const oid = yield* fastRefs.resolveRefOidFast(fastDirs, input.revision);
        if (oid === null) {
          return { kind: "missing" as const };
        }
        if (typeof oid === "string") {
          const checked = yield* Effect.promise(() =>
            batchCheckGitObjects({
              gitCommonDir: fastDirs.gitCommonDir,
              specs: [`${oid}:${path}`],
            }),
          );
          if (checked !== null) {
            const entry = checked[0];
            if (entry?.kind !== "found" || entry.type !== "blob") {
              return { kind: "missing" as const };
            }
            if (entry.size > input.maxBytes) {
              return { kind: "too-large" as const, size: entry.size };
            }
            const read = yield* Effect.promise(() =>
              batchReadGitObjects({
                gitCommonDir: fastDirs.gitCommonDir,
                specs: [entry.oid],
                maxBytesPerObject: input.maxBytes,
              }),
            );
            const blobEntry = read?.[0];
            if (blobEntry?.kind === "found") {
              return {
                kind: "file" as const,
                base64: blobEntry.body.toString("base64"),
                size: entry.size,
              };
            }
          }
        }
      }
      const check = yield* execute({
        operation,
        cwd: input.cwd,
        args: [
          ...WINDOWS_NO_LAZY_FETCH,
          "cat-file",
          "--batch-check=%(objectname) %(objecttype) %(objectsize)",
        ],
        stdin: `${input.revision}:${path}\n`,
        allowNonZeroExit: true,
        maxOutputBytes: 4_096,
      });
      const [oid, type, sizeText] = check.stdout.trim().split(" ");
      const size = Number(sizeText);
      if (check.exitCode !== 0 || type !== "blob" || !oid || !Number.isSafeInteger(size)) {
        return { kind: "missing" as const };
      }
      if (size > input.maxBytes) {
        return { kind: "too-large" as const, size };
      }
      const blob = yield* gitCommand(
        vcsProcess,
        operation,
        input.cwd,
        [...WINDOWS_NO_LAZY_FETCH, "cat-file", "blob", oid],
        {
          maxOutputBytes: input.maxBytes,
          stdoutEncoding: "base64",
        },
      );
      return { kind: "file" as const, base64: blob.stdout, size };
    }),
  };

  return VcsDriver.VcsDriver.of({
    capabilities,
    execute,
    checkpoints,
    detectRepository,
    isInsideWorkTree,
    listWorkspaceFiles,
    listIgnoredTrackedPaths,
    listRemotes,
    filterIgnoredPaths,
    initRepository,
  });
});

export const makeVcsDriver = Effect.fn("makeGitVcsDriver")(function* () {
  const driver = yield* makeVcsDriverShape();
  return VcsDriver.VcsDriver.of(driver);
});

export const make = Effect.fn("makeGitVcsDriverService")(function* () {
  const git = yield* GitVcsDriverCore.makeGitVcsDriverCore();
  return GitVcsDriver.of(git);
});

export const vcsLayer = Layer.effect(VcsDriver.VcsDriver, makeVcsDriver());
export const layer = Layer.effect(GitVcsDriver, make());
