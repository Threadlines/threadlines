import * as Schema from "effect/Schema";

import {
  IsoDateTime,
  NonNegativeInt,
  PositiveInt,
  ProjectId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import { CiId } from "./ci.ts";
import { SourceControlProviderKind } from "./sourceControl.ts";

/** Which slice of a project's pull requests a listing asks for. */
export const PullRequestListState = Schema.Literals(["open", "merged", "closed"]);
export type PullRequestListState = typeof PullRequestListState.Type;

export const PullRequestState = Schema.Literals(["open", "merged", "closed"]);
export type PullRequestState = typeof PullRequestState.Type;

export const PullRequestReviewDecision = Schema.Literals([
  "approved",
  "changes-requested",
  "review-required",
]);
export type PullRequestReviewDecision = typeof PullRequestReviewDecision.Type;

export const PullRequestChecksState = Schema.Literals(["pending", "success", "failure"]);
export type PullRequestChecksState = typeof PullRequestChecksState.Type;

export const PullRequestMergeability = Schema.Literals(["mergeable", "conflicting", "unknown"]);
export type PullRequestMergeability = typeof PullRequestMergeability.Type;

/** Queue policy and actionable queue outcomes for the pull request's base branch. */
export const PullRequestMergeQueueStatus = Schema.Literals([
  "disabled",
  "enabled",
  "queued",
  "failed",
  "missing-checks",
]);
export type PullRequestMergeQueueStatus = typeof PullRequestMergeQueueStatus.Type;

/**
 * Whether the host's own rules would take a merge right now. `blocked` is a
 * protection rule in the way: required checks still running or failed, a
 * review still owed. `behind` is a host that insists the branch be current
 * first. `clear` is a merge the host would accept. Conflicts are `mergeability`,
 * not this.
 */
export const PullRequestMergeGate = Schema.Literals(["clear", "blocked", "behind"]);
export type PullRequestMergeGate = typeof PullRequestMergeGate.Type;

export const PullRequestActor = Schema.Struct({
  login: TrimmedNonEmptyString,
  isBot: Schema.Boolean,
  /** The host's picture for this account; null where it names none. */
  avatarUrl: Schema.NullOr(Schema.String),
});
export type PullRequestActor = typeof PullRequestActor.Type;

/** `color` is the hex triplet without a leading `#`, exactly as the host reports it. */
export const PullRequestLabel = Schema.Struct({
  name: TrimmedNonEmptyString,
  color: Schema.NullOr(Schema.String),
});
export type PullRequestLabel = typeof PullRequestLabel.Type;

/**
 * Where a row came from. A workspace row is one of the repositories the
 * workspace points at; an authored row came from a search for the viewer's own
 * pull requests and may name a repository no project here has checked out.
 */
export const PullRequestListEntryOrigin = Schema.Literals(["workspace", "authored"]);
export type PullRequestListEntryOrigin = typeof PullRequestListEntryOrigin.Type;

/**
 * Whether the host confirmed push access on this repository. `unknown` means
 * the host does not report repository permissions through the calls we make
 * (Azure DevOps, or Bitbucket Cloud after it withdrew its permissions endpoint).
 */
export const PullRequestWriteAccess = Schema.Literals(["allowed", "denied", "unknown"]);
export type PullRequestWriteAccess = typeof PullRequestWriteAccess.Type;

/**
 * Which release bucket a merged pull request sits in relative to the semver
 * tags reachable on the repository's default branch.
 */
export const PullRequestReleaseChannel = Schema.Literals(["unreleased", "prerelease", "stable"]);
export type PullRequestReleaseChannel = typeof PullRequestReleaseChannel.Type;

export const PullRequestEntryRelease = Schema.Struct({
  channel: PullRequestReleaseChannel,
  /** The earliest tag on the default branch that includes this pull request; absent while unreleased. */
  tag: Schema.optionalKey(TrimmedNonEmptyString),
  /** Zero-based first-parent distance from the default branch tip, when within the commit walk. */
  commitIndex: Schema.optionalKey(NonNegativeInt),
  /**
   * Stable only: it shipped in a stable release older than the latest one, so
   * it does not count toward the latest. `tag` is absent where Git could not
   * say which release that was. Absent from older servers.
   */
  superseded: Schema.optionalKey(Schema.Boolean),
});
export type PullRequestEntryRelease = typeof PullRequestEntryRelease.Type;

export const PullRequestReleaseTagSummary = Schema.Struct({
  tag: TrimmedNonEmptyString,
  sha: TrimmedNonEmptyString,
  taggedAt: IsoDateTime,
  commitIndex: NonNegativeInt,
  /**
   * First-parent commits this release added since the stable release before it.
   * Absent where Git could not say, and from older servers.
   */
  commitCount: Schema.optionalKey(NonNegativeInt),
});
export type PullRequestReleaseTagSummary = typeof PullRequestReleaseTagSummary.Type;

export const PullRequestPrereleaseTagSummary = Schema.Struct({
  tag: TrimmedNonEmptyString,
  sha: TrimmedNonEmptyString,
  taggedAt: IsoDateTime,
  commitIndex: NonNegativeInt,
  /** First-parent commits introduced by this prerelease relative to the next older release tag. */
  commitCount: NonNegativeInt,
});
export type PullRequestPrereleaseTagSummary = typeof PullRequestPrereleaseTagSummary.Type;

/**
 * Summary of semver release tags reachable on a workspace project's default
 * branch, attached to merged listings for repositories that publish tags.
 */
export const PullRequestProjectReleaseTrack = Schema.Struct({
  projectId: ProjectId,
  defaultBranch: TrimmedNonEmptyString,
  headSha: TrimmedNonEmptyString,
  /** First-parent commits on the default branch ahead of the newest release tag. */
  unreleasedCommitCount: NonNegativeInt,
  /** First-parent commits in prerelease tags ahead of `latestStable` (0 if none). */
  prereleaseCommitCount: NonNegativeInt,
  latestStable: Schema.optionalKey(PullRequestReleaseTagSummary),
  /** Prerelease tags strictly ahead of `latestStable`, ordered newest to oldest. */
  prereleases: Schema.Array(PullRequestPrereleaseTagSummary),
  /** True when the local repository is shallow and counts past the shallow boundary may be incomplete. */
  isShallow: Schema.Boolean,
});
export type PullRequestProjectReleaseTrack = typeof PullRequestProjectReleaseTrack.Type;

/**
 * One pull request as the pull requests page renders it: the host's fields plus
 * the project it belongs to and how it relates to the signed-in viewer.
 */
export const PullRequestListEntry = Schema.Struct({
  provider: SourceControlProviderKind,
  /** Canonical lowercased host (e.g. `github.com`, `github.acme.internal`). Absent from older servers. */
  host: Schema.optionalKey(TrimmedNonEmptyString),
  /**
   * The project whose checkout runs the host's tool for this row. An authored
   * row borrows a project on the same host, so it does not name the row's own
   * repository.
   */
  projectId: ProjectId,
  projectTitle: TrimmedNonEmptyString,
  /** `owner/name`. */
  repository: TrimmedNonEmptyString,
  number: PositiveInt,
  title: TrimmedNonEmptyString,
  url: TrimmedNonEmptyString,
  author: Schema.NullOr(PullRequestActor),
  headBranch: TrimmedNonEmptyString,
  baseBranch: TrimmedNonEmptyString,
  state: PullRequestState,
  isDraft: Schema.Boolean,
  additions: NonNegativeInt,
  deletions: NonNegativeInt,
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
  /** When the row merged or closed. Absent while open, or where the host did not say. */
  settledAt: Schema.optionalKey(IsoDateTime),
  /** Merge commit SHA on the base branch, when reported for a merged pull request. */
  mergeCommitSha: Schema.optionalKey(TrimmedNonEmptyString),
  /** Release tag placement on the repository's default branch, for merged workspace rows. */
  release: Schema.optionalKey(PullRequestEntryRelease),
  viewerIsAuthor: Schema.Boolean,
  viewerReviewRequested: Schema.Boolean,
  /**
   * Push access on this row's repository: whether the viewer could merge it or
   * update its branch at all. Absent where the host did not say, and a page
   * reading it then keeps whatever it does for a host that never says.
   */
  /**
   * Whether the signed-in viewer may push to the pull request's repository.
   * Absent where the host did not say, or when access is unknown.
   */
  viewerCanWrite: Schema.optionalKey(Schema.Boolean),
  /**
   * Explicit three-way push access on the pull request's repository. Distinct
   * from `viewerCanWrite` so clients can tell confirmed push access apart from
   * hosts that cannot answer. Absent on older servers or hosts not queried.
   */
  viewerWriteAccess: Schema.optionalKey(PullRequestWriteAccess),
  /** Absent when the host reports no decision. */
  reviewDecision: Schema.optionalKey(PullRequestReviewDecision),
  /** Absent when there are no checks, or when checks were not requested. */
  checksState: Schema.optionalKey(PullRequestChecksState),
  /** Absent where the host does not say whether the branch still merges. */
  mergeability: Schema.optionalKey(PullRequestMergeability),
  /** Absent where the listing does not say whether branch rules allow a merge right now. */
  mergeGate: Schema.optionalKey(PullRequestMergeGate),
  /** True when the branch is behind and must be updated before merging. */
  needsBranchUpdate: Schema.optionalKey(Schema.Boolean),
  mergeQueueStatus: Schema.optionalKey(PullRequestMergeQueueStatus),
  /** Auto-merge is enabled or the PR is in the merge queue; absent where the host does not say. */
  autoMergeEnabled: Schema.optionalKey(Schema.Boolean),
  labels: Schema.Array(PullRequestLabel),
  origin: PullRequestListEntryOrigin,
  /**
   * When the read behind this row began, on the server's clock: what a client
   * weighs it against the server's shared record of the pull request by
   * (`PullRequestObservation.observedAt`). Absent from older servers.
   */
  observedAt: Schema.optionalKey(IsoDateTime),
});
export type PullRequestListEntry = typeof PullRequestListEntry.Type;

export const PullRequestListProjectErrorReason = Schema.Literals([
  "missing-tool",
  "unauthenticated",
  "rate-limited",
  "failed",
]);
export type PullRequestListProjectErrorReason = typeof PullRequestListProjectErrorReason.Type;

/** One project the listing could not read. The other projects still return. */
export const PullRequestListProjectError = Schema.Struct({
  projectId: ProjectId,
  projectTitle: TrimmedNonEmptyString,
  repository: Schema.NullOr(TrimmedNonEmptyString),
  reason: PullRequestListProjectErrorReason,
  detail: Schema.String,
});
export type PullRequestListProjectError = typeof PullRequestListProjectError.Type;

/**
 * How many merged or closed pull requests a listing carries per repository.
 * The result has no "there were more" flag, so a reader that counts settled
 * rows inside a time window uses this to tell an exact count from one the cap
 * may have cut short.
 */
export const PULL_REQUEST_SETTLED_LIST_LIMIT = 30;

/** How many pull requests a listing of one release bucket carries per repository. */
export const PULL_REQUEST_RELEASE_LIST_LIMIT = 500;

export const PullRequestListInput = Schema.Struct({
  state: PullRequestListState,
  /** Limits the listing to one project; every eligible project otherwise. */
  projectId: Schema.optionalKey(ProjectId),
  /** Drops the cached result for this listing before reading. */
  force: Schema.optionalKey(Schema.Boolean),
  /**
   * Whether the viewer's own pull requests on repositories the workspace does
   * not point at join the listing. On unless a caller turns it off.
   */
  includeAuthored: Schema.optionalKey(Schema.Boolean),
  /**
   * Merged only: the pull requests in this release bucket, however long ago
   * they merged, instead of the most recent ones. The answer leaves out the
   * viewer's outside work and `projectReleases`. Older servers ignore this and
   * answer with their usual listing.
   */
  release: Schema.optionalKey(PullRequestReleaseChannel),
});
export type PullRequestListInput = typeof PullRequestListInput.Type;

export const PullRequestListResult = Schema.Struct({
  /** The signed-in host login, or null when it could not be determined. */
  viewer: Schema.NullOr(Schema.String),
  entries: Schema.Array(PullRequestListEntry),
  errors: Schema.Array(PullRequestListProjectError),
  /** Release tag tracks for workspace projects with reachable semver tags; populated on merged listings only. */
  projectReleases: Schema.optionalKey(Schema.Array(PullRequestProjectReleaseTrack)),
  /** A release listing stopped at its limit before reaching every pull request in the bucket. */
  releaseListCapped: Schema.optionalKey(Schema.Boolean),
});
export type PullRequestListResult = typeof PullRequestListResult.Type;

/** Projects can finish out of order. The last frame supplies the remaining rows. */
export const PullRequestListProgress = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("project"),
    index: NonNegativeInt,
    viewer: Schema.NullOr(Schema.String),
    entries: Schema.Array(PullRequestListEntry),
  }),
  Schema.Struct({
    kind: Schema.Literal("complete"),
    result: PullRequestListResult,
  }),
]);
export type PullRequestListProgress = typeof PullRequestListProgress.Type;

