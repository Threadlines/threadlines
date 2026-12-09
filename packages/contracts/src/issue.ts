import * as Schema from "effect/Schema";

import {
  IsoDateTime,
  NonNegativeInt,
  PositiveInt,
  ProjectId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import {
  PULL_REQUEST_COMMENT_MAX_LENGTH,
  PullRequestActor,
  PullRequestLabel,
  PullRequestListProjectErrorReason,
  PullRequestReaction,
  PullRequestReactionContent,
  PullRequestState,
  PullRequestWriteAccess,
} from "./pullRequest.ts";

/**
 * Providers supported by the Issues surface. Superset of `SourceControlProviderKind`
 * so issue trackers without Git remotes (such as Jira Cloud) stay cleanly separated
 * from Git source-control RPCs.
 */
export const IssueProviderKind = Schema.Literals([
  "github",
  "gitlab",
  "azure-devops",
  "bitbucket",
  "gitea",
  "jira",
  "unknown",
]);
export type IssueProviderKind = typeof IssueProviderKind.Type;

/** Whether an issue is still active or settled. */
export const IssueState = Schema.Literals(["open", "closed"]);
export type IssueState = typeof IssueState.Type;

/** Why a closed issue was closed, where the host distinguishes completed from not planned. */
export const IssueStateReason = Schema.Literals(["completed", "not-planned", "reopened"]);
export type IssueStateReason = typeof IssueStateReason.Type;

/** Primary listing views offered by the Issues page. */
export const IssueScope = Schema.Literals(["maintained", "authored", "assigned"]);
export type IssueScope = typeof IssueScope.Type;

/** Supported server-side sort orders across GitHub, GitLab, and Azure DevOps. */
export const IssueSort = Schema.Literals(["updated", "created", "oldest"]);
export type IssueSort = typeof IssueSort.Type;

/** Markup format of an issue body or comment so HTML descriptions are never mangled as Markdown. */
export const IssueBodyFormat = Schema.Literals(["markdown", "html"]);
export type IssueBodyFormat = typeof IssueBodyFormat.Type;

export const IssueWriteAccess = PullRequestWriteAccess;
export type IssueWriteAccess = typeof IssueWriteAccess.Type;

export const IssueActor = Schema.Struct({
  ...PullRequestActor.fields,
  /** Host-native unique user identifier where display names are not unique (e.g. Jira accountId). */
  id: Schema.optionalKey(TrimmedNonEmptyString),
});
export type IssueActor = typeof IssueActor.Type;

export const IssueLabel = PullRequestLabel;
export type IssueLabel = typeof IssueLabel.Type;

export const IssueReactionContent = PullRequestReactionContent;
export type IssueReactionContent = typeof IssueReactionContent.Type;

export const IssueReaction = PullRequestReaction;
export type IssueReaction = typeof IssueReaction.Type;

export const ISSUE_TITLE_MAX_LENGTH = 512;
export const ISSUE_BODY_MAX_LENGTH = PULL_REQUEST_COMMENT_MAX_LENGTH;
export const ISSUE_QUERY_MAX_LENGTH = 500;
export const ISSUE_LIST_DEFAULT_LIMIT = 50;
export const ISSUE_LIST_MAX_LIMIT = 100;

/**
 * Addresses one issue container on a host:
 * - GitHub: `owner/repo`
 * - GitLab: `group/subgroup/project`
 * - Azure DevOps: `org/project` (work items belong to a project, not one Git repo)
 * - Jira Cloud: `PROJ` (project key on `<site>.atlassian.net`)
 *
 * `account` pins the authenticated account on hosts that support multiple logins
 * (for example personal and work accounts on `github.com`).
 */
export const IssueContainerRef = Schema.Struct({
  provider: IssueProviderKind,
  host: TrimmedNonEmptyString,
  container: TrimmedNonEmptyString,
  account: Schema.optionalKey(TrimmedNonEmptyString),
});
export type IssueContainerRef = typeof IssueContainerRef.Type;

/** Unambiguously addresses one issue or work item without requiring a local workspace checkout. */
export const IssueRef = Schema.Struct({
  ...IssueContainerRef.fields,
  number: PositiveInt,
});
export type IssueRef = typeof IssueRef.Type;

/**
 * A Git repository linked to an issue container, with verified clone URLs and
 * optional matching local Threadlines workspace project.
 */
export const IssueRepositoryTarget = Schema.Struct({
  repository: TrimmedNonEmptyString,
  httpsUrl: Schema.NullOr(TrimmedNonEmptyString),
  sshUrl: Schema.NullOr(TrimmedNonEmptyString),
  projectId: Schema.optionalKey(ProjectId),
  projectTitle: Schema.optionalKey(TrimmedNonEmptyString),
});
export type IssueRepositoryTarget = typeof IssueRepositoryTarget.Type;

/** One discovered writable/maintained repository or project. */
export const IssueContainerSummary = Schema.Struct({
  provider: IssueProviderKind,
  host: TrimmedNonEmptyString,
  container: TrimmedNonEmptyString,
  account: Schema.optionalKey(TrimmedNonEmptyString),
  label: TrimmedNonEmptyString,
  openIssueCount: Schema.NullOr(NonNegativeInt),
  viewerWriteAccess: IssueWriteAccess,
  repositories: Schema.Array(IssueRepositoryTarget),
  inWorkspace: Schema.Boolean,
});
export type IssueContainerSummary = typeof IssueContainerSummary.Type;

export const IssueHostAvailability = Schema.Literals([
  "ready",
  "unauthenticated",
  "missing-tool",
  "unsupported",
  "failed",
]);
export type IssueHostAvailability = typeof IssueHostAvailability.Type;

/** Status of one discovered provider host/account so gaps never read like an empty inbox. */
export const IssueHostStatus = Schema.Struct({
  provider: IssueProviderKind,
  host: TrimmedNonEmptyString,
  account: Schema.NullOr(TrimmedNonEmptyString),
  status: IssueHostAvailability,
  detail: Schema.NullOr(Schema.String),
});
export type IssueHostStatus = typeof IssueHostStatus.Type;

export const IssueListError = Schema.Struct({
  provider: IssueProviderKind,
  host: TrimmedNonEmptyString,
  container: Schema.NullOr(TrimmedNonEmptyString),
  account: Schema.optionalKey(TrimmedNonEmptyString),
  reason: PullRequestListProjectErrorReason,
  detail: Schema.String,
});
export type IssueListError = typeof IssueListError.Type;

/** One issue row as the Issues list renders it. */
export const IssueListEntry = Schema.Struct({
  provider: IssueProviderKind,
  host: TrimmedNonEmptyString,
  container: TrimmedNonEmptyString,
  account: Schema.optionalKey(TrimmedNonEmptyString),
  number: PositiveInt,
  /** Host-native display key where issues are not rendered as `#<number>` (e.g. Jira `ENG-123`). */
  displayKey: Schema.optionalKey(TrimmedNonEmptyString),
  title: TrimmedNonEmptyString,
  url: TrimmedNonEmptyString,
  state: IssueState,
  stateReason: Schema.NullOr(IssueStateReason),
  /** Host-native workflow state label (e.g. Azure DevOps "Doing" / "In Progress"). */
  hostState: Schema.optionalKey(TrimmedNonEmptyString),
  /** Host-native item type (e.g. Azure DevOps "Bug", "Issue", "User Story"). */
  workItemType: Schema.optionalKey(TrimmedNonEmptyString),
  author: Schema.NullOr(IssueActor),
  assignees: Schema.Array(IssueActor),
  labels: Schema.Array(IssueLabel),
  commentCount: NonNegativeInt,
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
  closedAt: Schema.NullOr(IsoDateTime),
  viewerIsAuthor: Schema.Boolean,
  viewerIsAssigned: Schema.Boolean,
  viewerWriteAccess: IssueWriteAccess,
  repositories: Schema.Array(IssueRepositoryTarget),
  inWorkspace: Schema.Boolean,
});
export type IssueListEntry = typeof IssueListEntry.Type;

export const IssueListInput = Schema.Struct({
  scope: IssueScope,
  state: IssueState,
  query: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(ISSUE_QUERY_MAX_LENGTH))),
  provider: Schema.optionalKey(IssueProviderKind),
  host: Schema.optionalKey(TrimmedNonEmptyString),
  account: Schema.optionalKey(TrimmedNonEmptyString),
  container: Schema.optionalKey(TrimmedNonEmptyString),
  labels: Schema.optionalKey(Schema.Array(TrimmedNonEmptyString).check(Schema.isMaxLength(20))),
  assignee: Schema.optionalKey(TrimmedNonEmptyString),
  author: Schema.optionalKey(TrimmedNonEmptyString),
  workspaceOnly: Schema.optionalKey(Schema.Boolean),
  sort: Schema.optionalKey(IssueSort),
  limit: Schema.optionalKey(PositiveInt.check(Schema.isLessThanOrEqualTo(ISSUE_LIST_MAX_LIMIT))),
  /** Opaque server-side merge pager token returned by the previous page. */
  cursor: Schema.optionalKey(TrimmedNonEmptyString),
  /** Drops cached host/repository discovery and list pages before reading. */
  force: Schema.optionalKey(Schema.Boolean),
});
export type IssueListInput = typeof IssueListInput.Type;

