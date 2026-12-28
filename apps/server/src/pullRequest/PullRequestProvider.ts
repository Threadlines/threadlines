import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import type { PullRequestProviderDiff } from "./pullRequestDiff.ts";

import {
  SourceControlProviderKind,
  type PullRequestAction,
  type PullRequestActor,
  type PullRequestActivity,
  type PullRequestBaseComparison,
  type PullRequestCapabilities,
  type PullRequestCheck,
  type PullRequestChecksState,
  type PullRequestCommentResult,
  type PullRequestCommentUpdateKind,
  type PullRequestFileViewedState,
  type PullRequestLabel,
  type PullRequestListState,
  type PullRequestMergeability,
  type PullRequestMergeGate,
  type PullRequestMergeMethod,
  type PullRequestMergeQueueRemoval,
  type PullRequestMergeQueueStatus,
  type PullRequestReactionContent,
  type PullRequestReviewCommentDraft,
  type PullRequestReviewDecision,
  type PullRequestReviewer,
  type PullRequestReviewerCandidateList,
  type PullRequestReviewerKind,
  type PullRequestReviewResult,
  type PullRequestReviewVerdict,
  type PullRequestState,
  type PullRequestUpdateMethod,
  type PullRequestWriteAccess,
} from "@threadlines/contracts";

/**
 * The one failure shape every host reports through, so the service can decide
 * what a failure means without knowing which CLI or API produced it. `reason`
 * is the part the listing renders an action for.
 */
export class PullRequestProviderError extends Schema.TaggedError<PullRequestProviderError>()(
  "PullRequestProviderError",
  {
    provider: SourceControlProviderKind,
    operation: Schema.String,
    reason: Schema.Literals(["missing-tool", "unauthenticated", "rate-limited", "failed"]),
    detail: Schema.String,
  },
) {
  override get message(): string {
    return `${this.provider} failed in ${this.operation}: ${this.detail}`;
  }
}

/** Where a call runs, and which repository on the host it addresses. */
export interface ProviderRepositoryRef {
  /** A checkout the host's tool is run in; the credentials come with it. */
  readonly cwd: string;
  /** Canonical lowercase host, e.g. `github.com` or `github.acme.internal`. */
  readonly host?: string;
  /**
   * Host-native repository identity: `owner/name` for GitHub and Bitbucket, the
   * whole group path for GitLab, and `org/project/repo` (or bare repo name for
   * legacy callers) for Azure DevOps.
   */
  readonly repository: string;
}

/**
 * One change request as a listing carries it, before the service attaches the
 * project it belongs to and how it relates to the viewer.
 */
export interface ProviderChangeRequest {
  /** The listing included every row, so a head can be checked for uniqueness. */
  readonly completeList?: boolean;
  /** Present when the listing includes the viewer's permission on the repository. */
  readonly viewerCanWrite?: boolean;
  readonly number: number;
  readonly title: string;
  readonly url: string;
  readonly author: PullRequestActor | null;
  readonly headBranch: string;
  readonly baseBranch: string;
  readonly state: PullRequestState;
  readonly isDraft: boolean;
  readonly additions: number;
  readonly deletions: number;
  readonly createdAt: string;
  readonly updatedAt: string;
  /** When the row merged or closed; absent or null while open, or where the host did not say. */
  readonly settledAt?: string | null;
  /**
   * Candidate commit SHAs produced when the change request merged, ordered
   * best-first (for example, GitLab's `merge_commit_sha` before
   * `squash_commit_sha`). Absent while open or where the host did not say.
   */
  readonly mergeCommitShas?: ReadonlyArray<string>;
  /** Accounts with a review outstanding; team requests are dropped by each host. */
  readonly reviewRequestedLogins: ReadonlyArray<string>;
  readonly labels: ReadonlyArray<PullRequestLabel>;
  /** Absent from a host that does not summarise its reviews. */
  readonly reviewDecision?: PullRequestReviewDecision;
  /**
   * Absent from a host a listing cannot ask about it without a request per row.
   * `unknown` is the host saying it has not finished checking.
   */
  readonly mergeability?: PullRequestMergeability;
  /** Absent where there are no checks, or where the listing did not ask for them. */
  readonly checksState?: PullRequestChecksState;
  /** Head commit SHA where the listing carries it; used for strict branch-freshness checks. */
  readonly headSha?: string;
  /** Absent where the listing does not say whether branch rules allow a merge right now. */
  readonly mergeGate?: PullRequestMergeGate;
  /** True when the listing already verified the branch must be updated before merging. */
  readonly needsBranchUpdate?: boolean;
  readonly mergeQueueStatus?: PullRequestMergeQueueStatus;
  /** Whether the host is armed to merge it on its own; absent where the host does not say. */
  readonly autoMergeEnabled?: boolean;
  /** True when the change request originates from a fork / cross-repository source. */
  readonly isCrossRepository?: boolean;
}