/**
 * What the server last heard from the host about one pull request, kept per
 * pull request and sent to every client as it changes, whoever asked: the
 * pull requests page, a thread's lookup, a checkout's status read, the merge
 * automation. A client shows this one record wherever the pull request
 * appears, so every surface agrees with the others.
 *
 * Each part is as of the newest read that covered it, ordered by when the
 * read began, so a slow read that started earlier never overwrites a later
 * one. A read that covered nothing new sends nothing.
 */
export const PullRequestObservation = Schema.Struct({
  provider: SourceControlProviderKind,
  /** Canonical lowercased host (e.g. `github.com`, `github.acme.internal`). Absent from older servers. */
  host: Schema.optionalKey(TrimmedNonEmptyString),
  /** `owner/name`, as the host spells it. Compared case-insensitively. */
  repository: TrimmedNonEmptyString,
  number: PositiveInt,
  /** Rises with every record the server sends, across all pull requests. */
  sequence: NonNegativeInt,
  /** When the newest read behind this record began, on the server's clock. */
  observedAt: IsoDateTime,
  title: TrimmedNonEmptyString,
  url: TrimmedNonEmptyString,
  headBranch: TrimmedNonEmptyString,
  state: PullRequestState,
  /** Absent until a read that tells drafts apart saw it; a checkout's status read cannot. */
  isDraft: Schema.optionalKey(Schema.Boolean),
  /** When it merged or closed, where a read said. */
  settledAt: Schema.optionalKey(IsoDateTime),
  /** Armed to merge on its own, or in the merge queue; absent until a read said. */
  autoMergeEnabled: Schema.optionalKey(Schema.Boolean),
  /** Branch-rule gate from the newest read that reported it. */
  mergeGate: Schema.optionalKey(PullRequestMergeGate),
  /** Whether the branch must be updated before merging, from the newest read that knew. */
  needsBranchUpdate: Schema.optionalKey(Schema.Boolean),
  mergeQueueStatus: Schema.optionalKey(PullRequestMergeQueueStatus),
  /**
   * The checks on the head commit, from the newest full read of this pull
   * request (listings do not say which commit their checks ran on).
   */
  checks: Schema.optionalKey(
    Schema.Struct({
      headSha: Schema.NullOr(TrimmedNonEmptyString),
      /** Null where the head has no checks. */
      state: Schema.NullOr(PullRequestChecksState),
      observedAt: IsoDateTime,
    }),
  ),
});
export type PullRequestObservation = typeof PullRequestObservation.Type;

