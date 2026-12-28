import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import {
  NonNegativeInt,
  PositiveInt,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import { ProjectRevisionFileResult } from "./project.ts";
import { SourceControlProviderError, SourceControlProviderInfo } from "./sourceControl.ts";
import { VcsDriverKind } from "./vcs.ts";

const TrimmedNonEmptyStringSchema = TrimmedNonEmptyString;
const GIT_LIST_BRANCHES_MAX_LIMIT = 200;
const VcsCommitSha = TrimmedNonEmptyStringSchema.check(Schema.isPattern(/^[0-9a-fA-F]{7,64}$/));
export const GitFullCommitSha = TrimmedNonEmptyStringSchema.check(
  Schema.isPattern(/^(?:[0-9a-fA-F]{40}|[0-9a-fA-F]{64})$/),
);
const VcsStashId = GitFullCommitSha;

// Domain Types

export const GitStackedAction = Schema.Literals([
  "commit",
  "push",
  "create_pr",
  "commit_push",
  "commit_push_pr",
]);
export type GitStackedAction = typeof GitStackedAction.Type;
export const GitActionProgressPhase = Schema.Literals(["branch", "commit", "push", "pr"]);
export type GitActionProgressPhase = typeof GitActionProgressPhase.Type;
export const GitActionProgressKind = Schema.Literals([
  "action_started",
  "phase_started",
  "hook_started",
  "hook_output",
  "hook_finished",
  "action_finished",
  "action_failed",
]);
export type GitActionProgressKind = typeof GitActionProgressKind.Type;
export const GitActionProgressStream = Schema.Literals(["stdout", "stderr"]);
export type GitActionProgressStream = typeof GitActionProgressStream.Type;
const GitCommitStepStatus = Schema.Literals([
  "created",
  "skipped_no_changes",
  "skipped_not_requested",
]);
const GitPushStepStatus = Schema.Literals([
  "pushed",
  "skipped_not_requested",
  "skipped_up_to_date",
]);
const GitBranchStepStatus = Schema.Literals(["created", "skipped_not_requested"]);
const GitPrStepStatus = Schema.Literals(["created", "opened_existing", "skipped_not_requested"]);
const VcsStatusChangeRequestState = Schema.Literals(["open", "closed", "merged"]);
export const VcsWorkingTreeFileChangeKind = Schema.Literals([
  "modified",
  "added",
  "deleted",
  "renamed",
  "copied",
  "unmerged",
  "untracked",
]);
export type VcsWorkingTreeFileChangeKind = typeof VcsWorkingTreeFileChangeKind.Type;
const GitPullRequestReference = TrimmedNonEmptyStringSchema;
const GitPullRequestState = Schema.Literals(["open", "closed", "merged"]);
const GitPreparePullRequestThreadMode = Schema.Literals(["local", "worktree"]);
export const GitRunStackedActionToastRunAction = Schema.Struct({
  kind: GitStackedAction,
});
export type GitRunStackedActionToastRunAction = typeof GitRunStackedActionToastRunAction.Type;
const GitRunStackedActionToastCta = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("none"),
  }),
  Schema.Struct({
    kind: Schema.Literal("open_pr"),
    label: TrimmedNonEmptyStringSchema,
    url: Schema.String,
  }),
  Schema.Struct({
    kind: Schema.Literal("run_action"),
    label: TrimmedNonEmptyStringSchema,
    action: GitRunStackedActionToastRunAction,
  }),
]);
export type GitRunStackedActionToastCta = typeof GitRunStackedActionToastCta.Type;
const GitRunStackedActionToast = Schema.Struct({
  title: TrimmedNonEmptyStringSchema,
  description: Schema.optional(TrimmedNonEmptyStringSchema),
  cta: GitRunStackedActionToastCta,
});
export type GitRunStackedActionToast = typeof GitRunStackedActionToast.Type;

export const VcsRef = Schema.Struct({
  name: TrimmedNonEmptyStringSchema,
  isRemote: Schema.optional(Schema.Boolean),
  remoteName: Schema.optional(TrimmedNonEmptyStringSchema),
  current: Schema.Boolean,
  isDefault: Schema.Boolean,
  worktreePath: TrimmedNonEmptyStringSchema.pipe(Schema.NullOr),
});
export type VcsRef = typeof VcsRef.Type;

const VcsWorktree = Schema.Struct({
  path: TrimmedNonEmptyStringSchema,
  refName: TrimmedNonEmptyStringSchema,
});

/**
 * One checkout of a repository plus the facts a cleanup decision needs:
 * whether removing it drops uncommitted work, and whether its branch holds
 * work the default branch never saw.
 *
 * Fields added after the first release decode with a default, so a client
 * talking to an older server still reads its listing.
 */
export const VcsWorktreeStatus = Schema.Struct({
  path: TrimmedNonEmptyStringSchema,
  /** Null for a detached checkout. */
  refName: Schema.NullOr(TrimmedNonEmptyStringSchema),
  /** The repository's main checkout, which is never removable. */
  isRoot: Schema.Boolean,
  /**
   * The checkout has uncommitted changes. Also true when git could not read it
   * (see `dirtyUnknown`), so clients that predate that field still treat an
   * unreadable checkout as having something to lose.
   */
  dirty: Schema.Boolean,
  /** `git status` failed or timed out, so nobody knows what is uncommitted. */
  dirtyUnknown: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  /**
   * Commits on this checkout's branch that the default branch cannot reach.
   * Null when the repository has no resolvable default branch, when the
   * checkout is detached, when the histories are unrelated, or when the count
   * could not be read.
   */
  unmergedCommitCount: Schema.NullOr(NonNegativeInt),
  /**
   * The branch shares no commit at all with the default branch, so a count of
   * "unmerged" commits would be the whole of its history. Happens to checkouts
   * left over from before a history rewrite.
   */
  unrelatedHistory: Schema.Boolean,
  /**
   * Every change the branch makes is already on the default branch even though
   * its commits are not: the branch was squash- or rebase-merged, or its work
   * was cherry-picked. The commits `unmergedCommitCount` counts are then copies
   * of shipped work.
   */
  mergedByContent: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  /**
   * Git still registers the checkout but its folder is gone. Removing it only
   * drops the registration; the branch stays either way.
   */
  missing: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  /**
   * Why `git worktree lock` pinned the checkout, empty when no reason was
   * given; null when it is not locked. Tools lock a checkout while an agent
   * works in it.
   */
  lockReason: Schema.NullOr(Schema.String).pipe(Schema.withDecodingDefault(Effect.succeed(null))),
  /** Inside Threadlines' own worktrees folder: one it made for a thread. */
  managed: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  /** How many paths `git status` lists as changed; null when it could not be read. */
  changedFileCount: Schema.NullOr(NonNegativeInt).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
  /** When the commit the checkout is on was made; null when it has none. */
  lastCommitAt: Schema.NullOr(Schema.String).pipe(Schema.withDecodingDefault(Effect.succeed(null))),
  /**
   * The branch name `unmergedCommitCount`, `mergedByContent`, and
   * `unrelatedHistory` were compared against; null when detached or no base
   * branch could be resolved.
   */
  baseBranchName: Schema.NullOr(TrimmedNonEmptyStringSchema).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
  /**
   * Git marks the worktree registration as prunable (for example, its folder
   * was deleted out of band or lost its `.git` link).
   */
  prunable: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  /**
   * When Threadlines created this managed worktree (from its origin marker
   * or Jujutsu workspace record); null or omitted when unknown.
   */
  createdAt: Schema.optionalKey(Schema.NullOr(Schema.String)),
});
export type VcsWorktreeStatus = typeof VcsWorktreeStatus.Type;
const GitResolvedPullRequest = Schema.Struct({
  number: PositiveInt,
  title: TrimmedNonEmptyStringSchema,
  url: Schema.String,
  baseBranch: TrimmedNonEmptyStringSchema,
  headBranch: TrimmedNonEmptyStringSchema,
  state: GitPullRequestState,
});
export type GitResolvedPullRequest = typeof GitResolvedPullRequest.Type;

// RPC Inputs

export const VcsStatusInput = Schema.Struct({
  /** Subscribe to checkout changes without starting a remote monitor. */
  localOnly: Schema.optionalKey(Schema.Boolean),
  cwd: TrimmedNonEmptyStringSchema,
});
export type VcsStatusInput = typeof VcsStatusInput.Type;