/**
 * One of the viewer's own change requests, found by searching the whole host
 * rather than by asking about a repository, so it names the one it is on.
 */
export interface ProviderAuthoredChangeRequest extends ProviderChangeRequest {
  /** Host-native repository identity, the same spelling a listing takes. */
  readonly repository: string;
}

/** What a lookup needs to say about one change request. */
export type ProviderChangeRequestSummary = Pick<
  ProviderChangeRequest,
  | "number"
  | "title"
  | "url"
  | "headBranch"
  | "state"
  | "isDraft"
  | "additions"
  | "deletions"
  | "updatedAt"
  | "settledAt"
  | "autoMergeEnabled"
  | "isCrossRepository"
>;

/**
 * A lookup's answers. Null is the host saying there is none: no such number,
 * or no change request from this repository's branch (on its default branch,
 * no open one). Anything the host did not answer is left out, so absence is
 * never read into a failure.
 */
export interface ProviderChangeRequestLookup {
  readonly numbers: ReadonlyMap<number, ProviderChangeRequestSummary | null>;
  readonly branches: ReadonlyMap<string, ProviderChangeRequestSummary | null>;
}

export interface ProviderChangeRequestDetail extends ProviderChangeRequest {
  /** Server-only evidence for a one-shot watch. A partial read can still render in the app. */
  readonly gitHubObservation?: {
    readonly rulesKnown: boolean;
    readonly queueKnown: boolean;
    readonly queueExitId: string | null;
  };
  readonly body: string;
  readonly changedFiles: number;
  readonly mergeability: PullRequestMergeability;
  readonly mergedAt: string | null;
  readonly closedAt: string | null;
  readonly reviewers: ReadonlyArray<PullRequestReviewer>;
  readonly checks: ReadonlyArray<PullRequestCheck>;
  /** The commit at the head branch, which the checks ran on. Absent where the host does not say. */
  readonly headSha?: string;
  /** Absent where the host does not say whether its rules would take a merge. */
  readonly mergeGate?: PullRequestMergeGate;
  /**
   * The merge queue guarding the base, where the host runs one. Absent where
   * the base has no queue, or the host does not say. `position` is null until
   * this change request has actually joined the queue; `removal` is the queue
   * giving it back after failed checks, until something queues it again.
   */
  readonly mergeQueue?: {
    readonly position: number | null;
    readonly removal?: PullRequestMergeQueueRemoval;
  };
  readonly baseComparison: PullRequestBaseComparison;
  /** Null where the host could not compare the branch with its base. */
  readonly behindBy: number | null;
  /** Whether the host allows the viewer to update this PR's branch (e.g. GitHub fork PR author). */
  readonly viewerCanUpdateBranch?: boolean;
  /** Whether base branch protection requires the head branch to be up to date before merging. */
  readonly requiresUpToDateBranch?: boolean;
  /** Whether base branch protection requires review threads to be resolved before merging. */
  readonly requiresConversationResolution?: boolean;
  /** Number of unresolved review threads reported by the host. */
  readonly unresolvedThreadCount?: number;
  /** True when thread pagination stopped at the read cap before reading every thread. */
  readonly unresolvedThreadCountIncomplete?: boolean;
}