/** How long the server shares an open pull request lookup. */
export const PULL_REQUEST_LOOKUP_SHARED_TTL_MS = 30_000;

/** How many pull requests one lookup may ask about. */
export const PULL_REQUEST_LOOKUP_LIMIT = 50;

/**
 * One pull request a thread points at, whatever the listings carry: by its
 * number (one the thread's agent opened), or by the head branch it would come
 * from (the thread's own).
 */
export const PullRequestLookupItem = Schema.Union([
  Schema.Struct({ number: PositiveInt }),
  Schema.Struct({ branch: TrimmedNonEmptyString }),
]);
export type PullRequestLookupItem = typeof PullRequestLookupItem.Type;

/**
 * Asks a project's repository about pull requests the listings may not carry:
 * they are capped by count, so on a busy repository a merge falls off them
 * within a day, while the thread that made it still needs to know.
 */
export const PullRequestLookupInput = Schema.Struct({
  projectId: ProjectId,
  /** `owner/name`. */
  repository: TrimmedNonEmptyString,
  /** Expected canonical host for `projectId`; rejected if the project's remote moved elsewhere. */
  host: Schema.optionalKey(TrimmedNonEmptyString),
  /** Ignore previous lookup answers after a write or a newer observation. */
  force: Schema.optionalKey(Schema.Boolean),
  items: Schema.Array(PullRequestLookupItem).check(Schema.isMaxLength(PULL_REQUEST_LOOKUP_LIMIT)),
});
export type PullRequestLookupInput = typeof PullRequestLookupInput.Type;

