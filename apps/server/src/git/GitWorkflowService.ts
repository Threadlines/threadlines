import * as NodeFS from "node:fs";
import { areFilesystemPathsEqual } from "@threadlines/shared/path";

import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import {
  GitManagerError,
  GitCommandError,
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
  type VcsSwitchRefInput,
  type VcsSwitchRefResult,
  type VcsMergeRefInput,
  type VcsMergeRefResult,
  type VcsCreateRefInput,
  type VcsCreateRefResult,
  type VcsCreateTagInput,
  type VcsCreateTagResult,
  type VcsDeleteBranchInput,
  type VcsDeleteBranchResult,
  type VcsCreateWorktreeInput,
  type VcsCreateWorktreeResult,
  type VcsListRefsInput,
  type VcsListRefsResult,
  type VcsListWorktreesResult,
  type GitGenerateCommitMessageInput,
  type GitGenerateCommitMessageResult,
  type GitGeneratePullRequestDraftInput,
  type GitGeneratePullRequestDraftResult,
  type GitInspectForcePushInput,
  type GitInspectForcePushResult,
  type GitManagerServiceError,
  type GitPreparePullRequestDraftInput,
  type GitPreparePullRequestDraftResult,
  type GitPreparePullRequestThreadInput,
  type GitPreparePullRequestThreadResult,
  type GitPullRequestRefInput,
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
  type GitResolvePullRequestResult,
  type GitRunStackedActionInput,
  type GitRunStackedActionResult,
  type VcsStatusInput,
  type VcsStatusLocalResult,
  type VcsStatusRemoteResult,
  type VcsStatusResult,
  type VcsError,
} from "@threadlines/contracts";

import {
  GitManager,
  type GitRunStackedActionOptions,
  type RemoteStatusReadOptions,
} from "./GitManager.ts";
import {
  GitVcsDriver,
  type GitListWorktreeStatusesInput,
  type GitRemoveWorktreeInput,
  type GitVcsDriverShape,
  type GitWorktreeBaseCommitRef,
  type GitWorktreeBaseRef,
  type GitWorktreeEntry,
} from "../vcs/GitVcsDriver.ts";
import { JjVcsWorkflow } from "../vcs/JjVcsWorkflow.ts";
import {
  isMissingExecutableCause,
  VcsDriverRegistry,
  type VcsDriverHandle,
} from "../vcs/VcsDriverRegistry.ts";
import { checkoutPresence } from "../vcs/CheckoutPresence.ts";