export const IssueListResult = Schema.Struct({
  entries: Schema.Array(IssueListEntry),
  containers: Schema.Array(IssueContainerSummary),
  hosts: Schema.Array(IssueHostStatus),
  nextCursor: Schema.NullOr(TrimmedNonEmptyString),
  hasMore: Schema.Boolean,
  errors: Schema.Array(IssueListError),
});
export type IssueListResult = typeof IssueListResult.Type;

export const IssueCapabilities = Schema.Struct({
  comment: Schema.Boolean,
  editIssue: Schema.Boolean,
  editComment: Schema.Boolean,
  closeReopen: Schema.Boolean,
  closeReasons: Schema.Boolean,
  reactions: Schema.Boolean,
  labels: Schema.Boolean,
  assignees: Schema.Boolean,
  create: Schema.Boolean,
  listLabelCandidates: Schema.Boolean,
  listAssigneeCandidates: Schema.Boolean,
});
export type IssueCapabilities = typeof IssueCapabilities.Type;

export const IssueViewerPermissions = Schema.Struct({
  canWrite: Schema.Boolean,
  writeAccess: IssueWriteAccess,
  canManage: Schema.Boolean,
  canComment: Schema.Boolean,
});
export type IssueViewerPermissions = typeof IssueViewerPermissions.Type;