/** What a thread's tag, rows and wrap-up need to know about one pull request. */
export const PullRequestLookupEntry = Schema.Struct({
  number: PositiveInt,
  title: TrimmedNonEmptyString,
  url: TrimmedNonEmptyString,
  headBranch: TrimmedNonEmptyString,
  state: PullRequestState,
  isDraft: Schema.Boolean,
  additions: NonNegativeInt,
  deletions: NonNegativeInt,
  updatedAt: IsoDateTime,
  /** When it merged or closed. Absent while open, or where the host did not say. */
  settledAt: Schema.optionalKey(IsoDateTime),
  /** Auto-merge is enabled or the pull request is in the merge queue. */
  autoMergeEnabled: Schema.Boolean,
});
export type PullRequestLookupEntry = typeof PullRequestLookupEntry.Type;

export const PullRequestLookupAnswer = Schema.Struct({
  item: PullRequestLookupItem,
  /**
   * Null where the host has none: no such number, or no pull request from this
   * repository's branch of that name. On the repository's default branch only
   * an open one counts, since merged ones there are history, not the thread's.
   */
  pullRequest: Schema.NullOr(PullRequestLookupEntry),
  /** When the host gave this answer, which a cached one keeps. */
  answeredAt: IsoDateTime,
  /** Age at dispatch, independent of clock differences between computers. */
  cacheAgeMs: Schema.optionalKey(NonNegativeInt),
  /**
   * When the read behind this answer began, on the server's clock; see
   * `PullRequestListEntry.observedAt`. Absent from older servers.
   */
  observedAt: Schema.optionalKey(IsoDateTime),
});
export type PullRequestLookupAnswer = typeof PullRequestLookupAnswer.Type;

export const PullRequestLookupResult = Schema.Struct({
  /** False where the host cannot be asked this way; the listings are all there is. */
  supported: Schema.Boolean,
  /** An item the host could not answer this time is left out, not answered with null. */
  answers: Schema.Array(PullRequestLookupAnswer),
});
export type PullRequestLookupResult = typeof PullRequestLookupResult.Type;

export class PullRequestServiceError extends Schema.TaggedError<PullRequestServiceError>()(
  "PullRequestServiceError",
  {
    operation: Schema.String,
    detail: Schema.String,
  },
) {
  override get message(): string {
    return `Pull request service failed in ${this.operation}: ${this.detail}`;
  }
}

/**
 * Points at one pull request. The project names the checkout whose host tool
 * runs the call; the repository is the one it addresses, which is not the
 * project's own remote for a pull request the viewer opened elsewhere.
 */
export const PullRequestRef = Schema.Struct({
  projectId: ProjectId,
  /** `owner/name`, in whatever spelling the host reports. */
  repository: TrimmedNonEmptyString,
  number: PositiveInt,
  /** Expected canonical host for `projectId`; rejected if the project's remote moved elsewhere. */
  host: Schema.optionalKey(TrimmedNonEmptyString),
});
export type PullRequestRef = typeof PullRequestRef.Type;

export const PullRequestCheckStatus = Schema.Literals(["pending", "success", "failure", "skipped"]);
export type PullRequestCheckStatus = typeof PullRequestCheckStatus.Type;

/** One run in the host's check rollup, as the detail surface lists it. */
export const PullRequestCheck = Schema.Struct({
  /** Stable identity distinguishing checks that share a display name across workflows or types. */
  id: Schema.optionalKey(TrimmedNonEmptyString),
  name: TrimmedNonEmptyString,
  status: PullRequestCheckStatus,
  description: Schema.NullOr(Schema.String),
  url: Schema.NullOr(Schema.String),
  /** True when the base branch's protection rules require this check to pass. */
  required: Schema.optionalKey(Schema.Boolean),
  /** True when a required check has not reported yet for the current head commit. */
  expected: Schema.optionalKey(Schema.Boolean),
  /** True when the host can re-run this check through the `rerun-failed-checks` action. */
  rerunnable: Schema.optionalKey(Schema.Boolean),
  /** The CI run behind it, and its job when one is known, where `url` alone doesn't tell. */
  ci: Schema.optionalKey(Schema.Struct({ runId: CiId, jobId: Schema.NullOr(CiId) })),
});
export type PullRequestCheck = typeof PullRequestCheck.Type;

/**
 * A merge queue giving a pull request back: its own run of the checks, on the
 * pull request merged with the latest base, failed. That run is not the pull
 * request's own, so none of it shows in `checks`.
 */
export const PullRequestMergeQueueRemoval = Schema.Struct({
  /** The host's id for this removal, so the next one can be told apart from it. */
  id: TrimmedNonEmptyString,
  removedAt: IsoDateTime,
  /** What failed in the queue's run; empty where a re-run has passed since. */
  failedChecks: Schema.Array(PullRequestCheck),
});
export type PullRequestMergeQueueRemoval = typeof PullRequestMergeQueueRemoval.Type;

export const PullRequestReviewState = Schema.Literals([
  "approved",
  "changes-requested",
  "commented",
  "dismissed",
]);
export type PullRequestReviewState = typeof PullRequestReviewState.Type;

/** A review verdict, or `pending` while the host is still waiting for one. */
export const PullRequestReviewerState = Schema.Literals([
  "approved",
  "changes-requested",
  "commented",
  "dismissed",
  "pending",
]);
export type PullRequestReviewerState = typeof PullRequestReviewerState.Type;

/** A reviewer is a person or a team; only a team is addressed by a slug. */
export const PullRequestReviewerKind = Schema.Literals(["user", "team"]);
export type PullRequestReviewerKind = typeof PullRequestReviewerKind.Type;

export const PullRequestReviewer = Schema.Struct({
  /** How a reviewer request addresses this reviewer: a login, or a team slug. */
  id: TrimmedNonEmptyString,
  kind: PullRequestReviewerKind,
  login: TrimmedNonEmptyString,
  state: PullRequestReviewerState,
  /** The host's picture for this reviewer; null where it names none. */
  avatarUrl: Schema.NullOr(Schema.String),
});
export type PullRequestReviewer = typeof PullRequestReviewer.Type;