/**
 * Reads a checkout's remote status again for every subscriber, fetching its
 * upstream unless that was fetched within `upstreamMaxAgeMs`: a new thread
 * about to start on the checkout shows how far behind the remote it is.
 */
export const VcsRefreshRemoteStatusInput = Schema.Struct({
  cwd: TrimmedNonEmptyStringSchema,
  upstreamMaxAgeMs: NonNegativeInt,
});
export type VcsRefreshRemoteStatusInput = typeof VcsRefreshRemoteStatusInput.Type;

export const VcsPullHistoryReconciliation = Schema.Struct({
  refName: TrimmedNonEmptyStringSchema,
  upstreamRef: TrimmedNonEmptyStringSchema,
  expectedLocalSha: VcsCommitSha,
  expectedUpstreamSha: VcsCommitSha,
});
export type VcsPullHistoryReconciliation = typeof VcsPullHistoryReconciliation.Type;

export const VcsPullInput = Schema.Struct({
  cwd: TrimmedNonEmptyStringSchema,
  historyReconciliation: Schema.optional(VcsPullHistoryReconciliation),
  stashLocalChanges: Schema.optional(Schema.Boolean),
});
export type VcsPullInput = typeof VcsPullInput.Type;

export const VcsListStashesInput = Schema.Struct({
  cwd: TrimmedNonEmptyStringSchema,
});
export type VcsListStashesInput = typeof VcsListStashesInput.Type;

export const VcsCreateStashInput = Schema.Struct({
  cwd: TrimmedNonEmptyStringSchema,
  message: Schema.optional(TrimmedNonEmptyStringSchema.check(Schema.isMaxLength(200))),
  includeUntracked: Schema.Boolean,
});
export type VcsCreateStashInput = typeof VcsCreateStashInput.Type;

export const VcsApplyStashInput = Schema.Struct({
  cwd: TrimmedNonEmptyStringSchema,
  selector: TrimmedNonEmptyStringSchema,
  expectedStashId: VcsStashId,
  dropAfterApply: Schema.Boolean,
});
export type VcsApplyStashInput = typeof VcsApplyStashInput.Type;

export const VcsDropStashInput = Schema.Struct({
  cwd: TrimmedNonEmptyStringSchema,
  selector: TrimmedNonEmptyStringSchema,
  expectedStashId: VcsStashId,
});
export type VcsDropStashInput = typeof VcsDropStashInput.Type;

// Remote authentication failures classified from git stderr, and the
// remediation actions the server can apply on the user's behalf.

export const GitRemoteAuthScheme = Schema.Literals(["https", "ssh"]);
export type GitRemoteAuthScheme = typeof GitRemoteAuthScheme.Type;

export const GitRemoteAuthFailureKind = Schema.Literals([
  "https_credentials_unavailable",
  "https_credentials_rejected",
  "ssh_permission_denied",
  "ssh_host_key_verification_failed",
]);
export type GitRemoteAuthFailureKind = typeof GitRemoteAuthFailureKind.Type;

export const GitRemoteAuthFailure = Schema.Struct({
  kind: GitRemoteAuthFailureKind,
  scheme: GitRemoteAuthScheme,
  host: Schema.NullOr(TrimmedNonEmptyStringSchema),
});
export type GitRemoteAuthFailure = typeof GitRemoteAuthFailure.Type;

export const GitAuthRemediationActionId = Schema.Literals(["gh_setup_git", "switch_remote_to_ssh"]);
export type GitAuthRemediationActionId = typeof GitAuthRemediationActionId.Type;

export const GitAuthRemediationAction = Schema.Struct({
  id: GitAuthRemediationActionId,
  title: TrimmedNonEmptyStringSchema,
  description: Schema.String,
  command: TrimmedNonEmptyStringSchema,
  applicable: Schema.Boolean,
  inapplicableReason: Schema.NullOr(Schema.String),
  recommended: Schema.Boolean,
});
export type GitAuthRemediationAction = typeof GitAuthRemediationAction.Type;

export const GitAuthRemediationPlanInput = Schema.Struct({
  cwd: TrimmedNonEmptyStringSchema,
});
export type GitAuthRemediationPlanInput = typeof GitAuthRemediationPlanInput.Type;

export const GitAuthRemediationPlan = Schema.Struct({
  remoteName: Schema.NullOr(TrimmedNonEmptyStringSchema),
  remoteUrl: Schema.NullOr(TrimmedNonEmptyStringSchema),
  host: Schema.NullOr(TrimmedNonEmptyStringSchema),
  scheme: Schema.NullOr(GitRemoteAuthScheme),
  actions: Schema.Array(GitAuthRemediationAction),
});
export type GitAuthRemediationPlan = typeof GitAuthRemediationPlan.Type;

export const GitApplyAuthRemediationInput = Schema.Struct({
  cwd: TrimmedNonEmptyStringSchema,
  actionId: GitAuthRemediationActionId,
});
export type GitApplyAuthRemediationInput = typeof GitApplyAuthRemediationInput.Type;

export const GitApplyAuthRemediationResult = Schema.Struct({
  actionId: GitAuthRemediationActionId,
  detail: TrimmedNonEmptyStringSchema,
});
export type GitApplyAuthRemediationResult = typeof GitApplyAuthRemediationResult.Type;

export const GitCommitHookFailure = Schema.Struct({
  /** Bypassable Git commit hook that exited non-zero (`pre-commit` or `commit-msg`), when identified. */
  hookName: Schema.NullOr(TrimmedNonEmptyStringSchema),
  /** Checked-out branch when the commit failed, or `null` for detached HEAD. */
  branch: Schema.NullOr(TrimmedNonEmptyStringSchema),
  /** Checked-out HEAD SHA when the commit failed, or `null` before the first commit. */
  headSha: Schema.optional(Schema.NullOr(GitFullCommitSha)),
  /** Prepared Git index tree SHA that failed the hook; verified on `--no-verify` retry so new edits cannot bypass hooks. */
  expectedTreeSha: Schema.optional(GitFullCommitSha),
  /** Exact commit message (user-written or generated) so a one-off retry reuses it without regenerating. */
  commitMessage: Schema.optional(TrimmedNonEmptyStringSchema.check(Schema.isMaxLength(10_000))),
});
export type GitCommitHookFailure = typeof GitCommitHookFailure.Type;

const GitIdentityField = TrimmedNonEmptyStringSchema.check(
  Schema.isMaxLength(200),
  // Git drops these from a commit's author line.
  Schema.isPattern(/^[^<>\r\n]*$/u),
);

/** The name and email Git puts on a commit. */
export const GitCommitIdentity = Schema.Struct({
  name: GitIdentityField,
  email: GitIdentityField,
});
export type GitCommitIdentity = typeof GitCommitIdentity.Type;

/** Git has no name or email to commit with, as on a new computer. Holds the part it does have. */
export const GitCommitIdentityMissing = Schema.Struct({
  name: Schema.NullOr(Schema.String),
  email: Schema.NullOr(Schema.String),
});
export type GitCommitIdentityMissing = typeof GitCommitIdentityMissing.Type;

export const GitPushNonFastForwardFailure = Schema.Struct({
  /** Checked-out local branch being pushed. */
  branch: TrimmedNonEmptyStringSchema,
  /** Target remote name resolved for the push. */
  remoteName: TrimmedNonEmptyStringSchema,
  /** Target branch name on the remote. */
  remoteBranch: TrimmedNonEmptyStringSchema,
  /** Full remote ref name, e.g. `refs/heads/feature/x`. */
  remoteRef: TrimmedNonEmptyStringSchema,
  /** Human-readable remote branch label, e.g. `origin/feature/x`. */
  remoteDisplayRef: TrimmedNonEmptyStringSchema,
  /** SHA-256 fingerprint of the exact push URL inspected (never exposes embedded credentials). */
  pushEndpointHash: GitFullCommitSha,
  /** Live tip SHA on the actual push destination when inspected. */
  remoteHeadSha: GitFullCommitSha,
  /** Exact local commit SHA confirmed for pushing. */
  localHeadSha: GitFullCommitSha,
});
export type GitPushNonFastForwardFailure = typeof GitPushNonFastForwardFailure.Type;

