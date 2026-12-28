import { randomUUID } from "node:crypto";
import * as NodeOS from "node:os";
import { renameWithWindowsRetry, removeWithWindowsRetry } from "../atomicWrite.ts";

import * as Arr from "effect/Array";
import * as Cache from "effect/Cache";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import {
  PULL_REQUEST_LOOKUP_SHARED_TTL_MS,
  GitActionProgressEvent,
  GitActionProgressPhase,
  GitCommandError,
  type GitCommitIdentity,
  GitGenerateCommitMessageInput,
  GitGenerateCommitMessageResult,
  GitGeneratePullRequestDraftInput,
  GitGeneratePullRequestDraftResult,
  GitInspectForcePushInput,
  GitInspectForcePushResult,
  GitPreparePullRequestDraftInput,
  GitPreparePullRequestDraftResult,
  GitPreparePullRequestThreadInput,
  GitPreparePullRequestThreadResult,
  GitPullRequestRefInput,
  GitResolvePullRequestResult,
  GitRunStackedActionInput,
  GitRunStackedActionResult,
  GitStackedAction,
  type ProjectId,
  type SourceControlProviderKind,
  VcsStatusInput,
  type VcsStatusLocalResult,
  type VcsStatusRemoteResult,
  VcsStatusResult,
  ModelSelection,
  type SourceControlWritingStyleSettings,
} from "@threadlines/contracts";
import {
  classifyGitCommitHookFailure,
  detectSourceControlProviderFromGitRemoteUrl,
  parseGitHubRemoteSpecFromRemoteUrl,
  parseGitRemoteEndpoint,
  parseRepositoryWebUrlFromRemoteUrl,
  mergeGitStatusParts,
  resolveAutoFeatureBranchName,
  sanitizeBranchFragment,
  sanitizeFeatureBranchName,
} from "@threadlines/shared/git";
import {
  canonicalHostFromUrl,
  detectSourceControlProviderFromRemoteUrl,
  describeSourceControlToolFailure,
  getChangeRequestTerminologyForKind,
  parseChangeRequestUrl,
  type ChangeRequestTerminology,
} from "@threadlines/shared/sourceControl";
import { resolveEffectiveSourceControlSettings } from "@threadlines/shared/serverSettings";

import { GitManagerError } from "@threadlines/contracts";
import { checkoutPresence } from "../vcs/CheckoutPresence.ts";
import { makeCheckoutProjectResolver } from "../vcs/resolveProjectForCheckout.ts";
import { TextGeneration } from "../textGeneration/TextGeneration.ts";
import type { TextGenerationPolicy } from "../textGeneration/TextGenerationPolicy.ts";
import {
  conventionalCommitsTextGenerationPolicy,
  customTextGenerationPolicy,
  repositoryConventionsTextGenerationPolicy,
} from "../textGeneration/TextGenerationPresets.ts";
import { listPrTemplates, selectDefaultPrTemplate } from "../sourceControl/PrTemplateDetection.ts";
import { ProjectSetupScriptRunner } from "../project/Services/ProjectSetupScriptRunner.ts";
import { extractBranchNameFromRemoteRef } from "./remoteRefs.ts";
import {
  resolveSourceControlWriterModelSelection,
  ServerSettingsService,
} from "../serverSettings.ts";
import type { GitManagerServiceError } from "@threadlines/contracts";
import {
  GitVcsDriver,
  type GitRemoteStatusOptions,
  type GitStatusDetails,
  type GitVcsDriverShape,
} from "../vcs/GitVcsDriver.ts";
import { JjVcsWorkflow } from "../vcs/JjVcsWorkflow.ts";
import { resolveJjWorkspaceLayout } from "../vcs/jjLayout.ts";
import { VcsDriverRegistry } from "../vcs/VcsDriverRegistry.ts";
import { parseGitConfigList, type GitConfigSnapshot } from "../vcs/gitConfigSnapshot.ts";
import { SourceControlProviderRegistry } from "../sourceControl/SourceControlProviderRegistry.ts";
import {
  PullRequestObservations,
  type PullRequestRead,
} from "../pullRequest/PullRequestObservations.ts";
import {
  normalizeSourceBranch,
  type ChangeRequestSample,
  type SourceControlProviderContext,
  type SourceControlProviderShape,
  type SourceControlRefSelector,
} from "../sourceControl/SourceControlProvider.ts";
import type { ChangeRequest } from "@threadlines/contracts";

export interface GitActionProgressReporter {
  readonly publish: (event: GitActionProgressEvent) => Effect.Effect<void, never>;
}

export interface GitRunStackedActionOptions {
  readonly actionId?: string;
  readonly progressReporter?: GitActionProgressReporter;
}

export interface GitManagerShape {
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
  readonly invalidateAuthCaches?: Effect.Effect<void, never>;
  readonly resolvePullRequest: (
    input: GitPullRequestRefInput,
  ) => Effect.Effect<GitResolvePullRequestResult, GitManagerServiceError>;
  readonly preparePullRequestThread: (
    input: GitPreparePullRequestThreadInput,
  ) => Effect.Effect<GitPreparePullRequestThreadResult, GitManagerServiceError>;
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
}

export interface RemoteStatusReadOptions extends GitRemoteStatusOptions {
  /**
   * When true, skips pull request provider lookups and reuses the last known
   * pull request for the same branch (or null if none was recorded). Used for
   * unattended background fetch monitors with no interactive UI subscribers.
   */
  readonly skipPullRequestLookup?: boolean;
  /**
   * Automatic screen refreshes can reuse an answer for the same branch
   * and pushed commit. Automation and writes leave this off.
   */
  readonly allowRecentPullRequest?: boolean;
}

export class GitManager extends Context.Service<GitManager, GitManagerShape>()(
  "threadlines/git/GitManager",
) {}

const COMMIT_TIMEOUT_MS = 10 * 60_000;
const COMMIT_MESSAGE_SUMMARY_CONTEXT_MAX_CHARS = 4_000;
const COMMIT_MESSAGE_PATCH_CONTEXT_MAX_CHARS = 8_000;
const MAX_PROGRESS_TEXT_LENGTH = 500;
const SHORT_SHA_LENGTH = 7;
const TOAST_DESCRIPTION_MAX = 72;
const STATUS_RESULT_CACHE_TTL = Duration.seconds(1);
/** Failed status reads (typically git timeouts under load) are cached briefly
 *  so subscribers don't relaunch git in a tight retry loop; explicit
 *  invalidation on git-dir changes still forces a fresh read. */
const STATUS_RESULT_FAILURE_CACHE_TTL = Duration.seconds(5);
const STATUS_RESULT_CACHE_CAPACITY = 2_048;
// Cover the first staggered two-minute poll. A new PR can appear without
// a push, so keep even unchanged negative answers bounded.
const RECENT_PULL_REQUEST_TTL = Duration.minutes(3);
const SETTLED_PULL_REQUEST_TTL = Duration.minutes(5);
const UNKNOWN_HEAD_PULL_REQUEST_TTL = Duration.minutes(1);
const statusResultCacheTimeToLive = (exit: Exit.Exit<unknown, unknown>) =>
  Exit.isSuccess(exit) ? STATUS_RESULT_CACHE_TTL : STATUS_RESULT_FAILURE_CACHE_TTL;
type StripProgressContext<T> = T extends any ? Omit<T, "actionId" | "cwd" | "action"> : never;
type GitActionProgressPayload = StripProgressContext<GitActionProgressEvent>;
type GitActionProgressEmitter = (event: GitActionProgressPayload) => Effect.Effect<void, never>;

function isNotGitRepositoryError(error: GitCommandError): boolean {
  return error.message.toLowerCase().includes("not a git repository");
}

interface OpenPrInfo {
  number: number;
  title: string;
  url: string;
  baseRefName: string;
  headRefName: string;
  /** Armed to merge on its own; absent where the host did not say. */
  autoMergeEnabled?: boolean;
}

interface PullRequestInfo extends OpenPrInfo, PullRequestHeadRemoteInfo {
  state: "open" | "closed" | "merged";
  updatedAt: Option.Option<DateTime.Utc>;
}

const pullRequestUpdatedAtDescOrder: Order.Order<PullRequestInfo> = Order.mapInput(
  Order.flip(Option.makeOrder(DateTime.Order)),
  (pullRequest) => pullRequest.updatedAt,
);

interface ResolvedPullRequest {
  number: number;
  title: string;
  url: string;
  baseBranch: string;
  headBranch: string;
  state: "open" | "closed" | "merged";
}

interface PullRequestHeadRemoteInfo {
  isCrossRepository?: boolean | undefined;
  headRepositoryNameWithOwner?: string | null | undefined;
  headRepositoryOwnerLogin?: string | null | undefined;
}

interface BranchHeadContext {
  localBranch: string;
  headBranch: string;
  headSelectors: ReadonlyArray<string>;
  preferredHeadSelector: string;
  remoteName: string | null;
  pullRemoteName: string | null;
  isTriangular: boolean;
  /**
   * Provider context for the target repository where PRs are listed/created in
   * triangular workflows (the pull upstream remote), or null to use the repo's
   * default resolved provider context.
   */
  targetContext: SourceControlProviderContext | null;
  headRepositoryNameWithOwner: string | null;
  headRepositoryOwnerLogin: string | null;
  isCrossRepository: boolean;
}

function parseRepositoryNameFromPullRequestUrl(url: string): string | null {
  const trimmed = url.trim();
  const match = /^https:\/\/github\.com\/[^/]+\/([^/]+)\/pull\/\d+(?:\/.*)?$/i.exec(trimmed);
  const repositoryName = match?.[1]?.trim() ?? "";
  return repositoryName.length > 0 ? repositoryName : null;
}

function resolveHeadRepositoryNameWithOwner(
  pullRequest: ResolvedPullRequest & PullRequestHeadRemoteInfo,
): string | null {
  const explicitRepository = pullRequest.headRepositoryNameWithOwner?.trim() ?? "";
  if (explicitRepository.length > 0) {
    return explicitRepository;
  }

  if (!pullRequest.isCrossRepository) {
    return null;
  }

  const ownerLogin = pullRequest.headRepositoryOwnerLogin?.trim() ?? "";
  const repositoryName = parseRepositoryNameFromPullRequestUrl(pullRequest.url);
  if (ownerLogin.length === 0 || !repositoryName) {
    return null;
  }

  return `${ownerLogin}/${repositoryName}`;
}

/**
 * How the local branch a pull request from a fork is checked out on begins
 * (`threadlines/pr-42/…`): the fork's branch name may clash with one here, so
 * it is not used as is. A pull request in the same repository keeps its name.
 */
export function forkPullRequestBranchPrefix(number: number): string {
  return `threadlines/pr-${number}/`;
}

function resolvePullRequestWorktreeLocalBranchName(
  pullRequest: ResolvedPullRequest & PullRequestHeadRemoteInfo,
): string {
  if (!pullRequest.isCrossRepository) {
    return pullRequest.headBranch;
  }

  const sanitizedHeadBranch = sanitizeBranchFragment(pullRequest.headBranch).trim();
  const suffix = sanitizedHeadBranch.length > 0 ? sanitizedHeadBranch : "head";
  return `${forkPullRequestBranchPrefix(pullRequest.number)}${suffix}`;
}

function parseRepositoryOwnerLogin(nameWithOwner: string | null): string | null {
  const trimmed = nameWithOwner?.trim() ?? "";
  if (trimmed.length === 0) {
    return null;
  }
  const [ownerLogin] = trimmed.split("/");
  const normalizedOwnerLogin = ownerLogin?.trim() ?? "";
  return normalizedOwnerLogin.length > 0 ? normalizedOwnerLogin : null;
}

function normalizeOptionalString(value: string | null | undefined): string | null {
  const trimmed = value?.trim() ?? "";
  return trimmed.length > 0 ? trimmed : null;
}

function normalizeOptionalRepositoryNameWithOwner(value: string | null | undefined): string | null {
  const normalized = normalizeOptionalString(value);
  return normalized ? normalized.toLowerCase() : null;
}

function normalizeOptionalOwnerLogin(value: string | null | undefined): string | null {
  const normalized = normalizeOptionalString(value);
  return normalized ? normalized.toLowerCase() : null;
}

function resolvePullRequestHeadRepositoryNameWithOwner(
  pr: PullRequestHeadRemoteInfo & { url: string },
) {
  const explicitRepository = normalizeOptionalString(pr.headRepositoryNameWithOwner);
  if (explicitRepository) {
    return explicitRepository;
  }

  if (!pr.isCrossRepository) {
    return null;
  }

  const ownerLogin = normalizeOptionalString(pr.headRepositoryOwnerLogin);
  const repositoryName = parseRepositoryNameFromPullRequestUrl(pr.url);
  if (!ownerLogin || !repositoryName) {
    return null;
  }

  return `${ownerLogin}/${repositoryName}`;
}

function matchesBranchHeadContext(
  pr: PullRequestInfo,
  headContext: Pick<
    BranchHeadContext,
    "headBranch" | "headRepositoryNameWithOwner" | "headRepositoryOwnerLogin" | "isCrossRepository"
  >,
): boolean {
  if (pr.headRefName !== headContext.headBranch) {
    return false;
  }

  const expectedHeadRepository = normalizeOptionalRepositoryNameWithOwner(
    headContext.headRepositoryNameWithOwner,
  );
  const expectedHeadOwner =
    normalizeOptionalOwnerLogin(headContext.headRepositoryOwnerLogin) ??
    parseRepositoryOwnerLogin(expectedHeadRepository);
  const prHeadRepository = normalizeOptionalRepositoryNameWithOwner(
    resolvePullRequestHeadRepositoryNameWithOwner(pr),
  );
  const prHeadOwner =
    normalizeOptionalOwnerLogin(pr.headRepositoryOwnerLogin) ??
    parseRepositoryOwnerLogin(prHeadRepository);

  if (headContext.isCrossRepository) {
    if (pr.isCrossRepository === false) {
      return false;
    }
    if ((expectedHeadRepository || expectedHeadOwner) && !prHeadRepository && !prHeadOwner) {
      return false;
    }
    if (expectedHeadRepository && prHeadRepository && expectedHeadRepository !== prHeadRepository) {
      return false;
    }
    if (expectedHeadOwner && prHeadOwner && expectedHeadOwner !== prHeadOwner) {
      return false;
    }
    return true;
  }

  if (pr.isCrossRepository === true) {
    return false;
  }
  if (expectedHeadRepository && prHeadRepository && expectedHeadRepository !== prHeadRepository) {
    return false;
  }
  if (expectedHeadOwner && prHeadOwner && expectedHeadOwner !== prHeadOwner) {
    return false;
  }
  return true;
}

/**
 * What a branch's pull request search said about one change request, for the
 * shared record. Pull requests and merge requests whose address names their
 * repository (GitHub, GitLab, Bitbucket Cloud, Azure DevOps, and Gitea/Forgejo)
 * are recorded; fork pull requests are excluded so they cannot masquerade as
 * the local repository's same-named branch in shared branch observations.
 */
function changeRequestRead(summary: ChangeRequest): ReadonlyArray<PullRequestRead> {
  if (
    summary.isCrossRepository ||
    (summary.provider !== "github" &&
      summary.provider !== "gitlab" &&
      summary.provider !== "bitbucket" &&
      summary.provider !== "azure-devops" &&
      summary.provider !== "gitea")
  ) {
    return [];
  }
  const urlHost = canonicalHostFromUrl(summary.url);
  const reference = parseChangeRequestUrl(summary.url, {
    provider: summary.provider,
    ...(urlHost !== null ? { allowedHosts: new Set([urlHost]) } : {}),
  });
  if (reference === null || reference.number !== summary.number) return [];
  return [
    {
      provider: summary.provider,
      host: reference.host,
      repository: reference.repository,
      number: summary.number,
      title: summary.title,
      url: summary.url,
      headBranch: summary.headRefName,
      state: summary.state,
      autoMergeEnabled: summary.autoMergeEnabled,
      ...(summary.isCrossRepository === undefined
        ? {}
        : { isCrossRepository: summary.isCrossRepository }),
    },
  ];
}

function bitbucketSourceSelector(
  headRepositoryNameWithOwner: string | null,
  headSelector: string,
): SourceControlRefSelector | undefined {
  if (!headRepositoryNameWithOwner) {
    return undefined;
  }
  const segments = headRepositoryNameWithOwner.trim().split("/");
  const [owner, repository] = segments;
  if (segments.length !== 2 || !owner || !repository) {
    return undefined;
  }
  return {
    owner,
    repository,
    refName: normalizeSourceBranch(headSelector),
  };
}

function toPullRequestInfo(summary: ChangeRequest): PullRequestInfo {
  return {
    number: summary.number,
    title: summary.title,
    url: summary.url,
    baseRefName: summary.baseRefName,
    headRefName: summary.headRefName,
    state: summary.state ?? "open",
    updatedAt: summary.updatedAt,
    ...(summary.autoMergeEnabled !== undefined
      ? { autoMergeEnabled: summary.autoMergeEnabled }
      : {}),
    ...(summary.isCrossRepository !== undefined
      ? { isCrossRepository: summary.isCrossRepository }
      : {}),
    ...(summary.headRepositoryNameWithOwner !== undefined
      ? { headRepositoryNameWithOwner: summary.headRepositoryNameWithOwner }
      : {}),
    ...(summary.headRepositoryOwnerLogin !== undefined
      ? { headRepositoryOwnerLogin: summary.headRepositoryOwnerLogin }
      : {}),
  };
}

function gitManagerError(operation: string, detail: string, cause?: unknown): GitManagerError {
  return new GitManagerError({
    operation,
    detail,
    ...(cause !== undefined ? { cause } : {}),
  });
}

function limitContext(value: string, maxChars: number): string {
  if (value.length <= maxChars) return value;
  return `${value.slice(0, maxChars)}\n\n[truncated]`;
}