/** Which half of a diff a line belongs to: the old file, or the new one. */
export const PullRequestDiffSide = Schema.Literals(["left", "right"]);
export type PullRequestDiffSide = typeof PullRequestDiffSide.Type;

/** The eight reactions every host that has reactions at all agrees on. */
export const PullRequestReactionContent = Schema.Literals([
  "thumbs-up",
  "thumbs-down",
  "laugh",
  "hooray",
  "confused",
  "heart",
  "rocket",
  "eyes",
]);
export type PullRequestReactionContent = typeof PullRequestReactionContent.Type;

/** One reaction, counted across everyone, with the viewer's own choice marked. */
export const PullRequestReaction = Schema.Struct({
  content: PullRequestReactionContent,
  count: NonNegativeInt,
  viewerReacted: Schema.Boolean,
});
export type PullRequestReaction = typeof PullRequestReaction.Type;

export const PullRequestCommentKind = Schema.Literals(["issue-comment", "review"]);
export type PullRequestCommentKind = typeof PullRequestCommentKind.Type;

/** One entry in the conversation: a plain comment, or a review with a verdict. */
export const PullRequestComment = Schema.Struct({
  id: TrimmedNonEmptyString,
  kind: PullRequestCommentKind,
  author: Schema.NullOr(PullRequestActor),
  body: Schema.String,
  createdAt: IsoDateTime,
  url: Schema.NullOr(Schema.String),
  /** Set on reviews only; a plain comment carries no verdict. */
  reviewState: Schema.NullOr(PullRequestReviewState),
  reactions: Schema.Array(PullRequestReaction),
  /** Whether the viewer may rewrite this remark's words. */
  viewerIsAuthor: Schema.Boolean,
});
export type PullRequestComment = typeof PullRequestComment.Type;

/** One remark inside a review conversation pinned to a diff line. */
export const PullRequestThreadComment = Schema.Struct({
  id: TrimmedNonEmptyString,
  author: Schema.NullOr(PullRequestActor),
  body: Schema.String,
  createdAt: IsoDateTime,
  url: Schema.NullOr(Schema.String),
  reactions: Schema.Array(PullRequestReaction),
  viewerIsAuthor: Schema.Boolean,
});
export type PullRequestThreadComment = typeof PullRequestThreadComment.Type;

/**
 * One conversation on a diff line. `line` is null once the host reports the
 * thread outdated: the line it hung on has left the diff, so it is listed
 * rather than pinned.
 */
export const PullRequestReviewThread = Schema.Struct({
  id: TrimmedNonEmptyString,
  path: TrimmedNonEmptyString,
  line: Schema.NullOr(PositiveInt),
  side: PullRequestDiffSide,
  isResolved: Schema.Boolean,
  isOutdated: Schema.Boolean,
  comments: Schema.Array(PullRequestThreadComment),
});
export type PullRequestReviewThread = typeof PullRequestReviewThread.Type;

export const PullRequestCommit = Schema.Struct({
  oid: TrimmedNonEmptyString,
  messageHeadline: Schema.String,
  committedDate: IsoDateTime,
  authorLogin: Schema.NullOr(Schema.String),
});
export type PullRequestCommit = typeof PullRequestCommit.Type;

/** How the host is allowed to land a pull request, as the repository settings say. */
export const PullRequestMergeMethod = Schema.Literals(["merge", "squash", "rebase"]);
export type PullRequestMergeMethod = typeof PullRequestMergeMethod.Type;

/** How a branch is brought up to date with its base. */
export const PullRequestUpdateMethod = Schema.Literals(["merge", "rebase"]);
export type PullRequestUpdateMethod = typeof PullRequestUpdateMethod.Type;

/** The writes the detail header offers. `draft` is the reverse of `ready`. */
export const PullRequestAction = Schema.Literals([
  "merge",
  "close",
  "reopen",
  "ready",
  "draft",
  "update-branch",
  "enable-auto-merge",
  "disable-auto-merge",
  "rerun-failed-checks",
]);
export type PullRequestAction = typeof PullRequestAction.Type;

export const PullRequestReviewVerdict = Schema.Literals(["approve", "request-changes", "comment"]);
export type PullRequestReviewVerdict = typeof PullRequestReviewVerdict.Type;

/** What a host lets a reviewer do to a conversation on a diff line. */
export const PullRequestReviewCapabilities = Schema.Struct({
  inlineComment: Schema.Boolean,
  reply: Schema.Boolean,
  resolve: Schema.Boolean,
  verdicts: Schema.Array(PullRequestReviewVerdict),
});
export type PullRequestReviewCapabilities = typeof PullRequestReviewCapabilities.Type;

export const PullRequestReviewerCapabilities = Schema.Struct({
  request: Schema.Boolean,
  listCandidates: Schema.Boolean,
});
export type PullRequestReviewerCapabilities = typeof PullRequestReviewerCapabilities.Type;

export const PullRequestEditCapabilities = Schema.Struct({
  pullRequest: Schema.Boolean,
  comment: Schema.Boolean,
  /**
   * Whether inline diff review comments can also be edited. Absent on older
   * servers or hosts where conversation and review comments share the same
   * capability, in which case clients fall back to `comment`.
   */
  reviewComment: Schema.optionalKey(Schema.Boolean),
});
export type PullRequestEditCapabilities = typeof PullRequestEditCapabilities.Type;

/**
 * What this host can do with this pull request. The client hides a control the
 * host lacks; the service refuses a call the capabilities do not allow before
 * anything runs, so a stale client cannot reach past them.
 */
export const PullRequestCapabilities = Schema.Struct({
  diff: Schema.Boolean,
  comment: Schema.Boolean,
  actions: Schema.Array(PullRequestAction),
  /** What the repository itself allows, not what the host supports in general. */
  mergeMethods: Schema.Array(PullRequestMergeMethod),
  updateMethods: Schema.Array(PullRequestUpdateMethod),
  reactions: Schema.Boolean,
  review: PullRequestReviewCapabilities,
  reviewers: PullRequestReviewerCapabilities,
  edit: PullRequestEditCapabilities,
});
export type PullRequestCapabilities = typeof PullRequestCapabilities.Type;