export const GitForceWithLeaseInput = Schema.Struct({
  /** Exact remote name confirmed by the user. */
  remoteName: TrimmedNonEmptyStringSchema,
  /** Exact remote ref confirmed by the user (`refs/heads/...`). */
  remoteRef: TrimmedNonEmptyStringSchema,
  /** SHA-256 fingerprint of the exact push URL confirmed by the user. */
  expectedPushEndpointHash: GitFullCommitSha,
  /** Exact remote tip SHA pinned by `--force-with-lease`. */
  expectedRemoteSha: GitFullCommitSha,
  /** Exact local commit SHA used as the source of the push refspec. */
  expectedLocalSha: GitFullCommitSha,
});
export type GitForceWithLeaseInput = typeof GitForceWithLeaseInput.Type;

export const GitInspectForcePushInput = Schema.Struct({
  cwd: TrimmedNonEmptyStringSchema,
});
export type GitInspectForcePushInput = typeof GitInspectForcePushInput.Type;

export const GitInspectForcePushResult = Schema.Union([
  Schema.Struct({
    status: Schema.Literal("eligible"),
    target: GitPushNonFastForwardFailure,
  }),
  Schema.Struct({
    status: Schema.Literal("ineligible"),
    reason: TrimmedNonEmptyStringSchema,
  }),
]);
export type GitInspectForcePushResult = typeof GitInspectForcePushResult.Type;

export const GitRunStackedActionInput = Schema.Struct({
  actionId: TrimmedNonEmptyStringSchema,
  cwd: TrimmedNonEmptyStringSchema,
  projectId: Schema.optionalKey(ProjectId),
  action: GitStackedAction,
  commitMessage: Schema.optional(TrimmedNonEmptyStringSchema.check(Schema.isMaxLength(10_000))),
  featureBranch: Schema.optional(Schema.Boolean),
  filePaths: Schema.optional(
    Schema.Array(TrimmedNonEmptyStringSchema).check(Schema.isMinLength(1)),
  ),
  /** Custom pull request title from the pre-submit preview dialog; skips AI generation when set. */
  prTitle: Schema.optional(TrimmedNonEmptyStringSchema.check(Schema.isMaxLength(500))),
  /** Custom pull request body from the pre-submit preview dialog; may be empty. */
  prBody: Schema.optional(Schema.String.check(Schema.isMaxLength(65_536))),
  /** Create the pull request as a draft across supported hosting providers. */
  prDraft: Schema.optional(Schema.Boolean),
  /** Confirmed target base branch from the pre-submit preview dialog. */
  prBaseBranch: Schema.optional(TrimmedNonEmptyStringSchema),
  /** Branch expected when submitting from a prepared preview or recovery dialog; `null` requires detached HEAD. */
  expectedBranch: Schema.optional(Schema.NullOr(TrimmedNonEmptyStringSchema)),
  /** HEAD SHA expected when submitting from a prepared preview or recovery dialog; `null` requires unborn HEAD. */
  expectedHeadSha: Schema.optional(Schema.NullOr(VcsCommitSha)),
  /** One-off bypass of `pre-commit` and `commit-msg` hooks (`git commit --no-verify`). */
  noVerify: Schema.optional(Schema.Boolean),
  /** Prepared index tree SHA expected when retrying a failed commit hook with `noVerify`. */
  expectedTreeSha: Schema.optional(GitFullCommitSha),
  /** Confirmed `--force-with-lease` target for non-default branch push recovery. */
  forceWithLease: Schema.optional(GitForceWithLeaseInput),
  /** Saved to the computer's Git settings before the commit; answers `commitIdentityMissing`. */
  commitIdentity: Schema.optional(GitCommitIdentity),
});
export type GitRunStackedActionInput = typeof GitRunStackedActionInput.Type;

export const GitGenerateCommitMessageInput = Schema.Struct({
  cwd: TrimmedNonEmptyStringSchema,
  projectId: Schema.optionalKey(ProjectId),
  filePaths: Schema.optional(
    Schema.Array(TrimmedNonEmptyStringSchema).check(Schema.isMinLength(1)),
  ),
});
export type GitGenerateCommitMessageInput = typeof GitGenerateCommitMessageInput.Type;

export const GitPrTemplateOption = Schema.Struct({
  /** Repository-relative template path in the committed base tree. */
  path: TrimmedNonEmptyStringSchema,
  /** Human-readable template label shown in the picker. */
  name: TrimmedNonEmptyStringSchema,
  /** Template markdown content from the committed base tree. */
  content: Schema.String,
  /** True when the host convention treats this file as the repository's default template. */
  isDefault: Schema.Boolean,
});
export type GitPrTemplateOption = typeof GitPrTemplateOption.Type;

export const GitPreparePullRequestDraftInput = Schema.Struct({
  cwd: TrimmedNonEmptyStringSchema,
  projectId: Schema.optionalKey(ProjectId),
  /** True when creating a new feature branch off the current default branch before opening the PR. */
  featureBranch: Schema.optional(Schema.Boolean),
});
export type GitPreparePullRequestDraftInput = typeof GitPreparePullRequestDraftInput.Type;

export const GitGeneratePullRequestDraftInput = Schema.Struct({
  cwd: TrimmedNonEmptyStringSchema,
  projectId: Schema.optionalKey(ProjectId),
  /** True when generating from local commits ahead of the remote default branch. */
  featureBranch: Schema.optional(Schema.Boolean),
  /**
   * Repository-relative template path from `preparePullRequestDraft`. Omit to
   * use the default template policy; pass `null` to generate without any template.
   */
  templatePath: Schema.optional(Schema.NullOr(TrimmedNonEmptyStringSchema)),
  expectedBranch: Schema.optional(TrimmedNonEmptyStringSchema),
  expectedHeadSha: Schema.optional(VcsCommitSha),
});
export type GitGeneratePullRequestDraftInput = typeof GitGeneratePullRequestDraftInput.Type;

export const VcsListRefsInput = Schema.Struct({
  cwd: TrimmedNonEmptyStringSchema,
  query: Schema.optional(TrimmedNonEmptyStringSchema.check(Schema.isMaxLength(256))),
  cursor: Schema.optional(NonNegativeInt),
  limit: Schema.optional(
    PositiveInt.check(Schema.isLessThanOrEqualTo(GIT_LIST_BRANCHES_MAX_LIMIT)),
  ),
  /** Force a new shared repository snapshot instead of reusing the warm one. */
  refresh: Schema.optional(Schema.Boolean),
});
export type VcsListRefsInput = typeof VcsListRefsInput.Type;

export const VcsCommitGraphInput = Schema.Struct({
  cwd: TrimmedNonEmptyStringSchema,
  limit: Schema.optional(PositiveInt.check(Schema.isLessThanOrEqualTo(100))),
});
export type VcsCommitGraphInput = typeof VcsCommitGraphInput.Type;

export const VcsCommitDetailsInput = Schema.Struct({
  cwd: TrimmedNonEmptyStringSchema,
  sha: VcsCommitSha,
});
export type VcsCommitDetailsInput = typeof VcsCommitDetailsInput.Type;

export const VcsWorkingTreeDiffInput = Schema.Struct({
  cwd: TrimmedNonEmptyStringSchema,
  filePaths: Schema.optional(
    Schema.Array(TrimmedNonEmptyStringSchema).check(Schema.isMinLength(1)),
  ),
  ignoreWhitespace: Schema.optional(Schema.Boolean),
  /**
   * For a diff an agent asked for (room tools, side answers): no text
   * conversion or filesystem monitor programs run, and paths are literal.
   * The repo's clean filters still run on staging, as every checkpoint does.
   */
  readOnlyProfile: Schema.optional(Schema.Boolean),
});
export type VcsWorkingTreeDiffInput = typeof VcsWorkingTreeDiffInput.Type;

export const VcsWorkingTreeDiffResult = Schema.Struct({
  diff: Schema.String,
});
export type VcsWorkingTreeDiffResult = typeof VcsWorkingTreeDiffResult.Type;

/**
 * One file of the working tree's change as the last commit (`head`) or the
 * disk (`worktree`) holds it: the two sides of a picture in the Diff tab's
 * uncommitted view. The path is repository-root-relative, as the working tree
 * diff names it, and never leaves the repository.
 */
export const VcsReadRepositoryFileInput = Schema.Struct({
  cwd: TrimmedNonEmptyStringSchema,
  path: TrimmedNonEmptyStringSchema.check(Schema.isMaxLength(4096)),
  source: Schema.Literals(["head", "worktree"]),
});
export type VcsReadRepositoryFileInput = typeof VcsReadRepositoryFileInput.Type;