export const IssueLinkedPullRequest = Schema.Struct({
  number: PositiveInt,
  title: TrimmedNonEmptyString,
  url: TrimmedNonEmptyString,
  state: PullRequestState,
  isDraft: Schema.Boolean,
  repository: TrimmedNonEmptyString,
  host: Schema.optionalKey(TrimmedNonEmptyString),
});
export type IssueLinkedPullRequest = typeof IssueLinkedPullRequest.Type;

export const IssueComment = Schema.Struct({
  id: TrimmedNonEmptyString,
  author: Schema.NullOr(IssueActor),
  body: Schema.String,
  bodyFormat: IssueBodyFormat,
  /** False when the comment contains attachments or rich host nodes that Markdown editing would lose. */
  bodyEditable: Schema.optionalKey(Schema.Boolean),
  createdAt: IsoDateTime,
  updatedAt: Schema.optionalKey(IsoDateTime),
  url: Schema.NullOr(Schema.String),
  reactions: Schema.Array(IssueReaction),
  viewerIsAuthor: Schema.Boolean,
});
export type IssueComment = typeof IssueComment.Type;

export const IssueDetail = Schema.Struct({
  ...IssueListEntry.fields,
  body: Schema.String,
  bodyFormat: IssueBodyFormat,
  /** False when the body contains attachments or rich host nodes that Markdown editing would lose. */
  bodyEditable: Schema.optionalKey(Schema.Boolean),
  viewer: IssueViewerPermissions,
  capabilities: IssueCapabilities,
  linkedPullRequests: Schema.Array(IssueLinkedPullRequest),
  reactions: Schema.Array(IssueReaction),
  comments: Schema.Array(IssueComment),
  commentsHasMore: Schema.Boolean,
  commentsNextCursor: Schema.NullOr(TrimmedNonEmptyString),
});
export type IssueDetail = typeof IssueDetail.Type;

export const IssueDetailInput = Schema.Struct({
  ...IssueRef.fields,
  force: Schema.optionalKey(Schema.Boolean),
});
export type IssueDetailInput = typeof IssueDetailInput.Type;