/** Where the head branch stands against its base. */
export const PullRequestBaseComparison = Schema.Literals(["up-to-date", "behind", "unknown"]);
export type PullRequestBaseComparison = typeof PullRequestBaseComparison.Type;

/**
 * What the signed-in viewer may do to this pull request. The client hides what
 * is known to be disallowed; when `writeAccess` is `unknown`, interactive write
 * controls stay usable so the host decides, while unattended automation does
 * not treat unknown as confirmed write access.
 */
export const PullRequestViewerPermissions = Schema.Struct({
  /** Confirmed push access on the repository; false when denied or unknown. */
  canWrite: Schema.Boolean,
  /**
   * Push access standing as reported by the host: `allowed`, `denied`, or
   * `unknown` when the host does not say. Absent from older servers, where
   * `canWrite` carries the known answer.
   */
  writeAccess: Schema.optionalKey(PullRequestWriteAccess),
  /** Signed in and not the author, since a host refuses a self-review. */
  canReview: Schema.Boolean,
  /**
   * Confirmed push access or authorship, which is what a host lets the author
   * do to their own pull request: close, reopen, ready, draft, and the title
   * and description.
   */
  canManage: Schema.Boolean,
  /**
   * Whether the host allows the viewer to update this pull request's head
   * branch (for example, GitHub's `viewerCanUpdateBranch`, which can be true
   * for a fork PR author without push access on the base repository).
   */
  canUpdateBranch: Schema.optionalKey(Schema.Boolean),
});
export type PullRequestViewerPermissions = typeof PullRequestViewerPermissions.Type;

/**
 * Everything the detail surface renders above its tabs. The project fields
 * carry the workspace context the markdown renderer and hand-offs need.
 */
export const PullRequestDetail = Schema.Struct({
  provider: SourceControlProviderKind,
  /** Canonical lowercased host (e.g. `github.com`, `github.acme.internal`). Absent from older servers. */
  host: Schema.optionalKey(TrimmedNonEmptyString),
  projectId: ProjectId,
  projectTitle: TrimmedNonEmptyString,
  workspaceRoot: TrimmedNonEmptyString,
  repository: TrimmedNonEmptyString,
  number: PositiveInt,
  title: TrimmedNonEmptyString,
  body: Schema.String,
  url: TrimmedNonEmptyString,
  author: Schema.NullOr(PullRequestActor),
  state: PullRequestState,
  isDraft: Schema.Boolean,
  mergeability: PullRequestMergeability,
  additions: NonNegativeInt,
  deletions: NonNegativeInt,
  changedFiles: NonNegativeInt,
  headBranch: TrimmedNonEmptyString,
  /** The commit the host has at the head branch, which its checks ran on. Absent where the host does not say. */
  headSha: Schema.optionalKey(TrimmedNonEmptyString),
  baseBranch: TrimmedNonEmptyString,
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
  mergedAt: Schema.NullOr(IsoDateTime),
  closedAt: Schema.NullOr(IsoDateTime),
  viewerIsAuthor: Schema.Boolean,
  reviewDecision: Schema.optionalKey(PullRequestReviewDecision),
  /** Requested users as `pending`, then everyone who has reviewed. */
  reviewers: Schema.Array(PullRequestReviewer),
  labels: Schema.Array(PullRequestLabel),
  checks: Schema.Array(PullRequestCheck),
  checksState: Schema.optionalKey(PullRequestChecksState),
  /** Absent where the host does not say, or has not decided yet after a push. */
  mergeGate: Schema.optionalKey(PullRequestMergeGate),
  /**
   * The base branch's merge queue, where the host has one: the queue decides the
   * merge method and brings the branch current itself. Absent where the base has
   * no queue, or the host does not say.
   */
  mergeQueue: Schema.optionalKey(
    Schema.Struct({
      /** Where this pull request stands in the queue, first is 1; null while it is not queued. */
      position: Schema.NullOr(PositiveInt),
      /** The queue's last word, while it is a removal after failed checks and nothing has queued it since. */
      removal: Schema.optionalKey(PullRequestMergeQueueRemoval),
    }),
  ),
  viewer: PullRequestViewerPermissions,
  /** The methods the repository allows, in the order merge, squash, rebase. */
  mergeMethods: Schema.Array(PullRequestMergeMethod),
  capabilities: PullRequestCapabilities,
  baseComparison: PullRequestBaseComparison,
  /** Null where the host could not compare the branch with its base. */
  behindBy: Schema.NullOr(NonNegativeInt),
  /** True when the base branch protection requires the head branch to be up to date before merging. */
  requiresUpToDateBranch: Schema.optionalKey(Schema.Boolean),
  /** True when the base branch protection requires review conversations to be resolved before merging. */
  requiresConversationResolution: Schema.optionalKey(Schema.Boolean),
  /** Number of unresolved review threads reported by the host. */
  unresolvedThreadCount: Schema.optionalKey(NonNegativeInt),
  /** True when thread pagination stopped at the read cap before seeing every thread. */
  unresolvedThreadCountIncomplete: Schema.optionalKey(Schema.Boolean),
  /** Null where the host does not say whether it is armed to merge on its own. */
  autoMergeEnabled: Schema.NullOr(Schema.Boolean),
  /** The base is not the repository's default branch, so this sits on other work. */
  isStacked: Schema.Boolean,
  defaultBranch: Schema.NullOr(Schema.String),
  /** When this read began, on the server's clock; see `PullRequestListEntry.observedAt`. */
  observedAt: Schema.optionalKey(IsoDateTime),
});
export type PullRequestDetail = typeof PullRequestDetail.Type;