export const VcsReadRepositoryFileResult = ProjectRevisionFileResult;
export type VcsReadRepositoryFileResult = typeof VcsReadRepositoryFileResult.Type;

export const VcsDiscardChangesInput = Schema.Struct({
  cwd: TrimmedNonEmptyStringSchema,
  filePaths: Schema.Array(TrimmedNonEmptyStringSchema).check(Schema.isMinLength(1)),
  scope: Schema.optional(Schema.Literals(["all", "unstaged"])),
});
export type VcsDiscardChangesInput = typeof VcsDiscardChangesInput.Type;

export const VcsDiscardChangesResult = Schema.Struct({
  discardedPaths: Schema.Array(TrimmedNonEmptyStringSchema),
});
export type VcsDiscardChangesResult = typeof VcsDiscardChangesResult.Type;

export const VcsStageChangesInput = Schema.Struct({
  cwd: TrimmedNonEmptyStringSchema,
  filePaths: Schema.Array(TrimmedNonEmptyStringSchema).check(Schema.isMinLength(1)),
});
export type VcsStageChangesInput = typeof VcsStageChangesInput.Type;

export const VcsStageChangesResult = Schema.Struct({
  stagedPaths: Schema.Array(TrimmedNonEmptyStringSchema),
});
export type VcsStageChangesResult = typeof VcsStageChangesResult.Type;

export const VcsUnstageChangesInput = Schema.Struct({
  cwd: TrimmedNonEmptyStringSchema,
  filePaths: Schema.Array(TrimmedNonEmptyStringSchema).check(Schema.isMinLength(1)),
});
export type VcsUnstageChangesInput = typeof VcsUnstageChangesInput.Type;

export const VcsUnstageChangesResult = Schema.Struct({
  unstagedPaths: Schema.Array(TrimmedNonEmptyStringSchema),
});
export type VcsUnstageChangesResult = typeof VcsUnstageChangesResult.Type;

export const VcsCreateWorktreeInput = Schema.Struct({
  cwd: TrimmedNonEmptyStringSchema,
  projectId: Schema.optionalKey(ProjectId),
  refName: TrimmedNonEmptyStringSchema,
  newRefName: Schema.optional(TrimmedNonEmptyStringSchema),
  path: Schema.NullOr(TrimmedNonEmptyStringSchema),
  /**
   * Whether to copy gitignored files matching `.worktreeinclude` from the
   * source checkout into the new worktree. Defaults to true; callers checking
   * out untrusted PR heads set this to false.
   */
  copyWorktreeInclude: Schema.optional(Schema.Boolean),
});
export type VcsCreateWorktreeInput = typeof VcsCreateWorktreeInput.Type;

export const VcsListWorktreesInput = Schema.Struct({
  cwd: TrimmedNonEmptyStringSchema,
  /**
   * `elsewhere`: only the checkouts Threadlines did not make (not the main
   * one, and none in its own worktrees folder), the ones a user can pick up.
   * Left out: every checkout. An older server ignores it and lists them all.
   */
  scope: Schema.optional(Schema.Literal("elsewhere")),
  /**
   * False lists the checkouts without reading what is in them: only `path`,
   * `refName`, `isRoot`, `missing`, `lockReason` and `managed` are real, and
   * the rest say "unknown" (`dirtyUnknown`, nulls). Reading a checkout costs
   * a `git status` there, which adds up to seconds across a few dozen; a
   * count or a menu needs none of it. An older server reads them anyway.
   */
  statuses: Schema.optional(Schema.Boolean),
});
export type VcsListWorktreesInput = typeof VcsListWorktreesInput.Type;

export const GitPullRequestRefInput = Schema.Struct({
  cwd: TrimmedNonEmptyStringSchema,
  reference: GitPullRequestReference,
});
export type GitPullRequestRefInput = typeof GitPullRequestRefInput.Type;

export const GitPreparePullRequestThreadInput = Schema.Struct({
  cwd: TrimmedNonEmptyStringSchema,
  projectId: Schema.optionalKey(ProjectId),
  reference: GitPullRequestReference,
  mode: GitPreparePullRequestThreadMode,
  threadId: Schema.optional(ThreadId),
});
export type GitPreparePullRequestThreadInput = typeof GitPreparePullRequestThreadInput.Type;

export const VcsRemoveWorktreeInput = Schema.Struct({
  cwd: TrimmedNonEmptyStringSchema,
  path: TrimmedNonEmptyStringSchema,
  force: Schema.optional(Schema.Boolean),
  /**
   * Also remove a checkout `git worktree lock` pinned. Sent only for a row the
   * user ticked while it showed the lock.
   */
  unlock: Schema.optional(Schema.Boolean),
  /**
   * Whether to save a recovery snapshot ref before removing a dirty or
   * detached-HEAD worktree. Defaults to true; internal rollback paths pass
   * false so aborted creations do not leave recovery snapshots behind.
   */
  saveSnapshot: Schema.optional(Schema.Boolean),
  /**
   * Optional local branch name to also delete after removing the worktree.
   * Only deleted when the server verifies the checkout is still on this exact
   * branch, the branch is not the repository's default branch, its work is
   * already shipped, and it is not checked out elsewhere.
   */
  deleteBranchName: Schema.optional(TrimmedNonEmptyStringSchema),
  /**
   * When true, the server verifies before removal that neither live nor
   * archived non-deleted threads reference this worktree, and fails closed if
   * thread ownership cannot be checked.
   */
  onlyIfUnreferenced: Schema.optional(Schema.Boolean),
  /** Delete it without running the project's cleanup script. */
  skipCleanupScript: Schema.optional(Schema.Boolean),
});
export type VcsRemoveWorktreeInput = typeof VcsRemoveWorktreeInput.Type;

export const VcsWorktreeSnapshot = Schema.Struct({
  id: TrimmedNonEmptyStringSchema,
  refName: TrimmedNonEmptyStringSchema,
  commitSha: VcsCommitSha,
  worktreePath: TrimmedNonEmptyStringSchema,
  branch: Schema.NullOr(TrimmedNonEmptyStringSchema),
  headSha: Schema.NullOr(VcsCommitSha),
  hasWorkingTreeChanges: Schema.Boolean,
  hasStagedChanges: Schema.Boolean,
  changedFileCount: NonNegativeInt,
  capturedAt: TrimmedNonEmptyStringSchema,
  copyWorktreeInclude: Schema.Boolean,
});
export type VcsWorktreeSnapshot = typeof VcsWorktreeSnapshot.Type;

export const VcsListWorktreeSnapshotsInput = Schema.Struct({
  cwd: TrimmedNonEmptyStringSchema,
});
export type VcsListWorktreeSnapshotsInput = typeof VcsListWorktreeSnapshotsInput.Type;

export const VcsListWorktreeSnapshotsResult = Schema.Struct({
  snapshots: Schema.Array(VcsWorktreeSnapshot),
});
export type VcsListWorktreeSnapshotsResult = typeof VcsListWorktreeSnapshotsResult.Type;

export const VcsRestoreWorktreeSnapshotInput = Schema.Struct({
  cwd: TrimmedNonEmptyStringSchema,
  projectId: Schema.optionalKey(ProjectId),
  refName: TrimmedNonEmptyStringSchema,
  path: Schema.optional(Schema.NullOr(TrimmedNonEmptyStringSchema)),
  branch: Schema.optional(Schema.NullOr(TrimmedNonEmptyStringSchema)),
  /** Delete the recovery snapshot ref after a verified restore. Defaults to true. */
  deleteSnapshot: Schema.optional(Schema.Boolean),
});
export type VcsRestoreWorktreeSnapshotInput = typeof VcsRestoreWorktreeSnapshotInput.Type;

export const VcsRestoreWorktreeSnapshotResult = Schema.Struct({
  worktree: Schema.Struct({
    path: TrimmedNonEmptyStringSchema,
    refName: TrimmedNonEmptyStringSchema,
  }),
  restoredChanges: Schema.Boolean,
  snapshotDeleted: Schema.Boolean,
  warnings: Schema.optional(Schema.Array(TrimmedNonEmptyStringSchema)),
});
export type VcsRestoreWorktreeSnapshotResult = typeof VcsRestoreWorktreeSnapshotResult.Type;