/**
 * What the repository itself allows. Read once per repository and cached,
 * because it changes far more rarely than any pull request on it.
 */
export interface ProviderRepositoryAccess {
  readonly writeAccess: PullRequestWriteAccess;
  readonly mergeMethods: ReadonlyArray<PullRequestMergeMethod>;
  /** What a pull request has to target not to be stacked on other work. */
  readonly defaultBranch: string | null;
  /**
   * Whether the repository lets a pull request be armed to merge on its own.
   * Absent where the host has no such switch, or did not say.
   */
  readonly autoMergeAllowed?: boolean;
}

/**
 * One host's pull requests. An implementation owns its own tool and JSON shapes
 * and answers with the neutral contract types; anything a host cannot do is
 * declared in `capabilities` rather than failing at call time.
 */
export interface PullRequestProviderApi {
  readonly kind: SourceControlProviderKind;
  /**
   * What this host supports in general. `mergeMethods` here is the host's whole
   * set; the service narrows it to what a repository allows before the detail
   * carries it.
   */
  readonly capabilities: PullRequestCapabilities;

  /** The signed-in account, or null when the host would not say. */
  readonly getViewer: (input: {
    readonly cwd: string;
    readonly host?: string;
  }) => Effect.Effect<string | null, PullRequestProviderError>;

  /** When absent or false, the service reads repository permissions in parallel. */
  readonly listIncludesWriteAccess?: (host: string) => boolean;
  readonly listChangeRequests: (
    input: ProviderRepositoryRef & {
      /** Report the signed-in login when the same response includes it, even for empty lists. */
      readonly onViewer?: (login: string) => void;
      readonly state: PullRequestListState;
      readonly limit: number;
    },
  ) => Effect.Effect<ReadonlyArray<ProviderChangeRequest>, PullRequestProviderError>;

  /**
   * The change requests merged into `baseBranch` around a span of time, for one
   * release's worth of history the capped listing no longer reaches. The caller
   * matches the rows to commits, so a host that cannot filter this closely may
   * answer with more rows than asked for, but says so when it stopped early.
   */
  readonly listMergedChangeRequests: (
    input: ProviderRepositoryRef & {
      readonly baseBranch: string;
      /** ISO times. */
      readonly mergedSince: string;
      readonly mergedUntil: string;
      readonly limit: number;
    },
  ) => Effect.Effect<
    {
      readonly rows: ReadonlyArray<ProviderChangeRequest>;
      /** More rows may be in the span than the ones here. */
      readonly capped: boolean;
    },
    PullRequestProviderError
  >;

  /**
   * The viewer's own change requests anywhere on this host, including
   * repositories the workspace does not point at. Absent from a host with no
   * such search, whose listing is then only what the workspace covers. The
   * checkout is only where the tool runs; it does not narrow the answer.
   */
  readonly listAuthoredChangeRequests?: (input: {
    /** Skip extra host reads for repositories that the workspace already covers. */
    readonly includeRepository?: (repository: string) => boolean;
    readonly cwd: string;
    readonly host?: string;
    readonly onViewer?: (login: string) => void;
    readonly excludeRepositories?: readonly string[];
    readonly state: PullRequestListState;
    readonly limit: number;
  }) => Effect.Effect<ReadonlyArray<ProviderAuthoredChangeRequest>, PullRequestProviderError>;