export interface GitWorkflowServiceShape {
  readonly status: (
    input: VcsStatusInput,
  ) => Effect.Effect<VcsStatusResult, GitManagerServiceError>;
  readonly localStatus: (
    input: VcsStatusInput,
  ) => Effect.Effect<VcsStatusLocalResult, GitManagerServiceError>;
  readonly remoteStatus: (
    input: VcsStatusInput,
    options?: RemoteStatusReadOptions,
  ) => Effect.Effect<VcsStatusRemoteResult | null, GitManagerServiceError>;
  readonly invalidateLocalStatus: (cwd: string) => Effect.Effect<void, never>;
  readonly invalidateRemoteStatus: (cwd: string) => Effect.Effect<void, never>;
  readonly invalidateStatus: (cwd: string) => Effect.Effect<void, never>;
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
  readonly runStackedAction: (
    input: GitRunStackedActionInput,
    options?: GitRunStackedActionOptions,
  ) => Effect.Effect<GitRunStackedActionResult, GitManagerServiceError>;
  readonly inspectForcePush: (
    input: GitInspectForcePushInput,
  ) => Effect.Effect<GitInspectForcePushResult, GitManagerServiceError>;
  readonly generateCommitMessage: (
    input: GitGenerateCommitMessageInput,
  ) => Effect.Effect<GitGenerateCommitMessageResult, GitManagerServiceError>;
  readonly preparePullRequestDraft: (
    input: GitPreparePullRequestDraftInput,
  ) => Effect.Effect<GitPreparePullRequestDraftResult, GitManagerServiceError>;
  readonly generatePullRequestDraft: (
    input: GitGeneratePullRequestDraftInput,
  ) => Effect.Effect<GitGeneratePullRequestDraftResult, GitManagerServiceError>;
  readonly resolvePullRequest: (
    input: GitPullRequestRefInput,
  ) => Effect.Effect<GitResolvePullRequestResult, GitManagerServiceError>;
  readonly preparePullRequestThread: (
    input: GitPreparePullRequestThreadInput,
  ) => Effect.Effect<GitPreparePullRequestThreadResult, GitManagerServiceError>;
  readonly listRefs: (input: VcsListRefsInput) => Effect.Effect<VcsListRefsResult, GitCommandError>;
  /** See GitVcsDriverShape.branchExists. False for a non-repository cwd. */
  readonly branchExists: (input: {
    readonly cwd: string;
    readonly branchName: string;
  }) => Effect.Effect<boolean, GitCommandError>;
  /** See GitVcsDriverShape.listWorktrees. Empty for a non-repository cwd. */
  readonly listWorktrees: (input: {
    readonly cwd: string;
  }) => Effect.Effect<ReadonlyArray<GitWorktreeEntry>, GitCommandError>;
  /** See GitVcsDriverShape.findWorktreeByBranch. Null for a non-repository cwd. */
  readonly findWorktreeByBranch: (input: {
    readonly cwd: string;
    readonly branchName: string;
  }) => Effect.Effect<GitWorktreeEntry | null, GitCommandError>;
  /** See GitVcsDriverShape.listWorktreeStatuses. Empty for a non-repository cwd. */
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
  readonly createWorktree: (
    input: VcsCreateWorktreeInput,
  ) => Effect.Effect<VcsCreateWorktreeResult, GitCommandError>;
  /** See GitVcsDriverShape.resolveFreshWorktreeBase. */
  readonly resolveFreshWorktreeBase: (input: {
    readonly cwd: string;
    readonly branch: string;
    readonly consumePrefetch?: boolean;
  }) => Effect.Effect<GitWorktreeBaseRef, GitCommandError>;
  /** See GitVcsDriverShape.resolveFreshWorktreeBaseCommit. */
  readonly resolveFreshWorktreeBaseCommit?: (input: {
    readonly cwd: string;
    readonly branch: string;
    readonly consumePrefetch?: boolean;
  }) => Effect.Effect<GitWorktreeBaseCommitRef, GitCommandError>;
  /** See GitVcsDriverShape.resolveCommitSha. */
  readonly resolveCommitSha?: (input: {
    readonly cwd: string;
    readonly ref: string;
  }) => Effect.Effect<string | null, GitCommandError>;
  /** See GitVcsDriverShape.prefetchWorktreeBase. */
  readonly prefetchWorktreeBase?: (input: {
    readonly cwd: string;
    readonly branch: string;
  }) => Effect.Effect<void>;
  readonly releaseUnusedStoredWorktrees?: GitVcsDriverShape["releaseUnusedStoredWorktrees"];
  readonly storedWorktreeOwner?: GitVcsDriverShape["storedWorktreeOwner"];
  readonly restoreStoredWorktree?: GitVcsDriverShape["restoreStoredWorktree"];
  readonly removeWorktree: (input: GitRemoveWorktreeInput) => Effect.Effect<void, GitCommandError>;
  /** See GitVcsDriverShape.isWorktreeCleanIncludingIgnored. Fails closed (`false`). */
  readonly isWorktreeCleanIncludingIgnored?: (input: {
    readonly allowRebuildable?: boolean;
    readonly cwd: string;
    readonly path: string;
  }) => Effect.Effect<boolean>;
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
  readonly renameBranch: (input: {
    readonly cwd: string;
    readonly oldBranch: string;
    readonly newBranch: string;
  }) => Effect.Effect<{ readonly branch: string }, GitManagerServiceError>;
}

export class GitWorkflowService extends Context.Service<
  GitWorkflowService,
  GitWorkflowServiceShape
>()("threadlines/git/GitWorkflowService") {}

function withRepositoryContext<T extends VcsStatusLocalResult>(
  status: T,
  cwd: string,
  handle: VcsDriverHandle,
): T & Pick<VcsStatusLocalResult, "repositoryRoot" | "repositoryRootRelation"> {
  const repositoryRoot = handle.repository.rootPath;
  return {
    ...status,
    repositoryRoot,
    repositoryRootRelation: resolveRepositoryRootRelation(repositoryRoot, cwd),
  };
}