export const VcsDeleteWorktreeSnapshotInput = Schema.Struct({
  cwd: TrimmedNonEmptyStringSchema,
  refName: TrimmedNonEmptyStringSchema,
});
export type VcsDeleteWorktreeSnapshotInput = typeof VcsDeleteWorktreeSnapshotInput.Type;

export const VcsPreviewWorktreeCleanupInput = Schema.Struct({
  /** Minimum inactivity age in days (defaults to configured setting or 7 days when Off). */
  olderThanDays: Schema.optionalKey(PositiveInt),
  /** Whether to evaluate local branch deletion (defaults to configured setting). */
  deleteBranch: Schema.optionalKey(Schema.Boolean),
  /**
   * Client-side checkout paths that must be treated as in use even before a
   * server thread exists (for example, unsent composer drafts).
   */
  excludePaths: Schema.optionalKey(Schema.Array(TrimmedNonEmptyStringSchema)),
});
export type VcsPreviewWorktreeCleanupInput = typeof VcsPreviewWorktreeCleanupInput.Type;

export const VcsWorktreeCleanupCandidate = Schema.Struct({
  projectId: ProjectId,
  projectTitle: TrimmedNonEmptyStringSchema,
  projectWorkspaceRoot: TrimmedNonEmptyStringSchema,
  path: TrimmedNonEmptyStringSchema,
  refName: TrimmedNonEmptyStringSchema,
  baseBranchName: Schema.NullOr(TrimmedNonEmptyStringSchema),
  /** Latest activity timestamp (ISO string) used for the inactivity threshold. */
  lastActivityAt: TrimmedNonEmptyStringSchema,
  /** Whether this candidate's shipped local branch will also be deleted. */
  willDeleteBranch: Schema.Boolean,
});
export type VcsWorktreeCleanupCandidate = typeof VcsWorktreeCleanupCandidate.Type;

export const VcsPreviewWorktreeCleanupResult = Schema.Struct({
  olderThanDays: PositiveInt,
  deleteBranch: Schema.Boolean,
  scannedProjectCount: NonNegativeInt,
  skippedProjectCount: NonNegativeInt,
  /** Unused managed worktrees left untouched for manual cleanup. */
  keptUnusedCount: NonNegativeInt,
  candidates: Schema.Array(VcsWorktreeCleanupCandidate),
});
export type VcsPreviewWorktreeCleanupResult = typeof VcsPreviewWorktreeCleanupResult.Type;

export const VcsRunWorktreeCleanupInput = Schema.Struct({
  olderThanDays: Schema.optionalKey(PositiveInt),
  deleteBranch: Schema.optionalKey(Schema.Boolean),
  /**
   * Optional allowlist of exact worktree paths (for example, from a preview).
   * The server still re-verifies every safety invariant before removing each path.
   */
  paths: Schema.optionalKey(Schema.Array(TrimmedNonEmptyStringSchema)),
  /** Client-side checkout paths to exclude (for example, unsent composer drafts). */
  excludePaths: Schema.optionalKey(Schema.Array(TrimmedNonEmptyStringSchema)),
});
export type VcsRunWorktreeCleanupInput = typeof VcsRunWorktreeCleanupInput.Type;

export const VcsWorktreeCleanupSkippedItem = Schema.Struct({
  projectTitle: TrimmedNonEmptyStringSchema,
  path: TrimmedNonEmptyStringSchema,
  reason: TrimmedNonEmptyStringSchema,
});
export type VcsWorktreeCleanupSkippedItem = typeof VcsWorktreeCleanupSkippedItem.Type;

export const VcsWorktreeCleanupFailedItem = Schema.Struct({
  projectTitle: TrimmedNonEmptyStringSchema,
  path: TrimmedNonEmptyStringSchema,
  reason: TrimmedNonEmptyStringSchema,
});
export type VcsWorktreeCleanupFailedItem = typeof VcsWorktreeCleanupFailedItem.Type;

export const VcsRunWorktreeCleanupResult = Schema.Struct({
  removedCount: NonNegativeInt,
  deletedBranchCount: NonNegativeInt,
  skipped: Schema.Array(VcsWorktreeCleanupSkippedItem),
  failed: Schema.Array(VcsWorktreeCleanupFailedItem),
});
export type VcsRunWorktreeCleanupResult = typeof VcsRunWorktreeCleanupResult.Type;

export const VcsHandoffDirection = Schema.Literals(["local-to-worktree", "worktree-to-local"]);
export type VcsHandoffDirection = typeof VcsHandoffDirection.Type;

export const VcsHandoffMode = Schema.Literals(["copy", "move"]);
export type VcsHandoffMode = typeof VcsHandoffMode.Type;

export const VcsHandoffCheckoutInput = Schema.Struct({
  cwd: TrimmedNonEmptyStringSchema,
  projectCwd: TrimmedNonEmptyStringSchema,
  projectId: Schema.optionalKey(ProjectId),
  direction: VcsHandoffDirection,
  mode: VcsHandoffMode,
  branchName: Schema.optional(Schema.NullOr(TrimmedNonEmptyStringSchema)),
});
export type VcsHandoffCheckoutInput = typeof VcsHandoffCheckoutInput.Type;

export const VcsHandoffCheckoutResult = Schema.Struct({
  targetPath: TrimmedNonEmptyStringSchema,
  targetBranch: Schema.NullOr(TrimmedNonEmptyStringSchema),
  transferredFileCount: NonNegativeInt,
  snapshotRef: Schema.NullOr(TrimmedNonEmptyStringSchema),
  warnings: Schema.optional(Schema.Array(TrimmedNonEmptyStringSchema)),
});
export type VcsHandoffCheckoutResult = typeof VcsHandoffCheckoutResult.Type;

export const VcsCreateRefInput = Schema.Struct({
  cwd: TrimmedNonEmptyStringSchema,
  refName: TrimmedNonEmptyStringSchema,
  switchRef: Schema.optional(Schema.Boolean),
});
export type VcsCreateRefInput = typeof VcsCreateRefInput.Type;

export const VcsCreateRefResult = Schema.Struct({
  refName: TrimmedNonEmptyStringSchema,
});
export type VcsCreateRefResult = typeof VcsCreateRefResult.Type;

export const VcsCreateTagInput = Schema.Struct({
  cwd: TrimmedNonEmptyStringSchema,
  tagName: TrimmedNonEmptyStringSchema,
  targetSha: TrimmedNonEmptyStringSchema,
});
export type VcsCreateTagInput = typeof VcsCreateTagInput.Type;

export const VcsCreateTagResult = Schema.Struct({
  tagName: TrimmedNonEmptyStringSchema,
  targetSha: TrimmedNonEmptyStringSchema,
});
export type VcsCreateTagResult = typeof VcsCreateTagResult.Type;

export const VcsDeleteBranchInput = Schema.Struct({
  cwd: TrimmedNonEmptyStringSchema,
  branchName: TrimmedNonEmptyStringSchema,
});
export type VcsDeleteBranchInput = typeof VcsDeleteBranchInput.Type;

export const VcsDeleteBranchResult = Schema.Struct({
  branchName: TrimmedNonEmptyStringSchema,
});
export type VcsDeleteBranchResult = typeof VcsDeleteBranchResult.Type;

export const VcsSwitchRefInput = Schema.Struct({
  cwd: TrimmedNonEmptyStringSchema,
  refName: TrimmedNonEmptyStringSchema,
});
export type VcsSwitchRefInput = typeof VcsSwitchRefInput.Type;

export const VcsMergeRefInput = Schema.Struct({
  cwd: TrimmedNonEmptyStringSchema,
  refName: TrimmedNonEmptyStringSchema,
});
export type VcsMergeRefInput = typeof VcsMergeRefInput.Type;

const VcsMergePushResult = Schema.Struct({
  status: Schema.Literals(["pushed", "skipped_up_to_date"]),
  branch: TrimmedNonEmptyStringSchema,
  upstreamBranch: Schema.optional(TrimmedNonEmptyStringSchema),
  setUpstream: Schema.optional(Schema.Boolean),
});

export const VcsMergeRefResult = Schema.Struct({
  refName: TrimmedNonEmptyStringSchema,
  push: Schema.optional(VcsMergePushResult),
});
export type VcsMergeRefResult = typeof VcsMergeRefResult.Type;