  /**
   * Particular change requests, however long ago they moved: by number, and by
   * the head branch one would come from. The listings are capped by count, so
   * this is how a thread whose change request fell off them still learns where
   * it stands. Absent from a host that cannot be asked this way, where the
   * listings are all there is.
   */
  readonly lookupChangeRequests?: (
    input: ProviderRepositoryRef & {
      readonly numbers: ReadonlyArray<number>;
      readonly branches: ReadonlyArray<string>;
    },
  ) => Effect.Effect<ProviderChangeRequestLookup, PullRequestProviderError>;

  readonly getChangeRequest: (
    input: ProviderRepositoryRef & {
      readonly number: number;
      /**
       * Read every part again. Without it a host may reuse a part that rarely
       * moves (GitHub's comparison with the base) from a read moments ago.
       */
      readonly fresh?: boolean;
    },
  ) => Effect.Effect<ProviderChangeRequestDetail, PullRequestProviderError>;

  /** The conversation, the line threads, and the commits, read on their own. */
  readonly getChangeRequestActivity: (
    input: ProviderRepositoryRef & { readonly number: number },
  ) => Effect.Effect<PullRequestActivity, PullRequestProviderError>;

  /** Only called when `capabilities.diff` is true. */
  readonly getDiff: (
    input: ProviderRepositoryRef & { readonly number: number },
  ) => Effect.Effect<PullRequestProviderDiff, PullRequestProviderError>;

  /**
   * Host-synced per-file viewed state (GitHub's `viewerViewedState`). Absent on
   * hosts that do not track viewed files remotely; the service stores viewed
   * state locally for those hosts instead.
   */
  readonly getViewedFiles?: (
    input: ProviderRepositoryRef & { readonly number: number },
  ) => Effect.Effect<
    {
      readonly files: ReadonlyMap<string, PullRequestFileViewedState>;
      readonly complete: boolean;
    },
    PullRequestProviderError
  >;

  /** Syncs a file's viewed checkbox with hosts that support it remotely (GitHub). */
  readonly setFileViewed?: (
    input: ProviderRepositoryRef & {
      readonly number: number;
      readonly path: string;
      readonly viewed: boolean;
    },
  ) => Effect.Effect<void, PullRequestProviderError>;

  /** Only called for an action the host declared in `capabilities.actions`. */
  readonly runAction: (
    input: ProviderRepositoryRef & {
      readonly number: number;
      readonly action: PullRequestAction;
      /** Meaningful for `merge` and `enable-auto-merge`. */
      readonly mergeMethod?: PullRequestMergeMethod;
      /** Meaningful for `update-branch`; absent takes the host's own default. */
      readonly updateMethod?: PullRequestUpdateMethod;
      /** Meaningful for `merge`; leaves the head branch standing when absent. */
      readonly deleteBranch?: boolean;
      /** Meaningful for `merge`; hosts that support commit guards refuse to merge a different head commit. */
      readonly expectedHeadSha?: string;
      /**
       * Project-resolved preference for stripping recognized AI Co-Authored-By
       * trailers on merge/squash. When absent, the provider falls back to the
       * computer-wide `removeAgentCreditsOnMerge` setting.
       */
      readonly removeAgentCreditsOnMerge?: boolean;
    },
  ) => Effect.Effect<void, PullRequestProviderError>;

  /** Only called when `capabilities.comment` is true. */
  readonly comment: (
    input: ProviderRepositoryRef & { readonly number: number; readonly body: string },
  ) => Effect.Effect<PullRequestCommentResult, PullRequestProviderError>;

  /**
   * Sends a whole review at once, so nothing in it is visible to anyone else
   * before the verdict goes. Only called for a verdict the host declared, and
   * with line comments only where it declared `review.inlineComment`.
   */
  readonly submitReview: (
    input: ProviderRepositoryRef & {
      readonly number: number;
      readonly verdict: PullRequestReviewVerdict;
      readonly body: string;
      readonly comments: ReadonlyArray<PullRequestReviewCommentDraft>;
      readonly commitId?: string;
    },
  ) => Effect.Effect<PullRequestReviewResult, PullRequestProviderError>;