/** Symlink-resolved form for comparison; the raw value when resolution fails. */
function toComparableRealPath(value: string): string {
  try {
    return NodeFS.realpathSync.native(value);
  } catch {
    return value;
  }
}

/**
 * "ancestor" gates the whole source-control panel behind a confirmation.
 * Plain string comparison used to raise that gate for healthy checkouts
 * whenever git's resolved root differed from the configured cwd only by
 * symlinks, casing, or separators (git realpaths its answers; the configured
 * cwd may be the symlinked spelling). Compare after resolving symlinks and
 * normalizing separators and case instead. Anything still unequal keeps the
 * gate up: a false gate is a visible, dismissible banner, while a false
 * "same" would silently expose repository-wide actions — e.g. a cwd
 * symlinked into a subdirectory of a larger repository.
 */
export function resolveRepositoryRootRelation(
  repositoryRoot: string,
  cwd: string,
): "same" | "ancestor" {
  if (areFilesystemPathsEqual(repositoryRoot, cwd)) {
    return "same";
  }
  return areFilesystemPathsEqual(toComparableRealPath(repositoryRoot), toComparableRealPath(cwd))
    ? "same"
    : "ancestor";
}

const unsupportedGitWorkflow = (operation: string, cwd: string, detail: string) =>
  new GitManagerError({
    operation,
    detail: `${detail} (${cwd})`,
  });

const unsupportedGitCommand = (operation: string, cwd: string, detail: string) =>
  new GitCommandError({
    operation,
    command: "vcs-route",
    cwd,
    detail,
  });

function nonRepositoryLocalStatus(pathMissing = false): VcsStatusLocalResult {
  return {
    isRepo: false,
    ...(pathMissing ? { pathMissing: true } : {}),
    hasPrimaryRemote: false,
    isDefaultRef: false,
    refName: null,
    headSha: null,
    hasWorkingTreeChanges: false,
    workingTree: {
      files: [],
      insertions: 0,
      deletions: 0,
    },
  };
}

function nonRepositoryStatus(pathMissing = false): VcsStatusResult {
  return {
    ...nonRepositoryLocalStatus(pathMissing),
    hasUpstream: false,
    aheadCount: 0,
    behindCount: 0,
    aheadOfDefaultCount: 0,
    pr: null,
  };
}

/** Git isn't on this computer: there is nothing to read, and nothing went wrong. */
const isGitMissing = (error: VcsError) =>
  error._tag === "VcsProcessSpawnError" &&
  error.command.startsWith("git ") &&
  isMissingExecutableCause(error.cause);

function nonRepositoryListRefs(): VcsListRefsResult {
  return {
    refs: [],
    isRepo: false,
    hasPrimaryRemote: false,
    nextCursor: null,
    totalCount: 0,
  };
}

function nonRepositoryCommitGraph(): VcsCommitGraphResult {
  return {
    commits: [],
    truncated: false,
  };
}