export const VcsInitInput = Schema.Struct({
  cwd: TrimmedNonEmptyStringSchema,
  kind: Schema.optional(VcsDriverKind),
  /** The person pressed a button for this. On a Mac without git, that may open
   *  Apple's installer; otherwise the request only fails. */
  offerGitSetup: Schema.optional(Schema.Boolean),
});
export type VcsInitInput = typeof VcsInitInput.Type;

// RPC Results

const VcsStatusChangeRequest = Schema.Struct({
  number: PositiveInt,
  title: TrimmedNonEmptyStringSchema,
  url: Schema.String,
  baseRef: TrimmedNonEmptyStringSchema,
  headRef: TrimmedNonEmptyStringSchema,
  state: VcsStatusChangeRequestState,
  /** Auto-merge is enabled or the PR is in the merge queue; absent where the host does not say. */
  autoMergeEnabled: Schema.optional(Schema.Boolean),
});

export const VcsJujutsuStatusSummary = Schema.Struct({
  changeId: TrimmedNonEmptyStringSchema,
  shortChangeId: TrimmedNonEmptyStringSchema,
  description: Schema.String,
  isEmpty: Schema.Boolean,
  hasConflicts: Schema.Boolean,
  workspaceName: TrimmedNonEmptyStringSchema,
  colocated: Schema.Boolean,
  bookmarksOnWorkingCopy: Schema.Array(TrimmedNonEmptyStringSchema),
  bookmarksOnParent: Schema.Array(TrimmedNonEmptyStringSchema),
});
export type VcsJujutsuStatusSummary = typeof VcsJujutsuStatusSummary.Type;

const VcsStatusLocalShape = {
  isRepo: Schema.Boolean,
  /** Active VCS driver kind for this repository; absent on servers that predate multi-VCS status. */
  vcsKind: Schema.optional(VcsDriverKind),
  /** Jujutsu working-copy summary when `vcsKind === "jj"`. */
  jj: Schema.optional(VcsJujutsuStatusSummary),
  /**
   * The directory the status was asked for no longer exists. Distinct from
   * `isRepo: false`, which means the directory is there but holds no
   * repository: only the latter is an invitation to run `git init`. Absent on
   * statuses from servers that predate the distinction.
   */
  pathMissing: Schema.optional(Schema.Boolean),
  /**
   * Git isn't on this computer, so nothing could be read: `isRepo` is false
   * whether or not the directory holds a repository, and `git init` can't help.
   * Absent on statuses from servers that predate it.
   */
  gitMissing: Schema.optional(Schema.Boolean),
  /**
   * The directory holds a repository, but another account owns it and Git
   * won't open it: `isRepo` is false and `git init` can't help. Carries the
   * command Git gives for trusting the folder. Absent on statuses from servers
   * that predate it.
   */
  untrustedRepository: Schema.optional(
    Schema.Struct({ trustCommand: TrimmedNonEmptyStringSchema }),
  ),
  storedWorktreeThreadId: Schema.optional(Schema.String),
  /** Resolved repository root used for status and source-control actions. */
  repositoryRoot: Schema.optional(TrimmedNonEmptyStringSchema),
  /** Whether the opened working directory is the repository root or a nested path within it. */
  repositoryRootRelation: Schema.optional(Schema.Literals(["same", "ancestor"])),
  sourceControlProvider: Schema.optional(SourceControlProviderInfo),
  /** Git config maps this local branch to another branch or repository. */
  requiresCheckoutPrLookup: Schema.optionalKey(Schema.Boolean),
  /** Repository web URL derived from the tracked remote, e.g. `https://github.com/owner/repo`. */
  remoteWebUrl: Schema.optional(Schema.NullOr(TrimmedNonEmptyStringSchema)),
  hasPrimaryRemote: Schema.Boolean,
  isDefaultRef: Schema.Boolean,
  refName: Schema.NullOr(TrimmedNonEmptyStringSchema),
  /** Current HEAD commit id; null before the first commit. Lets consumers detect history rewrites (amend, rebase, reset) that leave the working-tree summary unchanged. */
  headSha: Schema.optional(Schema.NullOr(TrimmedNonEmptyStringSchema)),
  hasWorkingTreeChanges: Schema.Boolean,
  workingTree: Schema.Struct({
    files: Schema.Array(
      Schema.Struct({
        path: TrimmedNonEmptyStringSchema,
        originalPath: Schema.optional(Schema.NullOr(TrimmedNonEmptyStringSchema)),
        indexStatus: Schema.optional(Schema.NullOr(VcsWorkingTreeFileChangeKind)),
        worktreeStatus: Schema.optional(Schema.NullOr(VcsWorkingTreeFileChangeKind)),
        insertions: NonNegativeInt,
        deletions: NonNegativeInt,
        stagedInsertions: Schema.optional(NonNegativeInt),
        stagedDeletions: Schema.optional(NonNegativeInt),
        unstagedInsertions: Schema.optional(NonNegativeInt),
        unstagedDeletions: Schema.optional(NonNegativeInt),
      }),
    ),
    insertions: NonNegativeInt,
    deletions: NonNegativeInt,
  }),
};

const VcsStatusRemoteShape = {
  hasUpstream: Schema.Boolean,
  aheadCount: NonNegativeInt,
  behindCount: NonNegativeInt,
  aheadOfDefaultCount: Schema.optional(NonNegativeInt),
  /**
   * The commit the upstream (remote-tracking) branch is at: what was last
   * pushed or fetched. Moves exactly when the remote branch does, unlike HEAD.
   * Null without an upstream; absent on statuses from servers that predate it.
   */
  upstreamHeadSha: Schema.optional(Schema.NullOr(TrimmedNonEmptyStringSchema)),
  /**
   * Remote-tracking ref where pushes for the checked-out branch land (for
   * example `fork/feature` in a triangular workflow, or the upstream ref
   * otherwise). Null when the branch has not been pushed to its push remote
   * yet; absent on statuses from servers that predate it.
   */
  pushRef: Schema.optional(Schema.NullOr(TrimmedNonEmptyStringSchema)),
  /** Commits ahead of `pushRef` when pushing to a distinct triangular remote. */
  pushAheadCount: Schema.optional(NonNegativeInt),
  /** Commits behind `pushRef` when pushing to a distinct triangular remote. */
  pushBehindCount: Schema.optional(NonNegativeInt),
  /**
   * True when the remote has no branches yet, so the next push makes its
   * first one. Absent otherwise, and on statuses from servers that predate it.
   */
  awaitsFirstPush: Schema.optional(Schema.Boolean),
  pr: Schema.NullOr(VcsStatusChangeRequest),
};

export const VcsStatusLocalResult = Schema.Struct(VcsStatusLocalShape);
export type VcsStatusLocalResult = typeof VcsStatusLocalResult.Type;

export const VcsStatusRemoteResult = Schema.Struct(VcsStatusRemoteShape);
export type VcsStatusRemoteResult = typeof VcsStatusRemoteResult.Type;

export const VcsStatusResult = Schema.Struct({
  ...VcsStatusLocalShape,
  ...VcsStatusRemoteShape,
});
export type VcsStatusResult = typeof VcsStatusResult.Type;

export const VcsStatusStreamEvent = Schema.Union([
  Schema.TaggedStruct("snapshot", {
    local: VcsStatusLocalResult,
    remote: Schema.NullOr(VcsStatusRemoteResult),
  }),
  Schema.TaggedStruct("localUpdated", {
    local: VcsStatusLocalResult,
  }),
  Schema.TaggedStruct("remoteUpdated", {
    remote: Schema.NullOr(VcsStatusRemoteResult),
  }),
]);
export type VcsStatusStreamEvent = typeof VcsStatusStreamEvent.Type;

export const VcsListRefsResult = Schema.Struct({
  refs: Schema.Array(VcsRef),
  isRepo: Schema.Boolean,
  hasPrimaryRemote: Schema.Boolean,
  nextCursor: NonNegativeInt.pipe(Schema.NullOr),
  totalCount: NonNegativeInt,
});
export type VcsListRefsResult = typeof VcsListRefsResult.Type;