  /** Only called when `capabilities.review.reply` is true. */
  readonly replyToThread: (
    input: ProviderRepositoryRef & {
      readonly number: number;
      readonly threadId: string;
      readonly body: string;
    },
  ) => Effect.Effect<void, PullRequestProviderError>;

  /** Only called when `capabilities.review.resolve` is true. */
  readonly setThreadResolution: (
    input: ProviderRepositoryRef & {
      readonly number: number;
      readonly threadId: string;
      readonly resolved: boolean;
    },
  ) => Effect.Effect<void, PullRequestProviderError>;

  /**
   * Adds a reaction or takes it back. An absent `subjectId` means the change
   * request's own description. The provider confirms a given subject belongs to
   * this pull request before it writes, so an id from elsewhere is refused.
   */
  readonly setReaction: (
    input: ProviderRepositoryRef & {
      readonly number: number;
      readonly subjectId?: string;
      readonly content: PullRequestReactionContent;
      readonly reacted: boolean;
    },
  ) => Effect.Effect<void, PullRequestProviderError>;

  /** Only called when `capabilities.edit.pullRequest` is true, never with both fields absent. */
  readonly updateChangeRequest: (
    input: ProviderRepositoryRef & {
      readonly number: number;
      readonly title?: string;
      readonly body?: string;
    },
  ) => Effect.Effect<void, PullRequestProviderError>;

  /**
   * Rewrites a remark. Whether it is the reader's to rewrite is the host's own
   * answer: access can be taken away between the read and the write.
   */
  readonly updateComment: (
    input: ProviderRepositoryRef & {
      readonly number: number;
      readonly commentId: string;
      readonly kind: PullRequestCommentUpdateKind;
      readonly body: string;
    },
  ) => Effect.Effect<void, PullRequestProviderError>;

  /** Only called when `capabilities.reviewers.listCandidates` is true. */
  readonly listReviewerCandidates: (
    input: ProviderRepositoryRef & { readonly number: number },
  ) => Effect.Effect<PullRequestReviewerCandidateList, PullRequestProviderError>;

  /**
   * Asks for a review or takes the ask back. One call for both directions,
   * because that is what every host does with them. Only called when
   * `capabilities.reviewers.request` is true.
   */
  readonly setReviewerRequest: (
    input: ProviderRepositoryRef & {
      readonly number: number;
      readonly reviewers: ReadonlyArray<{
        readonly id: string;
        readonly kind: PullRequestReviewerKind;
      }>;
      readonly requested: boolean;
    },
  ) => Effect.Effect<void, PullRequestProviderError>;

  readonly getRepositoryAccess: (
    input: ProviderRepositoryRef,
  ) => Effect.Effect<ProviderRepositoryAccess, PullRequestProviderError>;

  /** Clear any provider-local caches and advance monotonic auth generation on account changes. */
  readonly invalidateAuthCaches?: Effect.Effect<void>;
}

export interface PullRequestProviderRegistryShape {
  /** Null for a host with no implementation, whose projects are skipped. */
  readonly get: (kind: SourceControlProviderKind) => PullRequestProviderApi | null;
  readonly invalidateAuthCaches?: Effect.Effect<void>;
}

export class PullRequestProviderRegistry extends Context.Service<
  PullRequestProviderRegistry,
  PullRequestProviderRegistryShape
>()("threadlines/pullRequest/PullRequestProviderRegistry") {}

/** Exported for tests, which stand a registry up from providers they supply themselves. */
export function fromProviders(
  providers: ReadonlyArray<PullRequestProviderApi>,
): PullRequestProviderRegistryShape {
  const byKind = new Map(providers.map((provider) => [provider.kind, provider]));
  return {
    get: (kind) => byKind.get(kind) ?? null,
    invalidateAuthCaches: Effect.forEach(
      providers,
      (provider) => provider.invalidateAuthCaches ?? Effect.void,
      { discard: true },
    ),
  };
}