export const IssueCommentsInput = Schema.Struct({
  ...IssueRef.fields,
  cursor: Schema.optionalKey(TrimmedNonEmptyString),
  limit: Schema.optionalKey(PositiveInt.check(Schema.isLessThanOrEqualTo(100))),
});
export type IssueCommentsInput = typeof IssueCommentsInput.Type;

export const IssueCommentsPage = Schema.Struct({
  comments: Schema.Array(IssueComment),
  hasMore: Schema.Boolean,
  nextCursor: Schema.NullOr(TrimmedNonEmptyString),
});
export type IssueCommentsPage = typeof IssueCommentsPage.Type;

export const IssueCandidatesInput = Schema.Struct({
  ...IssueContainerRef.fields,
  query: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(200))),
});
export type IssueCandidatesInput = typeof IssueCandidatesInput.Type;

export const IssueCandidates = Schema.Struct({
  labels: Schema.Array(IssueLabel),
  assignees: Schema.Array(IssueActor),
  /** Host-native issue/work-item types available for creation in this project (e.g. Jira Task/Bug/Story). */
  workItemTypes: Schema.optionalKey(Schema.Array(TrimmedNonEmptyString)),
});
export type IssueCandidates = typeof IssueCandidates.Type;

export const IssueCreateInput = Schema.Struct({
  ...IssueContainerRef.fields,
  title: TrimmedNonEmptyString.check(Schema.isMaxLength(ISSUE_TITLE_MAX_LENGTH)),
  body: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(ISSUE_BODY_MAX_LENGTH))),
  labels: Schema.optionalKey(Schema.Array(TrimmedNonEmptyString).check(Schema.isMaxLength(50))),
  assignees: Schema.optionalKey(Schema.Array(TrimmedNonEmptyString).check(Schema.isMaxLength(20))),
  workItemType: Schema.optionalKey(TrimmedNonEmptyString),
});
export type IssueCreateInput = typeof IssueCreateInput.Type;

export const IssueCreateResult = Schema.Struct({
  ...IssueRef.fields,
  displayKey: Schema.optionalKey(TrimmedNonEmptyString),
  title: TrimmedNonEmptyString,
  url: TrimmedNonEmptyString,
  state: IssueState,
});
export type IssueCreateResult = typeof IssueCreateResult.Type;

export const IssueCommentInput = Schema.Struct({
  ...IssueRef.fields,
  body: TrimmedNonEmptyString.check(Schema.isMaxLength(ISSUE_BODY_MAX_LENGTH)),
});
export type IssueCommentInput = typeof IssueCommentInput.Type;

export const IssueCommentResult = Schema.Struct({
  id: Schema.NullOr(TrimmedNonEmptyString),
  url: Schema.NullOr(Schema.String),
});
export type IssueCommentResult = typeof IssueCommentResult.Type;

export const IssueUpdateInput = Schema.Struct({
  ...IssueRef.fields,
  title: Schema.optionalKey(
    TrimmedNonEmptyString.check(Schema.isMaxLength(ISSUE_TITLE_MAX_LENGTH)),
  ),
  body: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(ISSUE_BODY_MAX_LENGTH))),
  bodyFormat: Schema.optionalKey(IssueBodyFormat),
  labels: Schema.optionalKey(Schema.Array(TrimmedNonEmptyString).check(Schema.isMaxLength(50))),
  assignees: Schema.optionalKey(Schema.Array(TrimmedNonEmptyString).check(Schema.isMaxLength(20))),
});
export type IssueUpdateInput = typeof IssueUpdateInput.Type;

export const IssueUpdateCommentInput = Schema.Struct({
  ...IssueRef.fields,
  commentId: TrimmedNonEmptyString,
  body: TrimmedNonEmptyString.check(Schema.isMaxLength(ISSUE_BODY_MAX_LENGTH)),
  bodyFormat: Schema.optionalKey(IssueBodyFormat),
});
export type IssueUpdateCommentInput = typeof IssueUpdateCommentInput.Type;

export const IssueSetStateInput = Schema.Struct({
  ...IssueRef.fields,
  state: IssueState,
  stateReason: Schema.optionalKey(Schema.NullOr(IssueStateReason)),
});
export type IssueSetStateInput = typeof IssueSetStateInput.Type;