export const VcsCommitGraphCommit = Schema.Struct({
  sha: TrimmedNonEmptyStringSchema,
  shortSha: TrimmedNonEmptyStringSchema,
  parents: Schema.Array(TrimmedNonEmptyStringSchema),
  refs: Schema.Array(TrimmedNonEmptyStringSchema),
  subject: Schema.String,
  authorName: Schema.String,
  committedAt: Schema.String,
  changeId: Schema.optional(TrimmedNonEmptyStringSchema),
  shortChangeId: Schema.optional(TrimmedNonEmptyStringSchema),
  isWorkingCopy: Schema.optional(Schema.Boolean),
  isImmutable: Schema.optional(Schema.Boolean),
  isEmpty: Schema.optional(Schema.Boolean),
  hasConflict: Schema.optional(Schema.Boolean),
});
export type VcsCommitGraphCommit = typeof VcsCommitGraphCommit.Type;

export const VcsCommitGraphResult = Schema.Struct({
  commits: Schema.Array(VcsCommitGraphCommit),
  truncated: Schema.Boolean,
});
export type VcsCommitGraphResult = typeof VcsCommitGraphResult.Type;

export const VcsCommitDetailsResult = Schema.Struct({
  sha: TrimmedNonEmptyStringSchema,
  shortSha: TrimmedNonEmptyStringSchema,
  subject: Schema.String,
  body: Schema.String,
  message: TrimmedNonEmptyStringSchema.check(Schema.isMaxLength(100_000)),
  commitUrl: Schema.NullOr(Schema.String),
});
export type VcsCommitDetailsResult = typeof VcsCommitDetailsResult.Type;

export const VcsCreateWorktreeResult = Schema.Struct({
  worktree: VcsWorktree,
  warnings: Schema.optional(Schema.Array(TrimmedNonEmptyStringSchema)),
});
export type VcsCreateWorktreeResult = typeof VcsCreateWorktreeResult.Type;

export const VcsListWorktreesResult = Schema.Struct({
  worktrees: Schema.Array(VcsWorktreeStatus),
});
export type VcsListWorktreesResult = typeof VcsListWorktreesResult.Type;

export const GitResolvePullRequestResult = Schema.Struct({
  pullRequest: GitResolvedPullRequest,
});
export type GitResolvePullRequestResult = typeof GitResolvePullRequestResult.Type;

export const GitPreparePullRequestThreadResult = Schema.Struct({
  pullRequest: GitResolvedPullRequest,
  branch: TrimmedNonEmptyStringSchema,
  worktreePath: TrimmedNonEmptyStringSchema.pipe(Schema.NullOr),
});
export type GitPreparePullRequestThreadResult = typeof GitPreparePullRequestThreadResult.Type;

export const VcsSwitchRefResult = Schema.Struct({
  refName: Schema.NullOr(TrimmedNonEmptyStringSchema),
});
export type VcsSwitchRefResult = typeof VcsSwitchRefResult.Type;

export const GitRunStackedActionResult = Schema.Struct({
  action: GitStackedAction,
  branch: Schema.Struct({
    status: GitBranchStepStatus,
    name: Schema.optional(TrimmedNonEmptyStringSchema),
  }),
  commit: Schema.Struct({
    status: GitCommitStepStatus,
    commitSha: Schema.optional(TrimmedNonEmptyStringSchema),
    subject: Schema.optional(TrimmedNonEmptyStringSchema),
  }),
  push: Schema.Struct({
    status: GitPushStepStatus,
    branch: Schema.optional(TrimmedNonEmptyStringSchema),
    upstreamBranch: Schema.optional(TrimmedNonEmptyStringSchema),
    setUpstream: Schema.optional(Schema.Boolean),
  }),
  pr: Schema.Struct({
    status: GitPrStepStatus,
    url: Schema.optional(Schema.String),
    number: Schema.optional(PositiveInt),
    baseBranch: Schema.optional(TrimmedNonEmptyStringSchema),
    headBranch: Schema.optional(TrimmedNonEmptyStringSchema),
    title: Schema.optional(TrimmedNonEmptyStringSchema),
  }),
  toast: GitRunStackedActionToast,
});
export type GitRunStackedActionResult = typeof GitRunStackedActionResult.Type;

export const GitGenerateCommitMessageResult = Schema.Struct({
  subject: TrimmedNonEmptyStringSchema,
  body: Schema.String,
  message: TrimmedNonEmptyStringSchema.check(Schema.isMaxLength(10_000)),
});
export type GitGenerateCommitMessageResult = typeof GitGenerateCommitMessageResult.Type;

export const GitPreparePullRequestDraftResult = Schema.Struct({
  provider: Schema.NullOr(SourceControlProviderInfo),
  /** Target repository display identifier (for example `owner/repo` or group path), or null. */
  repository: Schema.NullOr(TrimmedNonEmptyStringSchema),
  baseBranch: TrimmedNonEmptyStringSchema,
  /** Current or prospective head branch label shown in the preview dialog. */
  headBranch: TrimmedNonEmptyStringSchema,
  headSelector: TrimmedNonEmptyStringSchema,
  /** Current checked-out branch name at prepare time, used to detect stale previews on submit. */
  expectedBranch: Schema.NullOr(TrimmedNonEmptyStringSchema),
  /** Current HEAD commit SHA at prepare time, used to detect stale previews on submit. */
  expectedHeadSha: Schema.NullOr(VcsCommitSha),
  needsPush: Schema.Boolean,
  existingPr: Schema.NullOr(GitResolvedPullRequest),
  defaultTitle: TrimmedNonEmptyStringSchema,
  templates: Schema.Array(GitPrTemplateOption),
  defaultTemplatePath: Schema.NullOr(TrimmedNonEmptyStringSchema),
  followPrTemplates: Schema.Boolean,
});
export type GitPreparePullRequestDraftResult = typeof GitPreparePullRequestDraftResult.Type;

export const GitGeneratePullRequestDraftResult = Schema.Struct({
  title: TrimmedNonEmptyStringSchema,
  body: Schema.String,
});
export type GitGeneratePullRequestDraftResult = typeof GitGeneratePullRequestDraftResult.Type;

const VcsPullCompletedResult = Schema.Struct({
  status: Schema.Literals(["pulled", "skipped_up_to_date"]),
  refName: TrimmedNonEmptyStringSchema,
  upstreamRef: TrimmedNonEmptyStringSchema.pipe(Schema.NullOr),
});

const VcsPullHistoryReconciliationRequiredResult = Schema.Struct({
  status: Schema.Literal("requires_history_reconciliation"),
  refName: TrimmedNonEmptyStringSchema,
  upstreamRef: TrimmedNonEmptyStringSchema,
  localSha: VcsCommitSha,
  upstreamSha: VcsCommitSha,
  equivalentUpstreamCommitSha: VcsCommitSha.pipe(Schema.NullOr),
});

const VcsPullHistoryReconciledResult = Schema.Struct({
  status: Schema.Literal("reconciled"),
  refName: TrimmedNonEmptyStringSchema,
  upstreamRef: TrimmedNonEmptyStringSchema,
  recoveryRef: TrimmedNonEmptyStringSchema,
});

const VcsPullRestoredChangesResult = Schema.Struct({
  status: Schema.Literal("pulled_with_restored_changes"),
  refName: TrimmedNonEmptyStringSchema,
  upstreamRef: TrimmedNonEmptyStringSchema,
  stashId: VcsStashId,
  stashDropped: Schema.Boolean,
});

const VcsPullRestoreConflictedResult = Schema.Struct({
  status: Schema.Literal("pulled_with_restore_conflicts"),
  refName: TrimmedNonEmptyStringSchema,
  upstreamRef: TrimmedNonEmptyStringSchema,
  stashId: VcsStashId,
  recoveryRef: TrimmedNonEmptyStringSchema,
  conflictedPaths: Schema.Array(TrimmedNonEmptyStringSchema),
});

const VcsPullRestoreFailedResult = Schema.Struct({
  status: Schema.Literal("pulled_with_restore_failure"),
  refName: TrimmedNonEmptyStringSchema,
  upstreamRef: TrimmedNonEmptyStringSchema,
  stashId: VcsStashId,
  recoveryRef: TrimmedNonEmptyStringSchema,
  detail: TrimmedNonEmptyStringSchema,
});

const VcsPullUpdateFailedWithProtectedChangesResult = Schema.Struct({
  status: Schema.Literal("update_failed_with_protected_changes"),
  refName: TrimmedNonEmptyStringSchema,
  upstreamRef: TrimmedNonEmptyStringSchema,
  stashId: VcsStashId,
  recoveryRef: TrimmedNonEmptyStringSchema.pipe(Schema.NullOr),
  detail: TrimmedNonEmptyStringSchema,
  conflictedPaths: Schema.Array(TrimmedNonEmptyStringSchema),
});

