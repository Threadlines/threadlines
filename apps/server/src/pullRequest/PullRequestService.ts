import * as Cache from "effect/Cache";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Hash from "effect/Hash";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Semaphore from "effect/Semaphore";

import {
  ProjectId,
  PULL_REQUEST_RELEASE_LIST_LIMIT,
  PULL_REQUEST_SETTLED_LIST_LIMIT,
  PULL_REQUEST_LOOKUP_SHARED_TTL_MS,
  PullRequestServiceError,
  type OrchestrationProjectShell,
  type PullRequestActionInput,
  type PullRequestActionResult,
  type PullRequestActivity,
  type PullRequestActivityInput,
  type PullRequestCapabilities,
  type PullRequestCommentInput,
  type PullRequestCommentResult,
  type PullRequestCommentUpdateInput,
  type PullRequestDetail,
  type PullRequestDetailInput,
  type PullRequestDiffInput,
  type PullRequestDiffResult,
  type PullRequestFileViewedEntry,
  type PullRequestFileViewedState,
  type PullRequestListEntry,
  type PullRequestListEntryOrigin,
  type PullRequestListInput,
  type PullRequestListProgress,
  type PullRequestListProjectError,
  type PullRequestListResult,
  type PullRequestListState,
  type PullRequestLookupAnswer,
  type PullRequestLookupEntry,
  type PullRequestLookupInput,
  type PullRequestLookupItem,
  type PullRequestLookupResult,
  type PullRequestMergeMethod,
  type PullRequestProjectReleaseTrack,
  type PullRequestReactionInput,
  type PullRequestReleaseChannel,
  type PullRequestRef,
  type PullRequestReviewerCandidateList,
  type PullRequestReviewerRequestInput,
  type PullRequestReviewInput,
  type PullRequestReviewResult,
  type PullRequestSetFileViewedInput,
  type PullRequestSetFileViewedResult,
  type PullRequestThreadReplyInput,
  type PullRequestThreadResolutionInput,
  type PullRequestUpdateInput,
  type PullRequestWriteAccess,
  type SourceControlProviderKind,
} from "@threadlines/contracts";

import { sameCommitSha } from "@threadlines/shared/pullRequestPolling";
import { pullRequestReleaseBucketId } from "@threadlines/shared/pullRequestReleases";
import { resolveEffectiveSourceControlSettings } from "@threadlines/shared/serverSettings";
import {
  canonicalSourceControlHost,
  changeRequestRepositoryName,
  defaultSourceControlHost,
  repositoryHostOf,
  toChangeRequestProviderKind,
} from "@threadlines/shared/sourceControl";

import { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { PullRequestObservations, type PullRequestRead } from "./PullRequestObservations.ts";
import {
  makePullRequestReleaseTracker,
  PullRequestReleaseTracker,
  type ResolvedProjectReleaseState,
} from "./pullRequestReleases.ts";
import { extractPullRequestDiffFileDigests } from "./pullRequestDiff.ts";
import {
  makeMemoryPullRequestViewedFilesStore,
  PullRequestViewedFilesStore,
} from "./PullRequestViewedFilesStore.ts";
import {
  PullRequestProviderRegistry,
  type ProviderAuthoredChangeRequest,
  type ProviderChangeRequest,
  type ProviderChangeRequestDetail,
  type ProviderChangeRequestLookup,
  type ProviderChangeRequestSummary,
  type ProviderRepositoryAccess,
  type PullRequestProviderApi,
  PullRequestProviderError,
} from "./PullRequestProvider.ts";

const PROJECT_CONCURRENCY = 4;
const OPEN_LIST_LIMIT = 50;
/** The page refreshes on an interval, so a short shared cache keeps the host quiet. */
const SHORT_LIST_TTL = Duration.seconds(30);
const listTtl = (state: PullRequestListState) =>
  state === "open" ? SHORT_LIST_TTL : Duration.minutes(5);

function listCacheStatus<K, A, E>(cache: Cache.Cache<K, A, E>, key: K) {
  return Effect.gen(function* () {
    const cacheHit = Option.isSome(yield* Cache.getSuccess(cache, key));
    const cacheJoin = !cacheHit && (yield* Cache.has(cache, key));
    return { cacheHit, cacheJoin };
  });
}
const LIST_CACHE_CAPACITY = 32;
/** The signed-in account changes far more rarely than the listings do. */
const VIEWER_CACHE_TTL = Duration.minutes(10);
const VIEWER_CACHE_CAPACITY = 64;
/** One open pull request is read far more often than it changes. */
const DETAIL_CACHE_TTL = Duration.seconds(15);
const ACTIVITY_CACHE_TTL = Duration.seconds(15);
/** Patches are the expensive read and the slowest to change. */
const DIFF_CACHE_TTL = Duration.seconds(60);
const PULL_REQUEST_CACHE_CAPACITY = 32;
/** Repository settings and access change far more rarely than a pull request. */
const REPOSITORY_CACHE_TTL = Duration.minutes(10);
const REPOSITORY_CACHE_CAPACITY = 64;
const LOOKUP_CACHE_CAPACITY = 2_000;
/**
 * The hosts whose list rows say whether the viewer may push. Azure DevOps
 * always reports `unknown` write access without security-namespace calls, so it
 * omits the per-repo list lookup and defaults to `unknown` on the client.
 */
const WRITE_ACCESS_HOSTS: ReadonlySet<SourceControlProviderKind> = new Set([
  "github",
  "gitlab",
  "bitbucket",
  "gitea",
]);

/** The one thing a caller can get wrong that is not the host's fault. */
const FOREIGN_PULL_REQUEST_DETAIL = "Pull request is not in this workspace.";

type ProjectProgress = Extract<PullRequestListProgress, { kind: "project" }>;
type ProjectListener = (project: ProjectProgress) => void;

interface ListProgress {
  readers: number;
  readonly projects: ProjectProgress[];
  readonly listeners: Set<ProjectListener>;
}

export interface PullRequestServiceShape {
  readonly list: (
    input: PullRequestListInput,
    onProject?: ProjectListener,
  ) => Effect.Effect<PullRequestListResult, PullRequestServiceError>;
  /**
   * Particular pull requests, however long ago they moved, for the threads
   * that point at them. The listings are capped by count; this is not.
   */
  readonly lookup: (
    input: PullRequestLookupInput,
  ) => Effect.Effect<PullRequestLookupResult, PullRequestServiceError>;
  readonly detail: (
    input: PullRequestDetailInput,
  ) => Effect.Effect<ObservedPullRequestDetail, PullRequestServiceError>;
  readonly activity: (
    input: PullRequestActivityInput,
  ) => Effect.Effect<PullRequestActivity, PullRequestServiceError>;
  readonly diff: (
    input: PullRequestDiffInput,
  ) => Effect.Effect<PullRequestDiffResult, PullRequestServiceError>;
  readonly setFileViewed: (
    input: PullRequestSetFileViewedInput,
  ) => Effect.Effect<PullRequestSetFileViewedResult, PullRequestServiceError>;
  readonly comment: (
    input: PullRequestCommentInput,
  ) => Effect.Effect<PullRequestCommentResult, PullRequestServiceError>;
  readonly runAction: (
    input: PullRequestActionInput,
  ) => Effect.Effect<PullRequestActionResult, PullRequestServiceError>;
  readonly submitReview: (
    input: PullRequestReviewInput,
  ) => Effect.Effect<PullRequestReviewResult, PullRequestServiceError>;
  readonly replyToThread: (
    input: PullRequestThreadReplyInput,
  ) => Effect.Effect<void, PullRequestServiceError>;
  readonly setThreadResolution: (
    input: PullRequestThreadResolutionInput,
  ) => Effect.Effect<void, PullRequestServiceError>;
  readonly setReaction: (
    input: PullRequestReactionInput,
  ) => Effect.Effect<void, PullRequestServiceError>;
  readonly update: (input: PullRequestUpdateInput) => Effect.Effect<void, PullRequestServiceError>;
  readonly updateComment: (
    input: PullRequestCommentUpdateInput,
  ) => Effect.Effect<void, PullRequestServiceError>;
  readonly reviewerCandidates: (
    input: PullRequestRef,
  ) => Effect.Effect<PullRequestReviewerCandidateList, PullRequestServiceError>;
  readonly requestReviewers: (
    input: PullRequestReviewerRequestInput,
  ) => Effect.Effect<void, PullRequestServiceError>;
  /**
   * Drop all cached viewer, repository, listing, detail, activity, diff,
   * lookup, and host viewed-file reads and advance the auth generation so
   * in-flight reads started under the previous account cannot repopulate
   * caches after a sign-in or sign-out.
   */
  readonly invalidateAuthCaches?: Effect.Effect<void>;
}

export class PullRequestService extends Context.Service<
  PullRequestService,
  PullRequestServiceShape
>()("threadlines/pullRequest/PullRequestService") {}

/** One project a provider can read, already resolved to a host repository. */
interface PullRequestProject {
  readonly projectId: ProjectId;
  readonly provider: SourceControlProviderKind;
  readonly host: string;
  readonly title: string;
  readonly workspaceRoot: string;
  readonly repository: string;
  /** Git remote name in `workspaceRoot` matching this host/repository (e.g. `origin`). */
  readonly remoteName: string;
  /**
   * The remote itself, host and all. Two projects on one remote answer with the
   * same rows, and this is what says so.
   */
  readonly remoteKey: string;
}

/**
 * Where one call runs: the project whose checkout the host tool is run in, the
 * provider that speaks for its host, and the repository the call addresses.
 * That repository is the project's own remote for everything the workspace
 * points at, and someone else's for a pull request the viewer opened elsewhere.
 */
interface PullRequestTarget {
  readonly project: PullRequestProject;
  readonly provider: PullRequestProviderApi;
  readonly repository: string;
}

interface PullRequestListCacheKey {
  readonly state: PullRequestListState;
  readonly projectId?: ProjectId;
  /**
   * Part of the key rather than a filter over it: a listing without the
   * viewer's own outside work is a different answer, and sharing one entry
   * would hand whichever caller asked second the other one's rows.
   */
  readonly includeAuthored: boolean;
  /** Merged only: one release bucket in full instead of the most recent rows. */
  readonly release?: PullRequestReleaseChannel;
  /** What was in that bucket, so a new tag never answers with the old one's rows. */
  readonly bucketId?: string;
}

/** What one project contributed to a listing: its rows, or the reason it failed. */
interface PullRequestProjectRead {
  readonly missingViewer?: boolean;
  readonly project: PullRequestProject;
  readonly entries: ReadonlyArray<PullRequestListEntry>;
  readonly candidateShasByNumber: ReadonlyMap<number, ReadonlyArray<string>>;
  readonly error: PullRequestListProjectError | null;
  /** When the underlying remote listing was fetched (for remaining-TTL calculation). */
  readonly fetchedAtMs: number;
}

/** Raw provider listing rows cached per remote before project-specific enrichment. */
interface CachedProjectListRead {
  readonly ttl: Duration.Duration;
  readonly rows: ReadonlyArray<ProviderChangeRequest>;
  readonly observedAt: string;
  readonly fetchedAtMs: number;
}

/** List cache payload paired with remaining TTL so cached project reads never double-extend freshness. */
interface CachedPullRequestListEntry {
  readonly result: PullRequestListResult;
  readonly ttlMs: number;
}

/**
 * Identifies one pull request inside the caches keyed per pull request. The
 * host and repository are both part of it so a project whose remote moves
 * between hosts or repositories never serves stale cached answers.
 */
interface PullRequestCacheKey {
  readonly projectId: ProjectId;
  readonly host: string;
  readonly repository: string;
  readonly number: number;
}

/** The repository's own settings, shared across sibling projects pointing at the same remote. */
interface RepositoryCacheKey {
  readonly provider: SourceControlProviderKind;
  readonly host: string;
  readonly repository: string;
}

const listCacheKey = (key: PullRequestListCacheKey) =>
  `${key.state}${key.release === undefined ? "" : `:${key.release}:${key.bucketId ?? ""}`}|${key.includeAuthored ? "1" : "0"}|${key.projectId ?? "*"}`;

const projectListCacheKey = (
  provider: SourceControlProviderKind,
  host: string,
  repository: string,
  state: PullRequestListState,
) => `${provider}|${host.toLowerCase()}|${repository.toLowerCase()}|${state}`;

const pullRequestCacheKey = (key: PullRequestCacheKey) =>
  `${key.projectId}|${key.host.toLowerCase()}|${key.repository.toLowerCase()}|${key.number}`;

/**
 * Inverse of {@link pullRequestCacheKey}; only ever reads keys it produced. Read
 * from the right, since neither a host nor a repository allows `|`, while a
 * project id might.
 */
function parsePullRequestCacheKey(key: string): PullRequestCacheKey {
  const numberIndex = key.lastIndexOf("|");
  const repositoryIndex = key.lastIndexOf("|", numberIndex - 1);
  const hostIndex = key.lastIndexOf("|", repositoryIndex - 1);
  return {
    projectId: ProjectId.make(key.slice(0, hostIndex)),
    host: key.slice(hostIndex + 1, repositoryIndex),
    repository: key.slice(repositoryIndex + 1, numberIndex),
    number: Number(key.slice(numberIndex + 1)),
  };
}

const repositoryCacheKey = (key: RepositoryCacheKey) =>
  `${key.provider}|${key.host.toLowerCase()}|${key.repository.toLowerCase()}`;

/** Inverse of {@link listCacheKey}; only ever reads keys that function produced. */
function parseListCacheKey(key: string): PullRequestListCacheKey {
  const stateIndex = key.indexOf("|");
  const authoredIndex = key.indexOf("|", stateIndex + 1);
  const [rawState, release] = key.slice(0, stateIndex).split(":");
  const rawProjectId = key.slice(authoredIndex + 1);
  const state: PullRequestListState =
    rawState === "merged" ? "merged" : rawState === "closed" ? "closed" : "open";
  return {
    state,
    includeAuthored: key.slice(stateIndex + 1, authoredIndex) === "1",
    ...(release === undefined ? {} : { release: release as PullRequestReleaseChannel }),
    ...(rawProjectId === "*" ? {} : { projectId: ProjectId.make(rawProjectId) }),
  };
}

/**
 * The viewer cache is host-scoped for GitHub, GitLab, Bitbucket, and Gitea,
 * where auth is per canonical host rather than per checkout directory. Azure
 * DevOps retains `cwd` because its viewer fallback inspects the checkout's
 * organization configuration.
 */
const viewerCacheKey = (provider: SourceControlProviderKind, host: string, cwd: string) =>
  provider === "azure-devops"
    ? `${provider}|${host.toLowerCase()}|${cwd}`
    : `${provider}|${host.toLowerCase()}`;

function parseViewerCacheKey(key: string): {
  readonly provider: SourceControlProviderKind;
  readonly host: string;
  readonly cwd?: string;
} {
  const providerIndex = key.indexOf("|");
  const hostIndex = key.indexOf("|", providerIndex + 1);
  if (hostIndex === -1) {
    return {
      provider: key.slice(0, providerIndex) as SourceControlProviderKind,
      host: key.slice(providerIndex + 1),
    };
  }
  return {
    provider: key.slice(0, providerIndex) as SourceControlProviderKind,
    host: key.slice(providerIndex + 1, hostIndex),
    cwd: key.slice(hostIndex + 1),
  };
}

/**
 * Only workspace projects on a host this build has a provider for, with a
 * repository the host can be asked about, can be read. Everything else is
 * skipped silently: a general chat or a host with no provider is not a failure
 * the user needs.
 */
function toPullRequestProject(
  project: OrchestrationProjectShell,
  registry: PullRequestProviderRegistry["Service"],
): PullRequestProject | null {
  if (project.kind === "general-chat") {
    return null;
  }

  const identity = project.repositoryIdentity;
  const provider = toChangeRequestProviderKind(identity?.provider);
  if (provider === null || registry.get(provider) === null) {
    return null;
  }

  const repository = changeRequestRepositoryName(identity);
  if (repository === null) {
    return null;
  }

  const host = repositoryHostOf(identity) ?? defaultSourceControlHost(provider);
  if (host === null) {
    return null;
  }

  return {
    projectId: project.id,
    provider,
    host,
    title: project.title,
    workspaceRoot: project.workspaceRoot,
    repository,
    remoteName: identity?.locator.remoteName ?? "origin",
    remoteKey: `${host.toLowerCase()}/${repository.toLowerCase()}`,
  };
}

function toProjectError(
  project: PullRequestProject,
  error: PullRequestProviderError,
): PullRequestListProjectError {
  return {
    projectId: project.projectId,
    projectTitle: project.title,
    repository: project.repository,
    reason: error.reason,
    detail: error.detail,
  };
}

/**
 * One read per remote. A checkout and its worktrees are separate projects
 * pointing at the same one, and the host would answer each of them with the
 * same rows. The first project keeps the seat; remotes are recorded
 * case-insensitively, so the key is too.
 */
function dedupeProjectsByRemote(
  projects: ReadonlyArray<PullRequestProject>,
): ReadonlyArray<PullRequestProject> {
  const byRemote = new Map<string, PullRequestProject>();
  for (const project of projects) {
    const key = `${project.provider}|${project.remoteKey}`;
    if (!byRemote.has(key)) {
      byRemote.set(key, project);
    }
  }
  return [...byRemote.values()];
}

/**
 * One project per provider host: an account-wide search answers the same rows
 * whichever checkout on that host it runs from, so only the first is asked per
 * distinct `(provider, host)` pair.
 */
function firstProjectPerHost(
  projects: ReadonlyArray<PullRequestProject>,
): ReadonlyArray<PullRequestProject> {
  const byHost = new Map<string, PullRequestProject>();
  for (const project of projects) {
    const key = `${project.provider}|${project.host.toLowerCase()}`;
    if (!byHost.has(key)) {
      byHost.set(key, project);
    }
  }
  return [...byHost.values()];
}

/** One repository on one concrete host. Host and repository names are case-insensitive. */
const repositoryScopeKey = (
  provider: SourceControlProviderKind,
  host: string,
  repository: string,
) => `${provider}|${host.toLowerCase()}|${repository.trim().toLowerCase()}`;

/** Logins compare case-insensitively; an unknown viewer matches nothing. */
function viewerMatcher(viewer: string | null): (login: string) => boolean {
  const viewerLogin = viewer?.trim().toLowerCase() ?? "";
  return (login) => viewerLogin.length > 0 && login.toLowerCase() === viewerLogin;
}

function toEntry(input: {
  readonly project: PullRequestProject;
  readonly row: ProviderChangeRequest;
  readonly viewer: string | null;
  readonly origin: PullRequestListEntryOrigin;
  /**
   * Where the row actually lives, when that is not the project's own remote.
   * Such a row borrows the project only for its checkout, so it says which
   * repository it is on where a workspace row says which project it is in.
   */
  readonly repository?: string;
  /** Push access on the row's repository; omitted where the host did not say. */
  readonly viewerCanWrite?: boolean;
  /** When the read behind the row began; see `PullRequestListEntry.observedAt`. */
  readonly observedAt?: string;
}): PullRequestListEntry {
  const { project, row } = input;
  const matchesViewer = viewerMatcher(input.viewer);

  return {
    provider: project.provider,
    host: project.host,
    projectId: project.projectId,
    projectTitle: input.repository ?? project.title,
    repository: input.repository ?? project.repository,
    number: row.number,
    title: row.title,
    url: row.url,
    author: row.author,
    headBranch: row.headBranch,
    baseBranch: row.baseBranch,
    state: row.state,
    isDraft: row.isDraft,
    additions: row.additions,
    deletions: row.deletions,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    ...(row.settledAt == null ? {} : { settledAt: row.settledAt }),
    ...(row.mergeCommitShas?.[0] ? { mergeCommitSha: row.mergeCommitShas[0] } : {}),
    viewerIsAuthor: row.author !== null && matchesViewer(row.author.login),
    viewerReviewRequested: row.reviewRequestedLogins.some(matchesViewer),
    ...(input.viewerCanWrite === undefined
      ? {}
      : {
          viewerCanWrite: input.viewerCanWrite,
          viewerWriteAccess: input.viewerCanWrite ? ("allowed" as const) : ("denied" as const),
        }),
    ...(row.reviewDecision === undefined ? {} : { reviewDecision: row.reviewDecision }),
    ...(row.checksState === undefined ? {} : { checksState: row.checksState }),
    // A host that has not finished checking says "unknown", which the row
    // carries as nothing at all rather than as an answer.
    ...(row.mergeability === undefined || row.mergeability === "unknown"
      ? {}
      : { mergeability: row.mergeability }),
    ...(row.mergeGate === undefined ? {} : { mergeGate: row.mergeGate }),
    ...(row.mergeQueueStatus === undefined ? {} : { mergeQueueStatus: row.mergeQueueStatus }),
    ...(row.state === "open" &&
    !hasMergeQueue(row) &&
    (row.needsBranchUpdate === true || row.mergeGate === "behind")
      ? { needsBranchUpdate: true }
      : {}),
    ...(row.autoMergeEnabled === undefined ? {} : { autoMergeEnabled: row.autoMergeEnabled }),
    labels: row.labels,
    origin: input.origin,
    ...(input.observedAt === undefined ? {} : { observedAt: input.observedAt }),
  };
}

function withWriteAccess(
  entry: PullRequestListEntry,
  access: PullRequestWriteAccess | undefined,
): PullRequestListEntry {
  if (access === undefined) {
    return entry;
  }
  return access === "unknown"
    ? { ...entry, viewerWriteAccess: "unknown" }
    : { ...entry, viewerCanWrite: access === "allowed", viewerWriteAccess: access };
}

export type ObservedPullRequestDetail = PullRequestDetail &
  Pick<ProviderChangeRequestDetail, "gitHubObservation">;

function toDetail(input: {
  readonly target: PullRequestTarget;
  readonly row: ProviderChangeRequestDetail;
  readonly viewer: string | null;
  readonly repository: ProviderRepositoryAccess;
  readonly capabilities: PullRequestCapabilities;
  /** When the read began; see `PullRequestDetail.observedAt`. */
  readonly observedAt?: string;
}): ObservedPullRequestDetail {
  const { project } = input.target;
  const { row } = input;
  const matchesViewer = viewerMatcher(input.viewer);
  const viewerIsAuthor = row.author !== null && matchesViewer(row.author.login);
  // A host refuses a review of your own pull request, and an unknown viewer
  // could be anyone, so neither may review.
  const viewerKnown = (input.viewer?.trim().length ?? 0) > 0;
  const defaultBranch = input.repository.defaultBranch;

  return {
    provider: project.provider,
    host: project.host,
    projectId: project.projectId,
    projectTitle: project.title,
    workspaceRoot: project.workspaceRoot,
    repository: input.target.repository,
    number: row.number,
    title: row.title,
    body: row.body,
    url: row.url,
    author: row.author,
    state: row.state,
    isDraft: row.isDraft,
    mergeability: row.mergeability,
    additions: row.additions,
    deletions: row.deletions,
    changedFiles: row.changedFiles,
    headBranch: row.headBranch,
    ...(row.headSha === undefined ? {} : { headSha: row.headSha }),
    baseBranch: row.baseBranch,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    mergedAt: row.mergedAt,
    closedAt: row.closedAt,
    viewerIsAuthor,
    ...(row.reviewDecision === undefined ? {} : { reviewDecision: row.reviewDecision }),
    reviewers: row.reviewers,
    labels: row.labels,
    checks: row.checks,
    ...(row.checksState === undefined ? {} : { checksState: row.checksState }),
    ...(row.mergeGate === undefined ? {} : { mergeGate: row.mergeGate }),
    ...(row.gitHubObservation === undefined ? {} : { gitHubObservation: row.gitHubObservation }),
    ...(row.mergeQueue === undefined ? {} : { mergeQueue: row.mergeQueue }),
    viewer: {
      canWrite: input.repository.writeAccess === "allowed",
      writeAccess: input.repository.writeAccess,
      canReview: viewerKnown && !viewerIsAuthor,
      // A host lets the author close, reopen and rewrite their own pull
      // request without any rights over the repository it is aimed at.
      canManage: input.repository.writeAccess === "allowed" || viewerIsAuthor,
      ...(row.viewerCanUpdateBranch === undefined
        ? {}
        : { canUpdateBranch: row.viewerCanUpdateBranch }),
    },
    mergeMethods: input.repository.mergeMethods,
    // What the host supports in general, narrowed to what this repository
    // actually allows, so the client never offers a merge the host refuses,
    // nor an auto-merge switch the repository has turned off.
    capabilities: {
      ...input.capabilities,
      mergeMethods: input.repository.mergeMethods,
      actions:
        input.repository.autoMergeAllowed === false
          ? input.capabilities.actions.filter((action) => action !== "enable-auto-merge")
          : input.capabilities.actions,
    },
    baseComparison: row.baseComparison,
    behindBy: row.behindBy,
    ...(row.requiresUpToDateBranch === undefined
      ? {}
      : { requiresUpToDateBranch: row.requiresUpToDateBranch }),
    ...(row.requiresConversationResolution === undefined
      ? {}
      : { requiresConversationResolution: row.requiresConversationResolution }),
    ...(row.unresolvedThreadCount === undefined
      ? {}
      : { unresolvedThreadCount: row.unresolvedThreadCount }),
    ...(row.unresolvedThreadCountIncomplete === true
      ? { unresolvedThreadCountIncomplete: true }
      : {}),
    autoMergeEnabled: row.autoMergeEnabled ?? null,
    isStacked: defaultBranch !== null && row.baseBranch !== defaultBranch,
    defaultBranch,
    ...(input.observedAt === undefined ? {} : { observedAt: input.observedAt }),
  };
}

/** One lookup answer as the service keeps it, and the moment it stops serving. */
interface LookupCacheEntry {
  readonly pullRequest: PullRequestLookupEntry | null;
  /** When the host gave it, so a caller served from here knows how old it is. */
  readonly answeredAtMs: number;
  /** When the read behind it began; what a client weighs it against the shared record by. */
  readonly observedAt?: string;
  /** Infinite for a merged number, which no later read can change. */
  readonly expiresAtMs: number;
}

interface PendingLookup {
  readonly startedAtMs: number;
  readonly deferred: Deferred.Deferred<LookupCacheEntry | undefined>;
}

/** Every lookup answer the service holds, and the items a host read is out for. */
interface LookupState {
  readonly generation: number;
  readonly answers: ReadonlyMap<string, LookupCacheEntry>;
  readonly inFlight: ReadonlyMap<string, PendingLookup>;
}

/**
 * What one lookup took on: the items already known, the ones another caller is
 * reading, and its own, with the in-flight map its own were registered in.
 */
interface LookupClaim {
  readonly generation: number;
  readonly known: ReadonlyMap<string, LookupCacheEntry>;
  readonly awaiting: ReadonlyMap<string, Deferred.Deferred<LookupCacheEntry | undefined>>;
  readonly mine: ReadonlyMap<string, PullRequestLookupItem>;
  readonly inFlight: ReadonlyMap<string, PendingLookup>;
}

// Each caller validates its own project first. GitHub uses one account per
// host, so sibling checkouts can then share both pending and finished reads.
const lookupRepositoryKey = (project: PullRequestProject, repository: string) =>
  JSON.stringify([
    project.provider,
    project.provider === "github" ? null : project.projectId,
    project.host.toLowerCase(),
    repository.toLowerCase(),
  ]);

/** A NUL cannot appear in a branch name, so no branch can spell another item's key. */
const lookupItemKey = (repositoryKey: string, item: PullRequestLookupItem) =>
  "number" in item
    ? `${repositoryKey}\u0000n\u0000${item.number}`
    : `${repositoryKey}\u0000b\u0000${item.branch}`;

function hasMergeQueue(row: Pick<ProviderChangeRequest, "mergeQueueStatus">): boolean {
  return row.mergeQueueStatus !== undefined && row.mergeQueueStatus !== "disabled";
}

/** What a listing or lookup row says about its pull request, for the shared record. */
function rowRead(
  provider: SourceControlProviderKind,
  host: string,
  repository: string,
  row: ProviderChangeRequestSummary & {
    readonly mergeGate?: ProviderChangeRequest["mergeGate"];
    readonly needsBranchUpdate?: boolean;
    readonly mergeQueueStatus?: NonNullable<ProviderChangeRequest["mergeQueueStatus"]>;
  },
): PullRequestRead {
  const needsBranchUpdate =
    row.state !== "open"
      ? undefined
      : hasMergeQueue(row)
        ? false
        : row.needsBranchUpdate === true || row.mergeGate === "behind"
          ? true
          : row.mergeGate === "clear"
            ? false
            : undefined;
  return {
    provider,
    host,
    repository,
    number: row.number,
    title: row.title,
    url: row.url,
    headBranch: row.headBranch,
    state: row.state,
    isDraft: row.isDraft,
    settledAt: row.settledAt,
    autoMergeEnabled: row.autoMergeEnabled,
    ...(row.isCrossRepository === undefined ? {} : { isCrossRepository: row.isCrossRepository }),
    ...(row.mergeGate === undefined ? {} : { mergeGate: row.mergeGate }),
    ...(needsBranchUpdate === undefined ? {} : { needsBranchUpdate }),
    ...(row.mergeQueueStatus === undefined ? {} : { mergeQueueStatus: row.mergeQueueStatus }),
  };
}

/** A full read of one pull request: its row, plus its checks and how it is set to merge. */
function detailRead(
  provider: SourceControlProviderKind,
  host: string,
  repository: string,
  row: ProviderChangeRequestDetail,
): PullRequestRead {
  const queued = row.mergeQueue?.position != null;
  const needsBranchUpdate =
    row.state !== "open"
      ? undefined
      : row.mergeQueue !== undefined
        ? false
        : row.mergeGate === "behind" ||
            (row.requiresUpToDateBranch === true && row.baseComparison === "behind")
          ? true
          : row.mergeGate === "clear" ||
              row.baseComparison === "up-to-date" ||
              row.requiresUpToDateBranch === false
            ? false
            : undefined;
  return {
    ...rowRead(provider, host, repository, row),
    // Armed or queued, as listings and lookups report it.
    autoMergeEnabled:
      row.autoMergeEnabled === undefined && row.mergeQueue === undefined
        ? undefined
        : row.autoMergeEnabled === true || queued,
    ...(needsBranchUpdate === undefined ? {} : { needsBranchUpdate }),
    checks: { headSha: row.headSha ?? null, state: row.checksState ?? null },
  };
}

function toLookupEntry(row: ProviderChangeRequestSummary): PullRequestLookupEntry {
  return {
    number: row.number,
    title: row.title,
    url: row.url,
    headBranch: row.headBranch,
    state: row.state,
    isDraft: row.isDraft,
    additions: row.additions,
    deletions: row.deletions,
    updatedAt: row.updatedAt,
    ...(row.settledAt == null ? {} : { settledAt: row.settledAt }),
    autoMergeEnabled: row.autoMergeEnabled === true,
  };
}

const SETTLED_LOOKUP_TTL_MS = 30 * 60_000;
const MISSING_BRANCH_TTL_MS = 15 * 60_000;

function lookupExpiresAtMs(
  item: PullRequestLookupItem,
  pullRequest: PullRequestLookupEntry | null,
  nowMs: number,
): number {
  if ("number" in item && pullRequest?.state === "merged") return Number.POSITIVE_INFINITY;
  if (pullRequest === null && "branch" in item) return nowMs + MISSING_BRANCH_TTL_MS;
  if (pullRequest?.state === "merged" || pullRequest?.state === "closed") {
    return nowMs + SETTLED_LOOKUP_TTL_MS;
  }
  return nowMs + PULL_REQUEST_LOOKUP_SHARED_TTL_MS;
}

/** The host's answer for one item, or undefined where it gave none. */
function lookupAnswerFor(
  read: ProviderChangeRequestLookup,
  item: PullRequestLookupItem,
): ProviderChangeRequestSummary | null | undefined {
  return "number" in item ? read.numbers.get(item.number) : read.branches.get(item.branch);
}

/** New answers go to the back, and the oldest go once the cache is full. */
function storeLookupAnswers(
  current: ReadonlyMap<string, LookupCacheEntry>,
  answered: ReadonlyMap<string, LookupCacheEntry>,
): Map<string, LookupCacheEntry> {
  const next = new Map(current);
  for (const [key, entry] of answered) {
    next.delete(key);
    next.set(key, entry);
  }
  for (const key of next.keys()) {
    if (next.size <= LOOKUP_CACHE_CAPACITY) break;
    next.delete(key);
  }
  return next;
}

/** Drops what lookups said about one number: its own answer and any branch that named it. */
function dropLookupAnswersFor(
  current: ReadonlyMap<string, LookupCacheEntry>,
  repositoryKey: string,
  number: number,
): Map<string, LookupCacheEntry> {
  const numberKey = lookupItemKey(repositoryKey, { number });
  const branchPrefix = `${repositoryKey}\u0000b\u0000`;
  return new Map(
    [...current].filter(
      ([key, entry]) =>
        key !== numberKey &&
        !(key.startsWith(branchPrefix) && entry.pullRequest?.number === number),
    ),
  );
}

export const make = Effect.fn("makePullRequestService")(function* () {
  const registry = yield* PullRequestProviderRegistry;
  const projections = yield* ProjectionSnapshotQuery;
  const observations = yield* PullRequestObservations;
  const serverSettingsOption = yield* Effect.serviceOption(ServerSettingsService);
  const viewedFilesStoreOption = yield* Effect.serviceOption(PullRequestViewedFilesStore);
  const viewedFilesStore = Option.getOrElse(viewedFilesStoreOption, () =>
    makeMemoryPullRequestViewedFilesStore(),
  );
  const releaseTrackerOption = yield* Effect.serviceOption(PullRequestReleaseTracker);
  const releaseTracker = Option.isSome(releaseTrackerOption)
    ? releaseTrackerOption.value
    : yield* makePullRequestReleaseTracker();

  let authGeneration = 0;
  // Separate lightweight cache for host-synced viewed states (GitHub) so
  // toggling a file updates in place without dropping the 2MB patch cache.
  const hostViewedFilesCache = new Map<
    string,
    {
      readonly files: Map<string, PullRequestFileViewedState>;
      readonly complete: boolean;
      readonly readAtMs: number;
    }
  >();

  const viewedFilesScopeKey = (target: PullRequestTarget): string =>
    `${target.project.host.toLowerCase()}/${target.repository.toLowerCase()}`;

  const hostViewedFilesCacheKey = (target: PullRequestTarget, number: number): string =>
    `${target.project.provider}|${viewedFilesScopeKey(target)}|${number}`;

  const storeHostViewedFiles = (
    key: string,
    entry: {
      readonly files: Map<string, PullRequestFileViewedState>;
      readonly complete: boolean;
      readonly readAtMs: number;
    },
  ) => {
    hostViewedFilesCache.delete(key);
    hostViewedFilesCache.set(key, entry);
    if (hostViewedFilesCache.size > PULL_REQUEST_CACHE_CAPACITY) {
      const oldest = hostViewedFilesCache.keys().next().value;
      if (oldest !== undefined) hostViewedFilesCache.delete(oldest);
    }
  };

  /** Every provider failure reaches the client as the host's own sentence. */
  const asServiceError = (operation: string) => (error: PullRequestProviderError) =>
    new PullRequestServiceError({ operation, detail: error.detail });

  /** Refuses a call the host does not support before anything runs. */
  const requireCapability = (input: {
    readonly operation: string;
    readonly allowed: boolean;
    readonly detail: string;
  }) =>
    input.allowed
      ? Effect.void
      : Effect.fail(
          new PullRequestServiceError({ operation: input.operation, detail: input.detail }),
        );

  const readProjects = (projectId: ProjectId | undefined) =>
    (projectId === undefined
      ? projections.listProjectShells()
      : projections.getProjectShellById(projectId).pipe(Effect.map(Option.toArray))
    ).pipe(
      Effect.mapError(
        (error) => new PullRequestServiceError({ operation: "list", detail: error.message }),
      ),
      Effect.map((projects) =>
        projects.flatMap((project) => {
          const target = toPullRequestProject(project, registry);
          return target === null ? [] : [target];
        }),
      ),
    );

  // Requesting checkout metadata for host/remote-scoped caches so sibling
  // projects on the same host/remote share one provider call.
  const viewerLookupCwdByKey = new Map<string, string>();
  const repositoryLookupTargetByKey = new Map<string, PullRequestTarget>();
  const projectListLookupInputByKey = new Map<
    string,
    { readonly project: PullRequestProject; readonly state: PullRequestListState }
  >();

  /**
   * The signed-in login, which is what the viewer flags compare against. A host
   * we cannot read leaves the viewer unknown rather than failing the listing,
   * and uses a short negative TTL so transient CLI blips do not stay sticky.
   */
  const viewerCache = yield* Cache.makeWith<string, string | null>(
    (key) =>
      Effect.suspend(() => {
        const { provider, host, cwd: keyCwd } = parseViewerCacheKey(key);
        const cwd = keyCwd ?? viewerLookupCwdByKey.get(key) ?? "";
        const providerApi = registry.get(provider);
        return providerApi === null
          ? Effect.succeed<string | null>(null)
          : providerApi.getViewer({ cwd, host }).pipe(Effect.catch(() => Effect.succeed(null)));
      }),
    {
      capacity: VIEWER_CACHE_CAPACITY,
      timeToLive: Exit.match({
        onSuccess: (viewer) => (viewer === null ? Duration.seconds(5) : VIEWER_CACHE_TTL),
        onFailure: () => Duration.zero,
      }),
    },
  );

  const readViewer = (project: PullRequestProject) => {
    const key = viewerCacheKey(project.provider, project.host, project.workspaceRoot);
    viewerLookupCwdByKey.set(key, project.workspaceRoot);
    return Effect.gen(function* () {
      yield* Effect.annotateCurrentSpan({ cacheHit: yield* Cache.has(viewerCache, key) });
      return yield* Cache.get(viewerCache, key);
    }).pipe(Effect.withSpan("PullRequestService.viewer"));
  };

  /**
   * What lookups have answered, by repository scope and item, and the items
   * a host read is out for. Every surface that tracks threads asks on its own
   * schedule; an item another caller is already reading is waited for rather
   * than read twice, and items nobody is reading go to the host at once, so
   * separate batches never queue behind each other.
   */
  const lookupStateRef = yield* Ref.make<LookupState>({
    generation: 0,
    answers: new Map(),
    inFlight: new Map(),
  });

  // A write, forced refresh or account change invalidates unfinished list reads for lookups.
  let listGeneration = 0;

  // A GitHub open listing with confirmed queue state has the same fields as a
  // number lookup, and a confirmed merged PR number is immutable on any host.
  // Never infer a missing PR or the current PR for a branch from a capped list.
  const rememberObservedPullRequests = (
    project: PullRequestProject,
    rows: readonly ProviderChangeRequest[],
    observedAt: string,
    generation: number,
  ) =>
    Ref.update(lookupStateRef, (state) => {
      if (generation !== listGeneration) return state;
      const repository = lookupRepositoryKey(project, project.repository);
      const answeredAtMs = Date.parse(observedAt);
      const answers = new Map<string, LookupCacheEntry>();
      let retained: Map<string, LookupCacheEntry> | undefined;
      let inFlight: Map<string, PendingLookup> | undefined;
      for (const row of rows) {
        // A capped listing cannot pick a winner across forks. Discard a
        // conflicting answer and let the next branch read decide.
        const branchKey = lookupItemKey(repository, { branch: row.headBranch });
        const branch = state.answers.get(branchKey);
        const pending = state.inFlight.get(branchKey);
        if (pending && pending.startedAtMs < answeredAtMs && row.state === "open") {
          // Finish the original callers, but keep an older negative answer
          // from reaching the cache after a new PR appears.
          inFlight ??= new Map(state.inFlight);
          inFlight.delete(branchKey);
        }
        if (
          branch &&
          branch.answeredAtMs <= answeredAtMs &&
          (row.state === "open" ||
            branch.pullRequest?.number === row.number ||
            Date.parse(row.createdAt) > branch.answeredAtMs) &&
          (branch.pullRequest?.number !== row.number || branch.pullRequest.state !== row.state)
        ) {
          retained ??= new Map(state.answers);
          retained.delete(branchKey);
        }
        const cacheableOpen =
          project.provider === "github" &&
          row.state === "open" &&
          row.autoMergeEnabled !== undefined &&
          row.mergeQueueStatus !== undefined;
        const cacheableMerged = row.state === "merged";
        const key = lookupItemKey(repository, { number: row.number });
        const existing = state.answers.get(key);
        const reopened =
          row.state === "open" &&
          existing?.pullRequest?.state === "closed" &&
          existing.answeredAtMs <= answeredAtMs;
        if (!cacheableOpen && !cacheableMerged) {
          if (reopened) {
            retained ??= new Map(state.answers);
            retained.delete(key);
          }
          continue;
        }
        if (state.inFlight.has(key)) continue;
        const supersedesWithConfirmedMerge =
          cacheableMerged &&
          (existing === undefined ||
            existing.pullRequest?.state !== "merged" ||
            existing.expiresAtMs !== Number.POSITIVE_INFINITY);
        if (
          !reopened &&
          !supersedesWithConfirmedMerge &&
          existing &&
          existing.expiresAtMs > answeredAtMs
        ) {
          continue;
        }
        answers.set(key, {
          pullRequest: toLookupEntry(row),
          observedAt,
          answeredAtMs,
          expiresAtMs: cacheableMerged
            ? Number.POSITIVE_INFINITY
            : answeredAtMs + PULL_REQUEST_LOOKUP_SHARED_TTL_MS,
        });
      }
      if (answers.size === 0 && !retained && !inFlight) return state;
      const current = retained ?? state.answers;
      return {
        ...state,
        answers: answers.size === 0 ? current : storeLookupAnswers(current, answers),
        inFlight: inFlight ?? state.inFlight,
      };
    });

  /**
   * Raw provider listing rows shared per `(provider, host, repository, state)`
   * across workspace-wide, single-project, and `includeAuthored: false` lists.
   * Failures are never cached.
   */
  const projectListCache = yield* Cache.makeWith<
    string,
    CachedProjectListRead,
    PullRequestProviderError
  >(
    (key) =>
      Effect.gen(function* () {
        const lookupInput = projectListLookupInputByKey.get(key);
        const providerApi = lookupInput && registry.get(lookupInput.project.provider);
        if (!lookupInput || !providerApi) {
          return {
            rows: [],
            observedAt: DateTime.formatIso(yield* DateTime.now),
            fetchedAtMs: yield* Clock.currentTimeMillis,
            ttl: Duration.zero,
          };
        }
        const { project, state } = lookupInput;
        const generation = listGeneration;
        const account = authGeneration;
        let login: string | undefined;
        const { result: rows, observedAt } = yield* observations.observe(
          providerApi.listChangeRequests({
            onViewer: (viewer) => {
              login = viewer;
            },
            cwd: project.workspaceRoot,
            host: project.host,
            repository: project.repository,
            state,
            limit: state === "open" ? OPEN_LIST_LIMIT : PULL_REQUEST_SETTLED_LIST_LIMIT,
          }),
          (found) =>
            found.map((row) => rowRead(project.provider, project.host, project.repository, row)),
        );
        if (login && account === authGeneration) {
          yield* Cache.set(
            viewerCache,
            viewerCacheKey(project.provider, project.host, project.workspaceRoot),
            login,
          );
        }
        if (project.provider === "github" && state === "open" && generation === listGeneration) {
          observations.rememberOpenList(
            project.remoteKey,
            rows[0]?.completeList ? rows : [],
            observedAt,
          );
        }
        const fetchedAtMs = yield* Clock.currentTimeMillis;
        return {
          rows,
          observedAt,
          fetchedAtMs,
          ttl: listTtl(state),
        } satisfies CachedProjectListRead;
      }),
    {
      capacity: REPOSITORY_CACHE_CAPACITY,
      timeToLive: (exit) => (Exit.isSuccess(exit) ? exit.value.ttl : Duration.zero),
    },
  );

  /** A project that fails becomes one error entry; the other projects still return. */
  const readProject = (input: {
    readonly project: PullRequestProject;
    readonly state: PullRequestListState;
    readonly generation: number;
  }) =>
    Effect.gen(function* () {
      const providerApi = registry.get(input.project.provider);
      if (providerApi === null) {
        return {
          project: input.project,
          missingViewer: true,
          entries: [],
          candidateShasByNumber: new Map(),
          error: null,
          fetchedAtMs: yield* Clock.currentTimeMillis,
        } satisfies PullRequestProjectRead;
      }
      const key = projectListCacheKey(
        input.project.provider,
        input.project.host,
        input.project.repository,
        input.state,
      );
      projectListLookupInputByKey.set(key, { project: input.project, state: input.state });
      const listing = Effect.gen(function* () {
        yield* Effect.annotateCurrentSpan({
          state: input.state,
          ...(yield* listCacheStatus(projectListCache, key)),
        });
        return yield* Cache.get(projectListCache, key);
      }).pipe(
        Effect.withSpan("PullRequestService.repositoryList"),
        Effect.tap(({ rows, observedAt }) =>
          rememberObservedPullRequests(input.project, rows, observedAt, input.generation),
        ),
      );
      // GitHub's list fills the host viewer cache, including when there are no rows.
      const viewer = readViewer(input.project);
      const read =
        input.project.provider === "github" &&
        providerApi.listIncludesWriteAccess?.(input.project.host)
          ? listing.pipe(
              Effect.flatMap((result) =>
                viewer.pipe(Effect.map((login) => [result, login] as const)),
              ),
            )
          : Effect.all([listing, viewer], { concurrency: 2 });
      return yield* read.pipe(
        Effect.map(([{ rows, observedAt, fetchedAtMs }, viewer]): PullRequestProjectRead => ({
          missingViewer: viewer === null,
          project: input.project,
          entries: rows.map((row) =>
            toEntry({
              project: input.project,
              row,
              viewer,
              origin: "workspace",
              ...(row.viewerCanWrite === undefined ? {} : { viewerCanWrite: row.viewerCanWrite }),
              observedAt,
            }),
          ),
          candidateShasByNumber: new Map(
            rows.flatMap((row) =>
              row.mergeCommitShas && row.mergeCommitShas.length > 0
                ? [[row.number, row.mergeCommitShas] as const]
                : [],
            ),
          ),
          error: null,
          fetchedAtMs,
        })),
        Effect.catch((error) =>
          Clock.currentTimeMillis.pipe(
            Effect.map((nowMs): PullRequestProjectRead => ({
              project: input.project,
              entries: [],
              candidateShasByNumber: new Map(),
              error: toProjectError(input.project, error),
              fetchedAtMs: nowMs,
            })),
          ),
        ),
      );
    });

  interface RawAuthoredRead {
    readonly fetchedAtMs?: number;
    readonly failed?: boolean;
    readonly anchor: PullRequestProject;
    readonly viewer: string | null;
    readonly rows: ReadonlyArray<ProviderAuthoredChangeRequest>;
    readonly observedAt?: string;
    readonly error: PullRequestListProjectError | null;
  }

  /**
   * The viewer's own pull requests anywhere on one host, whether or not the
   * workspace points at the repository they are on. The anchor project is only
   * the checkout the host's tool runs in; a row it finds keeps that project so
   * a later read has somewhere to run, and names its own repository.
   *
   * Exclude workspace repositories before publishing observations. A parallel
   * search only sees the rollup and would erase missing required checks.
   */
  interface AuthoredInput {
    readonly covered: ReadonlySet<string>;
    readonly excludeRepositories: readonly string[];
    readonly anchor: PullRequestProject;
    readonly state: PullRequestListState;
  }
  // The account generation changes on sign-in, switch and sign-out. Using it
  // lets the cold search and repository query discover the viewer in parallel.
  class AuthoredKey implements Equal.Equal {
    readonly id: string;
    readonly input: AuthoredInput;
    constructor(input: AuthoredInput) {
      this.input = input;
      const { provider, host, workspaceRoot } = input.anchor;
      this.id = JSON.stringify([
        authGeneration,
        viewerCacheKey(provider, host, workspaceRoot),
        input.state,
        input.excludeRepositories.map((repo) => repo.toLowerCase()).sort(),
        [...input.covered].sort(),
      ]);
    }
    [Hash.symbol]() {
      return Hash.string(this.id);
    }
    [Equal.symbol](other: Equal.Equal): boolean {
      return other instanceof AuthoredKey && other.id === this.id;
    }
  }

  const fetchAuthored = (input: AuthoredInput): Effect.Effect<RawAuthoredRead> =>
    Effect.suspend(() => {
      const empty: RawAuthoredRead = {
        anchor: input.anchor,
        viewer: null,
        rows: [],
        error: null,
      };
      const host = registry.get(input.anchor.provider);
      const search = host?.listAuthoredChangeRequests;
      if (search === undefined) {
        return Effect.succeed(empty);
      }
      const account = authGeneration;
      let login: string | undefined;
      const includeRepository = (repository: string) =>
        !input.covered.has(
          repositoryScopeKey(input.anchor.provider, input.anchor.host, repository),
        );
      return observations
        .observe(
          search({
            cwd: input.anchor.workspaceRoot,
            host: input.anchor.host,
            onViewer: (viewer) => {
              login = viewer;
            },
            excludeRepositories: input.excludeRepositories,
            includeRepository,
            state: input.state,
            limit: input.state === "open" ? OPEN_LIST_LIMIT : PULL_REQUEST_SETTLED_LIST_LIMIT,
          }).pipe(Effect.map((rows) => rows.filter((row) => includeRepository(row.repository)))),
          (rows) =>
            rows.map((row) =>
              rowRead(input.anchor.provider, input.anchor.host, row.repository, row),
            ),
        )
        .pipe(
          Effect.flatMap(({ result: rows, observedAt }) =>
            Effect.gen(function* (): Effect.fn.Return<RawAuthoredRead> {
              if (login && account === authGeneration) {
                const { provider, host, workspaceRoot } = input.anchor;
                yield* Cache.set(viewerCache, viewerCacheKey(provider, host, workspaceRoot), login);
              }
              const viewer = login ?? (rows.length ? yield* readViewer(input.anchor) : null);
              return {
                ...empty,
                viewer,
                rows,
                failed: rows.length > 0 && viewer === null,
                observedAt,
                fetchedAtMs: yield* Clock.currentTimeMillis,
              };
            }),
          ),
          Effect.catch((error) =>
            // Workspace rows already report sign-in and missing CLI failures.
            error.reason === "unauthenticated" || error.reason === "missing-tool"
              ? Effect.succeed({ ...empty, failed: true })
              : Effect.succeed<RawAuthoredRead>({
                  ...empty,
                  failed: true,
                  error: {
                    projectId: input.anchor.projectId,
                    projectTitle: input.anchor.title,
                    // The search is not about any one repository, so there is
                    // none to name in the notice it fails into.
                    repository: null,
                    reason: error.reason,
                    detail: error.detail,
                  },
                }),
          ),
        );
    });

  const authoredCache = yield* Cache.makeWith<AuthoredKey, RawAuthoredRead>(
    (key) => fetchAuthored(key.input),
    {
      capacity: LIST_CACHE_CAPACITY,
      timeToLive: (exit, key) =>
        Exit.isSuccess(exit) && !exit.value.failed ? listTtl(key.input.state) : Duration.zero,
    },
  );

  const readAuthored = (input: AuthoredInput) =>
    Effect.gen(function* () {
      const key = new AuthoredKey(input);
      yield* Effect.annotateCurrentSpan({
        state: input.state,
        ...(yield* listCacheStatus(authoredCache, key)),
      });
      const read = yield* Cache.get(authoredCache, key);
      return { ...read, anchor: input.anchor };
    }).pipe(Effect.withSpan("PullRequestService.authoredSearch"));

  /**
   * Where a per-pull-request call runs: the project has to be one this build can
   * read pull requests from, since its checkout is what the host's tool is run
   * in. The repository rides along from the caller rather than being taken from
   * the project, because a pull request the viewer opened on a repository
   * nobody here has checked out is read through a project on the same host.
   */
  // One project's row and repository identity, not the whole shell snapshot:
  // that resolves every project's repository on each pull request read.
  const requireTarget = (
    operation: string,
    projectId: ProjectId,
    repository: string,
    expectedHost?: string,
  ) =>
    projections.getProjectShellById(projectId).pipe(
      Effect.mapError((error) => new PullRequestServiceError({ operation, detail: error.message })),
      Effect.flatMap((found) => {
        const project = Option.match(found, {
          onNone: () => null,
          onSome: (shell) => toPullRequestProject(shell, registry),
        });
        const provider = project === null ? null : registry.get(project.provider);
        if (project === null || provider === null) {
          return Effect.fail(
            new PullRequestServiceError({ operation, detail: FOREIGN_PULL_REQUEST_DETAIL }),
          );
        }
        if (expectedHost !== undefined) {
          const normalizedExpectedHost = canonicalSourceControlHost(expectedHost);
          if (
            normalizedExpectedHost === null ||
            normalizedExpectedHost !== project.host.toLowerCase()
          ) {
            return Effect.fail(
              new PullRequestServiceError({
                operation,
                detail: "This project now points to a different host. Refresh and try again.",
              }),
            );
          }
        }
        let resolvedRepository = repository.trim();
        if (project.provider === "azure-devops") {
          const projectRepoLower = project.repository.toLowerCase();
          const requestedLower = resolvedRepository.toLowerCase();
          if (requestedLower.includes("/")) {
            if (requestedLower !== projectRepoLower) {
              return Effect.fail(
                new PullRequestServiceError({
                  operation,
                  detail:
                    "This project now points to a different Azure DevOps repository. Refresh and try again.",
                }),
              );
            }
            resolvedRepository = project.repository;
          } else {
            const projectLeaf = project.repository.split("/").at(-1)?.toLowerCase() ?? "";
            if (requestedLower !== projectLeaf) {
              return Effect.fail(
                new PullRequestServiceError({
                  operation,
                  detail:
                    "This project now points to a different Azure DevOps repository. Refresh and try again.",
                }),
              );
            }
            // Normalize legacy bare Azure DevOps repository names (`tools`) to
            // the project's qualified `org/project/repo` so caches and
            // observations never split across legacy and upgraded callers.
            resolvedRepository = project.repository;
          }
        }
        return Effect.succeed<PullRequestTarget>({
          project,
          provider,
          repository: resolvedRepository,
        });
      }),
    );

  /** The target one reference names, guarded before it costs a host call. */
  const resolveReference = (operation: string, reference: PullRequestRef) =>
    requireTarget(operation, reference.projectId, reference.repository, reference.host);

  /** Where a provider call runs, for a target already resolved. */
  const repositoryRef = (target: PullRequestTarget) => ({
    cwd: target.project.workspaceRoot,
    host: target.project.host,
    repository: target.repository,
  });

  /**
   * The repository's own settings: whether the viewer may push, how the host
   * lets a pull request land, and what its default branch is. Shared per
   * `(provider, host, repository)` after the caller validates its project so
   * sibling projects pointing at the same remote share one host read.
   */
  const repositoryCache = yield* Cache.makeWith<
    string,
    ProviderRepositoryAccess,
    PullRequestServiceError
  >(
    (key) =>
      Effect.suspend(() => {
        const target = repositoryLookupTargetByKey.get(key);
        if (target === undefined) {
          return Effect.fail(
            new PullRequestServiceError({
              operation: "repository",
              detail: FOREIGN_PULL_REQUEST_DETAIL,
            }),
          );
        }
        return target.provider
          .getRepositoryAccess(repositoryRef(target))
          .pipe(Effect.mapError(asServiceError("repository")));
      }),
    {
      capacity: REPOSITORY_CACHE_CAPACITY,
      timeToLive: Exit.match({
        onSuccess: () => REPOSITORY_CACHE_TTL,
        onFailure: () => Duration.zero,
      }),
    },
  );

  const readRepositoryAccess = (target: PullRequestTarget) => {
    const key = repositoryCacheKey({
      provider: target.project.provider,
      host: target.project.host,
      repository: target.repository,
    });
    repositoryLookupTargetByKey.set(key, target);
    return Cache.get(repositoryCache, key);
  };

  const readWriteAccess = (project: PullRequestProject) => {
    if (!WRITE_ACCESS_HOSTS.has(project.provider)) {
      return Effect.succeed(undefined);
    }
    const providerApi = registry.get(project.provider);
    if (providerApi === null) {
      return Effect.succeed(undefined);
    }
    return readRepositoryAccess({
      project,
      provider: providerApi,
      repository: project.repository,
    }).pipe(
      Effect.map((access) => access.writeAccess),
      Effect.orElseSucceed(() => undefined),
    );
  };

  const activeLists = new Map<string, ListProgress>();
  const progressFor = (key: string) => {
    const existing = activeLists.get(key);
    if (existing) return existing;
    const progress: ListProgress = { readers: 0, projects: [], listeners: new Set() };
    activeLists.set(key, progress);
    return progress;
  };

  const loadList = Effect.fn("PullRequestService.load")(function* (
    key: PullRequestListCacheKey,
    progress: ListProgress,
  ) {
    const generation = listGeneration;
    const account = authGeneration;
    const projects = dedupeProjectsByRemote(yield* readProjects(key.projectId));
    const first = projects[0];
    if (first === undefined) {
      return {
        result: { viewer: null, entries: [], errors: [] } satisfies PullRequestListResult,
        ttlMs: Duration.toMillis(SHORT_LIST_TTL),
      } satisfies CachedPullRequestListEntry;
    }

    // The rows, write access, account-wide authored search, and (on merged
    // listings) local Git release tracks run together.
    const covered = new Set(
      projects.map((project) =>
        repositoryScopeKey(project.provider, project.host, project.repository),
      ),
    );
    const authoredAnchors = key.includeAuthored ? firstProjectPerHost(projects) : [];
    const listViewer = yield* Effect.cached(readViewer(first));
    yield* Effect.annotateCurrentSpan({ state: key.state, count: projects.length });
    // Git has its own concurrency limit. A slow remote must not occupy
    // a repository listing slot or delay the first lookup on a faster one.
    const scope = yield* Effect.scope;
    const git = yield* Semaphore.make(PROJECT_CONCURRENCY);
    let releaseFailed = false;
    const onRefreshFailure = () => {
      releaseFailed = true;
    };
    const [results, rawAuthored] = yield* Effect.all(
      [
        Effect.forEach(
          projects,
          (project, index) =>
            Effect.gen(function* () {
              const listing = Effect.gen(function* () {
                const result = yield* readProject({ project, state: key.state, generation });
                const release =
                  key.state === "merged" && result.entries.length > 0
                    ? yield* releaseTracker
                        .resolveForProject(
                          {
                            projectId: project.projectId,
                            workspaceRoot: project.workspaceRoot,
                            remoteName: project.remoteName,
                          },
                          { onRefreshFailure },
                        )
                        .pipe(
                          Effect.withSpan("PullRequestService.releaseLookup", {
                            attributes: { refresh: false },
                          }),
                          git.withPermits(1),
                          Effect.forkIn(scope),
                        )
                    : null;
                return { ...result, release };
              });
              // GitHub includes viewerPermission in the list. Older servers
              // and the CLI fallback still need the repository endpoint.
              const includesAccess = registry
                .get(project.provider)
                ?.listIncludesWriteAccess?.(project.host);
              const [result, parallelAccess] = yield* Effect.all(
                [listing, includesAccess ? Effect.succeed(undefined) : readWriteAccess(project)],
                { concurrency: 2 },
              );
              const access =
                includesAccess &&
                result.entries.some((entry) => entry.viewerWriteAccess === undefined)
                  ? yield* readWriteAccess(project)
                  : parallelAccess;
              const entries = result.entries.map((entry) => withWriteAccess(entry, access));
              // Merged rows need all the release tracks before the page can filter them.
              if (key.state !== "merged" && entries.length > 0) {
                const viewer = yield* listViewer;
                if (account === authGeneration) {
                  const event: ProjectProgress = { kind: "project", index, entries, viewer };
                  progress.projects.push(event);
                  for (const listener of progress.listeners) listener(event);
                }
              }
              return { ...result, entries };
            }),
          { concurrency: PROJECT_CONCURRENCY },
        ),
        authoredAnchors.length === 0
          ? Effect.succeed<ReadonlyArray<RawAuthoredRead>>([])
          : Effect.forEach(
              authoredAnchors,
              (anchor) =>
                readAuthored({
                  anchor,
                  state: key.state,
                  covered,
                  excludeRepositories: projects
                    .filter(
                      (project) =>
                        project.provider === anchor.provider && project.host === anchor.host,
                    )
                    .map((project) => project.repository),
                }),
              { concurrency: PROJECT_CONCURRENCY },
            ),
      ],
      { concurrency: 2 },
    );
    // A missing workspace repository can still have a successful search on its host.
    const viewer = rawAuthored[0]?.viewer ?? (yield* listViewer);

    const projectReleases: PullRequestProjectReleaseTrack[] = [];
    const classifiedResults =
      key.state === "merged"
        ? yield* Effect.forEach(
            results,
            (result) =>
              Effect.gen(function* () {
                let releaseState = result.release ? yield* Fiber.join(result.release) : null;
                if (releaseState === null) {
                  return result.entries;
                }

                const classifyAll = (state: ResolvedProjectReleaseState) =>
                  Effect.forEach(result.entries, (entry) => {
                    const candidateShas =
                      result.candidateShasByNumber.get(entry.number) ??
                      (entry.mergeCommitSha ? [entry.mergeCommitSha] : []);
                    if (entry.state !== "merged" || candidateShas.length === 0) {
                      return Effect.succeed(entry);
                    }
                    return state
                      .classify({
                        baseBranch: entry.baseBranch,
                        mergeCommitShas: candidateShas,
                      })
                      .pipe(
                        Effect.map((classified): PullRequestListEntry => ({
                          ...entry,
                          ...(classified.mergeCommitSha === undefined
                            ? {}
                            : { mergeCommitSha: classified.mergeCommitSha }),
                          ...(classified.release === undefined
                            ? {}
                            : { release: classified.release }),
                        })),
                      );
                  });

                let enriched = yield* classifyAll(releaseState);

                // If a recently merged PR's SHA was missing locally, allow one
                // cooldown-guarded remote refresh and re-classify.
                const missingShas = enriched.flatMap((entry) => {
                  if (
                    entry.state === "merged" &&
                    entry.baseBranch === releaseState!.track.defaultBranch &&
                    entry.release === undefined
                  ) {
                    const firstSha =
                      result.candidateShasByNumber.get(entry.number)?.[0] ?? entry.mergeCommitSha;
                    return firstSha ? [firstSha] : [];
                  }
                  return [];
                });
                if (missingShas.length > 0) {
                  const refreshed = yield* releaseTracker
                    .resolveForProject(
                      {
                        projectId: result.project.projectId,
                        workspaceRoot: result.project.workspaceRoot,
                        remoteName: result.project.remoteName,
                      },
                      { expectedShas: missingShas, onRefreshFailure },
                    )
                    .pipe(
                      Effect.withSpan("PullRequestService.releaseLookup", {
                        attributes: { refresh: true, count: missingShas.length },
                      }),
                      git.withPermits(1),
                    );
                  if (refreshed !== null && refreshed !== releaseState) {
                    releaseState = refreshed;
                    enriched = yield* classifyAll(releaseState);
                  }
                }

                projectReleases.push(releaseState.track);
                return enriched;
              }),
            { concurrency: PROJECT_CONCURRENCY },
          )
        : results.map((result) => result.entries);

    if (account !== authGeneration) {
      return yield* new PullRequestServiceError({
        operation: "list",
        detail: "The signed-in account changed. Refresh and try again.",
      });
    }
    const completedAtMs = yield* Clock.currentTimeMillis;
    const oldestFetchedAtMs = results.reduce(
      (oldest, result) => Math.min(oldest, result.fetchedAtMs),
      rawAuthored.reduce(
        (oldest, read) => Math.min(oldest, read.fetchedAtMs ?? completedAtMs),
        completedAtMs,
      ),
    );
    const partial =
      releaseFailed ||
      viewer === null ||
      results.some(
        (result) =>
          result.error !== null ||
          result.missingViewer ||
          (WRITE_ACCESS_HOSTS.has(result.project.provider) &&
            result.entries.some((entry) => entry.viewerWriteAccess === undefined)),
      ) ||
      rawAuthored.some((read) => read.failed);
    const ttlMs = Math.max(
      0,
      Math.min(
        Duration.toMillis(partial ? SHORT_LIST_TTL : listTtl(key.state)),
        oldestFetchedAtMs + Duration.toMillis(listTtl(key.state)) - completedAtMs,
      ),
    );

    const entries = classifiedResults.flat();
    const errors = results.flatMap((result) => (result.error === null ? [] : [result.error]));
    if (!key.includeAuthored) {
      return {
        result: {
          viewer,
          entries,
          errors,
          ...(projectReleases.length > 0 ? { projectReleases } : {}),
        } satisfies PullRequestListResult,
        ttlMs,
      } satisfies CachedPullRequestListEntry;
    }

    for (const authored of rawAuthored) {
      if (authored.observedAt === undefined || authored.rows.length === 0) {
        continue;
      }
      const rowsByRepository = new Map<string, Array<ProviderAuthoredChangeRequest>>();
      for (const row of authored.rows) {
        const list = rowsByRepository.get(row.repository);
        if (list !== undefined) {
          list.push(row);
        } else {
          rowsByRepository.set(row.repository, [row]);
        }
      }
      for (const [repository, rows] of rowsByRepository) {
        yield* rememberObservedPullRequests(
          { ...authored.anchor, repository },
          rows,
          authored.observedAt,
          generation,
        );
      }
    }

    const authoredEntries = rawAuthored.flatMap((result) =>
      result.rows.map((row) =>
        toEntry({
          project: result.anchor,
          row,
          viewer: result.viewer,
          origin: "authored",
          repository: row.repository,
          ...(row.viewerCanWrite === undefined ? {} : { viewerCanWrite: row.viewerCanWrite }),
          ...(result.observedAt === undefined ? {} : { observedAt: result.observedAt }),
        }),
      ),
    );

    return {
      result: {
        viewer,
        entries: [...entries, ...authoredEntries],
        errors: [
          ...errors,
          ...rawAuthored.flatMap((result) => (result.error === null ? [] : [result.error])),
        ],
        ...(projectReleases.length > 0 ? { projectReleases } : {}),
      } satisfies PullRequestListResult,
      ttlMs,
    } satisfies CachedPullRequestListEntry;
  }, Effect.scoped);

  /** Names a release bucket's commits across projects; the tracker holds them between reads. */
  const readBucketId = (projectId: ProjectId | undefined, release: PullRequestReleaseChannel) =>
    readProjects(projectId).pipe(
      Effect.flatMap((projects) =>
        Effect.forEach(
          dedupeProjectsByRemote(projects),
          (project) =>
            releaseTracker.resolveForProject({
              projectId: project.projectId,
              workspaceRoot: project.workspaceRoot,
              remoteName: project.remoteName,
            }),
          { concurrency: PROJECT_CONCURRENCY },
        ),
      ),
      Effect.map((states) =>
        pullRequestReleaseBucketId(
          states.flatMap((state) => (state === null ? [] : [state.track])),
          release,
        ),
      ),
    );

  /**
   * One release bucket in full. Git says which commits are in it and when they
   * landed, the host is asked about that span, and the commits decide which of
   * its rows belong. The rows are settled history, so they are not published as
   * observations, which would push live pull requests out of that record.
   */
  const loadReleaseList = Effect.fn("PullRequestService.loadRelease")(function* (
    key: PullRequestListCacheKey,
    release: PullRequestReleaseChannel,
  ) {
    const account = authGeneration;
    const projects = dedupeProjectsByRemote(yield* readProjects(key.projectId));
    yield* Effect.annotateCurrentSpan({ release, count: projects.length });
    let partial = false;
    const reads = yield* Effect.forEach(
      projects,
      (project) =>
        Effect.gen(function* () {
          const provider = registry.get(project.provider);
          const releases = yield* releaseTracker.resolveForProject(
            {
              projectId: project.projectId,
              workspaceRoot: project.workspaceRoot,
              remoteName: project.remoteName,
            },
            {
              onRefreshFailure: () => {
                partial = true;
              },
            },
          );
          const bucket =
            releases === null
              ? null
              : yield* releases.readBucket(release).pipe(
                  Effect.mapError(
                    () =>
                      new PullRequestProviderError({
                        provider: project.provider,
                        operation: "list",
                        reason: "failed",
                        detail: "Git could not list the commits in this release.",
                      }),
                  ),
                );
          if (provider === null || releases === null || bucket === null) return null;

          const observedAt = DateTime.formatIso(yield* DateTime.now);
          const [listing, viewer, access] = yield* Effect.all(
            [
              provider.listMergedChangeRequests({
                cwd: project.workspaceRoot,
                host: project.host,
                repository: project.repository,
                baseBranch: releases.track.defaultBranch,
                mergedSince: bucket.mergedSince,
                mergedUntil: bucket.mergedUntil,
                limit: PULL_REQUEST_RELEASE_LIST_LIMIT,
              }),
              readViewer(project),
              readWriteAccess(project),
            ],
            { concurrency: 3 },
          );
          const entries = listing.rows.flatMap((row): ReadonlyArray<PullRequestListEntry> => {
            const placed = bucket.place(row.mergeCommitShas ?? []);
            if (placed === null) return [];
            const entry = toEntry({ project, row, viewer, origin: "workspace", observedAt });
            return [{ ...withWriteAccess(entry, access), ...placed }];
          });
          // A row for every commit is all there is, wherever the host stopped.
          return { viewer, capped: listing.capped && entries.length < bucket.commitCount, entries };
        }).pipe(
          Effect.catch((error) => {
            partial = true;
            return Effect.succeed({ error: toProjectError(project, error) });
          }),
        ),
      { concurrency: PROJECT_CONCURRENCY },
    );
    if (account !== authGeneration) {
      return yield* new PullRequestServiceError({
        operation: "list",
        detail: "The signed-in account changed. Refresh and try again.",
      });
    }

    const listings = reads.flatMap((read) => (read === null || "error" in read ? [] : [read]));
    return {
      result: {
        viewer: listings.find((listing) => listing.viewer !== null)?.viewer ?? null,
        entries: listings.flatMap((listing) => listing.entries),
        errors: reads.flatMap((read) => (read !== null && "error" in read ? [read.error] : [])),
        ...(listings.some((listing) => listing.capped) ? { releaseListCapped: true } : {}),
      } satisfies PullRequestListResult,
      ttlMs: Duration.toMillis(partial ? SHORT_LIST_TTL : listTtl("merged")),
    } satisfies CachedPullRequestListEntry;
  });

  const listCache = yield* Cache.makeWith<
    string,
    CachedPullRequestListEntry,
    PullRequestServiceError
  >(
    (key: string) => {
      const parsed = parseListCacheKey(key);
      return parsed.release === undefined
        ? loadList(parsed, progressFor(key))
        : loadReleaseList(parsed, parsed.release);
    },
    {
      capacity: LIST_CACHE_CAPACITY,
      timeToLive: Exit.match({
        onSuccess: (entry) => Duration.millis(entry.ttlMs),
        onFailure: () => Duration.zero,
      }),
    },
  );

  // All callers on a cache miss share one read. Replay finished projects to
  // a page that joins after another window has already started the load.
  const readList = (key: string, input: PullRequestListInput, onProject?: ProjectListener) =>
    Effect.gen(function* () {
      // The cache can evict or invalidate a pending read without interrupting it.
      // A new load for the same key must publish to a separate set of readers.
      const status = yield* listCacheStatus(listCache, key);
      yield* Effect.annotateCurrentSpan({
        state: input.state,
        force: input.force === true,
        ...status,
      });
      if (!status.cacheHit && !status.cacheJoin) activeLists.delete(key);
      const progress = progressFor(key);
      progress.readers++;
      if (onProject) {
        for (const project of progress.projects) onProject(project);
        progress.listeners.add(onProject);
      }
      return yield* Cache.get(listCache, key).pipe(
        Effect.map((entry) => entry.result),
        Effect.ensuring(
          Effect.sync(() => {
            if (onProject) progress.listeners.delete(onProject);
            if (--progress.readers === 0 && activeLists.get(key) === progress)
              activeLists.delete(key);
          }),
        ),
      );
    });

  /**
   * Detail reads owed a fresh read of every part (`fresh` on the provider),
   * marked by a forced read and taken by the read that answers it.
   */
  const freshDetailKeys = yield* Ref.make<ReadonlySet<string>>(new Set());

  const loadDetail = Effect.fn("PullRequestService.loadDetail")(function* (
    key: PullRequestCacheKey,
  ) {
    // Taken before anything else is awaited, so a read already under way when
    // the forced one was asked for cannot take its mark.
    const fresh = yield* Ref.modify(freshDetailKeys, (keys): [boolean, ReadonlySet<string>] => {
      const cacheKey = pullRequestCacheKey(key);
      if (!keys.has(cacheKey)) return [false, keys];
      const rest = new Set(keys);
      rest.delete(cacheKey);
      return [true, rest];
    });
    const target = yield* requireTarget("detail", key.projectId, key.repository, key.host);
    const generation = listGeneration;
    // None of the three needs what another one says.
    const [viewer, repository, { result: row, observedAt }] = yield* Effect.all(
      [
        readViewer(target.project),
        readRepositoryAccess(target),
        observations
          .observe(
            target.provider.getChangeRequest({
              ...repositoryRef(target),
              number: key.number,
              ...(fresh ? { fresh: true } : {}),
            }),
            (detail) => [
              detailRead(target.project.provider, target.project.host, target.repository, detail),
            ],
          )
          .pipe(Effect.mapError(asServiceError("detail"))),
      ],
      { concurrency: "unbounded" },
    );
    yield* rememberObservedPullRequests(
      { ...target.project, repository: target.repository },
      [row],
      observedAt,
      generation,
    );
    return toDetail({
      target,
      row,
      viewer,
      repository,
      observedAt,
      capabilities: target.provider.capabilities,
    });
  });

  const loadActivity = Effect.fn("PullRequestService.loadActivity")(function* (
    key: PullRequestCacheKey,
  ) {
    const target = yield* requireTarget("activity", key.projectId, key.repository, key.host);
    return yield* target.provider
      .getChangeRequestActivity({ ...repositoryRef(target), number: key.number })
      .pipe(Effect.mapError(asServiceError("activity")));
  });

  const detailCache = yield* Cache.make({
    capacity: PULL_REQUEST_CACHE_CAPACITY,
    timeToLive: DETAIL_CACHE_TTL,
    lookup: (key: string) => loadDetail(parsePullRequestCacheKey(key)),
  });

  const loadDiff = Effect.fn("PullRequestService.loadDiff")(function* (key: PullRequestCacheKey) {
    const target = yield* requireTarget("diff", key.projectId, key.repository, key.host);
    yield* requireCapability({
      operation: "diff",
      allowed: target.provider.capabilities.diff,
      detail: "This host cannot show a diff.",
    });
    const cachedDetail = yield* Cache.getOption(detailCache, pullRequestCacheKey(key)).pipe(
      Effect.catch(() => Effect.succeed(Option.none<PullRequestDetail>())),
    );
    const headSha = Option.isSome(cachedDetail) ? cachedDetail.value.headSha : undefined;
    const rawDiff = yield* target.provider
      .getDiff({ ...repositoryRef(target), number: key.number })
      .pipe(Effect.mapError(asServiceError("diff")));
    // Prefer the head SHA reported by the diff itself so inline review drafts
    // stay pinned to the exact commit/iteration whose patch is being rendered.
    const resolvedHeadSha = rawDiff.headSha ?? headSha;
    return resolvedHeadSha === undefined ? rawDiff : { ...rawDiff, headSha: resolvedHeadSha };
  });

  const activityCache = yield* Cache.make({
    capacity: PULL_REQUEST_CACHE_CAPACITY,
    timeToLive: ACTIVITY_CACHE_TTL,
    lookup: (key: string) => loadActivity(parsePullRequestCacheKey(key)),
  });

  const diffCache = yield* Cache.make({
    capacity: PULL_REQUEST_CACHE_CAPACITY,
    timeToLive: DIFF_CACHE_TTL,
    lookup: (key: string) => loadDiff(parsePullRequestCacheKey(key)),
  });

  /** Validates the reference, then serves the read through its cache. */
  const cachedRead = <A>(input: {
    readonly operation: string;
    readonly cache: Cache.Cache<string, A, PullRequestServiceError>;
    readonly reference: PullRequestRef;
    readonly force: boolean;
    /** What else a forced read drops, for a read that folds in another cache. */
    readonly alsoInvalidate?: (target: PullRequestTarget) => Effect.Effect<void>;
    /** A cached read the caller already knows is out of date, dropped and read again. */
    readonly outdated?: (cached: A) => boolean;
    /** Runs when `outdated` drops a cached entry (e.g. a newer head commit arrived). */
    readonly onOutdated?: (target: PullRequestTarget) => Effect.Effect<void>;
  }) =>
    resolveReference(input.operation, input.reference).pipe(
      Effect.flatMap((target) => {
        const key = pullRequestCacheKey({
          projectId: target.project.projectId,
          host: target.project.host,
          repository: target.repository,
          number: input.reference.number,
        });
        const outdated = input.outdated;
        return (
          input.force
            ? // What goes with the read first: the read that replaces this one
              // may start the moment the cached one is dropped.
              (input.alsoInvalidate?.(target) ?? Effect.void).pipe(
                Effect.andThen(Cache.invalidate(input.cache, key)),
              )
            : outdated
              ? Cache.invalidateWhen(input.cache, key, outdated).pipe(
                  Effect.flatMap((invalidated) =>
                    invalidated && input.onOutdated ? input.onOutdated(target) : Effect.void,
                  ),
                )
              : Effect.void
        ).pipe(Effect.andThen(Cache.get(input.cache, key)));
      }),
    );

  const lookup = Effect.fn("PullRequestService.lookup")(function* (input: PullRequestLookupInput) {
    yield* Effect.annotateCurrentSpan({
      input_count: input.items.length,
      force: input.force === true,
    });
    const target = yield* requireTarget("lookup", input.projectId, input.repository, input.host);
    const host = target.provider.lookupChangeRequests;
    if (host === undefined) {
      yield* Effect.annotateCurrentSpan({ cache_hits: 0, in_flight_joins: 0, provider_count: 0 });
      return { supported: false, answers: [] } satisfies PullRequestLookupResult;
    }
    const repositoryKey = lookupRepositoryKey(target.project, target.repository);
    const items = [
      ...new Map(input.items.map((item) => [lookupItemKey(repositoryKey, item), item])).values(),
    ];
    const nowMs = yield* Clock.currentTimeMillis;
    // One atomic look at the answers and at what is in flight: each item is
    // known already, being read by someone else, or this caller's to read.
    const claim = Ref.modify(lookupStateRef, (state): [LookupClaim, LookupState] => {
      const known = new Map<string, LookupCacheEntry>();
      const awaiting = new Map<string, Deferred.Deferred<LookupCacheEntry | undefined>>();
      const mine = new Map<string, PullRequestLookupItem>();
      const inFlight = new Map(state.inFlight);
      const discarded = input.force ? new Map(state.answers) : undefined;
      for (const item of items) {
        const key = lookupItemKey(repositoryKey, item);
        const entry = state.answers.get(key);
        discarded?.delete(key);
        const pending = inFlight.get(key);
        if (!input.force && entry !== undefined && entry.expiresAtMs > nowMs) {
          known.set(key, entry);
        } else if (!input.force && pending !== undefined) {
          awaiting.set(key, pending.deferred);
        } else {
          mine.set(key, item);
          inFlight.set(key, {
            startedAtMs: nowMs,
            deferred: Deferred.makeUnsafe<LookupCacheEntry | undefined>(),
          });
        }
      }
      // GitHub reads all the numbers in one GraphQL request. When one needs
      // a host read, refresh the others at half pace so their polls line up.
      // Keep the cached answer as a fallback if the host fails.
      if (mine.size > 0 && target.project.provider === "github") {
        for (const item of items) {
          if (!("number" in item)) continue;
          const key = lookupItemKey(repositoryKey, item);
          const entry = known.get(key);
          if (
            entry?.pullRequest?.state !== "open" ||
            inFlight.has(key) ||
            nowMs - entry.answeredAtMs < PULL_REQUEST_LOOKUP_SHARED_TTL_MS / 2
          )
            continue;
          mine.set(key, item);
          inFlight.set(key, {
            startedAtMs: nowMs,
            deferred: Deferred.makeUnsafe<LookupCacheEntry | undefined>(),
          });
        }
      }
      return [
        { generation: state.generation, known, awaiting, mine, inFlight },
        mine.size === 0 ? state : { ...state, answers: discarded ?? state.answers, inFlight },
      ];
    });

    // A host that fails answers nothing this time; what is already known
    // still goes back, and the caller asks again later.
    const readClaimed = (claimed: LookupClaim) =>
      Effect.gen(function* () {
        // Count each unique item once. A number refreshed alongside a miss
        // also has a cached fallback in known.
        yield* Effect.annotateCurrentSpan({
          cache_hits: items.length - claimed.mine.size - claimed.awaiting.size,
          in_flight_joins: claimed.awaiting.size,
          provider_count: claimed.mine.size,
        });
        const answered = new Map<string, LookupCacheEntry>();
        if (claimed.mine.size === 0) {
          return answered;
        }
        const mine = [...claimed.mine.values()];
        const read = yield* observations
          .observe(
            host({
              ...repositoryRef(target),
              numbers: mine.flatMap((item) => ("number" in item ? [item.number] : [])),
              branches: mine.flatMap((item) => ("branch" in item ? [item.branch] : [])),
            }),
            (answers) =>
              [...answers.numbers.values(), ...answers.branches.values()].flatMap((row) =>
                row === null
                  ? []
                  : [rowRead(target.project.provider, target.project.host, target.repository, row)],
              ),
          )
          .pipe(
            Effect.catch((error) =>
              Effect.logWarning("Pull request lookup failed", {
                provider: error.provider,
                detail: error.detail,
              }).pipe(Effect.as(null)),
            ),
          );
        const answeredAtMs = yield* Clock.currentTimeMillis;
        for (const [key, item] of read === null ? [] : claimed.mine) {
          const row = read === null ? undefined : lookupAnswerFor(read.result, item);
          if (row === undefined) {
            continue;
          }
          const pullRequest = row === null ? null : toLookupEntry(row);
          answered.set(key, {
            pullRequest,
            answeredAtMs,
            ...(read === null ? {} : { observedAt: read.observedAt }),
            expiresAtMs: lookupExpiresAtMs(item, pullRequest, answeredAtMs),
          });
        }
        return answered;
      });

    // Whatever happens to the read, the items this caller took are released
    // and their waiters answered, so nobody waits on them for good.
    const release = (claimed: LookupClaim, answered: ReadonlyMap<string, LookupCacheEntry>) =>
      Effect.gen(function* () {
        const { deferreds, stale } = yield* Ref.modify(
          lookupStateRef,
          (
            state,
          ): [
            {
              readonly deferreds: Array<
                readonly [string, Deferred.Deferred<LookupCacheEntry | undefined>]
              >;
              readonly stale: boolean;
            },
            LookupState,
          ] => {
            const stale = state.generation !== claimed.generation;
            const deferreds = [...claimed.mine.keys()].flatMap((key) => {
              const deferred = claimed.inFlight.get(key)?.deferred;
              return deferred === undefined ? [] : [[key, deferred] as const];
            });
            if (stale) {
              return [{ deferreds, stale: true }, state];
            }
            const inFlight = new Map(state.inFlight);
            const current = new Map(answered);
            for (const [key, deferred] of deferreds) {
              if (inFlight.get(key)?.deferred === deferred) {
                inFlight.delete(key);
              } else {
                // A newer observation or a forced read superseded this one.
                current.delete(key);
              }
            }
            return [
              { deferreds, stale: false },
              {
                generation: state.generation,
                answers:
                  current.size === 0 ? state.answers : storeLookupAnswers(state.answers, current),
                inFlight,
              },
            ];
          },
        );
        for (const [key, deferred] of deferreds) {
          yield* Deferred.succeed(deferred, stale ? undefined : answered.get(key));
        }
      });

    // Taking the items and arming their release happen with no interruption in
    // between; only the host read itself can be cut short.
    const { claimed, answered } = yield* Effect.uninterruptibleMask((restore) =>
      claim.pipe(
        Effect.flatMap((claimed) =>
          restore(readClaimed(claimed)).pipe(
            Effect.onExit((exit) =>
              release(claimed, Exit.isSuccess(exit) ? exit.value : new Map()),
            ),
            Effect.map((answered) => ({ claimed, answered })),
          ),
        ),
      ),
    );
    const waitedFor = new Map<string, LookupCacheEntry>();
    for (const [key, deferred] of claimed.awaiting) {
      const entry = yield* Deferred.await(deferred);
      if (entry !== undefined) {
        waitedFor.set(key, entry);
      }
    }
    const now = yield* Clock.currentTimeMillis;
    const answers = items.flatMap((item): PullRequestLookupAnswer[] => {
      const key = lookupItemKey(repositoryKey, item);
      const entry = answered.get(key) ?? waitedFor.get(key) ?? claimed.known.get(key);
      return entry === undefined
        ? []
        : [
            {
              item,
              pullRequest: entry.pullRequest,
              answeredAt: DateTime.formatIso(DateTime.makeUnsafe(entry.answeredAtMs)),
              ...(now > entry.answeredAtMs ? { cacheAgeMs: now - entry.answeredAtMs } : {}),
              ...(entry.observedAt === undefined ? {} : { observedAt: entry.observedAt }),
            },
          ];
    });
    return { supported: true, answers } satisfies PullRequestLookupResult;
  });

  /** Everything cached about one pull request's own reads. */
  const invalidatePullRequest = (target: PullRequestTarget, number: number) =>
    Effect.gen(function* () {
      const key = pullRequestCacheKey({
        projectId: target.project.projectId,
        host: target.project.host,
        repository: target.repository,
        number,
      });
      listGeneration++;
      observations.discardOpenLists();
      yield* Cache.invalidate(detailCache, key);
      yield* Cache.invalidate(activityCache, key);
      hostViewedFilesCache.delete(hostViewedFilesCacheKey(target, number));
      yield* Ref.update(lookupStateRef, (state) => ({
        ...state,
        answers: dropLookupAnswersFor(
          state.answers,
          lookupRepositoryKey(target.project, target.repository),
          number,
        ),
      }));
    });

  /**
   * The method the host will accept: the caller's when the repository allows it,
   * the repository's first allowed one otherwise. Refusing here keeps a
   * disallowed merge from reaching the host at all.
   */
  const resolveMergeMethod = (
    target: PullRequestTarget,
    requested: PullRequestMergeMethod | undefined,
  ) =>
    readRepositoryAccess(target).pipe(
      Effect.flatMap((repository) => {
        const method = requested ?? repository.mergeMethods[0];
        if (method === undefined) {
          return Effect.fail(
            new PullRequestServiceError({
              operation: "runAction",
              detail: "This repository does not allow any merge method.",
            }),
          );
        }
        return repository.mergeMethods.includes(method)
          ? Effect.succeed(method)
          : Effect.fail(
              new PullRequestServiceError({
                operation: "runAction",
                detail: `This repository does not allow a ${method} merge.`,
              }),
            );
      }),
    );

  /**
   * A forced detail read is also how the repository's settings are refreshed.
   * A caller that knows the branch was just pushed names the commit, and a
   * cached read of another head is read again without touching anything else.
   */
  const readDetail = (input: PullRequestDetailInput) => {
    const expectedHeadSha = input.expectedHeadSha;
    return cachedRead({
      operation: "detail",
      cache: detailCache,
      reference: input,
      force: input.force === true,
      ...(expectedHeadSha === undefined
        ? {}
        : {
            outdated: (cached: PullRequestDetail) =>
              cached.headSha !== undefined && !sameCommitSha(cached.headSha, expectedHeadSha),
            onOutdated: (target: PullRequestTarget) =>
              Cache.invalidate(
                diffCache,
                pullRequestCacheKey({
                  projectId: target.project.projectId,
                  host: target.project.host,
                  repository: target.repository,
                  number: input.number,
                }),
              ).pipe(
                Effect.andThen(
                  Effect.sync(() => {
                    hostViewedFilesCache.delete(hostViewedFilesCacheKey(target, input.number));
                  }),
                ),
              ),
          }),
      alsoInvalidate: (target) =>
        Cache.invalidate(
          repositoryCache,
          repositoryCacheKey({
            provider: target.project.provider,
            host: target.project.host,
            repository: target.repository,
          }),
        ).pipe(
          Effect.andThen(
            Ref.update(freshDetailKeys, (keys) =>
              new Set(keys).add(
                pullRequestCacheKey({
                  projectId: target.project.projectId,
                  host: target.project.host,
                  repository: target.repository,
                  number: input.number,
                }),
              ),
            ),
          ),
        ),
    });
  };

  /** A write that changes what a list row says drops every cached listing. */
  const invalidateAfterWrite = (input: {
    readonly target: PullRequestTarget;
    readonly number: number;
    readonly lists: boolean;
  }) =>
    invalidatePullRequest(input.target, input.number).pipe(
      Effect.andThen(
        input.lists
          ? Cache.invalidateAll(projectListCache).pipe(
              Effect.andThen(Cache.invalidateAll(authoredCache)),
              Effect.andThen(Cache.invalidateAll(listCache)),
            )
          : Effect.void,
      ),
    );

  return PullRequestService.of({
    list: (input, onProject) =>
      Effect.suspend(() => {
        const release = input.state === "merged" ? input.release : undefined;
        const listKey = {
          state: input.state,
          includeAuthored: release === undefined && input.includeAuthored !== false,
          ...(input.projectId === undefined ? {} : { projectId: input.projectId }),
        };
        const key =
          release === undefined
            ? Effect.succeed(listCacheKey(listKey))
            : readBucketId(input.projectId, release).pipe(
                Effect.map((bucketId) => listCacheKey({ ...listKey, release, bucketId })),
              );
        const invalidateReleases =
          input.force === true && input.state === "merged"
            ? readProjects(input.projectId).pipe(
                Effect.flatMap((projects) => releaseTracker.invalidateProjects(projects)),
                Effect.ignore,
              )
            : Effect.void;
        return invalidateReleases.pipe(
          Effect.andThen(
            input.force === true
              ? Effect.gen(function* () {
                  listGeneration++;
                  observations.discardOpenLists();
                  const projects = yield* readProjects(input.projectId).pipe(
                    Effect.orElseSucceed((): ReadonlyArray<PullRequestProject> => []),
                  );
                  if (projects.length === 0) {
                    yield* Cache.invalidateAll(projectListCache);
                  } else {
                    for (const project of projects) {
                      yield* Cache.invalidate(
                        projectListCache,
                        projectListCacheKey(
                          project.provider,
                          project.host,
                          project.repository,
                          input.state,
                        ),
                      );
                    }
                  }
                  for (const cached of Array.from(yield* Cache.keys(authoredCache))) {
                    if (cached.input.state === input.state)
                      yield* Cache.invalidate(authoredCache, cached);
                  }
                  for (const cached of Array.from(yield* Cache.keys(listCache))) {
                    if (parseListCacheKey(cached).state === input.state)
                      yield* Cache.invalidate(listCache, cached);
                  }
                })
              : Effect.void,
          ),
          Effect.andThen(key),
          Effect.flatMap((resolvedKey) => readList(resolvedKey, input, onProject)),
        );
      }),
    lookup,
    detail: readDetail,
    activity: (input) =>
      cachedRead({
        operation: "activity",
        cache: activityCache,
        reference: input,
        force: input.force === true,
      }),
    diff: (input) =>
      Effect.gen(function* () {
        const target = yield* resolveReference("diff", input);
        yield* requireCapability({
          operation: "diff",
          allowed: target.provider.capabilities.diff,
          detail: "This host cannot show a diff.",
        });
        const key = pullRequestCacheKey({
          projectId: target.project.projectId,
          host: target.project.host,
          repository: target.repository,
          number: input.number,
        });
        const rawDiffEffect = (
          input.force === true ? Cache.invalidate(diffCache, key) : Effect.void
        ).pipe(Effect.andThen(Cache.get(diffCache, key)));

        const hostGetViewedFiles = target.provider.getViewedFiles;
        if (hostGetViewedFiles) {
          const cacheKey = hostViewedFilesCacheKey(target, input.number);
          const nowMs = yield* Clock.currentTimeMillis;
          const cached = input.force === true ? undefined : hostViewedFilesCache.get(cacheKey);
          const freshEnough =
            cached !== undefined && nowMs - cached.readAtMs < Duration.toMillis(DIFF_CACHE_TTL);

          const readGeneration = authGeneration;
          const hostViewedEffect = freshEnough
            ? Effect.succeed(cached)
            : hostGetViewedFiles({
                ...repositoryRef(target),
                number: input.number,
              }).pipe(
                Effect.map((result) => {
                  const entry = {
                    files: new Map(result.files),
                    complete: result.complete,
                    readAtMs: nowMs,
                  };
                  if (authGeneration === readGeneration) {
                    storeHostViewedFiles(cacheKey, entry);
                  }
                  return entry;
                }),
                // Degrade gracefully when the viewed-state GraphQL call fails so
                // the diff remains readable.
                Effect.catch(() => Effect.succeed(null)),
              );

          const [rawDiff, hostRead] = yield* Effect.all([rawDiffEffect, hostViewedEffect], {
            concurrency: 2,
          });
          const wireDiff: PullRequestDiffResult = {
            patch: rawDiff.patch,
            truncated: rawDiff.truncated,
            ...(rawDiff.headSha === undefined ? {} : { headSha: rawDiff.headSha }),
          };
          if (hostRead === null) {
            return wireDiff;
          }

          const fileDigests = extractPullRequestDiffFileDigests(rawDiff.patch, {
            truncated: rawDiff.truncated,
            partialLastFile: rawDiff.partialLastFile === true,
          });
          const viewedFiles: PullRequestFileViewedEntry[] = [];
          for (const [filePath, state] of hostRead.files) {
            viewedFiles.push({
              path: filePath,
              state,
              digest: fileDigests.get(filePath) ?? null,
            });
          }
          return {
            ...wireDiff,
            viewedFiles,
            viewedStateSource: "host" as const,
          } satisfies PullRequestDiffResult;
        }

        const [rawDiff, stored] = yield* Effect.all(
          [
            rawDiffEffect,
            viewedFilesStore.listForPullRequest({
              provider: target.project.provider,
              scopeKey: viewedFilesScopeKey(target),
              number: input.number,
            }),
          ],
          { concurrency: 2 },
        );
        const wireDiff: PullRequestDiffResult = {
          patch: rawDiff.patch,
          truncated: rawDiff.truncated,
          ...(rawDiff.headSha === undefined ? {} : { headSha: rawDiff.headSha }),
        };
        const fileDigests = extractPullRequestDiffFileDigests(rawDiff.patch, {
          truncated: rawDiff.truncated,
          partialLastFile: rawDiff.partialLastFile === true,
        });
        const viewedFiles: PullRequestFileViewedEntry[] = [];
        for (const [filePath, digest] of fileDigests) {
          if (digest === null) {
            viewedFiles.push({ path: filePath, state: "unviewed", digest: null });
            continue;
          }
          const saved = stored.get(filePath);
          const state: PullRequestFileViewedState =
            saved === undefined
              ? "unviewed"
              : saved.patchDigest === digest
                ? "viewed"
                : "dismissed";
          viewedFiles.push({ path: filePath, state, digest });
        }
        return {
          ...wireDiff,
          viewedFiles,
          viewedStateSource: "local" as const,
        } satisfies PullRequestDiffResult;
      }),
    setFileViewed: (input) =>
      Effect.gen(function* () {
        const target = yield* resolveReference("setFileViewed", input);
        yield* requireCapability({
          operation: "setFileViewed",
          allowed: target.provider.capabilities.diff,
          detail: "This host cannot show a diff.",
        });

        const hostSetFileViewed = target.provider.setFileViewed;
        if (hostSetFileViewed) {
          if (input.viewed) {
            const diffKey = pullRequestCacheKey({
              projectId: target.project.projectId,
              host: target.project.host,
              repository: target.repository,
              number: input.number,
            });
            const cachedDiff = yield* Cache.getOption(diffCache, diffKey);
            if (Option.isSome(cachedDiff)) {
              const digests = extractPullRequestDiffFileDigests(cachedDiff.value.patch, {
                truncated: cachedDiff.value.truncated,
                partialLastFile: cachedDiff.value.partialLastFile === true,
              });
              if (digests.has(input.path)) {
                const currentDigest = digests.get(input.path) ?? null;
                if (currentDigest === null) {
                  return yield* Effect.fail(
                    new PullRequestServiceError({
                      operation: "setFileViewed",
                      detail:
                        "Cannot mark this file viewed because its full diff could not be shown.",
                    }),
                  );
                }
                if (input.fileDigest !== undefined && currentDigest !== input.fileDigest) {
                  return yield* Effect.fail(
                    new PullRequestServiceError({
                      operation: "setFileViewed",
                      detail:
                        "This file changed since you loaded the diff. Refresh to review the latest changes.",
                    }),
                  );
                }
              }
            }
          }

          yield* hostSetFileViewed({
            ...repositoryRef(target),
            number: input.number,
            path: input.path,
            viewed: input.viewed,
          }).pipe(Effect.mapError(asServiceError("setFileViewed")));

          const cacheKey = hostViewedFilesCacheKey(target, input.number);
          const nextState: PullRequestFileViewedState = input.viewed ? "viewed" : "unviewed";
          const cached = hostViewedFilesCache.get(cacheKey);
          if (cached !== undefined) {
            cached.files.set(input.path, nextState);
          }
          return {
            path: input.path,
            state: nextState,
            source: "host" as const,
          } satisfies PullRequestSetFileViewedResult;
        }

        const scopeKey = viewedFilesScopeKey(target);
        if (!input.viewed) {
          yield* viewedFilesStore.clearViewed({
            provider: target.project.provider,
            scopeKey,
            number: input.number,
            filePath: input.path,
          });
          return {
            path: input.path,
            state: "unviewed" as const,
            source: "local" as const,
          } satisfies PullRequestSetFileViewedResult;
        }

        let digest = input.fileDigest ?? null;
        if (digest === null) {
          const cacheKey = pullRequestCacheKey({
            projectId: target.project.projectId,
            host: target.project.host,
            repository: target.repository,
            number: input.number,
          });
          const cachedDiff = yield* Cache.getOption(diffCache, cacheKey);
          if (Option.isSome(cachedDiff)) {
            const digests = extractPullRequestDiffFileDigests(cachedDiff.value.patch, {
              truncated: cachedDiff.value.truncated,
              partialLastFile: cachedDiff.value.partialLastFile === true,
            });
            digest = digests.get(input.path) ?? null;
          }
        }
        if (digest === null) {
          return yield* Effect.fail(
            new PullRequestServiceError({
              operation: "setFileViewed",
              detail:
                "Cannot mark this file viewed because its diff content could not be fingerprinted.",
            }),
          );
        }

        const nowMs = yield* Clock.currentTimeMillis;
        yield* viewedFilesStore.setViewed({
          provider: target.project.provider,
          scopeKey,
          number: input.number,
          filePath: input.path,
          patchDigest: digest,
          viewedAt: DateTime.formatIso(DateTime.makeUnsafe(nowMs)),
        });
        return {
          path: input.path,
          state: "viewed" as const,
          source: "local" as const,
        } satisfies PullRequestSetFileViewedResult;
      }),
    comment: (input) =>
      Effect.gen(function* () {
        const target = yield* resolveReference("comment", input);
        yield* requireCapability({
          operation: "comment",
          allowed: target.provider.capabilities.comment,
          detail: "This host cannot take a comment.",
        });

        const result = yield* target.provider
          .comment({ ...repositoryRef(target), number: input.number, body: input.body })
          .pipe(Effect.mapError(asServiceError("comment")));

        // The comment is now part of this pull request and of every listing's
        // updated time, so nothing cached about it is still true.
        yield* invalidateAfterWrite({ target, number: input.number, lists: true });
        return result;
      }),
    runAction: (input) =>
      Effect.gen(function* () {
        const target = yield* resolveReference("runAction", input);
        const capabilities = target.provider.capabilities;
        yield* requireCapability({
          operation: "runAction",
          allowed: capabilities.actions.includes(input.action),
          detail: `This host cannot ${input.action.replace(/-/g, " ")} a pull request.`,
        });

        const needsMergeMethod = input.action === "merge" || input.action === "enable-auto-merge";
        const mergeMethod = needsMergeMethod
          ? yield* resolveMergeMethod(target, input.mergeMethod)
          : undefined;

        if (input.action === "update-branch" && input.updateMethod !== undefined) {
          yield* requireCapability({
            operation: "runAction",
            allowed: capabilities.updateMethods.includes(input.updateMethod),
            detail: `This host cannot update a branch by ${input.updateMethod}.`,
          });
        }

        const key = pullRequestCacheKey({
          projectId: target.project.projectId,
          host: target.project.host,
          repository: target.repository,
          number: input.number,
        });
        const previousDetail = Option.getOrUndefined(yield* Cache.getOption(detailCache, key));
        const removeAgentCreditsOnMerge = needsMergeMethod
          ? yield* Option.match(serverSettingsOption, {
              onNone: () => Effect.succeed<boolean | undefined>(undefined),
              onSome: (service) =>
                service.readStored.pipe(
                  Effect.map(
                    (settings) =>
                      resolveEffectiveSourceControlSettings(settings, target.project.projectId)
                        .removeAgentCreditsOnMerge,
                  ),
                  Effect.catch(() => Effect.succeed<boolean | undefined>(undefined)),
                ),
            })
          : undefined;

        yield* target.provider
          .runAction({
            ...repositoryRef(target),
            number: input.number,
            action: input.action,
            ...(mergeMethod === undefined ? {} : { mergeMethod }),
            ...(input.updateMethod === undefined ? {} : { updateMethod: input.updateMethod }),
            ...(input.deleteBranch === undefined ? {} : { deleteBranch: input.deleteBranch }),
            ...(input.expectedHeadSha === undefined
              ? {}
              : { expectedHeadSha: input.expectedHeadSha }),
            ...(removeAgentCreditsOnMerge === undefined ? {} : { removeAgentCreditsOnMerge }),
          })
          .pipe(Effect.mapError(asServiceError("runAction")));

        // The action moved the pull request's own state, which every listing
        // renders, so nothing cached about it is still true.
        yield* invalidateAfterWrite({ target, number: input.number, lists: true });
        if (input.action === "update-branch") {
          yield* Cache.invalidate(diffCache, key);
        }

        const fallbackResult = (): PullRequestActionResult => {
          const prevState = previousDetail?.state ?? "open";
          const prevDraft = previousDetail?.isDraft ?? false;
          switch (input.action) {
            case "merge":
              return { state: "merged", isDraft: false };
            case "close":
              return { state: "closed", isDraft: prevDraft };
            case "reopen":
              return { state: "open", isDraft: prevDraft };
            case "ready":
              return { state: prevState, isDraft: false };
            case "draft":
              return { state: prevState, isDraft: true };
            case "update-branch":
            case "enable-auto-merge":
            case "disable-auto-merge":
            case "rerun-failed-checks":
              return { state: prevState, isDraft: prevDraft };
          }
        };

        // Read back through the service's own path, so the answer and the cache
        // the client reads next are the same fresh detail. If the follow-up
        // read fails after the write already succeeded on the host, return a
        // best-effort state instead of telling the client the write failed.
        return yield* readDetail({
          projectId: input.projectId,
          host: target.project.host,
          repository: target.repository,
          number: input.number,
        }).pipe(
          Effect.map((detail): PullRequestActionResult => ({
            state: detail.state,
            isDraft: detail.isDraft,
          })),
          Effect.catch((error) =>
            Effect.logWarning("pull-request.action.readback-failed", {
              action: input.action,
              repository: target.repository,
              number: input.number,
              detail: error.detail,
            }).pipe(Effect.as(fallbackResult())),
          ),
        );
      }),
    submitReview: (input) =>
      Effect.gen(function* () {
        const target = yield* resolveReference("submitReview", input);
        const review = target.provider.capabilities.review;
        yield* requireCapability({
          operation: "submitReview",
          allowed: review.verdicts.includes(input.verdict),
          detail: "This host cannot take that review verdict.",
        });
        yield* requireCapability({
          operation: "submitReview",
          allowed: input.comments.length === 0 || review.inlineComment,
          detail: "This host cannot take comments on diff lines.",
        });

        const body = input.body.trim();
        // The host rejects these without anything to say; saying so here costs
        // no round trip. A line comment is itself something to say.
        if (body.length === 0 && input.comments.length === 0 && input.verdict !== "approve") {
          return yield* Effect.fail(
            new PullRequestServiceError({
              operation: "submitReview",
              detail:
                input.verdict === "request-changes"
                  ? "Requesting changes needs a comment."
                  : "A review comment needs a body.",
            }),
          );
        }

        const result = yield* target.provider
          .submitReview({
            ...repositoryRef(target),
            number: input.number,
            verdict: input.verdict,
            body: input.body,
            comments: input.comments,
            ...(input.commitId === undefined ? {} : { commitId: input.commitId }),
          })
          .pipe(
            // Non-atomic hosts (GitLab, Bitbucket, Azure DevOps) may have already
            // posted earlier comments before failing; drop cached reads so a
            // refresh immediately reflects what landed.
            Effect.tapError(() =>
              invalidateAfterWrite({ target, number: input.number, lists: true }).pipe(
                Effect.ignore,
              ),
            ),
            Effect.mapError(asServiceError("submitReview")),
          );

        // A verdict changes the review decision the list rows show.
        yield* invalidateAfterWrite({ target, number: input.number, lists: true });
        return result;
      }),
    replyToThread: (input) =>
      Effect.gen(function* () {
        const target = yield* resolveReference("replyToThread", input);
        yield* requireCapability({
          operation: "replyToThread",
          allowed: target.provider.capabilities.review.reply,
          detail: "This host cannot reply to a review conversation.",
        });

        yield* target.provider
          .replyToThread({
            ...repositoryRef(target),
            number: input.number,
            threadId: input.threadId,
            body: input.body,
          })
          .pipe(Effect.mapError(asServiceError("replyToThread")));

        yield* invalidateAfterWrite({ target, number: input.number, lists: true });
      }),
    setThreadResolution: (input) =>
      Effect.gen(function* () {
        const target = yield* resolveReference("setThreadResolution", input);
        yield* requireCapability({
          operation: "setThreadResolution",
          allowed: target.provider.capabilities.review.resolve,
          detail: "This host cannot resolve a review conversation.",
        });

        yield* target.provider
          .setThreadResolution({
            ...repositoryRef(target),
            number: input.number,
            threadId: input.threadId,
            resolved: input.resolved,
          })
          .pipe(Effect.mapError(asServiceError("setThreadResolution")));

        // Resolving changes the conversation, not what any list row says.
        yield* invalidateAfterWrite({ target, number: input.number, lists: false });
      }),
    setReaction: (input) =>
      Effect.gen(function* () {
        const target = yield* resolveReference("setReaction", input);
        yield* requireCapability({
          operation: "setReaction",
          allowed: target.provider.capabilities.reactions,
          detail: "This host cannot take reactions.",
        });

        yield* target.provider
          .setReaction({
            ...repositoryRef(target),
            number: input.number,
            ...(input.subjectId === undefined ? {} : { subjectId: input.subjectId }),
            content: input.content,
            reacted: input.reacted,
          })
          .pipe(Effect.mapError(asServiceError("setReaction")));

        yield* invalidateAfterWrite({ target, number: input.number, lists: false });
      }),
    update: (input) =>
      Effect.gen(function* () {
        const target = yield* resolveReference("update", input);
        yield* requireCapability({
          operation: "update",
          allowed: target.provider.capabilities.edit.pullRequest,
          detail: "This host cannot rewrite a pull request.",
        });
        // A host asked to change nothing answers differently on each of them.
        if (input.title === undefined && input.body === undefined) {
          return yield* Effect.fail(
            new PullRequestServiceError({
              operation: "update",
              detail: "A change needs a title or a description.",
            }),
          );
        }

        yield* target.provider
          .updateChangeRequest({
            ...repositoryRef(target),
            number: input.number,
            ...(input.title === undefined ? {} : { title: input.title }),
            ...(input.body === undefined ? {} : { body: input.body }),
          })
          .pipe(Effect.mapError(asServiceError("update")));

        // The title is on every list row.
        yield* invalidateAfterWrite({ target, number: input.number, lists: true });
      }),
    updateComment: (input) =>
      Effect.gen(function* () {
        const target = yield* resolveReference("updateComment", input);
        yield* requireCapability({
          operation: "updateComment",
          allowed: target.provider.capabilities.edit.comment,
          detail: "This host cannot rewrite a comment.",
        });

        yield* target.provider
          .updateComment({
            ...repositoryRef(target),
            number: input.number,
            commentId: input.commentId,
            kind: input.kind,
            body: input.body,
          })
          .pipe(Effect.mapError(asServiceError("updateComment")));

        yield* invalidateAfterWrite({ target, number: input.number, lists: false });
      }),
    reviewerCandidates: (input) =>
      Effect.gen(function* () {
        const target = yield* resolveReference("reviewerCandidates", input);
        yield* requireCapability({
          operation: "reviewerCandidates",
          allowed: target.provider.capabilities.reviewers.listCandidates,
          detail: "This host cannot list the people you may ask for a review.",
        });

        return yield* target.provider
          .listReviewerCandidates({ ...repositoryRef(target), number: input.number })
          .pipe(Effect.mapError(asServiceError("reviewerCandidates")));
      }),
    requestReviewers: (input) =>
      Effect.gen(function* () {
        const target = yield* resolveReference("requestReviewers", input);
        yield* requireCapability({
          operation: "requestReviewers",
          allowed: target.provider.capabilities.reviewers.request,
          detail: "This host cannot ask for a review.",
        });
        if (input.reviewers.length === 0) {
          return yield* Effect.fail(
            new PullRequestServiceError({
              operation: "requestReviewers",
              detail: "Name at least one reviewer.",
            }),
          );
        }

        yield* target.provider
          .setReviewerRequest({
            ...repositoryRef(target),
            number: input.number,
            reviewers: input.reviewers,
            requested: input.requested,
          })
          .pipe(Effect.mapError(asServiceError("requestReviewers")));

        // A pending request is what the list rows call "review requested".
        yield* invalidateAfterWrite({ target, number: input.number, lists: true });
      }),
    invalidateAuthCaches: Effect.gen(function* () {
      authGeneration += 1;
      listGeneration++;
      observations.discardOpenLists();
      activeLists.clear();
      hostViewedFilesCache.clear();
      viewerLookupCwdByKey.clear();
      repositoryLookupTargetByKey.clear();
      projectListLookupInputByKey.clear();
      if (observations.clear) {
        yield* observations.clear;
      }
      yield* Ref.update(lookupStateRef, (state) => ({
        generation: state.generation + 1,
        answers: new Map(),
        inFlight: new Map(),
      }));
      yield* Ref.set(freshDetailKeys, new Set());
      yield* Cache.invalidateAll(authoredCache);
      yield* Cache.invalidateAll(viewerCache);
      yield* Cache.invalidateAll(repositoryCache);
      yield* Cache.invalidateAll(projectListCache);
      yield* Cache.invalidateAll(listCache);
      yield* Cache.invalidateAll(detailCache);
      yield* Cache.invalidateAll(activityCache);
      yield* Cache.invalidateAll(diffCache);
      if (registry.invalidateAuthCaches) {
        yield* registry.invalidateAuthCaches;
      }
    }),
  });
});

export const layer = Layer.effect(PullRequestService, make());