export const IssueSetStateResult = Schema.Struct({
  state: IssueState,
  stateReason: Schema.NullOr(IssueStateReason),
  hostState: Schema.optionalKey(TrimmedNonEmptyString),
});
export type IssueSetStateResult = typeof IssueSetStateResult.Type;

export const IssueReactionInput = Schema.Struct({
  ...IssueRef.fields,
  /** Absent reacts to the issue description itself; present reacts to that comment id. */
  subjectId: Schema.optionalKey(TrimmedNonEmptyString),
  content: IssueReactionContent,
  reacted: Schema.Boolean,
});
export type IssueReactionInput = typeof IssueReactionInput.Type;

/** One server-synced unread watermark for a local workspace repository. */
export const IssueSeenWatermarkEntry = Schema.Struct({
  provider: IssueProviderKind,
  host: TrimmedNonEmptyString,
  container: TrimmedNonEmptyString,
  /** Host ISO timestamp of newest seen issue activity, or `""` when observed empty. */
  at: Schema.String,
  /** Issue numbers already seen at timestamp `at` (resolves same-timestamp ties). */
  numbers: Schema.Array(PositiveInt),
});
export type IssueSeenWatermarkEntry = typeof IssueSeenWatermarkEntry.Type;

/** Authoritative snapshot of workspace issue seen watermarks synced across connected devices. */
export const IssueSeenSnapshot = Schema.Struct({
  /** Monotonic revision incremented on every watermark update or reset. */
  version: NonNegativeInt,
  /** Monotonic auth generation incremented on source-control or Jira credential changes. */
  authEpoch: NonNegativeInt,
  watermarks: Schema.Array(IssueSeenWatermarkEntry),
});
export type IssueSeenSnapshot = typeof IssueSeenSnapshot.Type;

export const IssueSeenUpdateInput = Schema.Struct({
  /** Auth epoch the client read before computing these updates; stale writes are ignored. */
  authEpoch: NonNegativeInt,
  upserts: Schema.Array(IssueSeenWatermarkEntry).check(Schema.isMaxLength(500)),
  /** When true, the server prunes stored watermarks not present in its current workspace projects. */
  pruneRemovedWorkspaceRepos: Schema.optionalKey(Schema.Boolean),
});
export type IssueSeenUpdateInput = typeof IssueSeenUpdateInput.Type;

export const JiraAuthSiteStatus = Schema.Struct({
  host: TrimmedNonEmptyString,
  account: Schema.NullOr(TrimmedNonEmptyString),
  accountId: Schema.NullOr(TrimmedNonEmptyString),
  email: Schema.NullOr(TrimmedNonEmptyString),
  source: Schema.Literals(["saved", "env"]),
  status: Schema.Literals(["authenticated", "unauthenticated", "error"]),
  detail: Schema.NullOr(Schema.String),
});
export type JiraAuthSiteStatus = typeof JiraAuthSiteStatus.Type;

export const JiraAuthStatusResult = Schema.Struct({
  sites: Schema.Array(JiraAuthSiteStatus),
});
export type JiraAuthStatusResult = typeof JiraAuthStatusResult.Type;

export const JiraCredentialsSaveInput = Schema.Struct({
  site: TrimmedNonEmptyString,
  email: TrimmedNonEmptyString,
  apiToken: TrimmedNonEmptyString,
});
export type JiraCredentialsSaveInput = typeof JiraCredentialsSaveInput.Type;

export const JiraCredentialsClearInput = Schema.Struct({
  host: TrimmedNonEmptyString,
});
export type JiraCredentialsClearInput = typeof JiraCredentialsClearInput.Type;

export class IssueServiceError extends Schema.TaggedError<IssueServiceError>()(
  "IssueServiceError",
  {
    operation: Schema.String,
    detail: Schema.String,
    reason: Schema.optionalKey(
      Schema.Literals([
        "missing-tool",
        "unauthenticated",
        "rate-limited",
        "not-found",
        "expired-cursor",
        "unsupported",
        "failed",
      ]),
    ),
  },
) {
  override get message(): string {
    return `Issue service failed in ${this.operation}: ${this.detail}`;
  }
}