/** The conversation and commits, read separately so the header renders first. */
export const PullRequestActivity = Schema.Struct({
  /** Oldest first. */
  comments: Schema.Array(PullRequestComment),
  commits: Schema.Array(PullRequestCommit),
  reviewThreads: Schema.Array(PullRequestReviewThread),
  /** The pull request description's own reactions. */
  reactions: Schema.Array(PullRequestReaction),
  /** True when the host had more comments, reviews, or review threads than the read cap loaded. */
  truncated: Schema.optionalKey(Schema.Boolean),
  /**
   * Whether the provider knew the authenticated viewer when classifying
   * `viewerIsAuthor` on comments in this activity snapshot.
   */
  viewerKnown: Schema.optionalKey(Schema.Boolean),
});
export type PullRequestActivity = typeof PullRequestActivity.Type;

export const PullRequestFileViewedState = Schema.Literals(["viewed", "unviewed", "dismissed"]);
export type PullRequestFileViewedState = typeof PullRequestFileViewedState.Type;

export const PullRequestFileViewedSource = Schema.Literals(["host", "local"]);
export type PullRequestFileViewedSource = typeof PullRequestFileViewedSource.Type;

/**
 * Viewed standing for one file in a pull request diff. `dismissed` means the
 * reviewer viewed an earlier revision and the file's diff has since changed.
 * `digest` is the content fingerprint for the displayed diff block; `null`
 * means freshness cannot be verified from the returned patch.
 */
export const PullRequestFileViewedEntry = Schema.Struct({
  path: TrimmedNonEmptyString,
  state: PullRequestFileViewedState,
  digest: Schema.optionalKey(Schema.NullOr(TrimmedNonEmptyString)),
});
export type PullRequestFileViewedEntry = typeof PullRequestFileViewedEntry.Type;

/** `truncated` means the host's patch did not fit and the tail was dropped. */
export const PullRequestDiffResult = Schema.Struct({
  patch: Schema.String,
  truncated: Schema.Boolean,
  /**
   * Head commit SHA the returned patch was captured against, when known.
   * Keeps inline review anchoring tied to the patch shown rather than a newer
   * detail refresh.
   */
  headSha: Schema.optionalKey(TrimmedNonEmptyString),
  /**
   * Per-file viewed status from the host (GitHub) or server-local store.
   * Absent on older servers or when the host refused the viewed-state read.
   */
  viewedFiles: Schema.optionalKey(Schema.Array(PullRequestFileViewedEntry)),
  /** Whether `viewedFiles` syncs with the hosting provider or is stored locally on the server. */
  viewedStateSource: Schema.optionalKey(PullRequestFileViewedSource),
});
export type PullRequestDiffResult = typeof PullRequestDiffResult.Type;

export const PullRequestSetFileViewedInput = Schema.Struct({
  ...PullRequestRef.fields,
  path: TrimmedNonEmptyString,
  viewed: Schema.Boolean,
  /**
   * Diff fingerprint returned with `PullRequestDiffResult.viewedFiles` for the
   * revision the reviewer actually read, used by local storage to detect newer
   * pushes without rereading the patch.
   */
  fileDigest: Schema.optionalKey(TrimmedNonEmptyString),
});
export type PullRequestSetFileViewedInput = typeof PullRequestSetFileViewedInput.Type;

export const PullRequestSetFileViewedResult = Schema.Struct({
  path: TrimmedNonEmptyString,
  state: PullRequestFileViewedState,
  source: PullRequestFileViewedSource,
});
export type PullRequestSetFileViewedResult = typeof PullRequestSetFileViewedResult.Type;

export const PullRequestDetailInput = Schema.Struct({
  ...PullRequestRef.fields,
  /** Drops the cached read before running. */
  force: Schema.optionalKey(Schema.Boolean),
  /**
   * The commit the caller knows the head branch was pushed at. A cached read
   * of any other head commit is dropped and read again; nothing else is.
   */
  expectedHeadSha: Schema.optionalKey(TrimmedNonEmptyString),
});
export type PullRequestDetailInput = typeof PullRequestDetailInput.Type;

export const PullRequestActivityInput = Schema.Struct({
  ...PullRequestRef.fields,
  force: Schema.optionalKey(Schema.Boolean),
});
export type PullRequestActivityInput = typeof PullRequestActivityInput.Type;

export const PullRequestDiffInput = Schema.Struct({
  ...PullRequestRef.fields,
  force: Schema.optionalKey(Schema.Boolean),
});
export type PullRequestDiffInput = typeof PullRequestDiffInput.Type;

export const PULL_REQUEST_COMMENT_MAX_LENGTH = 65_536;

export const PullRequestCommentInput = Schema.Struct({
  ...PullRequestRef.fields,
  body: TrimmedNonEmptyString.check(Schema.isMaxLength(PULL_REQUEST_COMMENT_MAX_LENGTH)),
});
export type PullRequestCommentInput = typeof PullRequestCommentInput.Type;

/** The host reports the new comment's URL when it can; older CLIs print nothing. */
export const PullRequestCommentResult = Schema.Struct({
  url: Schema.NullOr(Schema.String),
});
export type PullRequestCommentResult = typeof PullRequestCommentResult.Type;

export const PullRequestActionInput = Schema.Struct({
  ...PullRequestRef.fields,
  action: PullRequestAction,
  /** Merge only; the repository's first allowed method when absent. */
  mergeMethod: Schema.optionalKey(PullRequestMergeMethod),
  /** `update-branch` only; the host's own default when absent. */
  updateMethod: Schema.optionalKey(PullRequestUpdateMethod),
  /** Merge only; leaves the head branch standing when absent. */
  deleteBranch: Schema.optionalKey(Schema.Boolean),
  /** Merge only; when set, hosts that support head-commit guards refuse to merge a different commit. */
  expectedHeadSha: Schema.optionalKey(TrimmedNonEmptyString),
});
export type PullRequestActionInput = typeof PullRequestActionInput.Type;