export const make = Effect.fn("makeGitWorkflowService")(function* () {
  const registry = yield* VcsDriverRegistry;
  const git = yield* GitVcsDriver;
  const jjWorkflow = yield* Effect.serviceOption(JjVcsWorkflow);
  const gitManager = yield* GitManager;
  const fileSystem = yield* FileSystem.FileSystem;

  const selectWorkflowDriver = (handle: VcsDriverHandle): GitVcsDriverShape | null => {
    if (handle.kind === "git") {
      return git;
    }
    if (handle.kind === "jj" && Option.isSome(jjWorkflow)) {
      return jjWorkflow.value;
    }
    return null;
  };

  /**
   * "Not a repository" and "not there at all" both arrive here as a null
   * driver handle, and the UI turns the first into an "Initialize Git" call to
   * action. Offering that for a checkout the user's agent deleted is worse than
   * unhelpful, so the two are separated before the status leaves the server.
   */
  const isPathMissing = (cwd: string) =>
    checkoutPresence(cwd).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.map((presence) => presence === "missing"),
    );

  const ensureGit = Effect.fn("GitWorkflowService.ensureGit")(function* (
    operation: string,
    cwd: string,
  ) {
    const handle = yield* registry
      .resolve({ cwd })
      .pipe(
        Effect.mapError((error) =>
          unsupportedGitWorkflow(
            operation,
            cwd,
            error instanceof Error ? error.message : String(error),
          ),
        ),
      );
    if (selectWorkflowDriver(handle) === null) {
      return yield* unsupportedGitWorkflow(
        operation,
        cwd,
        `The ${operation} workflow is not supported for detected VCS kind ${handle.kind}.`,
      );
    }
  });

  const ensureGitCommand = Effect.fn("GitWorkflowService.ensureGitCommand")(function* (
    operation: string,
    cwd: string,
  ): Effect.fn.Return<GitVcsDriverShape, GitCommandError> {
    const handle = yield* registry
      .resolve({ cwd })
      .pipe(
        Effect.mapError((error) =>
          unsupportedGitCommand(
            operation,
            cwd,
            error instanceof Error ? error.message : String(error),
          ),
        ),
      );
    const driver = selectWorkflowDriver(handle);
    if (driver === null) {
      return yield* unsupportedGitCommand(
        operation,
        cwd,
        `The ${operation} command is not supported for detected VCS kind ${handle.kind}.`,
      );
    }
    return driver;
  });

  const detectGitRepositoryForStatus = Effect.fn("GitWorkflowService.detectGitRepositoryForStatus")(
    function* (operation: string, cwd: string) {
      const handle = yield* registry.detect({ cwd }).pipe(
        Effect.catchIf(isGitMissing, () => Effect.succeed("git-missing" as const)),
        Effect.mapError((error) =>
          unsupportedGitWorkflow(
            operation,
            cwd,
            error instanceof Error ? error.message : String(error),
          ),
        ),
      );
      if (!handle || handle === "git-missing") {
        return handle;
      }
      if (selectWorkflowDriver(handle) === null) {
        return yield* unsupportedGitWorkflow(
          operation,
          cwd,
          `The ${operation} workflow is not supported for detected VCS kind ${handle.kind}.`,
        );
      }
      return handle;
    },
  );

  const detectGitRepositoryForCommand = Effect.fn(
    "GitWorkflowService.detectGitRepositoryForCommand",
  )(function* (
    operation: string,
    cwd: string,
    // Only for what is shown: work on worktrees must not take a missing Git
    // for a folder without any.
    options?: { readonly showMissingGitAsNoRepository: true },
  ): Effect.fn.Return<GitVcsDriverShape | null, GitCommandError> {
    const handle = yield* registry.detect({ cwd }).pipe(
      Effect.catchIf(
        (error) => options !== undefined && isGitMissing(error),
        () => Effect.succeed(null),
      ),
      Effect.mapError((error) =>
        unsupportedGitCommand(
          operation,
          cwd,
          error instanceof Error ? error.message : String(error),
        ),
      ),
    );
    if (!handle) {
      return null;
    }
    const driver = selectWorkflowDriver(handle);
    if (driver === null) {
      return yield* unsupportedGitCommand(
        operation,
        cwd,
        `The ${operation} command is not supported for detected VCS kind ${handle.kind}.`,
      );
    }
    return driver;
  });

  const routeGitManager =
    <Input extends { readonly cwd: string }, Output>(
      operation: string,
      run: (input: Input) => Effect.Effect<Output, GitManagerServiceError>,
    ) =>
    (input: Input) =>
      ensureGit(operation, input.cwd).pipe(Effect.andThen(run(input)));

  const nonRepository = <A extends VcsStatusLocalResult>(
    cwd: string,
    handle: "git-missing" | null,
    build: (missing: boolean) => A,
  ) =>
    Effect.gen(function* () {
      if (handle === "git-missing") return { ...build(false), gitMissing: true };
      const missing = yield* isPathMissing(cwd);
      const owner = missing && git.storedWorktreeOwner ? yield* git.storedWorktreeOwner(cwd) : null;
      const untrusted =
        !missing && git.readUntrustedRepository ? yield* git.readUntrustedRepository(cwd) : null;
      return {
        ...build(missing),
        ...(owner ? { storedWorktreeThreadId: owner } : {}),
        ...(untrusted ? { untrustedRepository: untrusted } : {}),
      };
    });
  return GitWorkflowService.of({
    status: (input) =>
      detectGitRepositoryForStatus("GitWorkflowService.status", input.cwd).pipe(
        Effect.flatMap((handle) =>
          handle && handle !== "git-missing"
            ? gitManager
                .status(input)
                .pipe(Effect.map((status) => withRepositoryContext(status, input.cwd, handle)))
            : nonRepository(input.cwd, handle, nonRepositoryStatus),
        ),
      ),
    localStatus: (input) =>
      detectGitRepositoryForStatus("GitWorkflowService.localStatus", input.cwd).pipe(
        Effect.flatMap((handle) =>
          handle && handle !== "git-missing"
            ? gitManager
                .localStatus(input)
                .pipe(Effect.map((status) => withRepositoryContext(status, input.cwd, handle)))
            : nonRepository(input.cwd, handle, nonRepositoryLocalStatus),
        ),
      ),
    remoteStatus: (input, options) =>
      detectGitRepositoryForStatus("GitWorkflowService.remoteStatus", input.cwd).pipe(
        Effect.flatMap((handle) =>
          handle && handle !== "git-missing"
            ? gitManager.remoteStatus(input, options)
            : Effect.succeed(null),
        ),
      ),
    invalidateLocalStatus: gitManager.invalidateLocalStatus,
    invalidateRemoteStatus: gitManager.invalidateRemoteStatus,
    invalidateStatus: gitManager.invalidateStatus,
    pullCurrentBranch: (input) =>
      ensureGitCommand("GitWorkflowService.pullCurrentBranch", input.cwd).pipe(
        Effect.flatMap((driver) => driver.pullCurrentBranch(input)),
      ),
    listStashes: (input) =>
      ensureGitCommand("GitWorkflowService.listStashes", input.cwd).pipe(
        Effect.flatMap((driver) => driver.listStashes(input)),
      ),
    createStash: (input) =>
      ensureGitCommand("GitWorkflowService.createStash", input.cwd).pipe(
        Effect.flatMap((driver) => driver.createStash(input)),
      ),
    applyStash: (input) =>
      ensureGitCommand("GitWorkflowService.applyStash", input.cwd).pipe(
        Effect.flatMap((driver) => driver.applyStash(input)),
      ),
    dropStash: (input) =>
      ensureGitCommand("GitWorkflowService.dropStash", input.cwd).pipe(
        Effect.flatMap((driver) => driver.dropStash(input)),
      ),
    runStackedAction: (input, options) =>
      ensureGit("GitWorkflowService.runStackedAction", input.cwd).pipe(
        Effect.andThen(gitManager.runStackedAction(input, options)),
      ),
    inspectForcePush: (input) =>
      ensureGit("GitWorkflowService.inspectForcePush", input.cwd).pipe(
        Effect.andThen(gitManager.inspectForcePush(input)),
      ),
    generateCommitMessage: (input) =>
      ensureGit("GitWorkflowService.generateCommitMessage", input.cwd).pipe(
        Effect.andThen(gitManager.generateCommitMessage(input)),
      ),
    preparePullRequestDraft: (input) =>
      ensureGit("GitWorkflowService.preparePullRequestDraft", input.cwd).pipe(
        Effect.andThen(gitManager.preparePullRequestDraft(input)),
      ),
    generatePullRequestDraft: (input) =>
      ensureGit("GitWorkflowService.generatePullRequestDraft", input.cwd).pipe(
        Effect.andThen(gitManager.generatePullRequestDraft(input)),
      ),
    resolvePullRequest: routeGitManager(
      "GitWorkflowService.resolvePullRequest",
      gitManager.resolvePullRequest,
    ),
    preparePullRequestThread: routeGitManager(
      "GitWorkflowService.preparePullRequestThread",
      gitManager.preparePullRequestThread,
    ),
    listRefs: (input) =>
      detectGitRepositoryForCommand("GitWorkflowService.listRefs", input.cwd, {
        showMissingGitAsNoRepository: true,
      }).pipe(
        Effect.flatMap((driver) =>
          driver ? driver.listRefs(input) : Effect.succeed(nonRepositoryListRefs()),
        ),
      ),
    listWorktrees: (input) =>
      detectGitRepositoryForCommand("GitWorkflowService.listWorktrees", input.cwd).pipe(
        Effect.flatMap((driver) =>
          driver
            ? driver.listWorktrees(input)
            : Effect.succeed<ReadonlyArray<GitWorktreeEntry>>([]),
        ),
      ),
    findWorktreeByBranch: (input) =>
      detectGitRepositoryForCommand("GitWorkflowService.findWorktreeByBranch", input.cwd).pipe(
        Effect.flatMap((driver) =>
          driver ? driver.findWorktreeByBranch(input) : Effect.succeed(null),
        ),
      ),
    branchExists: (input) =>
      detectGitRepositoryForCommand("GitWorkflowService.branchExists", input.cwd).pipe(
        Effect.flatMap((driver) => (driver ? driver.branchExists(input) : Effect.succeed(false))),
      ),
    listWorktreeStatuses: (input) =>
      detectGitRepositoryForCommand("GitWorkflowService.listWorktreeStatuses", input.cwd).pipe(
        Effect.flatMap((driver) =>
          driver
            ? driver.listWorktreeStatuses(input)
            : Effect.succeed<VcsListWorktreesResult>({ worktrees: [] }),
        ),
      ),
    commitGraph: (input) =>
      detectGitRepositoryForCommand("GitWorkflowService.commitGraph", input.cwd).pipe(
        Effect.flatMap((driver) =>
          driver ? driver.commitGraph(input) : Effect.succeed(nonRepositoryCommitGraph()),
        ),
      ),
    commitDetails: (input) =>
      ensureGitCommand("GitWorkflowService.commitDetails", input.cwd).pipe(
        Effect.flatMap((driver) => driver.commitDetails(input)),
      ),
    workingTreeDiff: (input) =>
      ensureGitCommand("GitWorkflowService.workingTreeDiff", input.cwd).pipe(
        Effect.flatMap((driver) => driver.workingTreeDiff(input)),
      ),
    discardChanges: (input) =>
      ensureGitCommand("GitWorkflowService.discardChanges", input.cwd).pipe(
        Effect.flatMap((driver) => driver.discardChanges(input)),
      ),
    stageChanges: (input) =>
      ensureGitCommand("GitWorkflowService.stageChanges", input.cwd).pipe(
        Effect.flatMap((driver) => driver.stageChanges(input)),
      ),
    unstageChanges: (input) =>
      ensureGitCommand("GitWorkflowService.unstageChanges", input.cwd).pipe(
        Effect.flatMap((driver) => driver.unstageChanges(input)),
      ),
    createWorktree: (input) =>
      ensureGitCommand("GitWorkflowService.createWorktree", input.cwd).pipe(
        Effect.flatMap((driver) => driver.createWorktree(input)),
      ),
    resolveFreshWorktreeBase: (input) =>
      ensureGitCommand("GitWorkflowService.resolveFreshWorktreeBase", input.cwd).pipe(
        Effect.flatMap((driver) => driver.resolveFreshWorktreeBase(input)),
      ),
    resolveFreshWorktreeBaseCommit: (input) =>
      ensureGitCommand("GitWorkflowService.resolveFreshWorktreeBaseCommit", input.cwd).pipe(
        Effect.flatMap((driver) =>
          driver.resolveFreshWorktreeBaseCommit !== undefined
            ? driver.resolveFreshWorktreeBaseCommit(input)
            : driver
                .resolveFreshWorktreeBase(input)
                .pipe(Effect.map((base) => ({ ...base, commitSha: null }))),
        ),
      ),
    resolveCommitSha: (input) =>
      ensureGitCommand("GitWorkflowService.resolveCommitSha", input.cwd).pipe(
        Effect.flatMap((driver) =>
          driver.resolveCommitSha !== undefined
            ? driver.resolveCommitSha(input)
            : Effect.succeed<string | null>(null),
        ),
      ),
    prefetchWorktreeBase: (input) =>
      ensureGitCommand("GitWorkflowService.prefetchWorktreeBase", input.cwd).pipe(
        Effect.flatMap((driver) =>
          driver.prefetchWorktreeBase !== undefined
            ? driver.prefetchWorktreeBase(input)
            : Effect.void,
        ),
        Effect.ignore,
      ),
    releaseUnusedStoredWorktrees: git.releaseUnusedStoredWorktrees,
    storedWorktreeOwner: git.storedWorktreeOwner,
    restoreStoredWorktree: (input) =>
      ensureGitCommand("GitWorkflowService.restoreStoredWorktree", input.cwd).pipe(
        Effect.flatMap((driver) =>
          driver === git && driver.restoreStoredWorktree
            ? driver.restoreStoredWorktree(input)
            : Effect.succeed(null),
        ),
      ),
    removeWorktree: (input) =>
      ensureGitCommand("GitWorkflowService.removeWorktree", input.cwd).pipe(
        Effect.flatMap((driver) =>
          input.storeForThread && (driver !== git || !driver.restoreStoredWorktree)
            ? Effect.fail(
                unsupportedGitCommand(
                  "GitWorkflowService.removeWorktree",
                  input.cwd,
                  "Only Git worktrees support automatic restore.",
                ),
              )
            : driver.removeWorktree(input),
        ),
      ),
    isWorktreeCleanIncludingIgnored: (input) =>
      detectGitRepositoryForCommand(
        "GitWorkflowService.isWorktreeCleanIncludingIgnored",
        input.cwd,
      ).pipe(
        Effect.flatMap((driver) =>
          driver?.isWorktreeCleanIncludingIgnored !== undefined
            ? driver.isWorktreeCleanIncludingIgnored(input)
            : Effect.succeed(false),
        ),
        Effect.catch(() => Effect.succeed(false)),
      ),
    listWorktreeSnapshots: (input) =>
      detectGitRepositoryForCommand("GitWorkflowService.listWorktreeSnapshots", input.cwd).pipe(
        Effect.flatMap((driver) =>
          driver
            ? driver.listWorktreeSnapshots(input)
            : Effect.succeed<VcsListWorktreeSnapshotsResult>({ snapshots: [] }),
        ),
      ),
    restoreWorktreeSnapshot: (input) =>
      ensureGitCommand("GitWorkflowService.restoreWorktreeSnapshot", input.cwd).pipe(
        Effect.flatMap((driver) => driver.restoreWorktreeSnapshot(input)),
      ),
    deleteWorktreeSnapshot: (input) =>
      ensureGitCommand("GitWorkflowService.deleteWorktreeSnapshot", input.cwd).pipe(
        Effect.flatMap((driver) => driver.deleteWorktreeSnapshot(input)),
      ),
    handoffCheckout: (input) =>
      ensureGitCommand("GitWorkflowService.handoffCheckout", input.cwd).pipe(
        Effect.flatMap((driver) =>
          ensureGitCommand("GitWorkflowService.handoffCheckout", input.projectCwd).pipe(
            Effect.andThen(driver.handoffCheckout(input)),
          ),
        ),
      ),
    createRef: (input) =>
      ensureGitCommand("GitWorkflowService.createRef", input.cwd).pipe(
        Effect.flatMap((driver) => driver.createRef(input)),
      ),
    createTag: (input) =>
      ensureGitCommand("GitWorkflowService.createTag", input.cwd).pipe(
        Effect.flatMap((driver) => driver.createTag(input)),
      ),
    deleteBranch: (input) =>
      ensureGitCommand("GitWorkflowService.deleteBranch", input.cwd).pipe(
        Effect.flatMap((driver) => driver.deleteBranch(input)),
      ),
    switchRef: (input) =>
      ensureGitCommand("GitWorkflowService.switchRef", input.cwd).pipe(
        Effect.flatMap((driver) => Effect.scoped(driver.switchRef(input))),
      ),
    mergeRef: (input) =>
      ensureGitCommand("GitWorkflowService.mergeRef", input.cwd).pipe(
        Effect.flatMap((driver) => driver.mergeRef(input)),
      ),
    renameBranch: (input) =>
      ensureGitCommand("GitWorkflowService.renameBranch", input.cwd).pipe(
        Effect.flatMap((driver) => driver.renameBranch(input)),
      ),
  });
});

export const layer = Layer.effect(GitWorkflowService, make());