export const VcsPullResult = Schema.Union([
  VcsPullCompletedResult,
  VcsPullHistoryReconciliationRequiredResult,
  VcsPullHistoryReconciledResult,
  VcsPullRestoredChangesResult,
  VcsPullRestoreConflictedResult,
  VcsPullRestoreFailedResult,
  VcsPullUpdateFailedWithProtectedChangesResult,
]);
export type VcsPullResult = typeof VcsPullResult.Type;

export const VcsStashEntry = Schema.Struct({
  id: VcsStashId,
  selector: TrimmedNonEmptyStringSchema,
  message: TrimmedNonEmptyStringSchema,
  createdAt: TrimmedNonEmptyStringSchema,
  recoveryBranch: TrimmedNonEmptyStringSchema.pipe(Schema.NullOr),
});
export type VcsStashEntry = typeof VcsStashEntry.Type;

export const VcsListStashesResult = Schema.Struct({
  stashes: Schema.Array(VcsStashEntry),
});
export type VcsListStashesResult = typeof VcsListStashesResult.Type;

export const VcsCreateStashResult = Schema.Struct({
  stash: VcsStashEntry,
});
export type VcsCreateStashResult = typeof VcsCreateStashResult.Type;

export const VcsApplyStashResult = Schema.Struct({
  status: Schema.Literals(["applied", "conflicted"]),
  stashId: VcsStashId,
  dropped: Schema.Boolean,
  conflictedPaths: Schema.Array(TrimmedNonEmptyStringSchema),
});
export type VcsApplyStashResult = typeof VcsApplyStashResult.Type;

export const VcsDropStashResult = Schema.Struct({
  stashId: VcsStashId,
});
export type VcsDropStashResult = typeof VcsDropStashResult.Type;

/** The project's cleanup script didn't finish, so its worktree wasn't deleted. */
export const WorktreeCleanupScriptFailure = Schema.Struct({
  scriptName: Schema.String,
  /** Null when it never started, or ran out of time. */
  exitCode: Schema.NullOr(Schema.Int),
  timedOut: Schema.Boolean,
  outputTail: Schema.NullOr(Schema.String),
});
export type WorktreeCleanupScriptFailure = typeof WorktreeCleanupScriptFailure.Type;

// RPC / domain errors
export class GitCommandError extends Schema.TaggedError<GitCommandError>()("GitCommandError", {
  operation: Schema.String,
  command: Schema.String,
  cwd: Schema.String,
  detail: Schema.String,
  remoteAuth: Schema.optional(GitRemoteAuthFailure),
  commitHookFailed: Schema.optional(GitCommitHookFailure),
  commitIdentityMissing: Schema.optional(GitCommitIdentityMissing),
  pushRejected: Schema.optional(GitPushNonFastForwardFailure),
  cleanupScriptFailed: Schema.optional(WorktreeCleanupScriptFailure),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return `Git command failed in ${this.operation}: ${this.command} (${this.cwd}) - ${this.detail}`;
  }
}

/**
 * A thread's checkout directory is gone.
 *
 * Raised by the pre-flight that runs before any provider session starts or
 * resumes, so a session is never spawned into a directory that no longer
 * exists. Kept distinct from the provider process errors it used to masquerade
 * as: spawning into a missing cwd fails with the same `ENOENT` a missing
 * executable does, and the provider SDKs report that as a missing binary, which
 * sends the user looking for the wrong problem.
 */
export class CheckoutMissingError extends Schema.TaggedError<CheckoutMissingError>()(
  "CheckoutMissingError",
  {
    threadId: TrimmedNonEmptyStringSchema,
    /** Absolute path that no longer exists. */
    cwd: TrimmedNonEmptyStringSchema,
    /** Branch the checkout held, when known; decides whether it can be recreated. */
    branch: Schema.optional(Schema.NullOr(TrimmedNonEmptyStringSchema)),
    /** Project root the thread can fall back to, when known. */
    projectCwd: Schema.optional(Schema.NullOr(TrimmedNonEmptyStringSchema)),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `This thread's folder no longer exists: ${this.cwd}`;
  }
}

/**
 * A worktree removal was refused because something still runs in it.
 *
 * Removing the folder out from under a live session is what bricks a thread, so
 * the app declines instead of doing it and names who is still there. There is
 * deliberately no force flag: the caller stops or moves those threads first,
 * which the existing UI already allows.
 */
export class VcsWorktreeInUseError extends Schema.TaggedError<VcsWorktreeInUseError>()(
  "VcsWorktreeInUseError",
  {
    /** Absolute path of the worktree that was not removed. */
    worktreePath: TrimmedNonEmptyStringSchema,
    /** Threads still bound to that path, newest-known title first. */
    blockingThreads: Schema.Array(
      Schema.Struct({
        threadId: TrimmedNonEmptyStringSchema,
        title: Schema.NullOr(Schema.String),
        /** True when the thread also has a provider session running there. */
        hasLiveSession: Schema.Boolean,
      }),
    ),
  },
) {
  override get message(): string {
    const names = this.blockingThreads
      .map((thread) => thread.title?.trim() || thread.threadId)
      .join(", ");
    return names.length > 0
      ? `${this.worktreePath} is still used by ${names}.`
      : `${this.worktreePath} is still in use.`;
  }
}

export class TextGenerationError extends Schema.TaggedError<TextGenerationError>()(
  "TextGenerationError",
  {
    operation: Schema.String,
    detail: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Text generation failed in ${this.operation}: ${this.detail}`;
  }
}

export class GitManagerError extends Schema.TaggedError<GitManagerError>()("GitManagerError", {
  operation: Schema.String,
  detail: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return `Git manager failed in ${this.operation}: ${this.detail}`;
  }
}

export const GitManagerServiceError = Schema.Union([
  GitManagerError,
  GitCommandError,
  SourceControlProviderError,
  TextGenerationError,
]);
export type GitManagerServiceError = typeof GitManagerServiceError.Type;

const GitActionProgressBase = Schema.Struct({
  actionId: TrimmedNonEmptyStringSchema,
  cwd: TrimmedNonEmptyStringSchema,
  action: GitStackedAction,
});

const GitActionStartedEvent = Schema.Struct({
  ...GitActionProgressBase.fields,
  kind: Schema.Literal("action_started"),
  phases: Schema.Array(GitActionProgressPhase),
});
const GitActionPhaseStartedEvent = Schema.Struct({
  ...GitActionProgressBase.fields,
  kind: Schema.Literal("phase_started"),
  phase: GitActionProgressPhase,
  label: TrimmedNonEmptyStringSchema,
});
const GitActionHookStartedEvent = Schema.Struct({
  ...GitActionProgressBase.fields,
  kind: Schema.Literal("hook_started"),
  hookName: TrimmedNonEmptyStringSchema,
});
const GitActionHookOutputEvent = Schema.Struct({
  ...GitActionProgressBase.fields,
  kind: Schema.Literal("hook_output"),
  hookName: Schema.NullOr(TrimmedNonEmptyStringSchema),
  stream: GitActionProgressStream,
  text: TrimmedNonEmptyStringSchema,
});
const GitActionHookFinishedEvent = Schema.Struct({
  ...GitActionProgressBase.fields,
  kind: Schema.Literal("hook_finished"),
  hookName: TrimmedNonEmptyStringSchema,
  exitCode: Schema.NullOr(Schema.Int),
  durationMs: Schema.NullOr(NonNegativeInt),
});
const GitActionFinishedEvent = Schema.Struct({
  ...GitActionProgressBase.fields,
  kind: Schema.Literal("action_finished"),
  result: GitRunStackedActionResult,
});
const GitActionFailedEvent = Schema.Struct({
  ...GitActionProgressBase.fields,
  kind: Schema.Literal("action_failed"),
  phase: Schema.NullOr(GitActionProgressPhase),
  message: TrimmedNonEmptyStringSchema,
});

export const GitActionProgressEvent = Schema.Union([
  GitActionStartedEvent,
  GitActionPhaseStartedEvent,
  GitActionHookStartedEvent,
  GitActionHookOutputEvent,
  GitActionHookFinishedEvent,
  GitActionFinishedEvent,
  GitActionFailedEvent,
]);
export type GitActionProgressEvent = typeof GitActionProgressEvent.Type;