/** The pull request as the host left it, read fresh after the action ran. */
export const PullRequestActionResult = Schema.Struct({
  state: PullRequestState,
  isDraft: Schema.Boolean,
});
export type PullRequestActionResult = typeof PullRequestActionResult.Type;

/**
 * Where a line comment hangs. A line the change added exists only in the new
 * file, a line it deleted only in the old one, and a context line in both — so
 * only a context line has a side to choose.
 */
export const PullRequestReviewPosition = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("added"), newLine: PositiveInt }),
  Schema.Struct({ kind: Schema.Literal("deleted"), oldLine: PositiveInt }),
  Schema.Struct({
    kind: Schema.Literal("context"),
    oldLine: PositiveInt,
    newLine: PositiveInt,
    side: PullRequestDiffSide,
  }),
]);
export type PullRequestReviewPosition = typeof PullRequestReviewPosition.Type;

/** One line comment held back until the whole review is sent. */
export const PullRequestReviewCommentDraft = Schema.Struct({
  path: TrimmedNonEmptyString,
  /** The path before a rename, where the host needs it to place a left-side line. */
  oldPath: Schema.optionalKey(TrimmedNonEmptyString),
  position: PullRequestReviewPosition,
  body: TrimmedNonEmptyString.check(Schema.isMaxLength(PULL_REQUEST_COMMENT_MAX_LENGTH)),
});
export type PullRequestReviewCommentDraft = typeof PullRequestReviewCommentDraft.Type;

/** A body is required for `request-changes` and `comment`; an approval may be silent. */
export const PullRequestReviewInput = Schema.Struct({
  ...PullRequestRef.fields,
  verdict: PullRequestReviewVerdict,
  body: Schema.String.check(Schema.isMaxLength(PULL_REQUEST_COMMENT_MAX_LENGTH)),
  /** Empty for a verdict with no line comments, which is step 3's whole review. */
  comments: Schema.Array(PullRequestReviewCommentDraft),
  /** Head commit SHA the inline comments were drafted against, when known. */
  commitId: Schema.optionalKey(TrimmedNonEmptyString),
});
export type PullRequestReviewInput = typeof PullRequestReviewInput.Type;

/** The host reports the new review's URL when it can; older CLIs print nothing. */
export const PullRequestReviewResult = Schema.Struct({
  url: Schema.NullOr(Schema.String),
});
export type PullRequestReviewResult = typeof PullRequestReviewResult.Type;

export const PullRequestThreadReplyInput = Schema.Struct({
  ...PullRequestRef.fields,
  threadId: TrimmedNonEmptyString,
  body: TrimmedNonEmptyString.check(Schema.isMaxLength(PULL_REQUEST_COMMENT_MAX_LENGTH)),
});
export type PullRequestThreadReplyInput = typeof PullRequestThreadReplyInput.Type;

export const PullRequestThreadResolutionInput = Schema.Struct({
  ...PullRequestRef.fields,
  threadId: TrimmedNonEmptyString,
  resolved: Schema.Boolean,
});
export type PullRequestThreadResolutionInput = typeof PullRequestThreadResolutionInput.Type;

/** An absent `subjectId` reacts on the pull request's own description. */
export const PullRequestReactionInput = Schema.Struct({
  ...PullRequestRef.fields,
  subjectId: Schema.optionalKey(TrimmedNonEmptyString),
  content: PullRequestReactionContent,
  reacted: Schema.Boolean,
});
export type PullRequestReactionInput = typeof PullRequestReactionInput.Type;

/** At least one of `title` and `body`; the service refuses a request that names neither. */
export const PullRequestUpdateInput = Schema.Struct({
  ...PullRequestRef.fields,
  title: Schema.optionalKey(TrimmedNonEmptyString),
  body: Schema.optionalKey(
    Schema.String.check(Schema.isMaxLength(PULL_REQUEST_COMMENT_MAX_LENGTH)),
  ),
});
export type PullRequestUpdateInput = typeof PullRequestUpdateInput.Type;

/** A conversation remark and a line remark are rewritten through different calls. */
export const PullRequestCommentUpdateKind = Schema.Literals(["issue-comment", "review-comment"]);
export type PullRequestCommentUpdateKind = typeof PullRequestCommentUpdateKind.Type;

export const PullRequestCommentUpdateInput = Schema.Struct({
  ...PullRequestRef.fields,
  commentId: TrimmedNonEmptyString,
  kind: PullRequestCommentUpdateKind,
  body: TrimmedNonEmptyString.check(Schema.isMaxLength(PULL_REQUEST_COMMENT_MAX_LENGTH)),
});
export type PullRequestCommentUpdateInput = typeof PullRequestCommentUpdateInput.Type;

/** Someone the viewer may ask for a review, with an outstanding request marked. */
export const PullRequestReviewerCandidate = Schema.Struct({
  id: TrimmedNonEmptyString,
  kind: PullRequestReviewerKind,
  login: TrimmedNonEmptyString,
  name: Schema.NullOr(Schema.String),
  /** The host's picture for this candidate; null where it names none. */
  avatarUrl: Schema.NullOr(Schema.String),
  requested: Schema.Boolean,
});
export type PullRequestReviewerCandidate = typeof PullRequestReviewerCandidate.Type;

export const PullRequestReviewerCandidateList = Schema.Struct({
  candidates: Schema.Array(PullRequestReviewerCandidate),
});
export type PullRequestReviewerCandidateList = typeof PullRequestReviewerCandidateList.Type;

/** One call for both directions: asking for a review and taking the ask back. */
export const PullRequestReviewerRequestInput = Schema.Struct({
  ...PullRequestRef.fields,
  reviewers: Schema.Array(
    Schema.Struct({ id: TrimmedNonEmptyString, kind: PullRequestReviewerKind }),
  ),
  requested: Schema.Boolean,
});
export type PullRequestReviewerRequestInput = typeof PullRequestReviewerRequestInput.Type;