function shortenSha(sha: string | undefined): string | null {
  if (!sha) return null;
  return sha.slice(0, SHORT_SHA_LENGTH);
}

function truncateText(
  value: string | undefined,
  maxLength = TOAST_DESCRIPTION_MAX,
): string | undefined {
  if (!value) return undefined;
  if (value.length <= maxLength) return value;
  if (maxLength <= 3) return "...".slice(0, maxLength);
  return `${value.slice(0, Math.max(0, maxLength - 3)).trimEnd()}...`;
}

function withDescription(title: string, description: string | undefined) {
  return description ? { title, description } : { title };
}

function summarizeGitActionResult(
  result: Pick<GitRunStackedActionResult, "commit" | "push" | "pr">,
  terms: ChangeRequestTerminology,
): {
  title: string;
  description?: string;
} {
  if (result.pr.status === "created" || result.pr.status === "opened_existing") {
    const prNumber = result.pr.number ? ` #${result.pr.number}` : "";
    const title = `${result.pr.status === "created" ? "Created" : "Opened"} ${terms.shortLabel}${prNumber}`;
    return withDescription(title, truncateText(result.pr.title));
  }

  if (result.push.status === "pushed") {
    const shortSha = shortenSha(result.commit.commitSha);
    const branch = result.push.upstreamBranch ?? result.push.branch;
    const pushedCommitPart = shortSha ? ` ${shortSha}` : "";
    const branchPart = branch ? ` to ${branch}` : "";
    return withDescription(
      `Pushed${pushedCommitPart}${branchPart}`,
      truncateText(result.commit.subject),
    );
  }

  if (result.commit.status === "created") {
    const shortSha = shortenSha(result.commit.commitSha);
    const title = shortSha ? `Committed ${shortSha}` : "Committed changes";
    return withDescription(title, truncateText(result.commit.subject));
  }

  return { title: "Done" };
}

function sanitizeCommitMessage(generated: {
  subject: string;
  body: string;
  branch?: string | undefined;
}): {
  subject: string;
  body: string;
  branch?: string | undefined;
} {
  const rawSubject = generated.subject.trim().split(/\r?\n/g)[0]?.trim() ?? "";
  const subject = rawSubject.replace(/[.]+$/g, "").trim();
  const safeSubject = subject.length > 0 ? subject.slice(0, 72).trimEnd() : "Update project files";
  return {
    subject: safeSubject,
    body: generated.body.trim(),
    ...(generated.branch !== undefined ? { branch: generated.branch } : {}),
  };
}

function sanitizeProgressText(value: string): string | null {
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return null;
  }
  if (trimmed.length <= MAX_PROGRESS_TEXT_LENGTH) {
    return trimmed;
  }
  return trimmed.slice(0, MAX_PROGRESS_TEXT_LENGTH).trimEnd();
}

interface CommitAndBranchSuggestion {
  subject: string;
  body: string;
  branch?: string | undefined;
  commitMessage: string;
}

interface TextGenerationSelections {
  readonly modelSelection: ModelSelection;
  readonly backupModelSelection: ModelSelection | null;
  readonly writingStyle: SourceControlWritingStyleSettings;
}

const RECENT_COMMIT_SUBJECT_SAMPLE_SIZE = 20;
const RECENT_CHANGE_REQUEST_SAMPLE_SIZE = 4;
const RECENT_CHANGE_REQUEST_BODY_MAX_CHARS = 600;

function withRecentCommitSubjects(
  instructions: string | undefined,
  subjects: ReadonlyArray<string>,
): string {
  const suffix = `\n\nRecent commit subjects from this repository:\n${subjects.join("\n")}`;
  return `${instructions ?? ""}${suffix}`;
}

/** Append merged pull request samples so generated titles and bodies can mirror them. */
function withRecentChangeRequests(
  instructions: string | undefined,
  samples: ReadonlyArray<ChangeRequestSample>,
): string {
  const rendered = samples.map((sample, index) => {
    const body =
      sample.body.length > RECENT_CHANGE_REQUEST_BODY_MAX_CHARS
        ? `${sample.body.slice(0, RECENT_CHANGE_REQUEST_BODY_MAX_CHARS).trimEnd()}\n[truncated]`
        : sample.body;
    return `Example ${index + 1}\nTitle: ${sample.title}\nBody:\n${body.length > 0 ? body : "(empty)"}`;
  });
  const suffix = `\n\nRecent merged pull requests from this repository:\n\n${rendered.join("\n\n")}`;
  return `${instructions ?? ""}${suffix}`;
}

function isCommitAction(
  action: GitStackedAction,
): action is "commit" | "commit_push" | "commit_push_pr" {
  return action === "commit" || action === "commit_push" || action === "commit_push_pr";
}

function formatCommitMessage(subject: string, body: string): string {
  const trimmedBody = body.trim();
  if (trimmedBody.length === 0) {
    return subject;
  }
  return `${subject}\n\n${trimmedBody}`;
}

function parseCustomCommitMessage(raw: string): { subject: string; body: string } | null {
  const normalized = raw.replace(/\r\n/g, "\n").trim();
  if (normalized.length === 0) {
    return null;
  }

  const [firstLine, ...rest] = normalized.split("\n");
  const subject = firstLine?.trim() ?? "";
  if (subject.length === 0) {
    return null;
  }

  return {
    subject,
    body: rest.join("\n").trim(),
  };
}

function appendUnique(values: string[], next: string | null | undefined): void {
  const trimmed = next?.trim() ?? "";
  if (trimmed.length === 0 || values.includes(trimmed)) {
    return;
  }
  values.push(trimmed);
}

function toStatusPr(pr: PullRequestInfo): {
  number: number;
  title: string;
  url: string;
  baseRef: string;
  headRef: string;
  state: "open" | "closed" | "merged";
  autoMergeEnabled?: boolean;
} {
  return {
    number: pr.number,
    title: pr.title,
    url: pr.url,
    baseRef: pr.baseRefName,
    headRef: pr.headRefName,
    state: pr.state,
    ...(pr.autoMergeEnabled !== undefined ? { autoMergeEnabled: pr.autoMergeEnabled } : {}),
  };
}

function normalizePullRequestReference(reference: string): string {
  const trimmed = reference.trim();
  const hashNumber = /^#(\d+)$/.exec(trimmed);
  return hashNumber?.[1] ?? trimmed;
}

function toResolvedPullRequest(pr: {
  number: number;
  title: string;
  url: string;
  baseRefName: string;
  headRefName: string;
  state?: "open" | "closed" | "merged";
}): ResolvedPullRequest {
  return {
    number: pr.number,
    title: pr.title,
    url: pr.url,
    baseBranch: pr.baseRefName,
    headBranch: pr.headRefName,
    state: pr.state ?? "open",
  };
}

function shouldPreferSshRemote(url: string | null): boolean {
  if (!url) return false;
  const trimmed = url.trim();
  return trimmed.startsWith("git@") || trimmed.startsWith("ssh://");
}

function toPullRequestHeadRemoteInfo(pr: {
  isCrossRepository?: boolean | undefined;
  headRepositoryNameWithOwner?: string | null | undefined;
  headRepositoryOwnerLogin?: string | null | undefined;
}): PullRequestHeadRemoteInfo {
  return {
    ...(pr.isCrossRepository !== undefined ? { isCrossRepository: pr.isCrossRepository } : {}),
    ...(pr.headRepositoryNameWithOwner !== undefined
      ? { headRepositoryNameWithOwner: pr.headRepositoryNameWithOwner }
      : {}),
    ...(pr.headRepositoryOwnerLogin !== undefined
      ? { headRepositoryOwnerLogin: pr.headRepositoryOwnerLogin }
      : {}),
  };
}

export const makeGitManager = Effect.fn("makeGitManager")(function* () {
  const gitCore = yield* GitVcsDriver;
  const jjWorkflowOption = yield* Effect.serviceOption(JjVcsWorkflow);
  const vcsRegistryOption = yield* Effect.serviceOption(VcsDriverRegistry);
  const sourceControlProviders = yield* SourceControlProviderRegistry;
  const pullRequestObservations = yield* PullRequestObservations;
  const textGeneration = yield* TextGeneration;
  const projectSetupScriptRunner = yield* ProjectSetupScriptRunner;

  const resolveVcsCore = (
    cwd: string,
  ): Effect.Effect<{ readonly kind: "git" | "jj"; readonly core: GitVcsDriverShape }> => {
    if (Option.isNone(jjWorkflowOption) || Option.isNone(vcsRegistryOption)) {
      return Effect.succeed({ kind: "git" as const, core: gitCore });
    }
    return vcsRegistryOption.value.detect({ cwd }).pipe(
      Effect.map((handle) =>
        handle?.kind === "jj"
          ? ({ kind: "jj" as const, core: jjWorkflowOption.value } as const)
          : ({ kind: "git" as const, core: gitCore } as const),
      ),
      Effect.catch(() => Effect.succeed({ kind: "git" as const, core: gitCore })),
    );
  };

  /**
   * Executes Git read commands for PR template lookup (`ls-tree`, `show`).
   * On Jujutsu repositories, points `GIT_DIR` at the backing Git store so
   * template lookup works on pure `.jj` workspaces as well as colocated repos.
   */
  const executeGitForTemplates = (
    cwd: string,
    vcsKind: "git" | "jj",
  ): GitVcsDriverShape["execute"] => {
    if (vcsKind !== "jj") {
      return gitCore.execute;
    }
    return (input) =>
      resolveJjWorkspaceLayout(cwd).pipe(
        Effect.flatMap((layout) => {
          if (!layout?.realBackingGitDir) {
            return Effect.fail(
              new GitCommandError({
                operation: input.operation,
                command: `git ${input.args.join(" ")}`,
                cwd: input.cwd,
                detail: "No backing Git store available for template lookup.",
              }),
            );
          }
          return gitCore.execute({
            ...input,
            env: {
              ...input.env,
              GIT_DIR: layout.realBackingGitDir,
            },
          });
        }),
      );
  };

  const listPrTemplatesForProvider = Effect.fn("GitManager.listPrTemplatesForProvider")(
    function* (input: {
      readonly cwd: string;
      readonly vcsKind: "git" | "jj";
      readonly providerKind: SourceControlProviderKind | "unknown";
      readonly readableBaseRef: string;
      readonly sourceTreeish?: string | null | undefined;
    }) {
      const executeGit = executeGitForTemplates(input.cwd, input.vcsKind);
      if (input.providerKind === "bitbucket") {
        const sourceTreeish = input.sourceTreeish?.trim();
        const sourceTemplates = sourceTreeish
          ? yield* listPrTemplates({
              cwd: input.cwd,
              treeish: sourceTreeish,
              providerKind: input.providerKind,
              executeGit,
            })
          : [];
        if (sourceTemplates.some((template) => template.isDefault)) {
          return sourceTemplates;
        }
        const baseTemplates =
          sourceTreeish && sourceTreeish === input.readableBaseRef
            ? []
            : yield* listPrTemplates({
                cwd: input.cwd,
                treeish: input.readableBaseRef,
                providerKind: input.providerKind,
                executeGit,
              });
        if (sourceTemplates.length === 0) {
          return baseTemplates;
        }
        if (baseTemplates.length === 0) {
          return sourceTemplates;
        }
        const merged = [...sourceTemplates];
        const seenPaths = new Set(sourceTemplates.map((template) => template.path));
        for (const baseTemplate of baseTemplates) {
          if (!seenPaths.has(baseTemplate.path)) {
            seenPaths.add(baseTemplate.path);
            merged.push(baseTemplate);
          }
        }
        merged.sort((left, right) => {
          if (left.isDefault !== right.isDefault) {
            return left.isDefault ? -1 : 1;
          }
          return 0;
        });
        return merged;
      }
      return yield* listPrTemplates({
        cwd: input.cwd,
        treeish: input.readableBaseRef,
        providerKind: input.providerKind,
        executeGit,
      });
    },
  );

  const detectPrTemplateForProvider = (input: {
    readonly cwd: string;
    readonly vcsKind: "git" | "jj";
    readonly providerKind: SourceControlProviderKind | "unknown";
    readonly readableBaseRef: string;
    readonly sourceTreeish?: string | null | undefined;
  }) =>
    listPrTemplatesForProvider(input).pipe(
      Effect.map(
        (templates) => selectDefaultPrTemplate(templates, input.providerKind)?.content ?? null,
      ),
    );

  const sourceControlProvider = (cwd: string) => sourceControlProviders.resolve({ cwd });
  const sourceControlProviderForContext = (
    cwd: string,
    targetContext: SourceControlProviderContext | null | undefined,
  ) =>
    targetContext && targetContext.provider.kind !== "unknown"
      ? sourceControlProviders.get(targetContext.provider.kind)
      : sourceControlProvider(cwd);
  const serverSettingsService = yield* ServerSettingsService;
  const projectResolver = yield* makeCheckoutProjectResolver();
  const pathService = yield* Path.Path;

  const resolveMainCheckoutPath = (cwd: string): Effect.Effect<string | null> =>
    resolveVcsCore(cwd).pipe(
      Effect.flatMap((vcs) => {
        if (vcs.kind === "jj") {
          return resolveJjWorkspaceLayout(cwd).pipe(
            Effect.map((layout) => layout?.mainWorkspaceRoot ?? null),
          );
        }
        return gitCore
          .execute({
            operation: "GitManager.resolveMainCheckoutPath",
            cwd,
            args: ["rev-parse", "--git-common-dir"],
            allowNonZeroExit: true,
            timeoutMs: 5_000,
          })
          .pipe(
            Effect.map((result) => {
              if (result.exitCode !== 0) {
                return null;
              }
              const rawCommonDir = result.stdout.trim();
              if (rawCommonDir.length === 0) {
                return null;
              }
              const gitCommonDir = pathService.isAbsolute(rawCommonDir)
                ? pathService.normalize(rawCommonDir)
                : pathService.normalize(pathService.resolve(cwd, rawCommonDir));
              return pathService.basename(gitCommonDir) === ".git"
                ? pathService.dirname(gitCommonDir)
                : null;
            }),
            Effect.catch(() => Effect.succeed(null)),
          );
      }),
    );

  const resolveProjectId = (
    cwd: string,
    explicitProjectId?: ProjectId | null,
  ): Effect.Effect<ProjectId | undefined> =>
    projectResolver.resolveProjectId({
      explicitProjectId,
      cwd,
      resolveMainCheckoutPath,
    });

  /**
   * Source control text (commit messages, PR titles and bodies, branch names)
   * uses the dedicated writer model when one is configured, and the primary
   * text generation model otherwise. The backup model is unchanged either way:
   * it only ever runs after the chosen model fails.
   */
  const readTextGenerationSelections = (projectId: ProjectId | undefined) =>
    serverSettingsService.getSettings.pipe(
      Effect.map(
        (settings) =>
          ({
            modelSelection: resolveSourceControlWriterModelSelection(settings, projectId),
            backupModelSelection: settings.textGenerationBackupModelSelection,
            writingStyle: resolveEffectiveSourceControlSettings(settings, projectId).writingStyle,
          }) satisfies TextGenerationSelections,
      ),
    );

  const readBranchPrefix = (projectId: ProjectId | undefined) =>
    serverSettingsService.readStored.pipe(
      Effect.map(
        (settings) => resolveEffectiveSourceControlSettings(settings, projectId).branchPrefix,
      ),
      Effect.catch(() => Effect.succeed("")),
    );

  const createProgressEmitter = (
    input: { cwd: string; action: GitStackedAction },
    options?: GitRunStackedActionOptions,
  ) => {
    const actionId = options?.actionId ?? randomUUID();
    const reporter = options?.progressReporter;

    const emit = (event: GitActionProgressPayload) =>
      reporter
        ? reporter.publish({
            actionId,
            cwd: input.cwd,
            action: input.action,
            ...event,
          } as GitActionProgressEvent)
        : Effect.void;

    return {
      actionId,
      emit,
    };
  };

  const configurePullRequestHeadUpstreamBase = Effect.fn("configurePullRequestHeadUpstream")(
    function* (
      cwd: string,
      pullRequest: ResolvedPullRequest & PullRequestHeadRemoteInfo,
      localBranch = pullRequest.headBranch,
    ) {
      const { core } = yield* resolveVcsCore(cwd);
      const repositoryNameWithOwner = resolveHeadRepositoryNameWithOwner(pullRequest) ?? "";
      if (repositoryNameWithOwner.length === 0 && pullRequest.isCrossRepository !== true) {
        const remoteName = yield* core.resolvePrimaryRemoteName(cwd);
        yield* core.fetchRemoteTrackingBranch({
          cwd,
          remoteName,
          remoteBranch: pullRequest.headBranch,
        });
        yield* core.setBranchUpstream({
          cwd,
          branch: localBranch,
          remoteName,
          remoteBranch: pullRequest.headBranch,
        });
        return;
      }

      if (repositoryNameWithOwner.length === 0) {
        return;
      }

      const cloneUrls = yield* (yield* sourceControlProvider(cwd)).getRepositoryCloneUrls({
        cwd,
        repository: repositoryNameWithOwner,
      });
      const originRemoteUrl = yield* core.readConfigValue(cwd, "remote.origin.url");
      const remoteUrl = shouldPreferSshRemote(originRemoteUrl) ? cloneUrls.sshUrl : cloneUrls.url;
      const preferredRemoteName =
        pullRequest.headRepositoryOwnerLogin?.trim() ||
        repositoryNameWithOwner.split("/")[0]?.trim() ||
        "fork";
      const remoteName = yield* core.ensureRemote({
        cwd,
        preferredName: preferredRemoteName,
        url: remoteUrl,
      });

      yield* core.fetchRemoteTrackingBranch({
        cwd,
        remoteName,
        remoteBranch: pullRequest.headBranch,
      });
      yield* core.setBranchUpstream({
        cwd,
        branch: localBranch,
        remoteName,
        remoteBranch: pullRequest.headBranch,
      });
    },
  );

  const configurePullRequestHeadUpstream = (
    cwd: string,
    pullRequest: ResolvedPullRequest & PullRequestHeadRemoteInfo,
    localBranch = pullRequest.headBranch,
  ) =>
    configurePullRequestHeadUpstreamBase(cwd, pullRequest, localBranch).pipe(
      Effect.catch((error) =>
        Effect.logWarning(
          `GitManager.configurePullRequestHeadUpstream: failed to configure upstream for ${localBranch} -> ${pullRequest.headBranch} in ${cwd}: ${error.message}`,
        ).pipe(Effect.asVoid),
      ),
    );

  const resolvePullRequestBaseRemoteName = Effect.fn("resolvePullRequestBaseRemoteName")(function* (
    cwd: string,
    pullRequest: Pick<ResolvedPullRequest, "url">,
  ) {
    const { core } = yield* resolveVcsCore(cwd);
    const config = yield* core
      .readConfigSnapshot(cwd)
      .pipe(Effect.catch(() => Effect.succeed(parseGitConfigList(""))));
    const prUrl = pullRequest.url.trim();
    const prRef = (() => {
      try {
        const parsed = new URL(prUrl);
        const host = parsed.host.toLowerCase();
        const hostname = parsed.hostname.toLowerCase();
        const match = /^\/([^/]+)\/([^/]+)\/(?:pull|pulls|pull-requests)\/\d+/iu.exec(
          parsed.pathname,
        );
        if (!match?.[1] || !match[2]) return null;
        return {
          host,
          hostname,
          ownerRepo:
            `${decodeURIComponent(match[1])}/${decodeURIComponent(match[2])}`.toLowerCase(),
        };
      } catch {
        return null;
      }
    })();

    if (prRef !== null) {
      for (const remoteName of config.remoteNames) {
        const remoteUrl = config.get(`remote.${remoteName}.url`);
        if (!remoteUrl) continue;
        const endpoint = parseGitRemoteEndpoint(remoteUrl);
        if (endpoint === null) continue;
        const repoPath = endpoint.path
          .trim()
          .replace(/^\/+/u, "")
          .replace(/\/+$/u, "")
          .replace(/\.git$/iu, "")
          .toLowerCase();
        if (repoPath !== prRef.ownerRepo) continue;
        if (/^https?:\/\//iu.test(remoteUrl.trim())) {
          try {
            if (new URL(remoteUrl.trim()).host.toLowerCase() === prRef.host) {
              return remoteName;
            }
          } catch {
            // Ignore malformed URL.
          }
          continue;
        }
        if (endpoint.host.trim().toLowerCase() === prRef.hostname) {
          return remoteName;
        }
      }
    }

    return yield* sourceControlProviders.resolveHandle({ cwd }).pipe(
      Effect.map((handle) => handle.context?.remoteName),
      Effect.catch(() => Effect.succeed(undefined)),
    );
  });

  const materializePullRequestHeadBranchBase = Effect.fn("materializePullRequestHeadBranch")(
    function* (
      cwd: string,
      pullRequest: ResolvedPullRequest & PullRequestHeadRemoteInfo,
      localBranch = pullRequest.headBranch,
    ) {
      const { core } = yield* resolveVcsCore(cwd);
      const repositoryNameWithOwner = resolveHeadRepositoryNameWithOwner(pullRequest) ?? "";

      if (repositoryNameWithOwner.length === 0) {
        const baseRemoteName = yield* resolvePullRequestBaseRemoteName(cwd, pullRequest);
        yield* core.fetchPullRequestBranch({
          cwd,
          prNumber: pullRequest.number,
          branch: localBranch,
          ...(baseRemoteName ? { remoteName: baseRemoteName } : {}),
        });
        return;
      }

      const cloneUrls = yield* (yield* sourceControlProvider(cwd)).getRepositoryCloneUrls({
        cwd,
        repository: repositoryNameWithOwner,
      });
      const originRemoteUrl = yield* core.readConfigValue(cwd, "remote.origin.url");
      const remoteUrl = shouldPreferSshRemote(originRemoteUrl) ? cloneUrls.sshUrl : cloneUrls.url;
      const preferredRemoteName =
        pullRequest.headRepositoryOwnerLogin?.trim() ||
        repositoryNameWithOwner.split("/")[0]?.trim() ||
        "fork";
      const remoteName = yield* core.ensureRemote({
        cwd,
        preferredName: preferredRemoteName,
        url: remoteUrl,
      });

      yield* core.fetchRemoteBranch({
        cwd,
        remoteName,
        remoteBranch: pullRequest.headBranch,
        localBranch,
      });
      yield* core.setBranchUpstream({
        cwd,
        branch: localBranch,
        remoteName,
        remoteBranch: pullRequest.headBranch,
      });
    },
  );

  const materializePullRequestHeadBranch = (
    cwd: string,
    pullRequest: ResolvedPullRequest & PullRequestHeadRemoteInfo,
    localBranch = pullRequest.headBranch,
  ) =>
    materializePullRequestHeadBranchBase(cwd, pullRequest, localBranch).pipe(
      Effect.catch(() =>
        Effect.gen(function* () {
          const { core } = yield* resolveVcsCore(cwd);
          // Match the PR's base repository URL against configured remotes first
          // so fork checkouts (origin=fork, upstream=base) never fetch the fork's PR ref.
          const baseRemoteName = yield* resolvePullRequestBaseRemoteName(cwd, pullRequest);
          yield* core.fetchPullRequestBranch({
            cwd,
            prNumber: pullRequest.number,
            branch: localBranch,
            ...(baseRemoteName ? { remoteName: baseRemoteName } : {}),
          });
        }),
      ),
    );
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const tempDir = NodeOS.tmpdir();
  const canonicalizeExistingPath = (value: string) =>
    fileSystem.realPath(value).pipe(Effect.catch(() => Effect.succeed(value)));
  const normalizeStatusCacheKey = canonicalizeExistingPath;

  const resolveGitIndexPath = Effect.fn("resolveGitIndexPath")(function* (cwd: string) {
    const result = yield* gitCore.execute({
      operation: "GitManager.resolveGitIndexPath",
      cwd,
      args: ["rev-parse", "--git-path", "index"],
      timeoutMs: 5_000,
    });
    const indexPath = result.stdout.trim();
    if (indexPath.length === 0) {
      return yield* gitManagerError("resolveGitIndexPath", "Git returned an empty index path.");
    }
    return path.isAbsolute(indexPath) ? indexPath : path.resolve(cwd, indexPath);
  });

  const captureGitIndexSnapshot = Effect.fn("captureGitIndexSnapshot")(function* (cwd: string) {
    const indexPath = yield* resolveGitIndexPath(cwd);
    const backupPath = path.join(tempDir, `threadlines-git-index-${process.pid}-${randomUUID()}`);
    const existed = yield* fileSystem
      .exists(indexPath)
      .pipe(Effect.catch(() => Effect.succeed(false)));
    if (existed) {
      yield* fileSystem
        .copyFile(indexPath, backupPath)
        .pipe(
          Effect.mapError((cause) =>
            gitManagerError("captureGitIndexSnapshot", "Failed to snapshot the Git index.", cause),
          ),
        );
    }
    return {
      indexPath,
      backupPath,
      existed,
    };
  });

  const restoreGitIndexSnapshot = Effect.fn("restoreGitIndexSnapshot")(function* (snapshot: {
    readonly indexPath: string;
    readonly backupPath: string;
    readonly existed: boolean;
  }) {
    if (snapshot.existed) {
      const stagedRestore = `${snapshot.indexPath}.restore-${process.pid}-${randomUUID()}.tmp`;
      yield* fileSystem.copyFile(snapshot.backupPath, stagedRestore).pipe(
        Effect.andThen(renameWithWindowsRetry(fileSystem, stagedRestore, snapshot.indexPath)),
        Effect.onError(() =>
          removeWithWindowsRetry(fileSystem, stagedRestore, { force: true }).pipe(Effect.ignore),
        ),
        Effect.mapError((cause) =>
          gitManagerError("restoreGitIndexSnapshot", "Failed to restore the Git index.", cause),
        ),
      );
      return;
    }

    yield* removeWithWindowsRetry(fileSystem, snapshot.indexPath, { force: true }).pipe(
      Effect.mapError((cause) =>
        gitManagerError("restoreGitIndexSnapshot", "Failed to remove the Git index.", cause),
      ),
    );
  });

  const cleanupGitIndexSnapshot = (snapshot: { readonly backupPath: string }) =>
    fileSystem.remove(snapshot.backupPath, { force: true }).pipe(Effect.ignore);

  const restoreGitIndexSnapshotBestEffort = (snapshot: {
    readonly indexPath: string;
    readonly backupPath: string;
    readonly existed: boolean;
  }) =>
    restoreGitIndexSnapshot(snapshot).pipe(
      Effect.catch((error) =>
        Effect.logWarning(
          `Failed to restore Git index after stacked action failure: ${error.message}`,
        ),
      ),
    );

  const nonRepositoryStatusDetails: GitStatusDetails = {
    isRepo: false,
    hasOriginRemote: false,
    isDefaultBranch: false,
    branch: null,
    headSha: null,
    upstreamRef: null,
    pushRef: null,
    pushRemoteName: null,
    pushHeadSha: null,
    hasWorkingTreeChanges: false,
    workingTree: { files: [], insertions: 0, deletions: 0 },
    hasUpstream: false,
    aheadCount: 0,
    behindCount: 0,
    aheadOfDefaultCount: 0,
  };
  const readBranchOnlyStatus = Effect.fn("readBranchOnlyStatus")(function* (
    cwd: string,
  ): Effect.fn.Return<GitStatusDetails, GitCommandError> {
    if (
      (yield* checkoutPresence(cwd).pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem),
      )) === "missing"
    ) {
      return nonRepositoryStatusDetails;
    }
    const vcs = yield* resolveVcsCore(cwd);
    if (vcs.kind === "jj") {
      const local = yield* vcs.core.statusDetailsLocal(cwd);
      return {
        ...nonRepositoryStatusDetails,
        ...local,
      };
    }
    const result = yield* gitCore.execute({
      operation: "GitManager.readBranchOnlyStatus",
      cwd,
      args: ["branch", "--show-current"],
      allowNonZeroExit: true,
      timeoutMs: 5_000,
    });
    if (result.exitCode !== 0) {
      return nonRepositoryStatusDetails;
    }
    const branch = result.stdout.trim();
    return {
      ...nonRepositoryStatusDetails,
      isRepo: true,
      branch: branch.length > 0 ? branch : null,
    };
  });
  const readLocalStatus = Effect.fn("readLocalStatus")(function* (cwd: string) {
    const vcs = yield* resolveVcsCore(cwd);
    const details = yield* vcs.core
      .statusDetailsLocal(cwd)
      .pipe(
        Effect.catchIf(isNotGitRepositoryError, () => Effect.succeed(nonRepositoryStatusDetails)),
      );
    const config = details.isRepo
      ? (details.configSnapshot ?? (yield* readConfigSnapshot(cwd)))
      : null;
    const hosting = config ? resolveHostingContext(config, details.branch) : null;
    const branch = details.branch;
    const pullRemote = config?.get(`branch.${branch}.remote`);
    const pushRemote =
      config?.get(`branch.${branch}.pushRemote`) ?? config?.get("remote.pushDefault");
    const merge = config?.get(`branch.${branch}.merge`);
    const requiresCheckoutPrLookup =
      branch !== null &&
      ((details.upstreamRef !== null && details.upstreamRef !== `origin/${branch}`) ||
        (pullRemote != null && pullRemote !== "origin") ||
        (pushRemote != null && pushRemote !== "origin") ||
        (merge != null && merge !== `refs/heads/${branch}`));

    return {
      isRepo: details.isRepo,
      ...(details.vcsKind !== undefined ? { vcsKind: details.vcsKind } : {}),
      ...(details.jj !== undefined ? { jj: details.jj } : {}),
      ...(requiresCheckoutPrLookup ? { requiresCheckoutPrLookup: true } : {}),
      ...(hosting?.provider ? { sourceControlProvider: hosting.provider } : {}),
      remoteWebUrl: hosting?.remoteWebUrl ?? null,
      hasPrimaryRemote: details.hasOriginRemote,
      isDefaultRef: details.isDefaultBranch,
      refName: details.branch,
      headSha: details.headSha,
      hasWorkingTreeChanges: details.hasWorkingTreeChanges,
      workingTree: details.workingTree,
    } satisfies VcsStatusLocalResult;
  });
  const localStatusResultCache = yield* Cache.makeWith(readLocalStatus, {
    capacity: STATUS_RESULT_CACHE_CAPACITY,
    timeToLive: statusResultCacheTimeToLive,
  });
  const invalidateLocalStatusResultCache = (cwd: string) =>
    normalizeStatusCacheKey(cwd).pipe(
      Effect.flatMap((cacheKey) => Cache.invalidate(localStatusResultCache, cacheKey)),
    );
  /**
   * The pull request each checkout's branch last showed, and what it was
   * looked up for. A screen refreshing on its own reuses it within
   * its lifetime while the lookup inputs are unchanged. A failed lookup
   * falls back to it for the same branch.
   */
  const lastKnownPrByCwdRef = yield* Ref.make(
    new Map<
      string,
      {
        readonly branch: string;
        readonly lookupKey: string;
        readonly lookedUpAtMs: number;
        readonly pr: VcsStatusRemoteResult["pr"];
      }
    >(),
  );
  const readRemoteStatus = Effect.fn("readRemoteStatus")(function* (
    cwd: string,
    options?: RemoteStatusReadOptions,
  ) {
    const vcs = yield* resolveVcsCore(cwd);
    const details = yield* vcs.core
      .statusDetailsRemote(cwd, options)
      .pipe(Effect.catchIf(isNotGitRepositoryError, () => Effect.succeed(null)));
    if (details === null || !details.isRepo) {
      return null;
    }

    const branch = details.branch;
    const pr =
      branch === null
        ? null
        : options?.skipPullRequestLookup === true && !options.forceRefresh
          ? yield* Ref.get(lastKnownPrByCwdRef).pipe(
              Effect.map((lastKnownByCwd) => {
                const lastKnown = lastKnownByCwd.get(cwd);
                return lastKnown?.branch === branch ? lastKnown.pr : null;
              }),
            )
          : yield* sourceControlProviders.resolveHandle({ cwd }).pipe(
              // An unknown host has no PR integration. That is a successful
              // absence, unlike a configured provider that temporarily fails.
              Effect.flatMap(({ provider, context }) =>
                provider.kind === "unknown"
                  ? Effect.succeed(null)
                  : readBranchPullRequest(cwd, details, branch, provider, context, options),
              ),
              Effect.catch(() =>
                Ref.get(lastKnownPrByCwdRef).pipe(
                  Effect.map((lastKnownByCwd) => {
                    const lastKnown = lastKnownByCwd.get(cwd);
                    return lastKnown?.branch === branch ? lastKnown.pr : null;
                  }),
                ),
              ),
            );

    return {
      hasUpstream: details.hasUpstream,
      aheadCount: details.aheadCount,
      behindCount: details.behindCount,
      aheadOfDefaultCount: details.aheadOfDefaultCount,
      upstreamHeadSha: details.upstreamHeadSha,
      ...(details.pushRef !== undefined ? { pushRef: details.pushRef } : {}),
      ...(details.pushAheadCount !== undefined ? { pushAheadCount: details.pushAheadCount } : {}),
      ...(details.pushBehindCount !== undefined
        ? { pushBehindCount: details.pushBehindCount }
        : {}),
      ...(details.awaitsFirstPush ? { awaitsFirstPush: true } : {}),
      pr,
    } satisfies VcsStatusRemoteResult;
  });
  const remoteStatusResultCache = yield* Cache.makeWith(readRemoteStatus, {
    capacity: STATUS_RESULT_CACHE_CAPACITY,
    timeToLive: statusResultCacheTimeToLive,
  });
  const invalidateRemoteStatusResultCache = (cwd: string) =>
    normalizeStatusCacheKey(cwd).pipe(
      Effect.flatMap((cacheKey) => Cache.invalidate(remoteStatusResultCache, cacheKey)),
    );

  /** The checkout's git config in one read; unreadable config reads as unset. */
  const readConfigSnapshot = (cwd: string) =>
    resolveVcsCore(cwd).pipe(
      Effect.flatMap((vcs) => vcs.core.readConfigSnapshot(cwd)),
      Effect.catch(() => Effect.succeed(parseGitConfigList(""))),
    );

  /** Recent commit subjects, used as style samples. Empty on any VCS failure. */
  const readRecentCommitSubjects = (cwd: string): Effect.Effect<ReadonlyArray<string>, never> =>
    resolveVcsCore(cwd).pipe(
      Effect.flatMap((vcs) =>
        vcs.kind === "jj"
          ? vcs.core.execute({
              operation: "GitManager.readRecentCommitSubjects",
              cwd,
              args: [
                "log",
                "--no-graph",
                "--ignore-working-copy",
                "-r",
                "ancestors(@, 20) ~ root()",
                "-n",
                String(RECENT_COMMIT_SUBJECT_SAMPLE_SIZE),
                "-T",
                'description.first_line() ++ "\\n"',
              ],
              timeoutMs: 5_000,
            })
          : gitCore.execute({
              operation: "GitManager.readRecentCommitSubjects",
              cwd,
              args: [
                "log",
                "-n",
                String(RECENT_COMMIT_SUBJECT_SAMPLE_SIZE),
                "--no-merges",
                "--pretty=format:%s",
              ],
              timeoutMs: 5_000,
            }),
      ),
      Effect.map((result) =>
        result.stdout
          .split(/\r?\n/g)
          .map((subject) => subject.trim())
          .filter((subject) => subject.length > 0),
      ),
      Effect.orElseSucceed(() => [] as ReadonlyArray<string>),
    );

  /**
   * Turn the user's writing style setting into a text generation policy. The
   * `repo_conventions` mode is per-repository: it samples the recent commit
   * subjects of the working tree the text is being generated for.
   */
  const resolveStylePolicy = Effect.fn("resolveStylePolicy")(function* (
    cwd: string,
    style: SourceControlWritingStyleSettings,
  ): Effect.fn.Return<TextGenerationPolicy, never> {
    if (style.mode === "conventional_commits") {
      return conventionalCommitsTextGenerationPolicy;
    }

    if (style.mode === "custom") {
      const customInstructions = style.customInstructions.trim();
      return customTextGenerationPolicy(
        customInstructions.length > 0
          ? {
              commitInstructions: customInstructions,
              changeRequestInstructions: customInstructions,
            }
          : {},
      );
    }

    const subjects = yield* readRecentCommitSubjects(cwd);
    if (subjects.length === 0) {
      return repositoryConventionsTextGenerationPolicy;
    }

    return {
      ...repositoryConventionsTextGenerationPolicy,
      commitInstructions: withRecentCommitSubjects(
        repositoryConventionsTextGenerationPolicy.commitInstructions,
        subjects,
      ),
      changeRequestInstructions: withRecentCommitSubjects(
        repositoryConventionsTextGenerationPolicy.changeRequestInstructions,
        subjects,
      ),
    } satisfies TextGenerationPolicy;
  });

  /**
   * Repository conventions also cover how the repository writes its pull
   * requests, so the PR policy carries a few merged samples from the host.
   * Sampling is best effort: a failed or empty lookup leaves the policy as is.
   */
  const withChangeRequestSamples = Effect.fn("withChangeRequestSamples")(function* (
    cwd: string,
    provider: SourceControlProviderShape,
    policy: TextGenerationPolicy,
    targetContext?: SourceControlProviderContext | null,
  ): Effect.fn.Return<TextGenerationPolicy, never> {
    if (!policy.inferRepositoryConventions) {
      return policy;
    }

    const samples = yield* provider
      .listRecentMergedChangeRequests({
        cwd,
        limit: RECENT_CHANGE_REQUEST_SAMPLE_SIZE,
        ...(targetContext ? { context: targetContext } : {}),
      })
      .pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<ChangeRequestSample>));
    if (samples.length === 0) {
      return policy;
    }

    return {
      ...policy,
      changeRequestInstructions: withRecentChangeRequests(
        policy.changeRequestInstructions,
        samples,
      ),
    } satisfies TextGenerationPolicy;
  });

  const resolveCanonicalGitHubRepositoryName = Effect.fn("resolveCanonicalGitHubRepositoryName")(
    function* (
      cwd: string,
      config: GitConfigSnapshot,
      remoteName: string,
      repositoryNameWithOwner: string,
      repoArg?: string,
    ) {
      if (config.get(`remote.${remoteName}.gh-resolved`) === null) {
        return repositoryNameWithOwner;
      }

      return yield* sourceControlProvider(cwd).pipe(
        Effect.flatMap((provider) =>
          provider.getRepositoryCloneUrls({
            cwd,
            repository: repoArg ?? repositoryNameWithOwner,
          }),
        ),
        Effect.map((cloneUrls) => {
          const canonical = cloneUrls.nameWithOwner.trim();
          return canonical.length > 0 ? canonical : repositoryNameWithOwner;
        }),
        Effect.catch(() => Effect.succeed(repositoryNameWithOwner)),
      );
    },
  );

  const resolveHostingContext = (config: GitConfigSnapshot, branch: string | null) => {
    const preferredRemoteName =
      branch === null ? "origin" : (config.get(`branch.${branch}.remote`) ?? "origin");
    const remoteUrl =
      config.get(`remote.${preferredRemoteName}.url`) ?? config.get("remote.origin.url");

    return {
      provider: remoteUrl ? detectSourceControlProviderFromGitRemoteUrl(remoteUrl) : null,
      remoteWebUrl: parseRepositoryWebUrlFromRemoteUrl(remoteUrl),
    };
  };

  const resolveRemoteRepositoryContext = Effect.fn("resolveRemoteRepositoryContext")(function* (
    cwd: string,
    config: GitConfigSnapshot,
    remoteName: string | null,
    allowAnyHost = false,
    allowTwoSegmentOwnerRepo = false,
    allowGitLabPath = false,
  ) {
    if (!remoteName) {
      return {
        repositoryNameWithOwner: null,
        ownerLogin: null,
      };
    }

    const remoteUrl = config.get(`remote.${remoteName}.url`);
    const detectedKind = remoteUrl
      ? detectSourceControlProviderFromRemoteUrl(remoteUrl)?.kind
      : undefined;
    if (remoteUrl && (detectedKind === "gitlab" || allowGitLabPath)) {
      const endpoint = parseGitRemoteEndpoint(remoteUrl);
      const normalizedPath =
        endpoint?.path
          .trim()
          .replace(/^\/+/u, "")
          .replace(/\/+$/u, "")
          .replace(/\.git$/iu, "") ?? "";
      const segments = normalizedPath.split("/").filter((segment) => segment.length > 0);
      const repositoryNameWithOwner = segments.length >= 2 ? segments.join("/") : null;
      return {
        repositoryNameWithOwner,
        ownerLogin: parseRepositoryOwnerLogin(repositoryNameWithOwner),
      };
    }
    if (
      remoteUrl &&
      (detectedKind === "bitbucket" || detectedKind === "gitea" || allowTwoSegmentOwnerRepo)
    ) {
      const endpoint = parseGitRemoteEndpoint(remoteUrl);
      const normalizedPath =
        endpoint?.path
          .trim()
          .replace(/^\/+/u, "")
          .replace(/\/+$/u, "")
          .replace(/\.git$/iu, "") ?? "";
      const segments = normalizedPath.split("/").filter((segment) => segment.length > 0);
      const [workspace, repoSlug] = segments;
      const repositoryNameWithOwner =
        segments.length === 2 && workspace && repoSlug ? `${workspace}/${repoSlug}` : null;
      return {
        repositoryNameWithOwner,
        ownerLogin: parseRepositoryOwnerLogin(repositoryNameWithOwner),
      };
    }
    const parsedRemote = parseGitHubRemoteSpecFromRemoteUrl(remoteUrl, {
      allowAnyHost: allowAnyHost || config.get(`remote.${remoteName}.gh-resolved`) !== null,
    });
    const repositoryNameWithOwner = parsedRemote
      ? yield* resolveCanonicalGitHubRepositoryName(
          cwd,
          config,
          remoteName,
          parsedRemote.repository,
          parsedRemote.repoArg,
        )
      : null;
    return {
      repositoryNameWithOwner,
      ownerLogin: parseRepositoryOwnerLogin(repositoryNameWithOwner),
    };
  });

  const resolveBranchHeadContext = Effect.fn("resolveBranchHeadContext")(function* (
    cwd: string,
    details: {
      branch: string;
      upstreamRef: string | null;
      pushRef?: string | null;
      pushRemoteName?: string | null;
    },
    knownConfig?: GitConfigSnapshot,
  ) {
    const config = knownConfig ?? (yield* readConfigSnapshot(cwd));
    const pullRemoteName = config.get(`branch.${details.branch}.remote`);
    const configuredPushRemote =
      details.pushRemoteName ??
      config.get(`branch.${details.branch}.pushRemote`) ??
      config.get("remote.pushDefault");
    const isTriangular =
      configuredPushRemote !== null &&
      pullRemoteName !== null &&
      configuredPushRemote !== pullRemoteName;
    const remoteName = configuredPushRemote ?? pullRemoteName;
    const effectiveHeadRef = isTriangular
      ? (details.pushRef ?? null)
      : (details.pushRef ?? details.upstreamRef);
    const headBranchFromRef = effectiveHeadRef
      ? extractBranchNameFromRemoteRef(effectiveHeadRef, { remoteName })
      : "";
    const headBranch = headBranchFromRef.length > 0 ? headBranchFromRef : details.branch;
    const shouldProbeLocalBranchSelector =
      headBranchFromRef.length === 0 || headBranch === details.branch;

    const baseRemoteName = isTriangular && pullRemoteName ? pullRemoteName : "origin";
    const baseRemoteUrl = config.get(`remote.${baseRemoteName}.url`);
    let baseDetectedProvider = baseRemoteUrl
      ? detectSourceControlProviderFromRemoteUrl(baseRemoteUrl)
      : null;
    if (
      baseRemoteUrl !== null &&
      baseDetectedProvider !== null &&
      baseDetectedProvider.kind === "unknown"
    ) {
      const resolvedHandle = yield* sourceControlProviders
        .resolveHandle({ cwd })
        .pipe(Effect.catch(() => Effect.succeed(null)));
      const handleContext = resolvedHandle?.context ?? null;
      const baseHost = canonicalHostFromUrl(baseRemoteUrl);
      if (
        handleContext !== null &&
        handleContext.provider.kind !== "unknown" &&
        baseHost !== null &&
        canonicalHostFromUrl(handleContext.remoteUrl) === baseHost
      ) {
        baseDetectedProvider = handleContext.provider;
      } else if (sourceControlProviders.refineContext) {
        const refined = yield* sourceControlProviders
          .refineContext({
            cwd,
            context: {
              provider: baseDetectedProvider,
              remoteName: baseRemoteName,
              remoteUrl: baseRemoteUrl,
            },
          })
          .pipe(Effect.catch(() => Effect.succeed(null)));
        if (refined && refined.provider.kind !== "unknown") {
          baseDetectedProvider = refined.provider;
        }
      }
    }
    const targetContext: SourceControlProviderContext | null =
      isTriangular &&
      pullRemoteName !== null &&
      baseRemoteUrl !== null &&
      baseDetectedProvider !== null &&
      baseDetectedProvider.kind !== "unknown"
        ? {
            provider: baseDetectedProvider,
            remoteName: baseRemoteName,
            remoteUrl: baseRemoteUrl,
          }
        : null;
    const baseIsGitHub = baseDetectedProvider?.kind === "github";
    const baseIsGitea = baseDetectedProvider?.kind === "gitea";
    const baseIsGitLab = baseDetectedProvider?.kind === "gitlab";
    const baseHost = baseRemoteUrl ? canonicalHostFromUrl(baseRemoteUrl) : null;
    const pushRemoteUrl = remoteName ? config.get(`remote.${remoteName}.url`) : null;
    const pushSharesGitHubHost =
      baseIsGitHub &&
      baseHost !== null &&
      pushRemoteUrl !== null &&
      canonicalHostFromUrl(pushRemoteUrl) === baseHost;
    const pushSharesGiteaHost =
      baseIsGitea &&
      baseHost !== null &&
      pushRemoteUrl !== null &&
      canonicalHostFromUrl(pushRemoteUrl) === baseHost;
    const pushSharesGitLabHost =
      baseIsGitLab &&
      baseHost !== null &&
      pushRemoteUrl !== null &&
      canonicalHostFromUrl(pushRemoteUrl) === baseHost;
    const baseRepository = yield* resolveRemoteRepositoryContext(
      cwd,
      config,
      baseRemoteName,
      baseIsGitHub,
      baseIsGitea,
      baseIsGitLab,
    );
    const remoteRepository =
      remoteName === baseRemoteName
        ? baseRepository
        : yield* resolveRemoteRepositoryContext(
            cwd,
            config,
            remoteName,
            pushSharesGitHubHost,
            pushSharesGiteaHost,
            pushSharesGitLabHost,
          );

    const isCrossRepository =
      remoteRepository.repositoryNameWithOwner !== null &&
      baseRepository.repositoryNameWithOwner !== null
        ? remoteRepository.repositoryNameWithOwner.toLowerCase() !==
          baseRepository.repositoryNameWithOwner.toLowerCase()
        : remoteName !== null &&
          remoteName !== baseRemoteName &&
          remoteRepository.repositoryNameWithOwner !== null;

    const ownerHeadSelector =
      remoteRepository.ownerLogin && headBranch.length > 0
        ? `${remoteRepository.ownerLogin}:${headBranch}`
        : null;
    const remoteAliasHeadSelector =
      remoteName && headBranch.length > 0 ? `${remoteName}:${headBranch}` : null;
    const shouldProbeRemoteOwnedSelectors =
      isCrossRepository || (remoteName !== null && remoteName !== baseRemoteName);

    const headSelectors: string[] = [];
    if (isCrossRepository && shouldProbeRemoteOwnedSelectors) {
      appendUnique(headSelectors, ownerHeadSelector);
      appendUnique(
        headSelectors,
        remoteAliasHeadSelector !== ownerHeadSelector ? remoteAliasHeadSelector : null,
      );
    }
    if (shouldProbeLocalBranchSelector) {
      appendUnique(headSelectors, details.branch);
    }
    appendUnique(headSelectors, headBranch !== details.branch ? headBranch : null);
    if (!isCrossRepository && shouldProbeRemoteOwnedSelectors) {
      appendUnique(headSelectors, ownerHeadSelector);
      appendUnique(
        headSelectors,
        remoteAliasHeadSelector !== ownerHeadSelector ? remoteAliasHeadSelector : null,
      );
    }

    return {
      localBranch: details.branch,
      headBranch,
      headSelectors,
      preferredHeadSelector:
        ownerHeadSelector && isCrossRepository ? ownerHeadSelector : headBranch,
      remoteName,
      pullRemoteName,
      isTriangular,
      targetContext,
      headRepositoryNameWithOwner: remoteRepository.repositoryNameWithOwner,
      headRepositoryOwnerLogin: remoteRepository.ownerLogin,
      isCrossRepository,
    } satisfies BranchHeadContext;
  });

  const findOpenPr = Effect.fn("findOpenPr")(function* (
    cwd: string,
    headContext: Pick<
      BranchHeadContext,
      | "headBranch"
      | "headSelectors"
      | "headRepositoryNameWithOwner"
      | "headRepositoryOwnerLogin"
      | "isCrossRepository"
      | "targetContext"
    >,
  ) {
    const provider = yield* sourceControlProviderForContext(cwd, headContext.targetContext);
    for (const headSelector of headContext.headSelectors) {
      const source =
        provider.kind === "bitbucket" || provider.kind === "gitea"
          ? bitbucketSourceSelector(headContext.headRepositoryNameWithOwner, headSelector)
          : undefined;
      const pullRequests = yield* provider.listChangeRequests({
        cwd,
        headSelector,
        ...(source ? { source } : {}),
        state: "open",
        limit: 1,
        ...(headContext.targetContext ? { context: headContext.targetContext } : {}),
      });
      const normalizedPullRequests = pullRequests.map(toPullRequestInfo);

      const firstPullRequest = normalizedPullRequests.find((pullRequest) =>
        matchesBranchHeadContext(pullRequest, headContext),
      );
      if (firstPullRequest) {
        return {
          number: firstPullRequest.number,
          title: firstPullRequest.title,
          url: firstPullRequest.url,
          baseRefName: firstPullRequest.baseRefName,
          headRefName: firstPullRequest.headRefName,
          state: "open",
          updatedAt: Option.none(),
        } satisfies PullRequestInfo;
      }
    }

    return null;
  });

  /**
   * The pull request a status read shows for the checkout's branch. Reuses
   * the last answer when the caller allows it and nothing it was looked up
   * for has changed: branch, upstream, the upstream's commit, the head
   * selectors, and the remotes and host repository the lookup asks about.
   */
  const readBranchPullRequest = Effect.fn("readBranchPullRequest")(function* (
    cwd: string,
    details: {
      readonly upstreamRef: string | null;
      readonly upstreamHeadSha: string | null;
      readonly pushRef?: string | null;
      readonly pushRemoteName?: string | null;
      readonly pushHeadSha?: string | null;
      readonly isDefaultBranch: boolean;
      readonly configSnapshot?: GitConfigSnapshot;
    },
    branch: string,
    provider: SourceControlProviderShape,
    hostContext: SourceControlProviderContext | null,
    options: RemoteStatusReadOptions | undefined,
  ) {
    const config = details.configSnapshot ?? (yield* readConfigSnapshot(cwd));
    const headContext = yield* resolveBranchHeadContext(
      cwd,
      {
        branch,
        upstreamRef: details.upstreamRef,
        ...(details.pushRef !== undefined ? { pushRef: details.pushRef } : {}),
        ...(details.pushRemoteName !== undefined ? { pushRemoteName: details.pushRemoteName } : {}),
      },
      config,
    );
    const lookupKey = JSON.stringify([
      branch,
      details.upstreamRef,
      details.upstreamHeadSha,
      details.pushRef ?? null,
      details.pushHeadSha ?? null,
      details.isDefaultBranch,
      headContext.headSelectors,
      headContext.headRepositoryNameWithOwner,
      config.get("remote.origin.url"),
      headContext.remoteName === null ? null : config.get(`remote.${headContext.remoteName}.url`),
      headContext.pullRemoteName === null
        ? null
        : config.get(`remote.${headContext.pullRemoteName}.url`),
      hostContext?.provider.kind ?? null,
      hostContext?.remoteName ?? null,
      hostContext?.remoteUrl ?? null,
    ]);
    const nowMs = yield* Clock.currentTimeMillis;
    const remember = (pr: VcsStatusRemoteResult["pr"], lookedUpAtMs: number) =>
      Ref.update(lastKnownPrByCwdRef, (lastKnownByCwd) => {
        const next = new Map(lastKnownByCwd);
        next.delete(cwd);
        next.set(cwd, { branch, lookupKey, lookedUpAtMs, pr });
        if (next.size > STATUS_RESULT_CACHE_CAPACITY) {
          const oldestCwd = next.keys().next().value;
          if (oldestCwd !== undefined) next.delete(oldestCwd);
        }
        return next;
      });
    if (options?.allowRecentPullRequest === true && !options.forceRefresh) {
      const recent = (yield* Ref.get(lastKnownPrByCwdRef)).get(cwd);
      const headSha = details.pushRef ? details.pushHeadSha : details.upstreamHeadSha;
      const ttl = !headSha
        ? UNKNOWN_HEAD_PULL_REQUEST_TTL
        : recent?.pr == null || recent.pr.state === "open"
          ? RECENT_PULL_REQUEST_TTL
          : SETTLED_PULL_REQUEST_TTL;
      const reusable =
        recent?.lookupKey === lookupKey && nowMs - recent.lookedUpAtMs < Duration.toMillis(ttl);
      let superseded = false;
      if (
        provider.kind === "github" &&
        headSha &&
        !headContext.isTriangular &&
        !headContext.isCrossRepository &&
        headContext.remoteName === "origin" &&
        hostContext?.remoteName === "origin" &&
        hostContext.remoteUrl === config.get("remote.origin.url")
      ) {
        const remote = parseGitHubRemoteSpecFromRemoteUrl(hostContext.remoteUrl, {
          allowAnyHost: true,
        });
        if (
          remote &&
          remote.repository.toLowerCase() === headContext.headRepositoryNameWithOwner?.toLowerCase()
        ) {
          const target = {
            repositoryKey: `${remote.host}/${remote.repository.toLowerCase()}`,
            branch: headContext.headBranch,
            headSha,
          };
          const lastLookupMs = recent?.lookedUpAtMs ?? -Infinity;
          const observed = yield* pullRequestObservations.branchPullRequest({
            ...target,
            openOnly: details.isDefaultBranch,
            sinceMs: Math.max(nowMs - PULL_REQUEST_LOOKUP_SHARED_TTL_MS, lastLookupMs),
            settledSinceMs: Math.max(
              nowMs - Duration.toMillis(SETTLED_PULL_REQUEST_TTL),
              lastLookupMs,
            ),
          });
          if (observed) {
            // Keep the observation for offline fallback without extending its lifetime.
            yield* remember(observed, Number.NEGATIVE_INFINITY);
            return observed;
          }
          if (reusable && lastLookupMs < nowMs - PULL_REQUEST_LOOKUP_SHARED_TTL_MS) {
            // An expired open observation can still contradict an older cached
            // answer. Ask the host again if the branch acquired a different PR.
            const newerOpen = yield* pullRequestObservations.branchPullRequest({
              ...target,
              openOnly: true,
              sinceMs: lastLookupMs,
            });
            superseded =
              newerOpen !== null &&
              (recent.pr?.state !== "open" || recent.pr.number !== newerOpen.number);
          }
        }
      }
      if (reusable && !superseded) return recent.pr;
    }

    const latest = yield* findLatestPr(cwd, headContext, provider, {
      state: details.isDefaultBranch ? "open" : "all",
    });
    // On the default branch, only surface open PRs. Merged/closed matches
    // are usually reverse-merge history, not the thread's PR context.
    const pr =
      latest === null || (details.isDefaultBranch && latest.state !== "open")
        ? null
        : toStatusPr(latest);
    yield* remember(pr, nowMs);
    return pr;
  });

  const findLatestPr = Effect.fn("findLatestPr")(function* (
    cwd: string,
    headContext: BranchHeadContext,
    resolvedProvider: SourceControlProviderShape,
    options?: { readonly state?: "open" | "all" },
  ) {
    const parsedByNumber = new Map<number, PullRequestInfo>();
    const provider = headContext.targetContext
      ? yield* sourceControlProviderForContext(cwd, headContext.targetContext)
      : resolvedProvider;
    const state = options?.state ?? "all";

    for (const headSelector of headContext.headSelectors) {
      const source =
        provider.kind === "bitbucket" || provider.kind === "gitea"
          ? bitbucketSourceSelector(headContext.headRepositoryNameWithOwner, headSelector)
          : undefined;
      const pullRequests = yield* pullRequestObservations
        .observe(
          provider.listChangeRequests({
            cwd,
            headSelector,
            ...(source ? { source } : {}),
            state,
            limit: 20,
            ...(headContext.targetContext ? { context: headContext.targetContext } : {}),
          }),
          (found) => found.flatMap(changeRequestRead),
        )
        .pipe(Effect.map(({ result }) => result));

      for (const pr of pullRequests.map(toPullRequestInfo)) {
        if (!matchesBranchHeadContext(pr, headContext)) {
          continue;
        }
        parsedByNumber.set(pr.number, pr);
      }
    }

    const parsed = Arr.sort(parsedByNumber.values(), pullRequestUpdatedAtDescOrder);

    const latestOpenPr = parsed.find((pr) => pr.state === "open");
    if (latestOpenPr) {
      return latestOpenPr;
    }
    return parsed[0] ?? null;
  });

  const buildCompletionToast = Effect.fn("buildCompletionToast")(function* (
    cwd: string,
    result: Pick<GitRunStackedActionResult, "action" | "branch" | "commit" | "push" | "pr">,
  ) {
    const terms = yield* sourceControlProvider(cwd).pipe(
      Effect.map((provider) => getChangeRequestTerminologyForKind(provider.kind)),
      Effect.catch(() => Effect.succeed(getChangeRequestTerminologyForKind("unknown"))),
    );
    const summary = summarizeGitActionResult(result, terms);
    let latestOpenPr: PullRequestInfo | null = null;
    let currentBranchIsDefault = false;
    let finalBranchContext: {
      branch: string;
      upstreamRef: string | null;
      pushRef: string | null;
      pushRemoteName: string | null;
      hasUpstream: boolean;
    } | null = null;

    if (result.action !== "commit") {
      const { core } = yield* resolveVcsCore(cwd);
      const finalStatus = yield* core.statusDetails(cwd);
      if (finalStatus.branch) {
        finalBranchContext = {
          branch: finalStatus.branch,
          upstreamRef: finalStatus.upstreamRef,
          pushRef: finalStatus.pushRef ?? null,
          pushRemoteName: finalStatus.pushRemoteName ?? null,
          hasUpstream: finalStatus.hasUpstream,
        };
        currentBranchIsDefault = finalStatus.isDefaultBranch;
      }
    }

    const explicitResultPr =
      (result.pr.status === "created" || result.pr.status === "opened_existing") && result.pr.url
        ? {
            url: result.pr.url,
            state: "open" as const,
          }
        : null;
    const shouldLookupExistingOpenPr =
      (result.action === "commit_push" || result.action === "push") &&
      result.push.status === "pushed" &&
      result.branch.status !== "created" &&
      !currentBranchIsDefault &&
      explicitResultPr === null &&
      (finalBranchContext?.hasUpstream === true || finalBranchContext?.pushRef !== null);

    if (shouldLookupExistingOpenPr && finalBranchContext) {
      latestOpenPr = yield* resolveBranchHeadContext(cwd, {
        branch: finalBranchContext.branch,
        upstreamRef: finalBranchContext.upstreamRef,
        pushRef: finalBranchContext.pushRef,
        pushRemoteName: finalBranchContext.pushRemoteName,
      }).pipe(
        Effect.flatMap((headContext) => findOpenPr(cwd, headContext)),
        Effect.catch(() => Effect.succeed(null)),
      );
    }

    const openPr = latestOpenPr ?? explicitResultPr;

    const cta =
      result.action === "commit" && result.commit.status === "created"
        ? {
            kind: "run_action" as const,
            label: "Push",
            action: { kind: "push" as const },
          }
        : (result.action === "push" ||
              result.action === "create_pr" ||
              result.action === "commit_push" ||
              result.action === "commit_push_pr") &&
            openPr?.url &&
            (!currentBranchIsDefault ||
              result.pr.status === "created" ||
              result.pr.status === "opened_existing")
          ? {
              kind: "open_pr" as const,
              label: `View ${terms.shortLabel}`,
              url: openPr.url,
            }
          : (result.action === "push" || result.action === "commit_push") &&
              result.push.status === "pushed" &&
              !currentBranchIsDefault
            ? {
                kind: "run_action" as const,
                label: `Create ${terms.shortLabel}`,
                action: { kind: "create_pr" as const },
              }
            : {
                kind: "none" as const,
              };

    return {
      ...summary,
      cta,
    };
  });

  const resolveBaseBranch = Effect.fn("resolveBaseBranch")(function* (
    cwd: string,
    branch: string,
    upstreamRef: string | null,
    headContext: Pick<
      BranchHeadContext,
      "isCrossRepository" | "isTriangular" | "remoteName" | "pullRemoteName" | "targetContext"
    >,
  ) {
    const { core } = yield* resolveVcsCore(cwd);
    const configured = yield* core.readConfigValue(cwd, `branch.${branch}.gh-merge-base`);
    if (configured) return configured;

    if (upstreamRef && (!headContext.isCrossRepository || headContext.isTriangular)) {
      const upstreamBranch = extractBranchNameFromRemoteRef(upstreamRef, {
        remoteName: headContext.isTriangular ? headContext.pullRemoteName : headContext.remoteName,
      });
      if (upstreamBranch.length > 0 && upstreamBranch !== branch) {
        return upstreamBranch;
      }
    }

    const defaultFromProvider = yield* sourceControlProviderForContext(
      cwd,
      headContext.targetContext,
    ).pipe(
      Effect.flatMap((provider) =>
        provider.getDefaultBranch({
          cwd,
          ...(headContext.targetContext ? { context: headContext.targetContext } : {}),
        }),
      ),
      Effect.catch(() => Effect.succeed(null)),
    );
    if (defaultFromProvider) {
      return defaultFromProvider;
    }

    return "main";
  });

  const resolveReadableBaseRef = Effect.fn("resolveReadableBaseRef")(function* (
    cwd: string,
    baseBranch: string,
    upstreamRef: string | null,
    headContext: Pick<BranchHeadContext, "isTriangular" | "pullRemoteName">,
    options?: { readonly preferRemote?: boolean },
  ) {
    const upstreamMatchesBase =
      upstreamRef !== null &&
      extractBranchNameFromRemoteRef(upstreamRef, {
        remoteName: headContext.pullRemoteName,
      }) === baseBranch;
    const candidates: string[] = [];
    if (options?.preferRemote) {
      if (upstreamMatchesBase && upstreamRef) {
        appendUnique(candidates, `refs/remotes/${upstreamRef}`);
      }
      if (headContext.pullRemoteName) {
        appendUnique(candidates, `refs/remotes/${headContext.pullRemoteName}/${baseBranch}`);
      }
      appendUnique(candidates, `refs/remotes/origin/${baseBranch}`);
      if (upstreamRef) {
        appendUnique(candidates, `refs/remotes/${upstreamRef}`);
      }
      appendUnique(candidates, baseBranch);
    } else {
      if (headContext.isTriangular && upstreamMatchesBase && upstreamRef) {
        appendUnique(candidates, `refs/remotes/${upstreamRef}`);
      }
      appendUnique(candidates, baseBranch);
      if (upstreamRef) {
        appendUnique(candidates, `refs/remotes/${upstreamRef}`);
      }
      if (headContext.pullRemoteName) {
        appendUnique(candidates, `refs/remotes/${headContext.pullRemoteName}/${baseBranch}`);
      }
      appendUnique(candidates, `refs/remotes/origin/${baseBranch}`);
    }

    const vcs = yield* resolveVcsCore(cwd);
    for (const candidate of candidates) {
      if (vcs.kind === "jj") {
        const sha = yield* (
          vcs.core.resolveCommitSha
            ? vcs.core.resolveCommitSha({ cwd, ref: candidate })
            : Effect.succeed(null)
        ).pipe(Effect.catch(() => Effect.succeed(null)));
        if (sha !== null) {
          return candidate;
        }
        continue;
      }
      const verified = yield* gitCore
        .execute({
          operation: "GitManager.resolveReadableBaseRef",
          cwd,
          args: ["rev-parse", "--verify", "--quiet", `${candidate}^{commit}`],
          allowNonZeroExit: true,
          timeoutMs: 5_000,
        })
        .pipe(Effect.catch(() => Effect.succeed(null)));
      if (verified?.exitCode === 0) {
        return candidate;
      }
    }

    return baseBranch;
  });

  const COMMIT_IDENTITY_OPERATION = "GitManager.commitIdentity";
  const runIdentityGit = (cwd: string, args: ReadonlyArray<string>, allowNonZeroExit = false) =>
    gitCore.execute({
      operation: COMMIT_IDENTITY_OPERATION,
      cwd,
      args,
      allowNonZeroExit,
      timeoutMs: 5_000,
    });

  /**
   * Stops a commit Git would refuse for want of a name and email, as on a new
   * computer, before a message is written or a branch is made for it. An
   * identity the user just gave is saved for the whole computer first.
   */
  const ensureCommitIdentity = Effect.fn("ensureCommitIdentity")(function* (
    cwd: string,
    identity: GitCommitIdentity | undefined,
  ) {
    if (identity !== undefined) {
      for (const [key, value] of [
        ["user.name", identity.name],
        ["user.email", identity.email],
      ] as const) {
        yield* runIdentityGit(cwd, ["config", "--global", "--replace-all", key, value]);
      }
    }
    // Git's own answer, so every place an identity can come from counts.
    const checks = yield* Effect.all(
      ["GIT_AUTHOR_IDENT", "GIT_COMMITTER_IDENT"].map((variable) =>
        runIdentityGit(cwd, ["var", variable], true),
      ),
      { concurrency: "unbounded" },
    );
    if (checks.every((check) => check.exitCode === 0)) return;
    const [name, email] = yield* Effect.all([
      gitCore.readConfigValue(cwd, "user.name"),
      gitCore.readConfigValue(cwd, "user.email"),
    ]);
    return yield* new GitCommandError({
      operation: COMMIT_IDENTITY_OPERATION,
      command: "git commit",
      cwd,
      detail:
        identity === undefined
          ? "Git needs your name and email before it can commit."
          : "Git still can't use your name and email. This project's Git settings may override them.",
      ...(identity === undefined ? { commitIdentityMissing: { name, email } } : {}),
    });
  });

  const resolveCommitAndBranchSuggestion = Effect.fn("resolveCommitAndBranchSuggestion")(
    function* (input: {
      cwd: string;
      branch: string | null;
      commitMessage?: string;
      /** When true, also produce a semantic feature branch name. */
      includeBranch?: boolean;
      filePaths?: readonly string[];
      preview?: boolean;
      /** Set when the suggestion is for a commit made right after it. */
      forCommit?: { readonly identity: GitCommitIdentity | undefined };
      textGenerationSelections: TextGenerationSelections;
    }) {
      const { core, kind } = yield* resolveVcsCore(input.cwd);
      const context = yield* input.preview || (input.filePaths && input.filePaths.length > 0)
        ? core.previewCommitContext(input.cwd, input.filePaths)
        : core.prepareCommitContext(input.cwd, input.filePaths);
      if (!context) {
        return null;
      }
      if (input.forCommit !== undefined && kind === "git") {
        yield* ensureCommitIdentity(input.cwd, input.forCommit.identity);
      }

      const customCommit = parseCustomCommitMessage(input.commitMessage ?? "");
      if (customCommit) {
        return {
          subject: customCommit.subject,
          body: customCommit.body,
          ...(input.includeBranch
            ? { branch: sanitizeFeatureBranchName(customCommit.subject) }
            : {}),
          commitMessage: formatCommitMessage(customCommit.subject, customCommit.body),
        };
      }

      const policy = yield* resolveStylePolicy(
        input.cwd,
        input.textGenerationSelections.writingStyle,
      );
      const generated = yield* textGeneration
        .generateCommitMessage({
          cwd: input.cwd,
          policy,
          branch: input.branch,
          stagedSummary: limitContext(
            context.stagedSummary,
            COMMIT_MESSAGE_SUMMARY_CONTEXT_MAX_CHARS,
          ),
          stagedPatch: limitContext(context.stagedPatch, COMMIT_MESSAGE_PATCH_CONTEXT_MAX_CHARS),
          ...(input.includeBranch ? { includeBranch: true } : {}),
          modelSelection: input.textGenerationSelections.modelSelection,
          backupModelSelection: input.textGenerationSelections.backupModelSelection,
        })
        .pipe(Effect.map((result) => sanitizeCommitMessage(result)));

      return {
        subject: generated.subject,
        body: generated.body,
        ...(generated.branch !== undefined ? { branch: generated.branch } : {}),
        commitMessage: formatCommitMessage(generated.subject, generated.body),
      };
    },
  );

  const generateCommitMessage: GitManagerShape["generateCommitMessage"] = Effect.fn(
    "generateCommitMessage",
  )(function* (input) {
    const [status, projectId] = yield* Effect.all([
      readBranchOnlyStatus(input.cwd),
      resolveProjectId(input.cwd, input.projectId),
    ]);
    const textGenerationSelections = yield* readTextGenerationSelections(projectId).pipe(
      Effect.mapError((cause) =>
        gitManagerError("generateCommitMessage", "Failed to get server settings.", cause),
      ),
    );
    const suggestion = yield* resolveCommitAndBranchSuggestion({
      cwd: input.cwd,
      branch: status.branch,
      ...(input.filePaths ? { filePaths: input.filePaths } : {}),
      preview: true,
      textGenerationSelections,
    });
    if (!suggestion) {
      return yield* gitManagerError(
        "generateCommitMessage",
        "Cannot generate a commit message because there are no changes.",
      );
    }

    return {
      subject: suggestion.subject,
      body: suggestion.body,
      message: suggestion.commitMessage,
    };
  });

  const isGitCommandError = Schema.is(GitCommandError);
  const FULL_COMMIT_SHA_REGEX = /^(?:[0-9a-fA-F]{40}|[0-9a-fA-F]{64})$/u;

  const runCommitStep = Effect.fn("runCommitStep")(function* (
    textGenerationSelections: TextGenerationSelections,
    cwd: string,
    action: "commit" | "commit_push" | "commit_push_pr",
    branch: string | null,
    commitMessage?: string,
    preResolvedSuggestion?: CommitAndBranchSuggestion,
    filePaths?: readonly string[],
    progressReporter?: GitActionProgressReporter,
    actionId?: string,
    noVerify?: boolean,
    expectedCheckout?: {
      readonly branch?: string | null;
      readonly headSha?: string | null;
      readonly treeSha?: string;
    },
    commitIdentity?: GitCommitIdentity,
  ) {
    const emit = (event: GitActionProgressPayload) =>
      progressReporter && actionId
        ? progressReporter.publish({
            actionId,
            cwd,
            action,
            ...event,
          } as GitActionProgressEvent)
        : Effect.void;

    let suggestion: CommitAndBranchSuggestion | null | undefined = preResolvedSuggestion;
    if (!suggestion) {
      const needsGeneration = !commitMessage?.trim();
      if (needsGeneration) {
        yield* emit({
          kind: "phase_started",
          phase: "commit",
          label: "Generating commit message...",
        });
      }
      suggestion = yield* resolveCommitAndBranchSuggestion({
        cwd,
        branch,
        ...(commitMessage ? { commitMessage } : {}),
        ...(filePaths ? { filePaths } : {}),
        preview: true,
        forCommit: { identity: commitIdentity },
        textGenerationSelections,
      });
    }
    if (!suggestion) {
      return { status: "skipped_no_changes" as const };
    }

    const vcs = yield* resolveVcsCore(cwd);
    const hasSelectedFilePaths = filePaths !== undefined && filePaths.length > 0;
    const resolvedSuggestion = suggestion;
    const runWithPreparedIndex = Effect.gen(function* () {
      const preparedContext = hasSelectedFilePaths
        ? yield* vcs.core.previewCommitContext(cwd, filePaths)
        : yield* vcs.core.prepareCommitContext(cwd);
      if (!preparedContext) {
        return { status: "skipped_no_changes" as const };
      }

      yield* emit({
        kind: "phase_started",
        phase: "commit",
        label: "Committing...",
      });

      const hasReporter = Boolean(progressReporter && actionId);
      let currentHookName: string | null = null;
      let failedBypassableHookName: "pre-commit" | "commit-msg" | null = null;
      let preparedTreeSha: string | null = null;
      // Always attach a hook finish monitor when hooks can run so Trace2
      // identifies silent failing `pre-commit` / `commit-msg` hooks even
      // without a progress subscriber.
      const commitProgress =
        hasReporter || noVerify !== true
          ? {
              ...(hasReporter
                ? {
                    onOutputLine: ({
                      stream,
                      text,
                    }: {
                      stream: "stdout" | "stderr";
                      text: string;
                    }) => {
                      const sanitized = sanitizeProgressText(text);
                      if (!sanitized) {
                        return Effect.void;
                      }
                      return emit({
                        kind: "hook_output",
                        hookName: currentHookName,
                        stream,
                        text: sanitized,
                      });
                    },
                  }
                : {}),
              onHookStarted: (hookName: string) => {
                currentHookName = hookName;
                return emit({
                  kind: "hook_started",
                  hookName,
                });
              },
              onHookFinished: ({
                hookName,
                exitCode,
                durationMs,
              }: {
                hookName: string;
                exitCode: number | null;
                durationMs: number | null;
              }) => {
                if (currentHookName === hookName) {
                  currentHookName = null;
                }
                if (
                  exitCode !== null &&
                  exitCode !== 0 &&
                  (hookName === "pre-commit" || hookName === "commit-msg")
                ) {
                  failedBypassableHookName = hookName;
                }
                return emit({
                  kind: "hook_finished",
                  hookName,
                  exitCode,
                  durationMs,
                });
              },
            }
          : null;
      const { commitSha } = yield* vcs.core
        .commit(cwd, resolvedSuggestion.subject, resolvedSuggestion.body, {
          timeoutMs: COMMIT_TIMEOUT_MS,
          ...(hasSelectedFilePaths ? { filePaths } : {}),
          ...(commitProgress ? { progress: commitProgress } : {}),
          ...(noVerify === true ? { noVerify: true } : {}),
          ...(expectedCheckout !== undefined ? { expectedCheckout } : {}),
          onPreparedTree: (treeSha) => {
            preparedTreeSha = treeSha;
          },
        })
        .pipe(
          Effect.catchIf(isGitCommandError, (error) =>
            Effect.gen(function* () {
              if (noVerify === true) {
                return yield* error;
              }
              const hookName =
                failedBypassableHookName ?? classifyGitCommitHookFailure(error.detail);
              if (hookName === null) {
                return yield* error;
              }
              const headSha = yield* readCurrentHeadSha(cwd);
              return yield* new GitCommandError({
                operation: error.operation,
                command: error.command,
                cwd: error.cwd,
                detail: error.detail,
                ...(error.remoteAuth !== undefined ? { remoteAuth: error.remoteAuth } : {}),
                commitHookFailed: {
                  hookName,
                  branch,
                  headSha: headSha !== null && FULL_COMMIT_SHA_REGEX.test(headSha) ? headSha : null,
                  ...(preparedTreeSha !== null ? { expectedTreeSha: preparedTreeSha } : {}),
                  commitMessage: resolvedSuggestion.commitMessage,
                },
                ...(error.cause !== undefined ? { cause: error.cause } : {}),
              });
            }),
          ),
        );
      if (currentHookName !== null) {
        yield* emit({
          kind: "hook_finished",
          hookName: currentHookName,
          exitCode: 0,
          durationMs: null,
        });
        currentHookName = null;
      }
      return {
        status: "created" as const,
        commitSha,
        subject: resolvedSuggestion.subject,
      };
    });

    if (hasSelectedFilePaths || vcs.kind === "jj") {
      return yield* runWithPreparedIndex;
    }

    const snapshot = yield* captureGitIndexSnapshot(cwd);
    return yield* runWithPreparedIndex.pipe(
      Effect.tap((result) =>
        result.status === "skipped_no_changes"
          ? restoreGitIndexSnapshotBestEffort(snapshot)
          : Effect.void,
      ),
      Effect.tapError(() => restoreGitIndexSnapshotBestEffort(snapshot)),
      Effect.ensuring(cleanupGitIndexSnapshot(snapshot)),
    );
  });

  const readCurrentHeadSha = (cwd: string) =>
    resolveVcsCore(cwd).pipe(
      Effect.flatMap((vcs) =>
        vcs.kind === "jj"
          ? vcs.core.statusDetailsLocal(cwd).pipe(Effect.map((d) => d.headSha))
          : gitCore
              .execute({
                operation: "GitManager.readCurrentHeadSha",
                cwd,
                args: ["rev-parse", "--verify", "--quiet", "HEAD"],
                allowNonZeroExit: true,
                timeoutMs: 5_000,
              })
              .pipe(
                Effect.map((result) =>
                  result.exitCode === 0 ? result.stdout.trim() || null : null,
                ),
              ),
      ),
      Effect.catch(() => Effect.succeed(null)),
    );

  const readLatestCommitSubject = (cwd: string) =>
    resolveVcsCore(cwd).pipe(
      Effect.flatMap((vcs) =>
        vcs.kind === "jj"
          ? vcs.core
              .execute({
                operation: "GitManager.readLatestCommitSubject",
                cwd,
                args: [
                  "log",
                  "--no-graph",
                  "--ignore-working-copy",
                  "-r",
                  "coalesce(@-, @)",
                  "-n",
                  "1",
                  "-T",
                  "description.first_line()",
                ],
                allowNonZeroExit: true,
                timeoutMs: 5_000,
              })
              .pipe(Effect.map((result) => (result.exitCode === 0 ? result.stdout.trim() : "")))
          : gitCore
              .execute({
                operation: "GitManager.readLatestCommitSubject",
                cwd,
                args: ["log", "-1", "--format=%s"],
                allowNonZeroExit: true,
                timeoutMs: 5_000,
              })
              .pipe(Effect.map((result) => (result.exitCode === 0 ? result.stdout.trim() : ""))),
      ),
      Effect.catch(() => Effect.succeed("")),
    );

  const validateExpectedCheckout = Effect.fn("validateExpectedCheckout")(function* (input: {
    readonly operation: string;
    readonly cwd: string;
    readonly actualBranch: string | null;
    readonly expectedBranch?: string | null | undefined;
    readonly expectedHeadSha?: string | null | undefined;
  }) {
    if (input.expectedBranch !== undefined && input.actualBranch !== input.expectedBranch) {
      return yield* gitManagerError(
        input.operation,
        `Checkout switched from '${input.expectedBranch ?? "detached HEAD"}' to '${input.actualBranch ?? "detached HEAD"}' while preparing this action. Review the updated branch before continuing.`,
      );
    }
    if (input.expectedHeadSha !== undefined) {
      const currentHeadSha = yield* readCurrentHeadSha(input.cwd);
      if (currentHeadSha !== input.expectedHeadSha) {
        return yield* gitManagerError(
          input.operation,
          "HEAD changed while preparing this action. Review the updated commits before continuing.",
        );
      }
    }
  });

  const resolveRepositoryDisplayName = (remoteUrl: string | null): string | null => {
    const webUrl = parseRepositoryWebUrlFromRemoteUrl(remoteUrl);
    if (!webUrl) {
      return null;
    }
    try {
      const segments = new URL(webUrl).pathname
        .split("/")
        .filter((segment) => segment.length > 0 && segment.toLowerCase() !== "_git");
      return segments.length > 0 ? segments.join("/") : null;
    } catch {
      return null;
    }
  };

  const humanizeBranchTitle = (branch: string): string => {
    const stripped = branch
      .trim()
      .replace(/^(?:feature|feat|fix|bugfix|hotfix|chore|refactor|docs)\//iu, "")
      .replace(/[-_/]+/gu, " ")
      .replace(/\s+/gu, " ")
      .trim();
    if (stripped.length === 0) {
      return branch.trim() || "Pull request";
    }
    return `${stripped[0]?.toUpperCase() ?? ""}${stripped.slice(1)}`;
  };

  /** Says a missing or signed-out host tool in plain words and leaves other errors alone. */
  const explainToolFailure = (operation: string) => (error: GitManagerServiceError) => {
    const reason =
      error._tag === "SourceControlProviderError"
        ? describeSourceControlToolFailure(error.provider, error.detail)
        : null;
    return reason === null ? error : gitManagerError(operation, reason, error);
  };

  /**
   * Fails when the host's tool is missing or signed out, so nothing is branched,
   * committed or pushed for a pull request that can't be opened. Any other
   * trouble is left for the step it belongs to.
   */
  const requireChangeRequestTool = Effect.fn("requireChangeRequestTool")(function* (
    operation: string,
    cwd: string,
  ) {
    yield* Effect.gen(function* () {
      const vcs = yield* resolveVcsCore(cwd);
      const details = yield* vcs.core.statusDetails(cwd);
      const targetContext = details.branch
        ? (yield* resolveBranchHeadContext(cwd, {
            branch: details.branch,
            upstreamRef: details.upstreamRef,
            ...(details.pushRef !== undefined ? { pushRef: details.pushRef } : {}),
            ...(details.pushRemoteName !== undefined
              ? { pushRemoteName: details.pushRemoteName }
              : {}),
          })).targetContext
        : null;
      const provider = yield* sourceControlProviderForContext(cwd, targetContext);
      yield* provider.getDefaultBranch({
        cwd,
        ...(targetContext ? { context: targetContext } : {}),
      });
    }).pipe(
      Effect.mapError(explainToolFailure(operation)),
      Effect.catch((error) =>
        error._tag === "GitManagerError" && error.operation === operation
          ? Effect.fail(error)
          : Effect.void,
      ),
    );
  });

  const runPrStep = Effect.fn("runPrStep")(function* (
    textGenerationSelections: TextGenerationSelections,
    cwd: string,
    fallbackBranch: string | null,
    emit: GitActionProgressEmitter,
    overrides?: {
      readonly title?: string | undefined;
      readonly body?: string | undefined;
      readonly draft?: boolean | undefined;
      readonly baseBranch?: string | undefined;
      readonly expectedBranch?: string | undefined;
    },
  ) {
    const vcs = yield* resolveVcsCore(cwd);
    const details = yield* vcs.core.statusDetails(cwd);
    if (overrides?.expectedBranch && details.branch !== overrides.expectedBranch) {
      return yield* gitManagerError(
        "runPrStep",
        `Checkout changed from ${overrides.expectedBranch} to ${details.branch ?? "detached HEAD"} before opening the PR.`,
      );
    }
    const branch = details.branch ?? fallbackBranch;
    if (!branch) {
      return yield* gitManagerError(
        "runPrStep",
        "Cannot create a pull request from detached HEAD.",
      );
    }
    const hasPushedTarget =
      details.pushRef !== undefined ? details.pushRef !== null : details.hasUpstream;
    if (!hasPushedTarget) {
      return yield* gitManagerError(
        "runPrStep",
        "Current branch has not been pushed. Push before creating a PR.",
      );
    }

    const headContext = yield* resolveBranchHeadContext(cwd, {
      branch,
      upstreamRef: details.upstreamRef,
      ...(details.pushRef !== undefined ? { pushRef: details.pushRef } : {}),
      ...(details.pushRemoteName !== undefined ? { pushRemoteName: details.pushRemoteName } : {}),
    });
    const provider = yield* sourceControlProviderForContext(cwd, headContext.targetContext);
    const terms = getChangeRequestTerminologyForKind(provider.kind);

    const existing = yield* findOpenPr(cwd, headContext).pipe(
      Effect.mapError(explainToolFailure("runPrStep")),
    );
    if (existing) {
      return {
        status: "opened_existing" as const,
        url: existing.url,
        number: existing.number,
        baseBranch: existing.baseRefName,
        headBranch: existing.headRefName,
        title: existing.title,
      };
    }

    const baseBranch =
      overrides?.baseBranch ??
      (yield* resolveBaseBranch(cwd, branch, details.upstreamRef, headContext));
    let prTitle: string;
    let prBody: string;
    if (overrides?.title !== undefined) {
      prTitle = overrides.title;
      prBody = overrides.body ?? "";
    } else {
      const readableBaseRef = yield* resolveReadableBaseRef(
        cwd,
        baseBranch,
        details.upstreamRef,
        headContext,
        { preferRemote: branch === baseBranch },
      );
      yield* emit({
        kind: "phase_started",
        phase: "pr",
        label: `Generating ${terms.shortLabel} content...`,
      });
      const rangeContext = yield* vcs.core.readRangeContext(cwd, readableBaseRef);
      const policy = yield* resolveStylePolicy(cwd, textGenerationSelections.writingStyle).pipe(
        Effect.flatMap((stylePolicy) =>
          withChangeRequestSamples(cwd, provider, stylePolicy, headContext.targetContext),
        ),
      );
      const prTemplate = textGenerationSelections.writingStyle.followPrTemplates
        ? yield* detectPrTemplateForProvider({
            cwd,
            vcsKind: vcs.kind,
            providerKind: provider.kind,
            readableBaseRef,
            sourceTreeish:
              provider.kind === "bitbucket" ? yield* readCurrentHeadSha(cwd) : undefined,
          })
        : null;

      const generated = yield* textGeneration.generatePrContent({
        cwd,
        policy,
        ...(prTemplate !== null ? { prTemplate } : {}),
        baseBranch,
        headBranch: headContext.headBranch,
        commitSummary: limitContext(rangeContext.commitSummary, 20_000),
        diffSummary: limitContext(rangeContext.diffSummary, 20_000),
        diffPatch: limitContext(rangeContext.diffPatch, 60_000),
        modelSelection: textGenerationSelections.modelSelection,
        backupModelSelection: textGenerationSelections.backupModelSelection,
      });
      prTitle = generated.title;
      prBody = generated.body;
    }

    const createSource =
      provider.kind === "bitbucket" || provider.kind === "gitea"
        ? bitbucketSourceSelector(
            headContext.headRepositoryNameWithOwner,
            headContext.preferredHeadSelector,
          )
        : provider.kind === "gitlab" &&
            headContext.isCrossRepository &&
            headContext.headRepositoryNameWithOwner
          ? {
              refName: headContext.headBranch,
              repository: headContext.headRepositoryNameWithOwner,
              ...(headContext.headRepositoryOwnerLogin
                ? { owner: headContext.headRepositoryOwnerLogin }
                : {}),
            }
          : undefined;
    const bodyFile = path.join(tempDir, `threadlines-pr-body-${process.pid}-${randomUUID()}.md`);
    yield* Effect.gen(function* () {
      yield* fileSystem.writeFileString(bodyFile, prBody, { mode: 0o600 }).pipe(
        // Cut off partway, the write could still create the file after the removal below.
        Effect.uninterruptible,
        Effect.mapError((cause) =>
          gitManagerError("runPrStep", "Failed to write pull request body temp file.", cause),
        ),
      );
      yield* emit({
        kind: "phase_started",
        phase: "pr",
        label: `Creating ${terms.singular}...`,
      });
      yield* provider.createChangeRequest({
        cwd,
        baseRefName: baseBranch,
        headSelector: headContext.preferredHeadSelector,
        ...(createSource ? { source: createSource } : {}),
        title: prTitle,
        bodyFile,
        ...(overrides?.draft !== undefined ? { draft: overrides.draft } : {}),
        ...(headContext.targetContext ? { context: headContext.targetContext } : {}),
      });
    }).pipe(
      Effect.ensuring(
        removeWithWindowsRetry(fileSystem, bodyFile, { force: true }).pipe(Effect.ignore),
      ),
    );

    const created = yield* findOpenPr(cwd, headContext);
    if (!created) {
      return {
        status: "created" as const,
        baseBranch,
        headBranch: headContext.headBranch,
        title: prTitle,
      };
    }

    return {
      status: "created" as const,
      url: created.url,
      number: created.number,
      baseBranch: created.baseRefName,
      headBranch: created.headRefName,
      title: created.title,
    };
  });

  const preparePullRequestDraft: GitManagerShape["preparePullRequestDraft"] = Effect.fn(
    "preparePullRequestDraft",
  )(function* (input) {
    const vcs = yield* resolveVcsCore(input.cwd);
    const projectId = yield* resolveProjectId(input.cwd, input.projectId);
    const [details, config, currentHeadSha, textGenerationSelections] = yield* Effect.all([
      vcs.core.statusDetails(input.cwd),
      readConfigSnapshot(input.cwd),
      readCurrentHeadSha(input.cwd),
      readTextGenerationSelections(projectId).pipe(
        Effect.mapError((cause) =>
          gitManagerError("preparePullRequestDraft", "Failed to get server settings.", cause),
        ),
      ),
    ]);

    const branch = details.branch;
    if (!branch) {
      return yield* gitManagerError(
        "preparePullRequestDraft",
        "Cannot create a pull request from detached HEAD.",
      );
    }

    const headContext = yield* resolveBranchHeadContext(
      input.cwd,
      {
        branch,
        upstreamRef: details.upstreamRef,
        ...(details.pushRef !== undefined ? { pushRef: details.pushRef } : {}),
        ...(details.pushRemoteName !== undefined ? { pushRemoteName: details.pushRemoteName } : {}),
      },
      config,
    );
    const hosting = resolveHostingContext(config, branch);
    const targetRemoteUrl =
      headContext.targetContext?.remoteUrl ??
      config.get(`remote.${headContext.pullRemoteName ?? "origin"}.url`) ??
      config.get("remote.origin.url");
    const detectedProviderInfo =
      headContext.targetContext?.provider ??
      (targetRemoteUrl ? detectSourceControlProviderFromGitRemoteUrl(targetRemoteUrl) : null) ??
      hosting.provider;
    const providerInfo =
      detectedProviderInfo && detectedProviderInfo.kind !== "unknown"
        ? detectedProviderInfo
        : ((yield* sourceControlProviders.resolveHandle({ cwd: input.cwd }).pipe(
            Effect.map((handle) => handle.context?.provider ?? null),
            Effect.catch(() => Effect.succeed(null)),
          )) ?? detectedProviderInfo);
    const providerKind = providerInfo?.kind ?? "unknown";
    const repository = resolveRepositoryDisplayName(targetRemoteUrl);

    const baseBranch = yield* resolveBaseBranch(
      input.cwd,
      branch,
      details.upstreamRef,
      headContext,
    );
    const settings = yield* serverSettingsService.getSettings.pipe(
      Effect.mapError((cause) =>
        gitManagerError("preparePullRequestDraft", "Failed to get server settings.", cause),
      ),
    );
    const effectiveSourceControl = resolveEffectiveSourceControlSettings(settings, projectId);
    const featureBranchMode =
      input.featureBranch === true ||
      (effectiveSourceControl.defaultBranchPushPolicy === "feature_branch" &&
        (yield* vcs.core
          .isPushTargetingDefaultBranch(input.cwd)
          .pipe(Effect.catch(() => Effect.succeed(details.isDefaultBranch)))));
    const readableBaseRef = yield* resolveReadableBaseRef(
      input.cwd,
      baseBranch,
      details.upstreamRef,
      headContext,
      { preferRemote: featureBranchMode || branch === baseBranch },
    );

    const [templates, latestSubject, existingPr] = yield* Effect.all([
      listPrTemplatesForProvider({
        cwd: input.cwd,
        vcsKind: vcs.kind,
        providerKind,
        readableBaseRef,
        sourceTreeish: currentHeadSha,
      }),
      readLatestCommitSubject(input.cwd),
      featureBranchMode
        ? requireChangeRequestTool("preparePullRequestDraft", input.cwd).pipe(Effect.as(null))
        : findOpenPr(input.cwd, headContext).pipe(
            Effect.map((pr) =>
              pr
                ? {
                    number: pr.number,
                    title: pr.title,
                    url: pr.url,
                    baseBranch: pr.baseRefName,
                    headBranch: pr.headRefName,
                    state: pr.state,
                  }
                : null,
            ),
            Effect.mapError(explainToolFailure("preparePullRequestDraft")),
            Effect.catch((error) =>
              error._tag === "GitManagerError" ? Effect.fail(error) : Effect.succeed(null),
            ),
          ),
    ]);

    let displayHeadBranch = headContext.headBranch;
    let displayHeadSelector = headContext.preferredHeadSelector;
    if (featureBranchMode) {
      const [existingBranchNames, branchPrefix] = yield* Effect.all([
        vcs.core.listLocalBranchNames(input.cwd),
        readBranchPrefix(projectId),
      ]);
      const prospectiveBranch = resolveAutoFeatureBranchName(
        existingBranchNames,
        sanitizeFeatureBranchName(latestSubject || "feature"),
        branchPrefix,
      );
      displayHeadBranch = prospectiveBranch;
      displayHeadSelector =
        headContext.headRepositoryOwnerLogin && headContext.isCrossRepository
          ? `${headContext.headRepositoryOwnerLogin}:${prospectiveBranch}`
          : prospectiveBranch;
    }

    const hasPushedTarget =
      details.pushRef !== undefined ? details.pushRef !== null : details.hasUpstream;
    const pushAheadCount = details.pushAheadCount ?? details.aheadCount;
    const needsPush = featureBranchMode || !hasPushedTarget || pushAheadCount > 0;
    const followPrTemplates = textGenerationSelections.writingStyle.followPrTemplates;
    const defaultTemplatePath = followPrTemplates
      ? (selectDefaultPrTemplate(templates, providerKind)?.path ?? null)
      : null;
    const defaultTitle = latestSubject || humanizeBranchTitle(displayHeadBranch);

    return {
      provider: providerInfo,
      repository,
      baseBranch,
      headBranch: displayHeadBranch,
      headSelector: displayHeadSelector,
      expectedBranch: branch,
      expectedHeadSha: currentHeadSha,
      needsPush,
      existingPr,
      defaultTitle,
      templates,
      defaultTemplatePath,
      followPrTemplates,
    } satisfies GitPreparePullRequestDraftResult;
  });

  const generatePullRequestDraft: GitManagerShape["generatePullRequestDraft"] = Effect.fn(
    "generatePullRequestDraft",
  )(function* (input) {
    const vcs = yield* resolveVcsCore(input.cwd);
    const projectId = yield* resolveProjectId(input.cwd, input.projectId);
    const [details, textGenerationSelections] = yield* Effect.all([
      vcs.core.statusDetails(input.cwd),
      readTextGenerationSelections(projectId).pipe(
        Effect.mapError((cause) =>
          gitManagerError("generatePullRequestDraft", "Failed to get server settings.", cause),
        ),
      ),
    ]);
    const branch = details.branch;
    if (!branch) {
      return yield* gitManagerError(
        "generatePullRequestDraft",
        "Cannot generate pull request content from detached HEAD.",
      );
    }

    yield* validateExpectedCheckout({
      operation: "generatePullRequestDraft",
      cwd: input.cwd,
      actualBranch: branch,
      expectedBranch: input.expectedBranch,
      expectedHeadSha: input.expectedHeadSha,
    });

    const headContext = yield* resolveBranchHeadContext(input.cwd, {
      branch,
      upstreamRef: details.upstreamRef,
      ...(details.pushRef !== undefined ? { pushRef: details.pushRef } : {}),
      ...(details.pushRemoteName !== undefined ? { pushRemoteName: details.pushRemoteName } : {}),
    });
    const provider = yield* sourceControlProviderForContext(
      input.cwd,
      headContext.targetContext,
    ).pipe(Effect.catch(() => Effect.succeed(null)));
    const providerKind = provider?.kind ?? headContext.targetContext?.provider.kind ?? "unknown";
    const baseBranch = yield* resolveBaseBranch(
      input.cwd,
      branch,
      details.upstreamRef,
      headContext,
    );
    const settings = yield* serverSettingsService.getSettings.pipe(
      Effect.mapError((cause) =>
        gitManagerError("generatePullRequestDraft", "Failed to get server settings.", cause),
      ),
    );
    const effectiveSourceControl = resolveEffectiveSourceControlSettings(settings, projectId);
    const featureBranchMode =
      input.featureBranch === true ||
      (effectiveSourceControl.defaultBranchPushPolicy === "feature_branch" &&
        (yield* vcs.core
          .isPushTargetingDefaultBranch(input.cwd)
          .pipe(Effect.catch(() => Effect.succeed(details.isDefaultBranch)))));
    const readableBaseRef = yield* resolveReadableBaseRef(
      input.cwd,
      baseBranch,
      details.upstreamRef,
      headContext,
      { preferRemote: featureBranchMode || branch === baseBranch },
    );

    const rangeContext = yield* vcs.core.readRangeContext(input.cwd, readableBaseRef);
    const basePolicy = yield* resolveStylePolicy(input.cwd, textGenerationSelections.writingStyle);
    const policy = provider
      ? yield* withChangeRequestSamples(input.cwd, provider, basePolicy, headContext.targetContext)
      : basePolicy;

    let prTemplate: string | null = null;
    if (input.templatePath === null) {
      prTemplate = null;
    } else if (typeof input.templatePath === "string") {
      const templates = yield* listPrTemplatesForProvider({
        cwd: input.cwd,
        vcsKind: vcs.kind,
        providerKind,
        readableBaseRef,
        sourceTreeish:
          providerKind === "bitbucket" ? yield* readCurrentHeadSha(input.cwd) : undefined,
      });
      prTemplate =
        templates.find((template) => template.path === input.templatePath)?.content ?? null;
    } else if (textGenerationSelections.writingStyle.followPrTemplates) {
      prTemplate = yield* detectPrTemplateForProvider({
        cwd: input.cwd,
        vcsKind: vcs.kind,
        providerKind,
        readableBaseRef,
        sourceTreeish:
          providerKind === "bitbucket" ? yield* readCurrentHeadSha(input.cwd) : undefined,
      });
    }

    const generated = yield* textGeneration.generatePrContent({
      cwd: input.cwd,
      policy,
      ...(prTemplate !== null ? { prTemplate } : {}),
      baseBranch,
      headBranch: headContext.headBranch,
      commitSummary: limitContext(rangeContext.commitSummary, 20_000),
      diffSummary: limitContext(rangeContext.diffSummary, 20_000),
      diffPatch: limitContext(rangeContext.diffPatch, 60_000),
      modelSelection: textGenerationSelections.modelSelection,
      backupModelSelection: textGenerationSelections.backupModelSelection,
    });

    return {
      title: generated.title,
      body: generated.body,
    } satisfies GitGeneratePullRequestDraftResult;
  });

  const localStatus: GitManagerShape["localStatus"] = Effect.fn("localStatus")(function* (input) {
    const cacheKey = yield* normalizeStatusCacheKey(input.cwd);
    return yield* Cache.get(localStatusResultCache, cacheKey);
  });
  const remoteStatus: GitManagerShape["remoteStatus"] = Effect.fn("remoteStatus")(
    function* (input, options) {
      const cacheKey = yield* normalizeStatusCacheKey(input.cwd);
      if (options?.forceRefresh === true) {
        yield* Cache.invalidate(remoteStatusResultCache, cacheKey);
        return yield* readRemoteStatus(cacheKey, options);
      }
      // Results with caller-specific read options (reused PR, skipped fetch,
      // skipped PR lookup, or custom fetch age) bypass the ordinary result
      // cache so automation and interactive reads never pick up a partial read.
      if (
        options?.allowRecentPullRequest === true ||
        options?.skipUpstreamFetch === true ||
        options?.skipPullRequestLookup === true ||
        options?.upstreamMaxAgeMs !== undefined
      ) {
        return yield* readRemoteStatus(cacheKey, options);
      }
      return yield* Cache.get(remoteStatusResultCache, cacheKey);
    },
  );
  const status: GitManagerShape["status"] = Effect.fn("status")(function* (input) {
    const [local, remote] = yield* Effect.all([localStatus(input), remoteStatus(input)], {
      concurrency: "unbounded",
    });
    return mergeGitStatusParts(local, remote);
  });
  const invalidateLocalStatus: GitManagerShape["invalidateLocalStatus"] = Effect.fn(
    "invalidateLocalStatus",
  )(function* (cwd) {
    yield* invalidateLocalStatusResultCache(cwd);
  });
  const invalidateRemoteStatus: GitManagerShape["invalidateRemoteStatus"] = Effect.fn(
    "invalidateRemoteStatus",
  )(function* (cwd) {
    yield* invalidateRemoteStatusResultCache(cwd);
  });
  const invalidateStatus: GitManagerShape["invalidateStatus"] = Effect.fn("invalidateStatus")(
    function* (cwd) {
      yield* invalidateLocalStatusResultCache(cwd);
      yield* invalidateRemoteStatusResultCache(cwd);
      pullRequestObservations.discardOpenLists();
      // A git action can open or change a pull request without moving
      // anything the reuse key covers. The answer stays as a failure fallback.
      const cacheKey = yield* normalizeStatusCacheKey(cwd);
      yield* Ref.update(lastKnownPrByCwdRef, (lastKnownByCwd) => {
        const lastKnown = lastKnownByCwd.get(cacheKey);
        if (lastKnown === undefined) return lastKnownByCwd;
        return new Map(lastKnownByCwd).set(cacheKey, {
          ...lastKnown,
          lookedUpAtMs: Number.NEGATIVE_INFINITY,
        });
      });
    },
  );

  const resolvePullRequest: GitManagerShape["resolvePullRequest"] = Effect.fn("resolvePullRequest")(
    function* (input) {
      const pullRequest = yield* (yield* sourceControlProvider(input.cwd))
        .getChangeRequest({
          cwd: input.cwd,
          reference: normalizePullRequestReference(input.reference),
        })
        .pipe(Effect.map((resolved) => toResolvedPullRequest(resolved)));

      return { pullRequest };
    },
  );

  const preparePullRequestThread: GitManagerShape["preparePullRequestThread"] = Effect.fn(
    "preparePullRequestThread",
  )(function* (input) {
    const maybeRunSetupScript = (worktreePath: string) => {
      if (!input.threadId) {
        return Effect.void;
      }
      return projectSetupScriptRunner
        .runForThread({
          threadId: input.threadId,
          projectCwd: input.cwd,
          worktreePath,
        })
        .pipe(
          Effect.catch((error) =>
            Effect.logWarning(
              `GitManager.preparePullRequestThread: failed to launch worktree setup script for thread ${input.threadId} in ${worktreePath}: ${error.message}`,
            ).pipe(Effect.asVoid),
          ),
        );
    };
    return yield* Effect.gen(function* () {
      const normalizedReference = normalizePullRequestReference(input.reference);
      const rootWorktreePath = yield* canonicalizeExistingPath(input.cwd);
      const pullRequestSummary = yield* (yield* sourceControlProvider(input.cwd)).getChangeRequest({
        cwd: input.cwd,
        reference: normalizedReference,
      });
      const pullRequest = toResolvedPullRequest(pullRequestSummary);

      const vcs = yield* resolveVcsCore(input.cwd);
      const pullRequestWithRemoteInfo = {
        ...pullRequest,
        ...toPullRequestHeadRemoteInfo(pullRequestSummary),
      } as const;
      if (input.mode === "local") {
        if (vcs.kind === "jj") {
          // Materialize and switch through the Jujutsu driver rather than
          // running `gh pr checkout` / `glab mr checkout` (which assume `.git`
          // and can target an enclosing Git checkout).
          yield* materializePullRequestHeadBranch(
            input.cwd,
            pullRequestWithRemoteInfo,
            pullRequest.headBranch,
          );
          yield* Effect.scoped(
            vcs.core.switchRef({ cwd: input.cwd, refName: pullRequest.headBranch }),
          );
        } else {
          yield* (yield* sourceControlProvider(input.cwd)).checkoutChangeRequest({
            cwd: input.cwd,
            reference: normalizedReference,
            force: true,
          });
        }
        const details = yield* vcs.core.statusDetails(input.cwd);
        yield* configurePullRequestHeadUpstream(
          input.cwd,
          pullRequestWithRemoteInfo,
          details.branch ?? pullRequest.headBranch,
        );
        return {
          pullRequest,
          branch: details.branch ?? pullRequest.headBranch,
          worktreePath: null,
        };
      }

      const ensureExistingWorktreeUpstream = Effect.fn("ensureExistingWorktreeUpstream")(function* (
        worktreePath: string,
      ) {
        const wtVcs = yield* resolveVcsCore(worktreePath);
        const details = yield* wtVcs.core.statusDetails(worktreePath);
        yield* configurePullRequestHeadUpstream(
          worktreePath,
          pullRequestWithRemoteInfo,
          details.branch ?? pullRequest.headBranch,
        );
      });

      const localPullRequestBranch =
        resolvePullRequestWorktreeLocalBranchName(pullRequestWithRemoteInfo);

      const findLocalHeadBranch = Effect.fn("findLocalHeadBranch")(function* (cwd: string) {
        const result = yield* vcs.core.listRefs({ cwd, refresh: true });
        const localBranch = result.refs.find(
          (branch) => !branch.isRemote && branch.name === localPullRequestBranch,
        );
        if (localBranch) {
          return localBranch;
        }
        if (localPullRequestBranch === pullRequest.headBranch) {
          return null;
        }

        for (const branch of result.refs) {
          if (branch.isRemote || branch.name !== pullRequest.headBranch || !branch.worktreePath) {
            continue;
          }
          if (branch.current) {
            continue;
          }

          const worktreePath = yield* canonicalizeExistingPath(branch.worktreePath);
          if (worktreePath !== rootWorktreePath) {
            return branch;
          }
        }

        return null;
      });

      const existingBranchBeforeFetch = yield* findLocalHeadBranch(input.cwd);
      const existingBranchBeforeFetchPath = existingBranchBeforeFetch?.worktreePath
        ? yield* canonicalizeExistingPath(existingBranchBeforeFetch.worktreePath)
        : null;
      const existingBranchBeforeFetchIsRoot =
        existingBranchBeforeFetch?.current === true ||
        existingBranchBeforeFetchPath === rootWorktreePath;
      if (existingBranchBeforeFetch?.worktreePath && !existingBranchBeforeFetchIsRoot) {
        yield* ensureExistingWorktreeUpstream(existingBranchBeforeFetch.worktreePath);
        return {
          pullRequest,
          branch: localPullRequestBranch,
          worktreePath: existingBranchBeforeFetch.worktreePath,
        };
      }
      if (existingBranchBeforeFetchIsRoot) {
        return yield* gitManagerError(
          "preparePullRequestThread",
          "This PR branch is already checked out in the main repo. Use Local, or switch the main repo off that branch before creating a worktree thread.",
        );
      }

      yield* materializePullRequestHeadBranch(
        input.cwd,
        pullRequestWithRemoteInfo,
        localPullRequestBranch,
      );

      const existingBranchAfterFetch = yield* findLocalHeadBranch(input.cwd);
      const existingBranchAfterFetchPath = existingBranchAfterFetch?.worktreePath
        ? yield* canonicalizeExistingPath(existingBranchAfterFetch.worktreePath)
        : null;
      const existingBranchAfterFetchIsRoot =
        existingBranchAfterFetch?.current === true ||
        existingBranchAfterFetchPath === rootWorktreePath;
      if (existingBranchAfterFetch?.worktreePath && !existingBranchAfterFetchIsRoot) {
        yield* ensureExistingWorktreeUpstream(existingBranchAfterFetch.worktreePath);
        return {
          pullRequest,
          branch: localPullRequestBranch,
          worktreePath: existingBranchAfterFetch.worktreePath,
        };
      }
      if (existingBranchAfterFetchIsRoot) {
        return yield* gitManagerError(
          "preparePullRequestThread",
          "This PR branch is already checked out in the main repo. Use Local, or switch the main repo off that branch before creating a worktree thread.",
        );
      }

      const resolvedProjectId = yield* resolveProjectId(input.cwd, input.projectId);
      const worktree = yield* vcs.core.createWorktree({
        cwd: input.cwd,
        ...(resolvedProjectId !== undefined ? { projectId: resolvedProjectId } : {}),
        refName: localPullRequestBranch,
        path: null,
        // Never copy local `.worktreeinclude` secrets (such as `.env`) into a
        // PR checkout where setup scripts may execute untrusted PR code.
        copyWorktreeInclude: false,
      });
      yield* ensureExistingWorktreeUpstream(worktree.worktree.path);
      yield* maybeRunSetupScript(worktree.worktree.path);

      return {
        pullRequest,
        branch: worktree.worktree.refName,
        worktreePath: worktree.worktree.path,
      };
    }).pipe(Effect.ensuring(invalidateStatus(input.cwd)));
  });

  const runFeatureBranchStep = Effect.fn("runFeatureBranchStep")(function* (
    textGenerationSelections: TextGenerationSelections,
    cwd: string,
    branch: string | null,
    options: {
      readonly projectId?: ProjectId | undefined;
      readonly wantsCommit: boolean;
      readonly commitMessage?: string;
      readonly filePaths?: readonly string[];
      readonly commitIdentity?: GitCommitIdentity;
    },
  ) {
    const suggestion = options.wantsCommit
      ? yield* resolveCommitAndBranchSuggestion({
          cwd,
          branch,
          ...(options.commitMessage ? { commitMessage: options.commitMessage } : {}),
          ...(options.filePaths ? { filePaths: options.filePaths } : {}),
          includeBranch: true,
          preview: true,
          forCommit: { identity: options.commitIdentity },
          textGenerationSelections,
        })
      : null;
    if (options.wantsCommit && !suggestion) {
      return yield* gitManagerError(
        "runFeatureBranchStep",
        "Cannot create a feature branch because there are no changes to commit.",
      );
    }

    let preferredBranch: string;
    if (suggestion) {
      preferredBranch = suggestion.branch ?? sanitizeFeatureBranchName(suggestion.subject);
    } else {
      const latestSubject = yield* readLatestCommitSubject(cwd);
      preferredBranch = sanitizeFeatureBranchName(latestSubject || "feature");
    }

    const vcs = yield* resolveVcsCore(cwd);
    const sourcePushRemote =
      vcs.kind === "git" && branch
        ? yield* gitCore.readConfigValue(cwd, `branch.${branch}.pushRemote`)
        : null;
    const sourceMergeBase =
      vcs.kind === "git" && branch
        ? yield* gitCore.readConfigValue(cwd, `branch.${branch}.gh-merge-base`)
        : null;
    const [existingBranchNames, branchPrefix] = yield* Effect.all([
      vcs.core.listLocalBranchNames(cwd),
      readBranchPrefix(options.projectId),
    ]);
    const resolvedBranch = resolveAutoFeatureBranchName(
      existingBranchNames,
      preferredBranch,
      branchPrefix,
    );

    // On Jujutsu this selects the bookmark without running `jj new`, so
    // uncommitted edits in `@` stay ready for the commit step.
    yield* vcs.core.createRef({ cwd, refName: resolvedBranch, switchRef: true });
    if (sourcePushRemote) {
      yield* gitCore
        .execute({
          operation: "GitManager.runFeatureBranchStep.inheritPushRemote",
          cwd,
          args: ["config", `branch.${resolvedBranch}.pushRemote`, sourcePushRemote],
          timeoutMs: 5_000,
        })
        .pipe(Effect.asVoid);
    }
    if (sourceMergeBase) {
      yield* gitCore
        .execute({
          operation: "GitManager.runFeatureBranchStep.inheritMergeBase",
          cwd,
          args: ["config", `branch.${resolvedBranch}.gh-merge-base`, sourceMergeBase],
          timeoutMs: 5_000,
        })
        .pipe(Effect.asVoid);
    }

    return {
      branchStep: { status: "created" as const, name: resolvedBranch },
      resolvedCommitMessage: suggestion?.commitMessage ?? options.commitMessage,
      resolvedCommitSuggestion: suggestion ?? undefined,
    };
  });

  const runStackedAction: GitManagerShape["runStackedAction"] = Effect.fn("runStackedAction")(
    function* (input, options) {
      const progress = createProgressEmitter(input, options);
      const currentPhase = yield* Ref.make<Option.Option<GitActionProgressPhase>>(Option.none());

      const runAction = Effect.fn("runStackedAction.runAction")(function* (): Effect.fn.Return<
        GitRunStackedActionResult,
        GitManagerServiceError
      > {
        const vcs = yield* resolveVcsCore(input.cwd);
        const initialStatusEffect =
          input.action === "create_pr"
            ? vcs.core.statusDetails(input.cwd)
            : readBranchOnlyStatus(input.cwd);
        const [initialStatus, projectId, settings] = yield* Effect.all([
          initialStatusEffect,
          resolveProjectId(input.cwd, input.projectId),
          serverSettingsService.getSettings.pipe(
            Effect.mapError((cause) =>
              gitManagerError("runStackedAction", "Failed to get server settings.", cause),
            ),
          ),
        ]);
        yield* validateExpectedCheckout({
          operation: "runStackedAction",
          cwd: input.cwd,
          actualBranch: initialStatus.branch,
          expectedBranch: input.expectedBranch,
          expectedHeadSha: input.expectedHeadSha,
        });
        const effectiveSourceControl = resolveEffectiveSourceControlSettings(settings, projectId);
        const textGenerationSelections: TextGenerationSelections = {
          modelSelection: resolveSourceControlWriterModelSelection(settings, projectId),
          backupModelSelection: settings.textGenerationBackupModelSelection,
          writingStyle: effectiveSourceControl.writingStyle,
        };
        const wantsCommit = isCommitAction(input.action);
        if (input.forceWithLease !== undefined && (wantsCommit || input.featureBranch === true)) {
          return yield* gitManagerError(
            "runStackedAction",
            "Force-with-lease push is only allowed on push or pull request actions without creating a new commit or branch.",
          );
        }
        const disallowDefaultBranchPush =
          effectiveSourceControl.defaultBranchPushPolicy === "feature_branch";
        let effectiveFeatureBranch = Boolean(input.featureBranch);
        // Enforce a project's `feature_branch` default-branch policy on the
        // server too so an older client unaware of project overrides cannot
        // push directly to the default branch (including a local branch
        // tracking a remote default branch, or a non-origin default branch).
        if (
          !effectiveFeatureBranch &&
          (input.action === "push" ||
            input.action === "commit_push" ||
            input.action === "commit_push_pr" ||
            input.action === "create_pr") &&
          disallowDefaultBranchPush &&
          initialStatus.branch !== null
        ) {
          const onDefaultBranch = yield* vcs.core.isPushTargetingDefaultBranch(input.cwd);
          if (onDefaultBranch) {
            if (input.forceWithLease !== undefined) {
              return yield* gitManagerError(
                "runStackedAction",
                "This project is configured to push to a feature branch instead of the default branch.",
              );
            }
            effectiveFeatureBranch = true;
          }
        }
        const initialStatusHasPushedTarget =
          initialStatus.pushRef !== undefined
            ? initialStatus.pushRef !== null
            : initialStatus.hasUpstream;
        const initialStatusPushAheadCount =
          initialStatus.pushAheadCount ?? initialStatus.aheadCount;
        const wantsPush =
          input.action === "push" ||
          input.action === "commit_push" ||
          input.action === "commit_push_pr" ||
          (input.action === "create_pr" &&
            (effectiveFeatureBranch ||
              input.forceWithLease !== undefined ||
              !initialStatusHasPushedTarget ||
              initialStatusPushAheadCount > 0));
        const wantsPr = input.action === "create_pr" || input.action === "commit_push_pr";

        if (input.action === "create_pr" && initialStatus.hasWorkingTreeChanges) {
          return yield* gitManagerError(
            "runStackedAction",
            "Commit local changes before creating a PR.",
          );
        }

        const phases: GitActionProgressPhase[] = [
          ...(effectiveFeatureBranch ? (["branch"] as const) : []),
          ...(wantsCommit ? (["commit"] as const) : []),
          ...(wantsPush ? (["push"] as const) : []),
          ...(wantsPr ? (["pr"] as const) : []),
        ];

        yield* progress.emit({
          kind: "action_started",
          phases,
        });

        if (!effectiveFeatureBranch && wantsPush && !initialStatus.branch) {
          return yield* gitManagerError("runStackedAction", "Cannot push from detached HEAD.");
        }
        if (!effectiveFeatureBranch && wantsPr && !initialStatus.branch) {
          return yield* gitManagerError(
            "runStackedAction",
            "Cannot create a pull request from detached HEAD.",
          );
        }

        if (wantsPr && (effectiveFeatureBranch || wantsCommit || wantsPush)) {
          yield* requireChangeRequestTool("runStackedAction", input.cwd);
        }

        let branchStep: { status: "created" | "skipped_not_requested"; name?: string };
        let commitMessageForStep = input.commitMessage;
        let preResolvedCommitSuggestion: CommitAndBranchSuggestion | undefined = undefined;

        if (effectiveFeatureBranch) {
          yield* Ref.set(currentPhase, Option.some("branch"));
          yield* progress.emit({
            kind: "phase_started",
            phase: "branch",
            label: "Preparing feature branch...",
          });
          const result = yield* runFeatureBranchStep(
            textGenerationSelections,
            input.cwd,
            initialStatus.branch,
            {
              projectId,
              wantsCommit,
              ...(input.commitMessage !== undefined ? { commitMessage: input.commitMessage } : {}),
              ...(input.filePaths !== undefined ? { filePaths: input.filePaths } : {}),
              ...(input.commitIdentity !== undefined
                ? { commitIdentity: input.commitIdentity }
                : {}),
            },
          );
          branchStep = result.branchStep;
          commitMessageForStep = result.resolvedCommitMessage;
          preResolvedCommitSuggestion = result.resolvedCommitSuggestion;
        } else {
          branchStep = { status: "skipped_not_requested" as const };
        }

        const currentBranch = branchStep.name ?? initialStatus.branch;
        const commitAction = isCommitAction(input.action) ? input.action : null;
        const changeRequestTerms = wantsPr
          ? yield* sourceControlProvider(input.cwd).pipe(
              Effect.map((provider) => getChangeRequestTerminologyForKind(provider.kind)),
              Effect.catch(() => Effect.succeed(getChangeRequestTerminologyForKind("unknown"))),
            )
          : null;

        const commitExpectedCheckout =
          input.expectedBranch !== undefined ||
          input.expectedHeadSha !== undefined ||
          input.expectedTreeSha !== undefined
            ? {
                ...(branchStep.name !== undefined
                  ? { branch: branchStep.name }
                  : input.expectedBranch !== undefined
                    ? { branch: input.expectedBranch }
                    : {}),
                ...(input.expectedHeadSha !== undefined ? { headSha: input.expectedHeadSha } : {}),
                ...(input.expectedTreeSha !== undefined ? { treeSha: input.expectedTreeSha } : {}),
              }
            : undefined;
        const commit = commitAction
          ? yield* Ref.set(currentPhase, Option.some("commit")).pipe(
              Effect.flatMap(() =>
                runCommitStep(
                  textGenerationSelections,
                  input.cwd,
                  commitAction,
                  currentBranch,
                  commitMessageForStep,
                  preResolvedCommitSuggestion,
                  input.filePaths,
                  options?.progressReporter,
                  progress.actionId,
                  input.noVerify,
                  commitExpectedCheckout,
                  input.commitIdentity,
                ),
              ),
            )
          : { status: "skipped_not_requested" as const };

        const effectiveExpectedHeadSha =
          input.expectedHeadSha !== undefined
            ? input.expectedHeadSha
            : input.forceWithLease?.expectedLocalSha;
        const hasExpectedCheckoutGuard =
          input.expectedBranch !== undefined || effectiveExpectedHeadSha !== undefined;
        const expectedBranchAfterPrep = hasExpectedCheckoutGuard
          ? (branchStep.name ?? input.expectedBranch)
          : undefined;
        const expectedHeadShaAfterPrep =
          !wantsCommit && hasExpectedCheckoutGuard ? effectiveExpectedHeadSha : undefined;

        const verifyActiveCheckoutBeforeStep = (operation: string) =>
          hasExpectedCheckoutGuard
            ? readBranchOnlyStatus(input.cwd).pipe(
                Effect.flatMap((liveStatus) =>
                  validateExpectedCheckout({
                    operation,
                    cwd: input.cwd,
                    actualBranch: liveStatus.branch,
                    expectedBranch: expectedBranchAfterPrep,
                    expectedHeadSha: expectedHeadShaAfterPrep,
                  }),
                ),
              )
            : Effect.void;

        const push = wantsPush
          ? yield* progress
              .emit({
                kind: "phase_started",
                phase: "push",
                label: input.forceWithLease ? "Force pushing with lease..." : "Pushing...",
              })
              .pipe(
                Effect.tap(() => Ref.set(currentPhase, Option.some("push"))),
                Effect.andThen(verifyActiveCheckoutBeforeStep("runStackedAction.push")),
                Effect.flatMap(() =>
                  vcs.core.pushCurrentBranch(
                    input.cwd,
                    currentBranch,
                    input.forceWithLease !== undefined || disallowDefaultBranchPush
                      ? {
                          ...(input.forceWithLease !== undefined
                            ? { forceWithLease: input.forceWithLease }
                            : {}),
                          ...(disallowDefaultBranchPush ? { disallowDefaultBranchPush: true } : {}),
                        }
                      : undefined,
                  ),
                ),
              )
          : { status: "skipped_not_requested" as const };

        const pr = wantsPr
          ? yield* progress
              .emit({
                kind: "phase_started",
                phase: "pr",
                label: `Preparing ${changeRequestTerms?.shortLabel ?? "PR"}...`,
              })
              .pipe(
                Effect.tap(() => Ref.set(currentPhase, Option.some("pr"))),
                Effect.andThen(verifyActiveCheckoutBeforeStep("runStackedAction.pr")),
                Effect.flatMap(() =>
                  runPrStep(textGenerationSelections, input.cwd, currentBranch, progress.emit, {
                    ...(input.prTitle !== undefined ? { title: input.prTitle } : {}),
                    ...(input.prBody !== undefined ? { body: input.prBody } : {}),
                    ...(input.prDraft !== undefined ? { draft: input.prDraft } : {}),
                    ...(input.prBaseBranch !== undefined ? { baseBranch: input.prBaseBranch } : {}),
                    ...(typeof expectedBranchAfterPrep === "string"
                      ? { expectedBranch: expectedBranchAfterPrep }
                      : {}),
                  }),
                ),
              )
          : { status: "skipped_not_requested" as const };

        const toast = yield* buildCompletionToast(input.cwd, {
          action: input.action,
          branch: branchStep,
          commit,
          push,
          pr,
        });

        const result = {
          action: input.action,
          branch: branchStep,
          commit,
          push,
          pr,
          toast,
        };
        yield* progress.emit({
          kind: "action_finished",
          result,
        });
        return result;
      });

      return yield* runAction().pipe(
        Effect.ensuring(invalidateStatus(input.cwd)),
        Effect.tapError((error) =>
          Effect.flatMap(Ref.get(currentPhase), (phase) =>
            progress.emit({
              kind: "action_failed",
              phase: Option.getOrNull(phase),
              message: error.message,
            }),
          ),
        ),
      );
    },
  );

  return {
    localStatus,
    remoteStatus,
    status,
    invalidateLocalStatus,
    invalidateRemoteStatus,
    invalidateStatus,
    invalidateAuthCaches: Effect.all([
      Ref.set(lastKnownPrByCwdRef, new Map()),
      Cache.invalidateAll(remoteStatusResultCache),
    ]).pipe(Effect.asVoid),
    resolvePullRequest,
    preparePullRequestThread,
    runStackedAction,
    inspectForcePush: (input) =>
      resolveVcsCore(input.cwd).pipe(Effect.flatMap((vcs) => vcs.core.inspectForcePush(input.cwd))),
    generateCommitMessage,
    preparePullRequestDraft,
    generatePullRequestDraft,
  } satisfies GitManagerShape;
});

export const layer = Layer.effect(GitManager, makeGitManager());
