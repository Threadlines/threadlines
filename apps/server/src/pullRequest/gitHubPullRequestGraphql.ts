import type * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import type {
  PullRequestActor,
  PullRequestFileViewedState,
  PullRequestListState,
  PullRequestMergeQueueRemoval,
  PullRequestReaction,
  PullRequestReactionContent,
  PullRequestReviewCommentDraft,
  PullRequestReviewerCandidate,
  PullRequestReviewerCandidateList,
  PullRequestReviewerKind,
  PullRequestReviewPosition,
  PullRequestReviewThread,
  PullRequestReviewVerdict,
} from "@threadlines/contracts";
import { decodeJsonResult } from "@threadlines/shared/schemaJson";
import {
  extractTrailingCoAuthorTrailers,
  stripAiCoAuthorTrailers,
} from "@threadlines/shared/sourceControl";

import {
  decodeGitHubPullRequestListRow,
  nonEmptyText,
  normalizeActor,
  normalizeChecks,
  normalizeCheckStatus,
  parseGitHubActionsRunId,
  GitHubAuthorSchema,
  GitHubStatusCheckSchema,
  type GitHubPullRequestListRow,
} from "./gitHubPullRequestList.ts";
import {
  LIST_QUEUE_FIELDS,
  listQueueFields,
  listMergeQueueStatus,
} from "../sourceControl/gitHubMergeQueue.ts";
import type { GitHubRequiredStatusCheck } from "./gitHubPullRequestDetail.ts";

type DecodeFailure = Cause.Cause<Schema.SchemaError>;

/** GitHub's own ceiling on a connection page, which is what every read here asks for. */
const GRAPHQL_PAGE_SIZE = 100;

/**
 * The reaction counts on one node. `users { totalCount }` is the whole tally;
 * `viewerHasReacted` is the reader's own place in it.
 */
const REACTION_GROUPS_FIELDS = "reactionGroups { content viewerHasReacted users { totalCount } }";

/**
 * Everything the conversation needs that `gh pr view --json` cannot report: the
 * review threads on diff lines, and the reactions and authorship marks on the
 * pull request and on every remark in it. One document, one request per
 * activity read.
 */
const REVIEW_THREAD_NODES_FIELDS = `
  id
  isResolved
  isOutdated
  path
  line
  diffSide
  comments(first: ${GRAPHQL_PAGE_SIZE}) {
    pageInfo { hasNextPage }
    nodes {
      id
      author { login avatarUrl }
      body
      createdAt
      url
      viewerDidAuthor
      ${REACTION_GROUPS_FIELDS}
    }
  }
`;

export const PULL_REQUEST_CONVERSATION_GRAPHQL_QUERY = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      ${REACTION_GROUPS_FIELDS}
      reviewThreads(first: ${GRAPHQL_PAGE_SIZE}) {
        pageInfo { hasNextPage endCursor }
        nodes {${REVIEW_THREAD_NODES_FIELDS}}
      }
      comments(first: ${GRAPHQL_PAGE_SIZE}) {
        pageInfo { hasNextPage }
        nodes { id viewerDidAuthor author { login avatarUrl } ${REACTION_GROUPS_FIELDS} }
      }
      reviews(first: ${GRAPHQL_PAGE_SIZE}) {
        pageInfo { hasNextPage }
        nodes { id viewerDidAuthor author { login avatarUrl } ${REACTION_GROUPS_FIELDS} }
      }
    }
  }
}`;

export const PULL_REQUEST_REVIEW_THREADS_PAGE_GRAPHQL_QUERY = `query($owner: String!, $name: String!, $number: Int!, $after: String!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      reviewThreads(first: ${GRAPHQL_PAGE_SIZE}, after: $after) {
        pageInfo { hasNextPage endCursor }
        nodes {${REVIEW_THREAD_NODES_FIELDS}}
      }
    }
  }
}`;

const DETAIL_BASE_STATE_BODY_FIELDS = `
  viewerCanUpdateBranch
  isMergeQueueEnabled
  isInMergeQueue
  mergeQueueEntry { position }
  reviewThreads(first: ${GRAPHQL_PAGE_SIZE}) {
    pageInfo { hasNextPage endCursor }
    nodes { isResolved }
  }
  timelineItems(last: 1, itemTypes: [ADDED_TO_MERGE_QUEUE_EVENT, REMOVED_FROM_MERGE_QUEUE_EVENT]) {
    nodes {
      __typename
      ... on RemovedFromMergeQueueEvent {
        id
        createdAt
        reason
        beforeCommit {
          statusCheckRollup {
            contexts(first: ${GRAPHQL_PAGE_SIZE}) {
              nodes {
                ... on CheckRun { name status conclusion detailsUrl }
                ... on StatusContext { context state description targetUrl }
              }
            }
          }
        }
      }
    }
  }
`;

/**
 * Everything about the base a detail read needs and `gh pr view --json` cannot
 * report: how far the head branch trails it, whether the viewer can update it,
 * unresolved review thread count, and whether it is guarded by a merge queue.
 *
 * `headRef` is qualified `owner:branch` because a branch on a fork has no name
 * of its own in the base repository.
 */
export const DETAIL_BASE_STATE_GRAPHQL_QUERY = `query($owner: String!, $name: String!, $number: Int!, $headRef: String!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      baseRef { compare(headRef: $headRef) { behindBy } }
      ${DETAIL_BASE_STATE_BODY_FIELDS}
    }
  }
}`;

/**
 * Same base/queue/thread state without `baseRef.compare`, used as a fallback
 * when a deleted fork head branch makes GitHub fail the compare lookup.
 */
export const DETAIL_BASE_STATE_WITHOUT_COMPARE_GRAPHQL_QUERY = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      ${DETAIL_BASE_STATE_BODY_FIELDS}
    }
  }
}`;

/** Subsequent pages of thread resolution flags when a pull request has more than 100 threads. */
export const REVIEW_THREAD_RESOLUTION_PAGE_GRAPHQL_QUERY = `query($owner: String!, $name: String!, $number: Int!, $after: String!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      reviewThreads(first: ${GRAPHQL_PAGE_SIZE}, after: $after) {
        pageInfo { hasNextPage endCursor }
        nodes { isResolved }
      }
    }
  }
}`;

/**
 * Base branch protection rules for an open pull request. Kept separate from
 * {@link DETAIL_BASE_STATE_GRAPHQL_QUERY} and cached per base branch so a
 * permission or schema failure on protection fields never drops base comparison
 * or merge-queue state.
 */
export function branchRulesRequest(owner: string, name: string, branches: readonly string[]) {
  const variables: Record<string, GitHubGraphQlVariable> = { owner, name };
  const definitions = ["$owner: String!", "$name: String!"];
  const fields = branches.map((branch, index) => {
    const variable = `base${index}`;
    variables[variable] = `refs/heads/${branch}`;
    definitions.push(`$${variable}: String!`);
    return `${branchRulesAlias(index)}: ref(qualifiedName: $${variable}) {
      branchProtectionRule {
        requiresStrictStatusChecks
        requiresConversationResolution
        requiredStatusChecks {
          context
          app { slug }
        }
      }
      refUpdateRule {
        requiredStatusCheckContexts
        requiresConversationResolution
      }
    }`;
  });
  return {
    query: `query(${definitions.join(", ")}) { repository(owner: $owner, name: $name) { ${fields.join(" ")} } }`,
    variables,
  };
}

const branchRulesAlias = (index: number) => (index === 0 ? "ref" : `ref${index}`);

/** Best-effort org teams lookup for reviewer suggestions; isolated from assignableUsers so missing `read:org` never breaks user suggestions. */
export const ORG_TEAMS_GRAPHQL_QUERY = `query($owner: String!, $name: String!) {
  repository(owner: $owner, name: $name) {
    owner {
      ... on Organization {
        teams(first: ${GRAPHQL_PAGE_SIZE}) {
          nodes { slug name avatarUrl }
        }
      }
    }
  }
}`;

/** Paginated head-commit check runs with their GitHub Actions workflow run IDs, used by `rerun-failed-checks`. */
export const FAILED_WORKFLOW_RUNS_GRAPHQL_QUERY = `query($owner: String!, $name: String!, $number: Int!, $after: String) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      commits(last: 1) {
        nodes {
          commit {
            statusCheckRollup {
              contexts(first: ${GRAPHQL_PAGE_SIZE}, after: $after) {
                pageInfo { hasNextPage endCursor }
                nodes {
                  __typename
                  ... on CheckRun {
                    name
                    status
                    conclusion
                    detailsUrl
                    startedAt
                    completedAt
                    checkSuite {
                      workflowRun {
                        databaseId
                        workflow { name }
                      }
                    }
                  }
                }
              }
            }
          }
        }
      }
    }
  }
}`;

/**
 * What arming a standing merge instruction has to know first: whether GitHub
 * would take the merge this instant, and whether the base runs a merge queue.
 * A queue turns `gh pr merge --auto` on a green pull request into "join the
 * queue", which is the point, so only a base without one is refused.
 */
export const AUTO_MERGE_READINESS_GRAPHQL_QUERY = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) { mergeStateStatus isMergeQueueEnabled }
  }
}`;

/**
 * What disarming has to know first: whether the host has already taken the
 * pull request into its merge queue. `gh pr merge --disable-auto` stops short
 * on a queued pull request without touching it, so that case is undone by the
 * dequeue mutation instead, which is addressed by node id.
 */
export const MERGE_QUEUE_STANDING_GRAPHQL_QUERY = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) { id isInMergeQueue }
  }
}`;

export const DEQUEUE_PULL_REQUEST_GRAPHQL_MUTATION = `mutation($id: ID!) {
  dequeuePullRequest(input: { id: $id }) { mergeQueueEntry { id } }
}`;

/**
 * PR metadata, repository merge/squash commit defaults, and one page of
 * commits, used before a GitHub merge or squash when stripping recognized AI
 * `Co-Authored-By:` trailers.
 */
export const PULL_REQUEST_MERGE_CREDITS_GRAPHQL_QUERY = `query($owner: String!, $name: String!, $number: Int!, $after: String) {
  repository(owner: $owner, name: $name) {
    squashMergeCommitTitle
    squashMergeCommitMessage
    mergeCommitTitle
    mergeCommitMessage
    pullRequest(number: $number) {
      number
      title
      body
      headRefName
      headRefOid
      commits(first: ${GRAPHQL_PAGE_SIZE}, after: $after) {
        nodes {
          commit {
            messageHeadline
            messageBody
          }
        }
        pageInfo {
          hasNextPage
          endCursor
        }
      }
    }
  }
}`;

const REPOSITORY_LIST_STATE: Readonly<Record<PullRequestListState, string>> = {
  open: "OPEN",
  merged: "MERGED",
  closed: "CLOSED",
};

/**
 * Single-request GraphQL listing for one GitHub repository, combining the core
 * PR fields, author avatars, and (for open listings) merge-queue status and
 * head-commit check rollup in one `gh api graphql` call instead of running
 * `gh pr list`, `withGitHubMergeQueue`, and `withAuthorAvatars` sequentially.
 */
export function buildGitHubRepositoryPullRequestsListQuery(state: PullRequestListState): string {
  const openFields =
    state === "open"
      ? `
        headRefOid
        isInMergeQueue
        ${LIST_QUEUE_FIELDS}
        commits(last: 1) {
          nodes {
            commit {
              statusCheckRollup {
                state
                contexts(first: ${GRAPHQL_PAGE_SIZE}) {
                  pageInfo { hasNextPage }
                  nodes {
                    __typename
                    ... on CheckRun {
                      name
                      status
                      conclusion
                      detailsUrl
                      startedAt
                      completedAt
                      checkSuite { workflowRun { workflow { name } } }
                    }
                    ... on StatusContext {
                      context
                      state
                      targetUrl
                    }
                  }
                }
              }
            }
          }
        }`
      : "";
  const mergedFields = state === "merged" ? "\n        mergeCommit { oid }" : "";
  return `query($owner: String!, $name: String!, $first: Int!) {
  viewer { login }
  repository(owner: $owner, name: $name) {
    viewerPermission
    pullRequests(first: $first, states: [${REPOSITORY_LIST_STATE[state]}], orderBy: { field: CREATED_AT, direction: DESC }) {
      pageInfo { hasNextPage }
      nodes {
        number
        title
        url
        isDraft
        state
        additions
        deletions
        createdAt
        updatedAt
        ${state === "merged" ? "mergedAt" : state === "closed" ? "closedAt" : ""}
        headRefName
        isCrossRepository
        baseRefName
        mergeable
        mergeStateStatus
        reviewDecision
        autoMergeRequest { enabledAt }
        author { __typename login avatarUrl ... on Node { id } }
        labels(first: ${GRAPHQL_PAGE_SIZE}) { nodes { name color } }
        reviewRequests(first: ${GRAPHQL_PAGE_SIZE}) {
          nodes {
            requestedReviewer {
              __typename
              ... on User { login }
              ... on Team { slug name }
            }
          }
        }${openFields}${mergedFields}
      }
    }
  }
}`;
}

/** Labels and outstanding review requests are short lists; this is room to spare. */
const AUTHORED_CONNECTION_PAGE_SIZE = 20;

/**
 * The viewer's own pull requests across the whole host, wherever they are. One
 * search stands in for a listing per repository, which is the only way to reach
 * a contribution to a repository nobody here has checked out.
 *
 * `first` is a variable so the listing asks for as many rows as it would from a
 * repository. The fields are the ones a list row is built from, plus the
 * repository each one is on, what the viewer may do there, and the check rollup
 * of its last commit, since a search cannot be asked for `statusCheckRollup`
 * the way `gh pr list` is.
 */
export function buildGitHubAuthoredPullRequestsQuery(state: PullRequestListState): string {
  const openFields =
    state === "open"
      ? `
        id
        isInMergeQueue
        ${LIST_QUEUE_FIELDS}
        commits(last: 1) { nodes { commit { statusCheckRollup { state } } } }`
      : "";
  return `query($q: String!, $first: Int!) {
  viewer { login }
  search(query: $q, type: ISSUE, first: $first) {
    nodes {
      ... on PullRequest {
        number
        title
        url
        isDraft
        state
        ${state === "merged" ? "mergedAt" : ""}
        createdAt
        updatedAt
        headRefName
        baseRefName
        additions
        deletions
        mergeable
        mergeStateStatus
        reviewDecision
        autoMergeRequest { enabledAt }
        author { login avatarUrl }
        repository { nameWithOwner viewerPermission }
        labels(first: ${AUTHORED_CONNECTION_PAGE_SIZE}) { nodes { name color } }
        reviewRequests(first: ${AUTHORED_CONNECTION_PAGE_SIZE}) {
          nodes { requestedReviewer { ... on User { login } } }
        }${openFields}
      }
    }
  }
}`;
}

/**
 * GitHub counts a merged pull request as closed as well, so the closed slice
 * has to say it is the unmerged half of that.
 */
const AUTHORED_SEARCH_STATE: Readonly<Record<PullRequestListState, string>> = {
  open: "is:open",
  merged: "is:merged",
  closed: "is:closed is:unmerged",
};

/** The search phrase {@link buildGitHubAuthoredPullRequestsQuery} runs. */
export function gitHubAuthoredSearchQuery(input: {
  readonly excludeRepositories?: readonly string[];
  readonly state: PullRequestListState;
}): string {
  let query = `is:pr author:@me ${AUTHORED_SEARCH_STATE[input.state]}`;
  // Budget each exclusion as a NOT and count even qualifiers toward the length limit.
  // The service still filters every covered repository before publishing observations.
  const excluded = new Set<string>();
  for (const repository of input.excludeRepositories ?? []) {
    if (excluded.size === 5) break;
    if (!/^[a-z0-9_-]+\/[a-z0-9_.-]+$/iu.test(repository)) continue;
    const key = repository.toLowerCase();
    if (excluded.has(key)) continue;
    const term = ` -repo:${repository}`;
    if (query.length + term.length > 256) continue;
    query += term;
    excluded.add(key);
  }
  return query;
}

/**
 * What a lookup reads of each pull request: the fields a thread's tag, rows
 * and wrap-up need, spelled the way `gh pr list --json` reports them so one
 * decoder normalises every listing. No nested connections, so a whole lookup
 * costs GitHub about one point however many pull requests it names.
 */
const LOOKUP_PULL_REQUEST_FIELDS =
  "number title url state isDraft headRefName baseRefName additions deletions createdAt updatedAt mergedAt closedAt autoMergeRequest { enabledAt }";

/**
 * How many candidates a branch is asked for, open and settled separately so a
 * run of settled ones can never hide the open one. Forks may use the same
 * branch name; they are read past here, never paged through.
 */
const LOOKUP_BRANCH_CANDIDATES = 10;

/**
 * One request for every number and branch at once, each under an alias of its
 * own. Every value travels as a variable, so no branch name becomes query text.
 */
export function gitHubPullRequestLookupRequest(input: {
  readonly owner: string;
  readonly name: string;
  readonly numbers: ReadonlyArray<number>;
  readonly branches: ReadonlyArray<string>;
}): {
  readonly query: string;
  readonly variables: Readonly<Record<string, GitHubGraphQlVariable>>;
} {
  const declarations = ["$owner: String!", "$name: String!"];
  const selections = input.branches.length ? ["defaultBranchRef { name }"] : [];
  const variables: Record<string, GitHubGraphQlVariable> = { owner: input.owner, name: input.name };
  input.numbers.forEach((number, index) => {
    declarations.push(`$n${index}: Int!`);
    variables[`n${index}`] = number;
    selections.push(
      `n${index}: pullRequest(number: $n${index}) { ...LookupFields isInMergeQueue }`,
    );
  });
  const candidates = (alias: string, index: number, states: string) =>
    `${alias}${index}: pullRequests(headRefName: $b${index}, states: [${states}], first: ${LOOKUP_BRANCH_CANDIDATES}, orderBy: { field: CREATED_AT, direction: DESC }) { pageInfo { hasNextPage } nodes { ...LookupFields isCrossRepository headRefOid ${alias === "bo" ? "isInMergeQueue" : ""} } }`;
  input.branches.forEach((branch, index) => {
    declarations.push(`$b${index}: String!`);
    variables[`b${index}`] = branch;
    selections.push(candidates("bo", index, "OPEN"), candidates("bs", index, "MERGED, CLOSED"));
  });
  return {
    query: [
      `query(${declarations.join(", ")}) {`,
      "  repository(owner: $owner, name: $name) {",
      ...selections.map((selection) => `    ${selection}`),
      "  }",
      "}",
      `fragment LookupFields on PullRequest { ${LOOKUP_PULL_REQUEST_FIELDS} }`,
    ].join("\n"),
    variables,
  };
}

const RawLookupSchema = Schema.Struct({
  data: Schema.Struct({
    repository: Schema.NullOr(Schema.Record(Schema.String, Schema.Unknown)),
  }),
});

const RawLookupCandidatesSchema = Schema.Struct({
  pageInfo: Schema.Struct({ hasNextPage: Schema.Boolean }),
  nodes: Schema.Array(Schema.Unknown),
});

const RawLookupOriginSchema = Schema.Struct({
  isCrossRepository: Schema.optional(Schema.NullOr(Schema.Boolean)),
});

const RawDefaultBranchSchema = Schema.Struct({ name: Schema.String });

const decodeLookup = decodeJsonResult(RawLookupSchema);
const decodeLookupCandidates = Schema.decodeUnknownOption(RawLookupCandidatesSchema);
const decodeLookupOrigin = Schema.decodeUnknownOption(RawLookupOriginSchema);
const decodeDefaultBranch = Schema.decodeUnknownOption(RawDefaultBranchSchema);

/**
 * What {@link gitHubPullRequestLookupRequest} answered. Null is GitHub saying
 * there is none; an item it said nothing usable about is left out.
 */
export interface GitHubPullRequestLookup {
  readonly numbers: ReadonlyMap<number, GitHubPullRequestListRow | null>;
  readonly branches: ReadonlyMap<string, GitHubPullRequestListRow | null>;
}

/** The candidates opened from this repository's own branch; a fork's of the same name is not the thread's. */
function sameRepositoryCandidates(raw: unknown): {
  readonly rows: ReadonlyArray<GitHubPullRequestListRow>;
  readonly more: boolean;
} | null {
  const candidates = decodeLookupCandidates(raw);
  if (Option.isNone(candidates)) {
    return null;
  }
  const rows = candidates.value.nodes.flatMap((node) => {
    const origin = decodeLookupOrigin(node);
    if (Option.isSome(origin) && origin.value.isCrossRepository === true) {
      return [];
    }
    const row = decodeGitHubPullRequestListRow(node);
    if (row === null) return [];
    return Option.isSome(origin) && origin.value.isCrossRepository === false
      ? [{ ...row, isCrossRepository: false }]
      : [row];
  });
  return { rows, more: candidates.value.pageInfo.hasNextPage };
}

/**
 * Decodes a lookup. A branch's answer is its open pull request, else its
 * newest settled one; on the default branch only an open one counts, the way
 * the checkout's own status reads it, since a merge from there is history. A
 * branch whose candidates ran past the page without the one it needs from this
 * repository is left unanswered rather than called empty or settled.
 */
export function decodeGitHubPullRequestLookupJson(
  raw: string,
  request: { readonly numbers: ReadonlyArray<number>; readonly branches: ReadonlyArray<string> },
): Result.Result<GitHubPullRequestLookup, DecodeFailure> {
  const decoded = decodeLookup(raw);
  if (!Result.isSuccess(decoded)) {
    return Result.fail(decoded.failure);
  }
  const repository = decoded.success.data.repository;
  const numbers = new Map<number, GitHubPullRequestListRow | null>();
  const branches = new Map<string, GitHubPullRequestListRow | null>();
  if (repository === null) {
    return Result.succeed({ numbers, branches });
  }
  const defaultBranch = decodeDefaultBranch(repository["defaultBranchRef"]);
  const defaultBranchName = Option.isSome(defaultBranch) ? defaultBranch.value.name : null;

  request.numbers.forEach((number, index) => {
    const node = repository[`n${index}`];
    if (node === null) {
      numbers.set(number, null);
      return;
    }
    const row = decodeGitHubPullRequestListRow(node);
    if (row !== null && row.number === number) {
      numbers.set(number, row);
    }
  });

  request.branches.forEach((branch, index) => {
    const open = sameRepositoryCandidates(repository[`bo${index}`]);
    const settled = sameRepositoryCandidates(repository[`bs${index}`]);
    if (open === null || settled === null) {
      return;
    }
    // An open one past the page outranks any settled one, so a crowded open
    // page settles nothing.
    const answer =
      open.rows[0] ??
      (open.more
        ? undefined
        : branch === defaultBranchName
          ? null
          : (settled.rows[0] ?? (settled.more ? undefined : null)));
    if (answer !== undefined) {
      branches.set(branch, answer);
    }
  });

  return Result.succeed({ numbers, branches });
}

/** The people this pull request may be sent to, with whoever is on it already marked. */
export const REVIEWER_CANDIDATES_GRAPHQL_QUERY = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    assignableUsers(first: ${GRAPHQL_PAGE_SIZE}) {
      nodes { login name avatarUrl }
    }
    pullRequest(number: $number) {
      author { login }
      reviewRequests(first: ${GRAPHQL_PAGE_SIZE}) {
        nodes {
          requestedReviewer {
            ... on User { login name avatarUrl }
            ... on Team { slug name avatarUrl }
            ... on Bot { login avatarUrl }
          }
        }
      }
    }
  }
}`;

/**
 * The pull request's own node id, which is what a reaction on its description
 * is addressed by. Read only when one is being written: the conversation
 * carries an id for every remark in it, and the pull request is the one subject
 * nothing in it names.
 */
export const PULL_REQUEST_NODE_ID_GRAPHQL_QUERY = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) { pullRequest(number: $number) { id } }
}`;

/**
 * Where a client-given subject actually hangs. A subject id is trusted to be
 * whatever node it names, and that node can belong to any pull request on the
 * host, so the mutation would write wherever the id really points unless this
 * confirms the two agree first.
 */
export const REACTION_SUBJECT_SCOPE_GRAPHQL_QUERY = `query($owner: String!, $name: String!, $number: Int!, $subjectId: ID!) {
  repository(owner: $owner, name: $name) { pullRequest(number: $number) { id } }
  node(id: $subjectId) {
    id
    ... on IssueComment { pullRequest { id } }
    ... on PullRequestReviewComment { pullRequest { id } }
    ... on PullRequestReview { pullRequest { id } }
  }
}`;

export const ADD_REACTION_GRAPHQL_MUTATION = `mutation($subjectId: ID!, $content: ReactionContent!) {
  addReaction(input: { subjectId: $subjectId, content: $content }) { reaction { content } }
}`;

export const REMOVE_REACTION_GRAPHQL_MUTATION = `mutation($subjectId: ID!, $content: ReactionContent!) {
  removeReaction(input: { subjectId: $subjectId, content: $content }) { reaction { content } }
}`;

export const RESOLVE_REVIEW_THREAD_GRAPHQL_MUTATION = `mutation($threadId: ID!) {
  resolveReviewThread(input: { threadId: $threadId }) { thread { isResolved } }
}`;

export const UNRESOLVE_REVIEW_THREAD_GRAPHQL_MUTATION = `mutation($threadId: ID!) {
  unresolveReviewThread(input: { threadId: $threadId }) { thread { isResolved } }
}`;

export const REVIEW_THREAD_REPLY_GRAPHQL_MUTATION = `mutation($threadId: ID!, $body: String!) {
  addPullRequestReviewThreadReply(input: { pullRequestReviewThreadId: $threadId, body: $body }) {
    comment { id }
  }
}`;

/**
 * The two comment mutations name their comment differently, but the variable is
 * spelled the same in both, so a rewrite sends one set of variables whichever
 * kind of remark it is.
 */
export const UPDATE_ISSUE_COMMENT_GRAPHQL_MUTATION = `mutation($commentId: ID!, $body: String!) {
  updateIssueComment(input: { id: $commentId, body: $body }) { issueComment { id } }
}`;

export const UPDATE_REVIEW_COMMENT_GRAPHQL_MUTATION = `mutation($commentId: ID!, $body: String!) {
  updatePullRequestReviewComment(input: { pullRequestReviewCommentId: $commentId, body: $body }) {
    pullRequestReviewComment { id }
  }
}`;

/** A list of ids is a variable too: one read asks about a batch of accounts. */
export type GitHubGraphQlVariable = string | number | boolean | null | ReadonlyArray<string>;

const GraphQlRequestSchema = Schema.Struct({
  query: Schema.String,
  variables: Schema.Record(
    Schema.String,
    Schema.Union([
      Schema.String,
      Schema.Number,
      Schema.Boolean,
      Schema.Null,
      Schema.Array(Schema.String),
    ]),
  ),
});

const encodeGraphQlRequest = Schema.encodeSync(Schema.fromJsonString(GraphQlRequestSchema));

/**
 * A GraphQL request as `gh api graphql --input -` takes it. Document and
 * variables travel together on stdin, so a reader's own words never reach argv,
 * where they would show up in process listings and in failure messages.
 */
export function encodeGraphQlRequestJson(input: {
  readonly query: string;
  readonly variables: Readonly<Record<string, GitHubGraphQlVariable>>;
}): string {
  return encodeGraphQlRequest({ query: input.query, variables: { ...input.variables } });
}

const REACTION_CONTENT_BY_GITHUB: Readonly<Record<string, PullRequestReactionContent>> = {
  THUMBS_UP: "thumbs-up",
  THUMBS_DOWN: "thumbs-down",
  LAUGH: "laugh",
  HOORAY: "hooray",
  CONFUSED: "confused",
  HEART: "heart",
  ROCKET: "rocket",
  EYES: "eyes",
};

const GITHUB_REACTION_BY_CONTENT: Readonly<Record<PullRequestReactionContent, string>> = {
  "thumbs-up": "THUMBS_UP",
  "thumbs-down": "THUMBS_DOWN",
  laugh: "LAUGH",
  hooray: "HOORAY",
  confused: "CONFUSED",
  heart: "HEART",
  rocket: "ROCKET",
  eyes: "EYES",
};

/** The enum value a reaction mutation names this reaction by. */
export function gitHubReactionContent(content: PullRequestReactionContent): string {
  return GITHUB_REACTION_BY_CONTENT[content];
}

const RawReactionGroupsSchema = Schema.optional(
  Schema.NullOr(
    Schema.Array(
      Schema.Struct({
        content: Schema.optional(Schema.NullOr(Schema.String)),
        viewerHasReacted: Schema.optional(Schema.NullOr(Schema.Boolean)),
        users: Schema.optional(
          Schema.NullOr(
            Schema.Struct({ totalCount: Schema.optional(Schema.NullOr(Schema.Number)) }),
          ),
        ),
      }),
    ),
  ),
);

type RawReactionGroups = typeof RawReactionGroupsSchema.Type;

/**
 * The groups GitHub answered with, as the contract carries them. A group nobody
 * chose is dropped: GitHub answers with a group per content it knows, including
 * every empty one.
 */
function toReactions(groups: RawReactionGroups): ReadonlyArray<PullRequestReaction> {
  const reactions: PullRequestReaction[] = [];
  for (const group of groups ?? []) {
    const content = REACTION_CONTENT_BY_GITHUB[nonEmptyText(group.content)?.toUpperCase() ?? ""];
    const count = Math.trunc(group.users?.totalCount ?? 0);
    if (content === undefined || count <= 0) {
      continue;
    }
    reactions.push({ content, count, viewerReacted: group.viewerHasReacted === true });
  }
  return reactions;
}

const RawThreadCommentSchema = Schema.Struct({
  id: Schema.String,
  author: Schema.optional(Schema.NullOr(GitHubAuthorSchema)),
  body: Schema.optional(Schema.NullOr(Schema.String)),
  createdAt: Schema.String,
  url: Schema.optional(Schema.NullOr(Schema.String)),
  viewerDidAuthor: Schema.optional(Schema.NullOr(Schema.Boolean)),
  reactionGroups: RawReactionGroupsSchema,
});

const RawAnnotatedNodeSchema = Schema.Struct({
  id: Schema.optional(Schema.NullOr(Schema.String)),
  viewerDidAuthor: Schema.optional(Schema.NullOr(Schema.Boolean)),
  author: Schema.optional(Schema.NullOr(GitHubAuthorSchema)),
  reactionGroups: RawReactionGroupsSchema,
});

const RawPageInfoSchema = Schema.optional(
  Schema.NullOr(
    Schema.Struct({
      hasNextPage: Schema.optional(Schema.NullOr(Schema.Boolean)),
      endCursor: Schema.optional(Schema.NullOr(Schema.String)),
    }),
  ),
);

const RawReviewThreadNodeSchema = Schema.Struct({
  id: Schema.optional(Schema.NullOr(Schema.String)),
  isResolved: Schema.optional(Schema.NullOr(Schema.Boolean)),
  isOutdated: Schema.optional(Schema.NullOr(Schema.Boolean)),
  path: Schema.optional(Schema.NullOr(Schema.String)),
  line: Schema.optional(Schema.NullOr(Schema.Number)),
  diffSide: Schema.optional(Schema.NullOr(Schema.String)),
  comments: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        pageInfo: RawPageInfoSchema,
        nodes: Schema.Array(RawThreadCommentSchema),
      }),
    ),
  ),
});

const RawConversationSchema = Schema.Struct({
  data: Schema.Struct({
    repository: Schema.NullOr(
      Schema.Struct({
        pullRequest: Schema.NullOr(
          Schema.Struct({
            reactionGroups: RawReactionGroupsSchema,
            reviewThreads: Schema.optional(
              Schema.NullOr(
                Schema.Struct({
                  pageInfo: RawPageInfoSchema,
                  nodes: Schema.Array(Schema.NullOr(RawReviewThreadNodeSchema)),
                }),
              ),
            ),
            comments: Schema.optional(
              Schema.NullOr(
                Schema.Struct({
                  pageInfo: RawPageInfoSchema,
                  nodes: Schema.Array(RawAnnotatedNodeSchema),
                }),
              ),
            ),
            reviews: Schema.optional(
              Schema.NullOr(
                Schema.Struct({
                  pageInfo: RawPageInfoSchema,
                  nodes: Schema.Array(RawAnnotatedNodeSchema),
                }),
              ),
            ),
          }),
        ),
      }),
    ),
  }),
});

const RawReviewThreadsPageSchema = Schema.Struct({
  data: Schema.Struct({
    repository: Schema.NullOr(
      Schema.Struct({
        pullRequest: Schema.NullOr(
          Schema.Struct({
            reviewThreads: Schema.optional(
              Schema.NullOr(
                Schema.Struct({
                  pageInfo: RawPageInfoSchema,
                  nodes: Schema.Array(Schema.NullOr(RawReviewThreadNodeSchema)),
                }),
              ),
            ),
          }),
        ),
      }),
    ),
  }),
});

/** What a GraphQL read adds to a remark `gh pr view --json` already reported. */
export interface GitHubCommentAnnotation {
  readonly reactions: ReadonlyArray<PullRequestReaction>;
  readonly viewerIsAuthor: boolean;
  /** The author with their picture, which `gh pr view --json` never carries. */
  readonly author: PullRequestActor | null;
}

/** Everything one activity read learns from GraphQL, keyed the way it is used. */
export interface GitHubPullRequestConversation {
  readonly reviewThreads: ReadonlyArray<PullRequestReviewThread>;
  /** The pull request description's own reactions. */
  readonly reactions: ReadonlyArray<PullRequestReaction>;
  /** Keyed by the node id `gh pr view --json` reports for the same remark. */
  readonly annotationsByCommentId: ReadonlyMap<string, GitHubCommentAnnotation>;
  /** Pagination cursor when `reviewThreads` has more pages to fetch. */
  readonly reviewThreadsPageInfo: {
    readonly hasNextPage: boolean;
    readonly endCursor: string | null;
  };
  /** True when comments, reviews, or thread comments were truncated by the page limit. */
  readonly truncated: boolean;
}

export interface GitHubReviewThreadsPage {
  readonly reviewThreads: ReadonlyArray<PullRequestReviewThread>;
  readonly hasNextPage: boolean;
  readonly endCursor: string | null;
  readonly commentsTruncated: boolean;
}

const decodeConversation = decodeJsonResult(RawConversationSchema);
const decodeReviewThreadsPage = decodeJsonResult(RawReviewThreadsPageSchema);

function decodeReviewThreadNodes(
  nodes: ReadonlyArray<Schema.Schema.Type<typeof RawReviewThreadNodeSchema> | null>,
): {
  readonly reviewThreads: ReadonlyArray<PullRequestReviewThread>;
  readonly commentsTruncated: boolean;
} {
  let commentsTruncated = false;
  const reviewThreads = nodes.flatMap((thread): ReadonlyArray<PullRequestReviewThread> => {
    if (thread?.comments?.pageInfo?.hasNextPage === true) {
      commentsTruncated = true;
    }
    const id = nonEmptyText(thread?.id);
    const path = nonEmptyText(thread?.path);
    const comments = thread?.comments?.nodes ?? [];
    if (id === null || path === null || comments.length === 0) {
      return [];
    }
    const line = thread?.line ?? null;
    return [
      {
        id,
        path,
        line: line !== null && line > 0 ? Math.trunc(line) : null,
        side: thread?.diffSide?.trim().toUpperCase() === "LEFT" ? "left" : "right",
        isResolved: thread?.isResolved === true,
        isOutdated: thread?.isOutdated === true,
        comments: comments.map((comment) => ({
          id: comment.id,
          author: normalizeActor(comment.author),
          body: comment.body ?? "",
          createdAt: comment.createdAt,
          url: nonEmptyText(comment.url),
          reactions: toReactions(comment.reactionGroups),
          viewerIsAuthor: comment.viewerDidAuthor === true,
        })),
      },
    ];
  });
  return { reviewThreads, commentsTruncated };
}

/**
 * Decodes the one GraphQL read an activity makes: the line conversations, plus
 * the reactions and authorship marks for the remarks the JSON read carries.
 *
 * A thread with no id, no path, or no comments is dropped rather than rendered
 * as an empty card. `line` is null once the line the thread hung on has left
 * the diff, which is exactly when GitHub reports the thread outdated.
 */
export function decodeGitHubPullRequestConversationJson(
  raw: string,
): Result.Result<GitHubPullRequestConversation, DecodeFailure> {
  const decoded = decodeConversation(raw);
  if (!Result.isSuccess(decoded)) {
    return Result.fail(decoded.failure);
  }

  const pullRequest = decoded.success.data.repository?.pullRequest ?? null;
  const { reviewThreads, commentsTruncated } = decodeReviewThreadNodes(
    pullRequest?.reviewThreads?.nodes ?? [],
  );

  const annotationsByCommentId = new Map<string, GitHubCommentAnnotation>();
  for (const node of [
    ...(pullRequest?.comments?.nodes ?? []),
    ...(pullRequest?.reviews?.nodes ?? []),
  ]) {
    const id = nonEmptyText(node.id);
    if (id === null) {
      continue;
    }
    annotationsByCommentId.set(id, {
      reactions: toReactions(node.reactionGroups),
      viewerIsAuthor: node.viewerDidAuthor === true,
      author: normalizeActor(node.author),
    });
  }

  const threadEndCursor = nonEmptyText(pullRequest?.reviewThreads?.pageInfo?.endCursor);
  const threadHasNextPage =
    pullRequest?.reviewThreads?.pageInfo?.hasNextPage === true && threadEndCursor !== null;

  return Result.succeed({
    reviewThreads,
    reactions: toReactions(pullRequest?.reactionGroups),
    annotationsByCommentId,
    reviewThreadsPageInfo: {
      hasNextPage: threadHasNextPage,
      endCursor: threadEndCursor,
    },
    truncated:
      commentsTruncated ||
      pullRequest?.comments?.pageInfo?.hasNextPage === true ||
      pullRequest?.reviews?.pageInfo?.hasNextPage === true ||
      (pullRequest?.reviewThreads?.pageInfo?.hasNextPage === true && threadEndCursor === null),
  });
}

export function decodeGitHubPullRequestReviewThreadsPageJson(
  raw: string,
): Result.Result<GitHubReviewThreadsPage, DecodeFailure> {
  const decoded = decodeReviewThreadsPage(raw);
  if (!Result.isSuccess(decoded)) {
    return Result.fail(decoded.failure);
  }
  const connection = decoded.success.data.repository?.pullRequest?.reviewThreads;
  const { reviewThreads, commentsTruncated } = decodeReviewThreadNodes(connection?.nodes ?? []);
  const endCursor = nonEmptyText(connection?.pageInfo?.endCursor);
  return Result.succeed({
    reviewThreads,
    hasNextPage: connection?.pageInfo?.hasNextPage === true && endCursor !== null,
    endCursor,
    commentsTruncated,
  });
}

/** One merge queue event. Joining is told by its type alone; only a removal says more. */
const RawMergeQueueEventSchema = Schema.Struct({
  __typename: Schema.optional(Schema.NullOr(Schema.String)),
  id: Schema.optional(Schema.NullOr(Schema.String)),
  createdAt: Schema.optional(Schema.NullOr(Schema.String)),
  reason: Schema.optional(Schema.NullOr(Schema.String)),
  beforeCommit: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        statusCheckRollup: Schema.optional(
          Schema.NullOr(
            Schema.Struct({
              contexts: Schema.optional(
                Schema.NullOr(
                  Schema.Struct({
                    nodes: Schema.optional(
                      Schema.NullOr(Schema.Array(Schema.NullOr(GitHubStatusCheckSchema))),
                    ),
                  }),
                ),
              ),
            }),
          ),
        ),
      }),
    ),
  ),
});

const RawThreadResolutionConnectionSchema = Schema.optional(
  Schema.NullOr(
    Schema.Struct({
      pageInfo: RawPageInfoSchema,
      nodes: Schema.optional(
        Schema.NullOr(
          Schema.Array(
            Schema.NullOr(
              Schema.Struct({
                isResolved: Schema.optional(Schema.NullOr(Schema.Boolean)),
              }),
            ),
          ),
        ),
      ),
    }),
  ),
);

const RawDetailBaseStateSchema = Schema.Struct({
  data: Schema.Struct({
    repository: Schema.NullOr(
      Schema.Struct({
        pullRequest: Schema.NullOr(
          Schema.Struct({
            viewerCanUpdateBranch: Schema.optional(Schema.NullOr(Schema.Boolean)),
            /** Null where the head repository is gone, a comparison nobody can make. */
            baseRef: Schema.optional(
              Schema.NullOr(
                Schema.Struct({
                  compare: Schema.optional(
                    Schema.NullOr(
                      Schema.Struct({ behindBy: Schema.optional(Schema.NullOr(Schema.Number)) }),
                    ),
                  ),
                }),
              ),
            ),
            isMergeQueueEnabled: Schema.optional(Schema.NullOr(Schema.Boolean)),
            isInMergeQueue: Schema.optional(Schema.NullOr(Schema.Boolean)),
            /** Null until the pull request actually joins the queue. */
            mergeQueueEntry: Schema.optional(
              Schema.NullOr(
                Schema.Struct({ position: Schema.optional(Schema.NullOr(Schema.Number)) }),
              ),
            ),
            reviewThreads: RawThreadResolutionConnectionSchema,
            /** The last time the pull request joined or left the queue; empty if it never has. */
            timelineItems: Schema.optional(
              Schema.NullOr(
                Schema.Struct({
                  nodes: Schema.optional(Schema.NullOr(Schema.Array(RawMergeQueueEventSchema))),
                }),
              ),
            ),
          }),
        ),
      }),
    ),
  }),
});

const RawReviewThreadResolutionPageSchema = Schema.Struct({
  data: Schema.Struct({
    repository: Schema.NullOr(
      Schema.Struct({
        pullRequest: Schema.NullOr(
          Schema.Struct({
            reviewThreads: RawThreadResolutionConnectionSchema,
          }),
        ),
      }),
    ),
  }),
});

const decodeDetailBaseState = decodeJsonResult(RawDetailBaseStateSchema);
const decodeReviewThreadResolutionPage = decodeJsonResult(RawReviewThreadResolutionPageSchema);

/** Where the base stands: how far ahead of the head, viewer update rights, thread resolution, and merge queue. */
export interface GitHubDetailBaseState {
  /** How many commits the base has that the head does not; null when unanswerable. */
  readonly behindBy: number | null;
  /** PR-specific permission to update the head branch, even on fork PRs without base repo write access. */
  readonly viewerCanUpdateBranch?: boolean;
  /** Count of unresolved review threads; absent if the host omitted `reviewThreads`. */
  readonly unresolvedThreadCount?: number;
  /** True when thread pagination hit its cap before reading every thread. */
  readonly unresolvedThreadCountIncomplete?: boolean;
  /** Continuation cursor when more than 100 review threads exist on this pull request. */
  readonly unresolvedThreadsPageInfo?: {
    readonly hasNextPage: boolean;
    readonly endCursor: string | null;
  };
  /** An exit for any reason except merging. Only failed checks feed auto-fix. */
  readonly queueExitId?: string;
  /** Do not treat a partial timeline or an unconfirmed merge as a dequeue. */
  readonly queueUnsettled?: true;
  /** Null when GitHub explicitly disabled the queue, absent if it did not say. */
  readonly mergeQueue?: null | {
    readonly position: number | null;
    readonly removal?: PullRequestMergeQueueRemoval;
  };
}

export interface GitHubReviewThreadResolutionPage {
  readonly unresolvedCount: number;
  readonly hasNextPage: boolean;
  readonly endCursor: string | null;
}

function countUnresolvedThreads(
  connection: Schema.Schema.Type<typeof RawThreadResolutionConnectionSchema>,
): {
  readonly unresolvedCount: number;
  readonly hasNextPage: boolean;
  readonly endCursor: string | null;
} | null {
  if (connection === undefined || connection === null) {
    return null;
  }
  let unresolvedCount = 0;
  for (const node of connection.nodes ?? []) {
    if (node !== null && node.isResolved !== true) {
      unresolvedCount += 1;
    }
  }
  const endCursor = nonEmptyText(connection.pageInfo?.endCursor);
  return {
    unresolvedCount,
    hasNextPage: connection.pageInfo?.hasNextPage === true && endCursor !== null,
    endCursor,
  };
}

/**
 * The queue giving the pull request back after its checks failed there, from
 * the last queue event, or null where that event is anything else. GitHub
 * also closes every merge with a removal, whose reason is `merged`.
 */
function failedChecksRemoval(
  event: Schema.Schema.Type<typeof RawMergeQueueEventSchema> | null | undefined,
): PullRequestMergeQueueRemoval | null {
  if (
    event?.__typename !== "RemovedFromMergeQueueEvent" ||
    event.reason?.trim().toLowerCase() !== "failed_checks"
  ) {
    return null;
  }
  const id = nonEmptyText(event.id);
  const removedAt = nonEmptyText(event.createdAt);
  if (id === null || removedAt === null) {
    return null;
  }
  const contexts = event.beforeCommit?.statusCheckRollup?.contexts?.nodes ?? [];
  return {
    id,
    removedAt,
    failedChecks: normalizeChecks(contexts.filter((context) => context !== null))
      .filter((check) => check.status === "failure")
      .map(({ rerunnable: _rerunnable, ...check }) => check),
  };
}

/**
 * Decodes the one GraphQL read a detail makes about its base. The queue is
 * reported only where the base requires one, its position only once this pull
 * request has actually joined it, and a removal only while it is the last
 * word: joining the queue again is a later event, and takes its place.
 */
export function decodeGitHubDetailBaseStateJson(
  raw: string,
): Result.Result<GitHubDetailBaseState, DecodeFailure> {
  const decoded = decodeDetailBaseState(raw);
  if (!Result.isSuccess(decoded)) {
    return Result.fail(decoded.failure);
  }
  const pullRequest = decoded.success.data.repository?.pullRequest ?? null;
  const behindByRaw = pullRequest?.baseRef?.compare?.behindBy;
  const behindBy =
    typeof behindByRaw === "number" && behindByRaw >= 0 ? Math.trunc(behindByRaw) : null;
  const viewerCanUpdateBranch =
    typeof pullRequest?.viewerCanUpdateBranch === "boolean"
      ? pullRequest.viewerCanUpdateBranch
      : undefined;
  const threads = countUnresolvedThreads(pullRequest?.reviewThreads);
  const threadFields =
    threads === null
      ? {}
      : {
          unresolvedThreadCount: threads.unresolvedCount,
          ...(threads.hasNextPage
            ? {
                unresolvedThreadsPageInfo: {
                  hasNextPage: threads.hasNextPage,
                  endCursor: threads.endCursor,
                },
              }
            : pullRequest?.reviewThreads?.pageInfo?.hasNextPage === true
              ? { unresolvedThreadCountIncomplete: true }
              : {}),
        };
  const shared = {
    behindBy,
    ...(viewerCanUpdateBranch === undefined ? {} : { viewerCanUpdateBranch }),
    ...threadFields,
  };
  if (pullRequest?.isMergeQueueEnabled !== true) {
    return Result.succeed(
      pullRequest?.isMergeQueueEnabled === false ? { ...shared, mergeQueue: null } : shared,
    );
  }
  const positionRaw = pullRequest.mergeQueueEntry?.position;
  const position =
    pullRequest.isInMergeQueue === true && typeof positionRaw === "number" && positionRaw > 0
      ? Math.trunc(positionRaw)
      : null;
  const events = pullRequest.timelineItems?.nodes;
  const last = position === null ? events?.at(-1) : null;
  const removal = failedChecksRemoval(last);
  const exit = last?.__typename === "RemovedFromMergeQueueEvent" ? last : null;
  const reason = nonEmptyText(exit?.reason)?.toLowerCase();
  const queueExitId = reason && reason !== "merged" ? nonEmptyText(exit?.id) : null;
  const unsettled =
    position === null &&
    (pullRequest.isInMergeQueue !== false ||
      events == null ||
      (exit !== null && queueExitId === null));
  return Result.succeed({
    ...shared,
    ...(unsettled ? { queueUnsettled: true as const } : {}),
    ...(queueExitId === null ? {} : { queueExitId }),
    mergeQueue: removal === null ? { position } : { position, removal },
  });
}

export function decodeGitHubReviewThreadResolutionPageJson(
  raw: string,
): Result.Result<GitHubReviewThreadResolutionPage, DecodeFailure> {
  const decoded = decodeReviewThreadResolutionPage(raw);
  if (!Result.isSuccess(decoded)) {
    return Result.fail(decoded.failure);
  }
  const threads = countUnresolvedThreads(
    decoded.success.data.repository?.pullRequest?.reviewThreads,
  );
  return Result.succeed(threads ?? { unresolvedCount: 0, hasNextPage: false, endCursor: null });
}

const BaseRules = Schema.Struct({
  branchProtectionRule: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        requiresStrictStatusChecks: Schema.optional(Schema.NullOr(Schema.Boolean)),
        requiresConversationResolution: Schema.optional(Schema.NullOr(Schema.Boolean)),
        requiredStatusChecks: Schema.optional(
          Schema.NullOr(
            Schema.Array(
              Schema.NullOr(
                Schema.Struct({
                  context: Schema.optional(Schema.NullOr(Schema.String)),
                  app: Schema.optional(
                    Schema.NullOr(
                      Schema.Struct({
                        slug: Schema.optional(Schema.NullOr(Schema.String)),
                      }),
                    ),
                  ),
                }),
              ),
            ),
          ),
        ),
      }),
    ),
  ),
  refUpdateRule: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        requiredStatusCheckContexts: Schema.optional(
          Schema.NullOr(Schema.Array(Schema.NullOr(Schema.String))),
        ),
        requiresConversationResolution: Schema.optional(Schema.NullOr(Schema.Boolean)),
      }),
    ),
  ),
});

const RawBranchRulesSchema = Schema.Struct({
  data: Schema.Struct({
    repository: Schema.NullOr(Schema.Record(Schema.String, Schema.NullOr(BaseRules))),
  }),
});

const decodeBranchRules = decodeJsonResult(RawBranchRulesSchema);

/** Cached base branch protection rules learned from GitHub GraphQL. */
export interface GitHubBranchRules {
  readonly missingRef?: true;
  readonly requiresUpToDateBranch?: boolean;
  readonly requiresConversationResolution?: boolean;
  readonly requiredStatusChecks: ReadonlyArray<GitHubRequiredStatusCheck>;
}

export function decodeGitHubBranchRulesJson(
  raw: string,
  branches: readonly string[],
): Result.Result<ReadonlyMap<string, GitHubBranchRules>, DecodeFailure> {
  const decoded = decodeBranchRules(raw);
  if (!Result.isSuccess(decoded)) return Result.fail(decoded.failure);
  const rules = new Map<string, GitHubBranchRules>();
  branches.forEach((branch, index) => {
    const ref = decoded.success.data.repository?.[branchRulesAlias(index)];
    if (ref !== undefined) rules.set(branch, branchRules(ref));
  });
  return Result.succeed(rules);
}

function branchRules(ref: typeof BaseRules.Type | null | undefined): GitHubBranchRules {
  const protection = ref?.branchProtectionRule ?? null;
  const updateRule = ref?.refUpdateRule ?? null;

  const byKey = new Map<string, GitHubRequiredStatusCheck>();
  const seenContexts = new Set<string>();
  for (const entry of protection?.requiredStatusChecks ?? []) {
    const context = nonEmptyText(entry?.context);
    if (context === null) continue;
    const appSlug = nonEmptyText(entry?.app?.slug);
    const key = `${appSlug ?? ""}\0${context}`;
    if (!byKey.has(key)) {
      byKey.set(key, { context, appSlug });
      seenContexts.add(context);
    }
  }
  for (const rawContext of updateRule?.requiredStatusCheckContexts ?? []) {
    const context = nonEmptyText(rawContext);
    if (context === null || seenContexts.has(context)) continue;
    byKey.set(`\0${context}`, { context, appSlug: null });
    seenContexts.add(context);
  }

  const requiresUpToDateBranch =
    typeof protection?.requiresStrictStatusChecks === "boolean"
      ? protection.requiresStrictStatusChecks
      : undefined;
  const requiresConversationResolution =
    protection?.requiresConversationResolution === true ||
    updateRule?.requiresConversationResolution === true
      ? true
      : protection !== null || updateRule !== null
        ? false
        : undefined;

  return {
    ...(requiresUpToDateBranch === undefined ? {} : { requiresUpToDateBranch }),
    ...(requiresConversationResolution === undefined ? {} : { requiresConversationResolution }),
    ...(ref == null ? { missingRef: true as const } : {}),
    requiredStatusChecks: [...byKey.values()],
  };
}

/**
 * One aliased GraphQL query that checks `behindBy` for up to a small batch of
 * open pull requests blocked on a strict base branch, so a fresh PR list can
 * surface "update branch" before the user opens any detail panel.
 */
export function buildGitHubListBehindCheckRequest(input: {
  readonly owner: string;
  readonly name: string;
  readonly items: ReadonlyArray<{ readonly number: number; readonly headSha: string }>;
}): {
  readonly query: string;
  readonly variables: Readonly<Record<string, GitHubGraphQlVariable>>;
} {
  const varDefs = ["$owner: String!", "$name: String!"];
  const selections: string[] = [];
  const variables: Record<string, GitHubGraphQlVariable> = {
    owner: input.owner,
    name: input.name,
  };
  input.items.forEach((item, index) => {
    varDefs.push(`$n${index}: Int!`, `$h${index}: String!`);
    variables[`n${index}`] = item.number;
    variables[`h${index}`] = item.headSha;
    selections.push(
      `p${index}: pullRequest(number: $n${index}) { baseRef { compare(headRef: $h${index}) { behindBy } } }`,
    );
  });
  return {
    query: `query(${varDefs.join(", ")}) { repository(owner: $owner, name: $name) { ${selections.join(" ")} } }`,
    variables,
  };
}

const RawListBehindEntrySchema = Schema.NullOr(
  Schema.Struct({
    baseRef: Schema.optional(
      Schema.NullOr(
        Schema.Struct({
          compare: Schema.optional(
            Schema.NullOr(
              Schema.Struct({ behindBy: Schema.optional(Schema.NullOr(Schema.Number)) }),
            ),
          ),
        }),
      ),
    ),
  }),
);

const RawListBehindResponseSchema = Schema.Struct({
  data: Schema.Struct({
    repository: Schema.NullOr(Schema.Record(Schema.String, RawListBehindEntrySchema)),
  }),
});

const decodeListBehindResponse = decodeJsonResult(RawListBehindResponseSchema);

export function decodeGitHubListBehindCheckJson(
  raw: string,
  numbers: ReadonlyArray<number>,
): Result.Result<ReadonlySet<number>, DecodeFailure> {
  const decoded = decodeListBehindResponse(raw);
  if (!Result.isSuccess(decoded)) {
    return Result.fail(decoded.failure);
  }
  const repository = decoded.success.data.repository;
  const behind = new Set<number>();
  if (repository !== null) {
    numbers.forEach((number, index) => {
      const behindBy = repository[`p${index}`]?.baseRef?.compare?.behindBy;
      if (typeof behindBy === "number" && behindBy > 0) {
        behind.add(number);
      }
    });
  }
  return Result.succeed(behind);
}

/**
 * The states `gh pr merge --auto` merges outright instead of arming, copied
 * from the CLI: nothing is pending, so there is nothing to wait for.
 */
const IMMEDIATELY_MERGEABLE_STATES = new Set(["CLEAN", "HAS_HOOKS", "UNSTABLE"]);

const RawAutoMergeReadinessSchema = Schema.Struct({
  data: Schema.Struct({
    repository: Schema.NullOr(
      Schema.Struct({
        pullRequest: Schema.NullOr(
          Schema.Struct({
            mergeStateStatus: Schema.optional(Schema.NullOr(Schema.String)),
            isMergeQueueEnabled: Schema.optional(Schema.NullOr(Schema.Boolean)),
          }),
        ),
      }),
    ),
  }),
});

const decodeAutoMergeReadiness = decodeJsonResult(RawAutoMergeReadinessSchema);

/**
 * Whether arming this pull request would merge it on the spot instead. True
 * only where GitHub would take the merge this instant and the base runs no
 * merge queue: under a queue the same call joins the queue, which is what the
 * reader asked for. A status the host did not name is not ready, so arming
 * then waits, which is the safe way to be wrong.
 */
export function decodeGitHubImmediatelyMergeableJson(
  raw: string,
): Result.Result<boolean, DecodeFailure> {
  const decoded = decodeAutoMergeReadiness(raw);
  if (!Result.isSuccess(decoded)) {
    return Result.fail(decoded.failure);
  }
  const pullRequest = decoded.success.data.repository?.pullRequest ?? null;
  if (pullRequest?.isMergeQueueEnabled === true) {
    return Result.succeed(false);
  }
  const status = nonEmptyText(pullRequest?.mergeStateStatus)?.toUpperCase() ?? null;
  return Result.succeed(status !== null && IMMEDIATELY_MERGEABLE_STATES.has(status));
}

const RawMergeQueueStandingSchema = Schema.Struct({
  data: Schema.Struct({
    repository: Schema.NullOr(
      Schema.Struct({
        pullRequest: Schema.NullOr(
          Schema.Struct({
            id: Schema.optional(Schema.NullOr(Schema.String)),
            isInMergeQueue: Schema.optional(Schema.NullOr(Schema.Boolean)),
          }),
        ),
      }),
    ),
  }),
});

const decodeMergeQueueStanding = decodeJsonResult(RawMergeQueueStandingSchema);

/**
 * The node id to dequeue while the pull request sits in a merge queue, or null
 * where it does not: a host that names no queue, or no id, has nothing to take
 * it out of, and the plain disarm is the right call.
 */
export function decodeGitHubMergeQueueStandingJson(
  raw: string,
): Result.Result<string | null, DecodeFailure> {
  const decoded = decodeMergeQueueStanding(raw);
  if (!Result.isSuccess(decoded)) {
    return Result.fail(decoded.failure);
  }
  const pullRequest = decoded.success.data.repository?.pullRequest ?? null;
  return Result.succeed(pullRequest?.isInMergeQueue === true ? nonEmptyText(pullRequest.id) : null);
}

// Search reports one verdict per PR. Read the required and reported checks in
// one batch for outside repositories where a queue may be waiting on missing CI.
export const AUTHORED_QUEUE_CHECKS_QUERY = `query($ids: [ID!]!) {
  nodes(ids: $ids) {
    ... on PullRequest {
      id
      baseRef {
        branchProtectionRule { requiredStatusChecks { context app { slug } } }
        refUpdateRule { requiredStatusCheckContexts }
      }
      commits(last: 1) { nodes { commit { statusCheckRollup {
        contexts(first: 100) {
          pageInfo { hasNextPage }
          nodes {
            ... on CheckRun { name status conclusion detailsUrl }
            ... on StatusContext { context state }
          }
        }
      } } } }
    }
  }
}`;

const QueueCheckCommit = Schema.Struct({
  commit: Schema.Struct({
    statusCheckRollup: Schema.NullOr(
      Schema.Struct({
        contexts: Schema.Struct({
          pageInfo: Schema.Struct({ hasNextPage: Schema.Boolean }),
          nodes: Schema.Array(Schema.NullOr(GitHubStatusCheckSchema)),
        }),
      }),
    ),
  }),
});
const decodeQueueChecks = decodeJsonResult(
  Schema.Struct({
    data: Schema.Struct({
      nodes: Schema.Array(
        Schema.NullOr(
          Schema.Struct({
            id: Schema.String,
            baseRef: Schema.NullOr(BaseRules),
            commits: Schema.Struct({ nodes: Schema.Array(Schema.NullOr(QueueCheckCommit)) }),
          }),
        ),
      ),
    }),
  }),
);

export function decodeAuthoredQueueChecks(raw: string) {
  return Result.map(
    decodeQueueChecks(raw),
    ({ data }) =>
      new Map(
        data.nodes.flatMap((node) => {
          const head = node?.commits.nodes[0];
          if (!node || !head) return [];
          const contexts = head.commit.statusCheckRollup?.contexts;
          if (contexts?.pageInfo.hasNextPage) return [];
          return [
            [
              node.id,
              {
                rules: branchRules(node.baseRef),
                checks: normalizeChecks(contexts?.nodes.filter((check) => check !== null)),
              },
            ] as const,
          ];
        }),
      ),
  );
}

const RawAuthoredNodeSchema = Schema.Struct({
  id: Schema.optional(Schema.NullOr(Schema.String)),
  number: Schema.optional(Schema.NullOr(Schema.Number)),
  title: Schema.optional(Schema.NullOr(Schema.String)),
  url: Schema.optional(Schema.NullOr(Schema.String)),
  isDraft: Schema.optional(Schema.NullOr(Schema.Boolean)),
  state: Schema.optional(Schema.NullOr(Schema.String)),
  mergedAt: Schema.optional(Schema.NullOr(Schema.String)),
  createdAt: Schema.optional(Schema.NullOr(Schema.String)),
  updatedAt: Schema.optional(Schema.NullOr(Schema.String)),
  headRefName: Schema.optional(Schema.NullOr(Schema.String)),
  baseRefName: Schema.optional(Schema.NullOr(Schema.String)),
  additions: Schema.optional(Schema.NullOr(Schema.Number)),
  deletions: Schema.optional(Schema.NullOr(Schema.Number)),
  mergeable: Schema.optional(Schema.NullOr(Schema.String)),
  mergeStateStatus: Schema.optional(Schema.NullOr(Schema.String)),
  reviewDecision: Schema.optional(Schema.NullOr(Schema.String)),
  autoMergeRequest: Schema.optional(Schema.NullOr(Schema.Struct({}))),
  isInMergeQueue: Schema.optional(Schema.NullOr(Schema.Boolean)),
  ...listQueueFields,
  author: Schema.optional(Schema.NullOr(GitHubAuthorSchema)),
  repository: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        nameWithOwner: Schema.optional(Schema.NullOr(Schema.String)),
        viewerPermission: Schema.optional(Schema.NullOr(Schema.String)),
      }),
    ),
  ),
  labels: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        nodes: Schema.Array(
          Schema.NullOr(
            Schema.Struct({
              name: Schema.optional(Schema.NullOr(Schema.String)),
              color: Schema.optional(Schema.NullOr(Schema.String)),
            }),
          ),
        ),
      }),
    ),
  ),
  reviewRequests: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        nodes: Schema.Array(
          Schema.NullOr(
            Schema.Struct({
              requestedReviewer: Schema.optional(
                Schema.NullOr(
                  Schema.Struct({ login: Schema.optional(Schema.NullOr(Schema.String)) }),
                ),
              ),
            }),
          ),
        ),
      }),
    ),
  ),
  commits: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        nodes: Schema.Array(
          Schema.NullOr(
            Schema.Struct({
              commit: Schema.optional(
                Schema.NullOr(
                  Schema.Struct({
                    statusCheckRollup: Schema.optional(
                      Schema.NullOr(
                        Schema.Struct({ state: Schema.optional(Schema.NullOr(Schema.String)) }),
                      ),
                    ),
                  }),
                ),
              ),
            }),
          ),
        ),
      }),
    ),
  ),
});

type RawAuthoredNode = typeof RawAuthoredNodeSchema.Type;

const RawAuthoredSearchSchema = Schema.Struct({
  data: Schema.Struct({
    viewer: Schema.optional(Schema.Struct({ login: Schema.String })),
    search: Schema.NullOr(
      Schema.Struct({ nodes: Schema.Array(Schema.NullOr(RawAuthoredNodeSchema)) }),
    ),
  }),
});

const decodeAuthoredSearch = decodeJsonResult(RawAuthoredSearchSchema);

/** One of the viewer's own pull requests, and the repository it is on. */
export interface GitHubAuthoredPullRequestRow extends GitHubPullRequestListRow {
  readonly repository: string;
  /** Absent where the search named no permission on the repository. */
  readonly viewerCanWrite?: boolean;
}

/**
 * Whether a `RepositoryPermission` is push access, or null where GitHub named
 * none. Admin and maintain both include write; triage and read do not, and
 * anything unrecognised is treated as an answer we do not have.
 */
function toViewerCanWrite(permission: string | null | undefined): boolean | null {
  switch (nonEmptyText(permission)?.toUpperCase() ?? null) {
    case "ADMIN":
    case "MAINTAIN":
    case "WRITE":
      return true;
    case "READ":
    case "TRIAGE":
      return false;
    default:
      return null;
  }
}

/**
 * A search node in the shape `gh pr list --json` reports, so one decoder
 * normalises both listings. The rollup arrives as the single verdict GitHub
 * already summed rather than the per-check array `gh` hands over, so it travels
 * as the one check it stands for; a label with no name and a team review
 * request both survive the trip and are dropped where the list drops them.
 */
function toGitHubListRowShape(node: RawAuthoredNode): unknown {
  const rollupState = node.commits?.nodes?.[0]?.commit?.statusCheckRollup?.state ?? null;
  return {
    id: node.id,
    number: node.number,
    title: node.title,
    url: node.url,
    author: node.author,
    headRefName: node.headRefName,
    baseRefName: node.baseRefName,
    state: node.state,
    mergedAt: node.mergedAt,
    isDraft: node.isDraft,
    additions: node.additions,
    deletions: node.deletions,
    createdAt: node.createdAt,
    updatedAt: node.updatedAt,
    mergeable: node.mergeable,
    mergeStateStatus: node.mergeStateStatus,
    reviewDecision: node.reviewDecision,
    autoMergeRequest: node.autoMergeRequest,
    isInMergeQueue: node.isInMergeQueue,
    reviewRequests: (node.reviewRequests?.nodes ?? []).map((request) => ({
      login: request?.requestedReviewer?.login ?? null,
    })),
    labels: (node.labels?.nodes ?? []).map((label) => ({
      name: label?.name ?? "",
      color: label?.color ?? null,
    })),
    statusCheckRollup: rollupState === null ? null : [{ state: rollupState }],
  };
}

/**
 * Decodes the authored search. `type: ISSUE` answers with issues as well as
 * pull requests, and a node that is neither in the shape a row needs, nor on a
 * repository it can name, is dropped rather than failing the whole search.
 */
export function decodeGitHubAuthoredPullRequestsJson(
  raw: string,
  onViewer?: (login: string) => void,
): Result.Result<ReadonlyArray<GitHubAuthoredPullRequestRow>, DecodeFailure> {
  const decoded = decodeAuthoredSearch(raw);
  if (!Result.isSuccess(decoded)) {
    return Result.fail(decoded.failure);
  }
  const login = nonEmptyText(decoded.success.data.viewer?.login);
  if (login) onViewer?.(login);

  const rows: GitHubAuthoredPullRequestRow[] = [];
  for (const node of decoded.success.data.search?.nodes ?? []) {
    const repository = nonEmptyText(node?.repository?.nameWithOwner);
    if (node === null || repository === null) {
      continue;
    }
    const row = decodeGitHubPullRequestListRow(toGitHubListRowShape(node));
    if (row !== null) {
      const viewerCanWrite = toViewerCanWrite(node.repository?.viewerPermission);
      const mergeQueueStatus = row.state === "open" ? listMergeQueueStatus(node) : undefined;
      // The search rollup is a single verdict, not a list of reported checks.
      const { reportedChecks: _reportedChecks, ...summary } = row;
      rows.push({
        ...summary,
        ...(mergeQueueStatus === undefined ? {} : { mergeQueueStatus }),
        repository,
        ...(viewerCanWrite === null ? {} : { viewerCanWrite }),
      });
    }
  }
  return Result.succeed(rows);
}

const RawRepositoryListAuthorSchema = Schema.Struct({
  __typename: Schema.optional(Schema.NullOr(Schema.String)),
  login: Schema.optional(Schema.NullOr(Schema.String)),
  id: Schema.optional(Schema.NullOr(Schema.String)),
  avatarUrl: Schema.optional(Schema.NullOr(Schema.String)),
});

const RawRepositoryListCheckNodeSchema = Schema.Struct({
  __typename: Schema.optional(Schema.NullOr(Schema.String)),
  name: Schema.optional(Schema.NullOr(Schema.String)),
  context: Schema.optional(Schema.NullOr(Schema.String)),
  status: Schema.optional(Schema.NullOr(Schema.String)),
  conclusion: Schema.optional(Schema.NullOr(Schema.String)),
  state: Schema.optional(Schema.NullOr(Schema.String)),
  description: Schema.optional(Schema.NullOr(Schema.String)),
  detailsUrl: Schema.optional(Schema.NullOr(Schema.String)),
  targetUrl: Schema.optional(Schema.NullOr(Schema.String)),
  startedAt: Schema.optional(Schema.NullOr(Schema.String)),
  completedAt: Schema.optional(Schema.NullOr(Schema.String)),
  checkSuite: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        workflowRun: Schema.optional(
          Schema.NullOr(
            Schema.Struct({
              workflow: Schema.optional(
                Schema.NullOr(
                  Schema.Struct({
                    name: Schema.optional(Schema.NullOr(Schema.String)),
                  }),
                ),
              ),
            }),
          ),
        ),
      }),
    ),
  ),
});

const RawRepositoryListNodeSchema = Schema.Struct({
  id: Schema.optional(Schema.NullOr(Schema.String)),
  number: Schema.optional(Schema.NullOr(Schema.Number)),
  title: Schema.optional(Schema.NullOr(Schema.String)),
  url: Schema.optional(Schema.NullOr(Schema.String)),
  isDraft: Schema.optional(Schema.NullOr(Schema.Boolean)),
  state: Schema.optional(Schema.NullOr(Schema.String)),
  mergedAt: Schema.optional(Schema.NullOr(Schema.String)),
  closedAt: Schema.optional(Schema.NullOr(Schema.String)),
  mergeCommit: Schema.optional(
    Schema.NullOr(Schema.Struct({ oid: Schema.optional(Schema.NullOr(Schema.String)) })),
  ),
  createdAt: Schema.optional(Schema.NullOr(Schema.String)),
  updatedAt: Schema.optional(Schema.NullOr(Schema.String)),
  headRefName: Schema.optional(Schema.NullOr(Schema.String)),
  isCrossRepository: Schema.optional(Schema.NullOr(Schema.Boolean)),
  headRefOid: Schema.optional(Schema.NullOr(Schema.String)),
  baseRefName: Schema.optional(Schema.NullOr(Schema.String)),
  additions: Schema.optional(Schema.NullOr(Schema.Number)),
  deletions: Schema.optional(Schema.NullOr(Schema.Number)),
  mergeable: Schema.optional(Schema.NullOr(Schema.String)),
  mergeStateStatus: Schema.optional(Schema.NullOr(Schema.String)),
  reviewDecision: Schema.optional(Schema.NullOr(Schema.String)),
  autoMergeRequest: Schema.optional(Schema.NullOr(Schema.Struct({}))),
  isInMergeQueue: Schema.optional(Schema.NullOr(Schema.Boolean)),
  ...listQueueFields,
  author: Schema.optional(Schema.NullOr(RawRepositoryListAuthorSchema)),
  labels: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        nodes: Schema.Array(
          Schema.NullOr(
            Schema.Struct({
              name: Schema.optional(Schema.NullOr(Schema.String)),
              color: Schema.optional(Schema.NullOr(Schema.String)),
            }),
          ),
        ),
      }),
    ),
  ),
  reviewRequests: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        nodes: Schema.Array(
          Schema.NullOr(
            Schema.Struct({
              requestedReviewer: Schema.optional(
                Schema.NullOr(
                  Schema.Struct({
                    __typename: Schema.optional(Schema.NullOr(Schema.String)),
                    login: Schema.optional(Schema.NullOr(Schema.String)),
                    slug: Schema.optional(Schema.NullOr(Schema.String)),
                    name: Schema.optional(Schema.NullOr(Schema.String)),
                  }),
                ),
              ),
            }),
          ),
        ),
      }),
    ),
  ),
  commits: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        nodes: Schema.Array(
          Schema.NullOr(
            Schema.Struct({
              commit: Schema.optional(
                Schema.NullOr(
                  Schema.Struct({
                    statusCheckRollup: Schema.optional(
                      Schema.NullOr(
                        Schema.Struct({
                          state: Schema.optional(Schema.NullOr(Schema.String)),
                          contexts: Schema.optional(
                            Schema.NullOr(
                              Schema.Struct({
                                pageInfo: Schema.optional(
                                  Schema.NullOr(
                                    Schema.Struct({
                                      hasNextPage: Schema.optional(Schema.NullOr(Schema.Boolean)),
                                    }),
                                  ),
                                ),
                                nodes: Schema.Array(
                                  Schema.NullOr(RawRepositoryListCheckNodeSchema),
                                ),
                              }),
                            ),
                          ),
                        }),
                      ),
                    ),
                  }),
                ),
              ),
            }),
          ),
        ),
      }),
    ),
  ),
});

const RawRepositoryPullRequestsListSchema = Schema.Struct({
  data: Schema.Struct({
    viewer: Schema.optional(Schema.Struct({ login: Schema.String })),
    repository: Schema.NullOr(
      Schema.Struct({
        viewerPermission: Schema.optional(Schema.NullOr(Schema.String)),
        pullRequests: Schema.NullOr(
          Schema.Struct({
            pageInfo: Schema.optional(Schema.Struct({ hasNextPage: Schema.Boolean })),
            nodes: Schema.Array(Schema.NullOr(RawRepositoryListNodeSchema)),
          }),
        ),
      }),
    ),
  }),
});

const decodeRepositoryPullRequestsList = decodeJsonResult(RawRepositoryPullRequestsListSchema);

/**
 * Decodes the unified repository pull-request list GraphQL response into the
 * same `GitHubPullRequestListRow` shape produced by `gh pr list`. Returns
 * `null` when `data.repository` is null so callers can report repository lookup
 * failures cleanly. When `statusCheckRollup.contexts` is paginated
 * (`hasNextPage: true`), omits `reportedChecks` and falls back to the rollup
 * `state` verdict so required checks on later pages are never misclassified as
 * missing.
 */
export function decodeGitHubRepositoryPullRequestsListJson(
  raw: string,
  onViewer?: (login: string) => void,
): Result.Result<ReadonlyArray<GitHubPullRequestListRow> | null, DecodeFailure> {
  const decoded = decodeRepositoryPullRequestsList(raw);
  if (!Result.isSuccess(decoded)) {
    return Result.fail(decoded.failure);
  }
  const login = nonEmptyText(decoded.success.data.viewer?.login);
  if (login) onViewer?.(login);
  const repository = decoded.success.data.repository;
  if (repository === null) {
    return Result.succeed(null);
  }

  const viewerCanWrite = toViewerCanWrite(repository.viewerPermission);
  const rows: GitHubPullRequestListRow[] = [];
  for (const node of repository.pullRequests?.nodes ?? []) {
    if (node === null) {
      continue;
    }
    const headCommit = node.commits?.nodes?.[0]?.commit ?? null;
    const rollup = headCommit?.statusCheckRollup ?? null;
    const contexts = rollup?.contexts ?? null;
    const checksTruncated = contexts?.pageInfo?.hasNextPage === true;
    const statusCheckRollup =
      headCommit === null
        ? null
        : rollup === null
          ? []
          : checksTruncated || contexts === null
            ? rollup.state
              ? [{ state: rollup.state }]
              : null
            : contexts.nodes.flatMap((check) => {
                if (check === null) {
                  return [];
                }
                const workflowName = check.checkSuite?.workflowRun?.workflow?.name ?? null;
                return [
                  {
                    __typename: check.__typename ?? null,
                    name: check.name ?? null,
                    context: check.context ?? null,
                    workflowName,
                    status: check.status ?? null,
                    conclusion: check.conclusion ?? null,
                    state: check.state ?? null,
                    description: check.description ?? null,
                    detailsUrl: check.detailsUrl ?? null,
                    targetUrl: check.targetUrl ?? null,
                    startedAt: check.startedAt ?? null,
                    completedAt: check.completedAt ?? null,
                  },
                ];
              });
    const author =
      node.author == null
        ? null
        : {
            login: node.author.login ?? "",
            isBot: node.author.__typename === "Bot",
            id: node.author.id ?? null,
            avatarUrl: node.author.avatarUrl ?? null,
          };
    const row = decodeGitHubPullRequestListRow({
      id: node.id,
      number: node.number,
      title: node.title,
      url: node.url,
      author,
      headRefName: node.headRefName,
      headRefOid: node.headRefOid,
      baseRefName: node.baseRefName,
      state: node.state,
      mergedAt: node.mergedAt,
      closedAt: node.closedAt,
      mergeCommit: node.mergeCommit,
      isDraft: node.isDraft,
      additions: node.additions,
      deletions: node.deletions,
      createdAt: node.createdAt,
      updatedAt: node.updatedAt,
      mergeable: node.mergeable,
      mergeStateStatus: node.mergeStateStatus,
      reviewDecision: node.reviewDecision,
      autoMergeRequest: node.autoMergeRequest,
      isInMergeQueue: node.isInMergeQueue,
      reviewRequests: (node.reviewRequests?.nodes ?? []).flatMap((request) => {
        const reviewer = request?.requestedReviewer;
        if (!reviewer) {
          return [];
        }
        return [
          {
            __typename: reviewer.__typename ?? null,
            login: reviewer.login ?? null,
            slug: reviewer.slug ?? null,
            name: reviewer.name ?? null,
          },
        ];
      }),
      labels: (node.labels?.nodes ?? []).map((label) => ({
        name: label?.name ?? "",
        color: label?.color ?? null,
      })),
      statusCheckRollup,
    });
    if (row === null) {
      continue;
    }
    const mergeQueueStatus = row.state === "open" ? listMergeQueueStatus(node) : undefined;
    const baseRow = checksTruncated
      ? (({ reportedChecks: _reportedChecks, ...rest }) => rest)(row)
      : row;
    rows.push({
      ...baseRow,
      ...(viewerCanWrite === null ? {} : { viewerCanWrite }),
      ...(node.isCrossRepository == null ? {} : { isCrossRepository: node.isCrossRepository }),
      ...(mergeQueueStatus === undefined ? {} : { mergeQueueStatus }),
    });
  }
  const complete =
    repository.pullRequests?.pageInfo?.hasNextPage === false &&
    rows.length === repository.pullRequests.nodes.length;
  return Result.succeed(complete ? rows.map((row) => ({ ...row, completeList: true })) : rows);
}

const RawPullRequestNodeIdSchema = Schema.Struct({
  data: Schema.Struct({
    repository: Schema.NullOr(
      Schema.Struct({
        pullRequest: Schema.NullOr(Schema.Struct({ id: Schema.String })),
      }),
    ),
  }),
});

const decodePullRequestNodeId = decodeJsonResult(RawPullRequestNodeIdSchema);

/** The pull request's node id, or null when the host would not name one. */
export function decodeGitHubPullRequestNodeIdJson(
  raw: string,
): Result.Result<string | null, DecodeFailure> {
  const decoded = decodePullRequestNodeId(raw);
  return Result.isSuccess(decoded)
    ? Result.succeed(nonEmptyText(decoded.success.data.repository?.pullRequest?.id))
    : Result.fail(decoded.failure);
}

const RawReactionSubjectScopeSchema = Schema.Struct({
  data: Schema.Struct({
    repository: Schema.NullOr(
      Schema.Struct({ pullRequest: Schema.NullOr(Schema.Struct({ id: Schema.String })) }),
    ),
    node: Schema.NullOr(
      Schema.Struct({
        id: Schema.String,
        pullRequest: Schema.optional(Schema.NullOr(Schema.Struct({ id: Schema.String }))),
      }),
    ),
  }),
});

const decodeReactionSubjectScope = decodeJsonResult(RawReactionSubjectScopeSchema);

/**
 * True when the subject named is this pull request, or hangs off it. False for
 * anything else, including a subject or a pull request the host could not find.
 */
export function decodeGitHubSubjectScopeJson(raw: string): Result.Result<boolean, DecodeFailure> {
  const decoded = decodeReactionSubjectScope(raw);
  if (!Result.isSuccess(decoded)) {
    return Result.fail(decoded.failure);
  }
  const expected = decoded.success.data.repository?.pullRequest?.id ?? null;
  const node = decoded.success.data.node;
  const actual = node === null ? null : (node.pullRequest?.id ?? node.id);
  return Result.succeed(expected !== null && actual !== null && expected === actual);
}

const RawRequestedReviewerSchema = Schema.Struct({
  login: Schema.optional(Schema.NullOr(Schema.String)),
  slug: Schema.optional(Schema.NullOr(Schema.String)),
  name: Schema.optional(Schema.NullOr(Schema.String)),
  avatarUrl: Schema.optional(Schema.NullOr(Schema.String)),
});

const RawReviewerCandidatesSchema = Schema.Struct({
  data: Schema.Struct({
    repository: Schema.NullOr(
      Schema.Struct({
        assignableUsers: Schema.optional(
          Schema.NullOr(
            Schema.Struct({
              nodes: Schema.Array(Schema.NullOr(RawRequestedReviewerSchema)),
            }),
          ),
        ),
        pullRequest: Schema.NullOr(
          Schema.Struct({
            author: Schema.optional(Schema.NullOr(GitHubAuthorSchema)),
            reviewRequests: Schema.optional(
              Schema.NullOr(
                Schema.Struct({
                  nodes: Schema.Array(
                    Schema.Struct({
                      requestedReviewer: Schema.optional(Schema.NullOr(RawRequestedReviewerSchema)),
                    }),
                  ),
                }),
              ),
            ),
          }),
        ),
      }),
    ),
  }),
});

const decodeReviewerCandidates = decodeJsonResult(RawReviewerCandidatesSchema);

/**
 * The people this pull request may be sent to. Whoever has already been asked
 * leads the list even where GitHub does not count them assignable, because a
 * request that cannot be seen cannot be taken back. The author is dropped
 * rather than offered as a row the host would refuse.
 */
export function decodeGitHubReviewerCandidatesJson(
  raw: string,
): Result.Result<PullRequestReviewerCandidateList, DecodeFailure> {
  const decoded = decodeReviewerCandidates(raw);
  if (!Result.isSuccess(decoded)) {
    return Result.fail(decoded.failure);
  }

  const repository = decoded.success.data.repository;
  const pullRequest = repository?.pullRequest ?? null;
  const author = nonEmptyText(pullRequest?.author?.login)?.toLowerCase() ?? null;
  const candidates = new Map<string, PullRequestReviewerCandidate>();

  for (const node of pullRequest?.reviewRequests?.nodes ?? []) {
    const slug = nonEmptyText(node.requestedReviewer?.slug);
    const id = slug ?? nonEmptyText(node.requestedReviewer?.login);
    if (id === null) {
      continue;
    }
    const kind: PullRequestReviewerKind = slug === null ? "user" : "team";
    candidates.set(`${kind}:${id.toLowerCase()}`, {
      id,
      kind,
      login: id,
      name: nonEmptyText(node.requestedReviewer?.name),
      avatarUrl: nonEmptyText(node.requestedReviewer?.avatarUrl),
      requested: true,
    });
  }

  for (const node of repository?.assignableUsers?.nodes ?? []) {
    const login = nonEmptyText(node?.login);
    if (login === null || login.toLowerCase() === author) {
      continue;
    }
    const key = `user:${login.toLowerCase()}`;
    if (candidates.has(key)) {
      continue;
    }
    candidates.set(key, {
      id: login,
      kind: "user",
      login,
      name: nonEmptyText(node?.name),
      avatarUrl: nonEmptyText(node?.avatarUrl),
      requested: false,
    });
  }

  return Result.succeed({ candidates: [...candidates.values()] });
}

const RawOrgTeamsSchema = Schema.Struct({
  data: Schema.Struct({
    repository: Schema.NullOr(
      Schema.Struct({
        owner: Schema.optional(
          Schema.NullOr(
            Schema.Struct({
              teams: Schema.optional(
                Schema.NullOr(
                  Schema.Struct({
                    nodes: Schema.Array(Schema.NullOr(RawRequestedReviewerSchema)),
                  }),
                ),
              ),
            }),
          ),
        ),
      }),
    ),
  }),
});

const decodeOrgTeams = decodeJsonResult(RawOrgTeamsSchema);

export function decodeGitHubOrgTeamsJson(
  raw: string,
): Result.Result<ReadonlyArray<PullRequestReviewerCandidate>, DecodeFailure> {
  const decoded = decodeOrgTeams(raw);
  if (!Result.isSuccess(decoded)) {
    return Result.fail(decoded.failure);
  }
  const teams: PullRequestReviewerCandidate[] = [];
  const seen = new Set<string>();
  for (const node of decoded.success.data.repository?.owner?.teams?.nodes ?? []) {
    const slug = nonEmptyText(node?.slug);
    if (slug === null) continue;
    const key = slug.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    teams.push({
      id: slug,
      kind: "team",
      login: slug,
      name: nonEmptyText(node?.name),
      avatarUrl: nonEmptyText(node?.avatarUrl),
      requested: false,
    });
  }
  return Result.succeed(teams);
}

const RawFailedWorkflowRunsPageSchema = Schema.Struct({
  data: Schema.Struct({
    repository: Schema.NullOr(
      Schema.Struct({
        pullRequest: Schema.NullOr(
          Schema.Struct({
            commits: Schema.optional(
              Schema.NullOr(
                Schema.Struct({
                  nodes: Schema.Array(
                    Schema.NullOr(
                      Schema.Struct({
                        commit: Schema.optional(
                          Schema.NullOr(
                            Schema.Struct({
                              statusCheckRollup: Schema.optional(
                                Schema.NullOr(
                                  Schema.Struct({
                                    contexts: Schema.optional(
                                      Schema.NullOr(
                                        Schema.Struct({
                                          pageInfo: RawPageInfoSchema,
                                          nodes: Schema.Array(
                                            Schema.NullOr(
                                              Schema.Struct({
                                                __typename: Schema.optional(
                                                  Schema.NullOr(Schema.String),
                                                ),
                                                name: Schema.optional(Schema.NullOr(Schema.String)),
                                                status: Schema.optional(
                                                  Schema.NullOr(Schema.String),
                                                ),
                                                conclusion: Schema.optional(
                                                  Schema.NullOr(Schema.String),
                                                ),
                                                detailsUrl: Schema.optional(
                                                  Schema.NullOr(Schema.String),
                                                ),
                                                startedAt: Schema.optional(
                                                  Schema.NullOr(Schema.String),
                                                ),
                                                completedAt: Schema.optional(
                                                  Schema.NullOr(Schema.String),
                                                ),
                                                checkSuite: Schema.optional(
                                                  Schema.NullOr(
                                                    Schema.Struct({
                                                      workflowRun: Schema.optional(
                                                        Schema.NullOr(
                                                          Schema.Struct({
                                                            databaseId: Schema.optional(
                                                              Schema.NullOr(Schema.Number),
                                                            ),
                                                            workflow: Schema.optional(
                                                              Schema.NullOr(
                                                                Schema.Struct({
                                                                  name: Schema.optional(
                                                                    Schema.NullOr(Schema.String),
                                                                  ),
                                                                }),
                                                              ),
                                                            ),
                                                          }),
                                                        ),
                                                      ),
                                                    }),
                                                  ),
                                                ),
                                              }),
                                            ),
                                          ),
                                        }),
                                      ),
                                    ),
                                  }),
                                ),
                              ),
                            }),
                          ),
                        ),
                      }),
                    ),
                  ),
                }),
              ),
            ),
          }),
        ),
      }),
    ),
  }),
});

const decodeFailedWorkflowRunsPage = decodeJsonResult(RawFailedWorkflowRunsPageSchema);

export interface GitHubWorkflowCheckRunEntry {
  readonly name: string;
  readonly workflowName: string | null;
  readonly status: ReturnType<typeof normalizeCheckStatus>;
  readonly runId: string | null;
  readonly timestampMs: number | null;
}

export interface GitHubFailedWorkflowRunsPage {
  readonly entries: ReadonlyArray<GitHubWorkflowCheckRunEntry>;
  readonly hasNextPage: boolean;
  readonly endCursor: string | null;
}

export function decodeGitHubFailedWorkflowRunsPageJson(
  raw: string,
): Result.Result<GitHubFailedWorkflowRunsPage, DecodeFailure> {
  const decoded = decodeFailedWorkflowRunsPage(raw);
  if (!Result.isSuccess(decoded)) {
    return Result.fail(decoded.failure);
  }
  const contexts =
    decoded.success.data.repository?.pullRequest?.commits?.nodes?.[0]?.commit?.statusCheckRollup
      ?.contexts;
  const entries: GitHubWorkflowCheckRunEntry[] = [];
  for (const node of contexts?.nodes ?? []) {
    if (node === null || (node.__typename !== undefined && node.__typename !== "CheckRun")) {
      continue;
    }
    const name = nonEmptyText(node.name);
    if (name === null) {
      continue;
    }
    const dbId = node.checkSuite?.workflowRun?.databaseId;
    const runId =
      typeof dbId === "number" && Number.isSafeInteger(dbId) && dbId > 0
        ? String(dbId)
        : parseGitHubActionsRunId(node.detailsUrl);
    const rawTime = nonEmptyText(node.completedAt) ?? nonEmptyText(node.startedAt);
    const parsedTime = rawTime === null ? Number.NaN : Date.parse(rawTime);
    entries.push({
      name,
      workflowName: nonEmptyText(node.checkSuite?.workflowRun?.workflow?.name),
      status: normalizeCheckStatus(node),
      runId,
      timestampMs: Number.isFinite(parsedTime) ? parsedTime : null,
    });
  }
  const endCursor = nonEmptyText(contexts?.pageInfo?.endCursor);
  return Result.succeed({
    entries,
    hasNextPage: contexts?.pageInfo?.hasNextPage === true && endCursor !== null,
    endCursor,
  });
}

/**
 * Deduplicates check runs by `(workflowName, name)` using the newest attempt
 * and returns the unique GitHub Actions workflow run IDs that still have a
 * failing job.
 */
export function resolveFailedGitHubWorkflowRunIds(
  entries: ReadonlyArray<GitHubWorkflowCheckRunEntry>,
): ReadonlyArray<string> {
  const latestByCheck = new Map<string, GitHubWorkflowCheckRunEntry>();
  for (const entry of entries) {
    const key = `${entry.workflowName ?? ""}\0${entry.name}`;
    const previous = latestByCheck.get(key);
    if (
      previous !== undefined &&
      previous.timestampMs !== null &&
      entry.timestampMs !== null &&
      entry.timestampMs < previous.timestampMs
    ) {
      continue;
    }
    latestByCheck.set(key, entry);
  }
  const runIds = new Set<string>();
  for (const entry of latestByCheck.values()) {
    if (entry.status === "failure" && entry.runId !== null) {
      runIds.add(entry.runId);
    }
  }
  return [...runIds];
}

/** The body of `POST /repos/{owner}/{repo}/pulls/{number}/reviews`, which sends a review whole. */
const ReviewSubmissionSchema = Schema.Struct({
  event: Schema.Literals(["COMMENT", "APPROVE", "REQUEST_CHANGES"]),
  body: Schema.String,
  commit_id: Schema.optional(Schema.String),
  comments: Schema.Array(
    Schema.Struct({
      path: Schema.String,
      line: Schema.Number,
      side: Schema.Literals(["LEFT", "RIGHT"]),
      body: Schema.String,
    }),
  ),
});

const encodeReviewSubmission = Schema.encodeSync(Schema.fromJsonString(ReviewSubmissionSchema));

const REVIEW_EVENTS: Readonly<
  Record<PullRequestReviewVerdict, "COMMENT" | "APPROVE" | "REQUEST_CHANGES">
> = {
  comment: "COMMENT",
  approve: "APPROVE",
  "request-changes": "REQUEST_CHANGES",
};

/**
 * A line the change added exists only on the right, a line it deleted only on
 * the left, and a context line on whichever side the reader picked it from.
 */
function gitHubReviewPosition(position: PullRequestReviewPosition): {
  readonly line: number;
  readonly side: "LEFT" | "RIGHT";
} {
  switch (position.kind) {
    case "added":
      return { line: position.newLine, side: "RIGHT" };
    case "deleted":
      return { line: position.oldLine, side: "LEFT" };
    case "context":
      return position.side === "left"
        ? { line: position.oldLine, side: "LEFT" }
        : { line: position.newLine, side: "RIGHT" };
  }
}

/** The whole review as one request body, which is how GitHub keeps it unsent until it is. */
export function buildGitHubReviewSubmissionJson(input: {
  readonly verdict: PullRequestReviewVerdict;
  readonly body: string;
  readonly comments: ReadonlyArray<PullRequestReviewCommentDraft>;
  readonly commitId?: string;
}): string {
  const commitId = nonEmptyText(input.commitId);
  return encodeReviewSubmission({
    event: REVIEW_EVENTS[input.verdict],
    body: input.body,
    ...(commitId === null ? {} : { commit_id: commitId }),
    comments: input.comments.map((comment) => ({
      path: comment.path,
      ...gitHubReviewPosition(comment.position),
      body: comment.body,
    })),
  });
}

/**
 * The body of `POST`/`DELETE /repos/{owner}/{repo}/pulls/{number}/requested_reviewers`,
 * which takes people and teams in two lists of its own. The same body serves
 * both methods, because GitHub takes a request back from whoever it was made of.
 */
const ReviewerRequestSchema = Schema.Struct({
  reviewers: Schema.Array(Schema.String),
  team_reviewers: Schema.Array(Schema.String),
});

const encodeReviewerRequest = Schema.encodeSync(Schema.fromJsonString(ReviewerRequestSchema));

export function buildGitHubReviewerRequestJson(
  reviewers: ReadonlyArray<{ readonly id: string; readonly kind: PullRequestReviewerKind }>,
): string {
  return encodeReviewerRequest({
    reviewers: reviewers.flatMap((reviewer) => (reviewer.kind === "user" ? [reviewer.id] : [])),
    team_reviewers: reviewers.flatMap((reviewer) =>
      reviewer.kind === "team" ? [reviewer.id] : [],
    ),
  });
}

/**
 * Paginated read of each changed file's `viewerViewedState` on a GitHub pull
 * request, plus the PR node id so subsequent `markFileAsViewed` /
 * `unmarkFileAsViewed` mutations do not pay an extra lookup.
 */
export const PULL_REQUEST_FILES_VIEWED_GRAPHQL_QUERY = `query($owner: String!, $name: String!, $number: Int!, $after: String) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      id
      files(first: ${GRAPHQL_PAGE_SIZE}, after: $after) {
        nodes {
          path
          viewerViewedState
        }
        pageInfo {
          hasNextPage
          endCursor
        }
      }
    }
  }
}`;

export const MARK_FILE_AS_VIEWED_GRAPHQL_MUTATION = `mutation($pullRequestId: ID!, $path: String!) {
  markFileAsViewed(input: { pullRequestId: $pullRequestId, path: $path }) {
    pullRequest { id }
  }
}`;

export const UNMARK_FILE_AS_VIEWED_GRAPHQL_MUTATION = `mutation($pullRequestId: ID!, $path: String!) {
  unmarkFileAsViewed(input: { pullRequestId: $pullRequestId, path: $path }) {
    pullRequest { id }
  }
}`;

const GitHubPullRequestViewedFilesPageSchema = Schema.Struct({
  data: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        repository: Schema.optional(
          Schema.NullOr(
            Schema.Struct({
              pullRequest: Schema.optional(
                Schema.NullOr(
                  Schema.Struct({
                    id: Schema.optional(Schema.NullOr(Schema.String)),
                    files: Schema.optional(
                      Schema.NullOr(
                        Schema.Struct({
                          nodes: Schema.optional(
                            Schema.NullOr(
                              Schema.Array(
                                Schema.NullOr(
                                  Schema.Struct({
                                    path: Schema.optional(Schema.NullOr(Schema.String)),
                                    viewerViewedState: Schema.optional(
                                      Schema.NullOr(Schema.String),
                                    ),
                                  }),
                                ),
                              ),
                            ),
                          ),
                          pageInfo: Schema.optional(
                            Schema.NullOr(
                              Schema.Struct({
                                hasNextPage: Schema.optional(Schema.NullOr(Schema.Boolean)),
                                endCursor: Schema.optional(Schema.NullOr(Schema.String)),
                              }),
                            ),
                          ),
                        }),
                      ),
                    ),
                  }),
                ),
              ),
            }),
          ),
        ),
      }),
    ),
  ),
});

export interface GitHubPullRequestViewedFilesPage {
  readonly pullRequestId: string | null;
  readonly files: ReadonlyArray<{
    readonly path: string;
    readonly state: PullRequestFileViewedState;
  }>;
  readonly hasNextPage: boolean;
  readonly endCursor: string | null;
}

function normalizeGitHubViewedState(value: string | null | undefined): PullRequestFileViewedState {
  switch (value?.trim().toUpperCase()) {
    case "VIEWED":
      return "viewed";
    case "DISMISSED":
      return "dismissed";
    default:
      return "unviewed";
  }
}

const decodeViewedFilesPage = decodeJsonResult(GitHubPullRequestViewedFilesPageSchema);

export function decodeGitHubPullRequestViewedFilesPageJson(
  raw: string,
): Result.Result<GitHubPullRequestViewedFilesPage, DecodeFailure> {
  const decoded = decodeViewedFilesPage(raw);
  if (Result.isFailure(decoded)) {
    return Result.fail(decoded.failure);
  }
  const pullRequest = decoded.success.data?.repository?.pullRequest;
  const pullRequestId = nonEmptyText(pullRequest?.id);
  const files: Array<{ readonly path: string; readonly state: PullRequestFileViewedState }> = [];
  for (const node of pullRequest?.files?.nodes ?? []) {
    const path = nonEmptyText(node?.path);
    if (path === null) continue;
    files.push({
      path,
      state: normalizeGitHubViewedState(node?.viewerViewedState),
    });
  }
  const hasNextPage = pullRequest?.files?.pageInfo?.hasNextPage === true;
  const endCursor = nonEmptyText(pullRequest?.files?.pageInfo?.endCursor);
  return Result.succeed({
    pullRequestId,
    files,
    hasNextPage: hasNextPage && endCursor !== null,
    endCursor,
  } satisfies GitHubPullRequestViewedFilesPage);
}

const GitHubMergeCreditsPageSchema = Schema.Struct({
  data: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        repository: Schema.optional(
          Schema.NullOr(
            Schema.Struct({
              squashMergeCommitTitle: Schema.optional(Schema.NullOr(Schema.String)),
              squashMergeCommitMessage: Schema.optional(Schema.NullOr(Schema.String)),
              mergeCommitTitle: Schema.optional(Schema.NullOr(Schema.String)),
              mergeCommitMessage: Schema.optional(Schema.NullOr(Schema.String)),
              pullRequest: Schema.optional(
                Schema.NullOr(
                  Schema.Struct({
                    number: Schema.optional(Schema.NullOr(Schema.Number)),
                    title: Schema.optional(Schema.NullOr(Schema.String)),
                    body: Schema.optional(Schema.NullOr(Schema.String)),
                    headRefName: Schema.optional(Schema.NullOr(Schema.String)),
                    headRefOid: Schema.optional(Schema.NullOr(Schema.String)),
                    commits: Schema.optional(
                      Schema.NullOr(
                        Schema.Struct({
                          nodes: Schema.optional(
                            Schema.NullOr(
                              Schema.Array(
                                Schema.NullOr(
                                  Schema.Struct({
                                    commit: Schema.optional(
                                      Schema.NullOr(
                                        Schema.Struct({
                                          messageHeadline: Schema.optional(
                                            Schema.NullOr(Schema.String),
                                          ),
                                          messageBody: Schema.optional(
                                            Schema.NullOr(Schema.String),
                                          ),
                                        }),
                                      ),
                                    ),
                                  }),
                                ),
                              ),
                            ),
                          ),
                          pageInfo: Schema.optional(
                            Schema.NullOr(
                              Schema.Struct({
                                hasNextPage: Schema.optional(Schema.NullOr(Schema.Boolean)),
                                endCursor: Schema.optional(Schema.NullOr(Schema.String)),
                              }),
                            ),
                          ),
                        }),
                      ),
                    ),
                  }),
                ),
              ),
            }),
          ),
        ),
      }),
    ),
  ),
});

export interface GitHubMergeCommitEntry {
  readonly headline: string;
  readonly body: string;
}

export interface GitHubMergeCreditsPage {
  readonly squashMergeCommitTitle: string | null;
  readonly squashMergeCommitMessage: string | null;
  readonly mergeCommitTitle: string | null;
  readonly mergeCommitMessage: string | null;
  readonly number: number | null;
  readonly title: string | null;
  readonly body: string;
  readonly headRefName: string | null;
  readonly headRefOid: string | null;
  readonly commits: ReadonlyArray<GitHubMergeCommitEntry>;
  readonly hasNextPage: boolean;
  readonly endCursor: string | null;
}

const decodeMergeCreditsPage = decodeJsonResult(GitHubMergeCreditsPageSchema);

export function decodeGitHubMergeCreditsPageJson(
  raw: string,
): Result.Result<GitHubMergeCreditsPage, DecodeFailure> {
  const decoded = decodeMergeCreditsPage(raw);
  if (Result.isFailure(decoded)) {
    return Result.fail(decoded.failure);
  }
  const repository = decoded.success.data?.repository;
  const pullRequest = repository?.pullRequest;
  const commits: GitHubMergeCommitEntry[] = [];
  for (const node of pullRequest?.commits?.nodes ?? []) {
    const commit = node?.commit;
    if (!commit) continue;
    commits.push({
      headline: commit.messageHeadline ?? "",
      body: commit.messageBody ?? "",
    });
  }
  const hasNextPage = pullRequest?.commits?.pageInfo?.hasNextPage === true;
  const endCursor = nonEmptyText(pullRequest?.commits?.pageInfo?.endCursor);
  return Result.succeed({
    squashMergeCommitTitle: nonEmptyText(repository?.squashMergeCommitTitle),
    squashMergeCommitMessage: nonEmptyText(repository?.squashMergeCommitMessage),
    mergeCommitTitle: nonEmptyText(repository?.mergeCommitTitle),
    mergeCommitMessage: nonEmptyText(repository?.mergeCommitMessage),
    number: typeof pullRequest?.number === "number" ? pullRequest.number : null,
    title: nonEmptyText(pullRequest?.title),
    body: pullRequest?.body ?? "",
    headRefName: nonEmptyText(pullRequest?.headRefName),
    headRefOid: nonEmptyText(pullRequest?.headRefOid),
    commits,
    hasNextPage: hasNextPage && endCursor !== null,
    endCursor,
  } satisfies GitHubMergeCreditsPage);
}

/**
 * Build a cleaned commit subject + body for GitHub `merge` or `squash` with
 * recognized AI `Co-Authored-By:` trailers removed. Returns `null` when no AI
 * trailers were present so the caller can take the plain `gh pr merge` path.
 */
export function buildCleanedGitHubMergeMessage(input: {
  readonly mergeMethod: "merge" | "squash";
  readonly number: number;
  readonly title: string;
  readonly body: string;
  readonly headRefName: string | null;
  readonly commits: ReadonlyArray<GitHubMergeCommitEntry>;
  readonly squashMergeCommitTitle: string | null;
  readonly squashMergeCommitMessage: string | null;
  readonly mergeCommitTitle: string | null;
  readonly mergeCommitMessage: string | null;
}): { readonly subject: string; readonly body: string } | null {
  const defaultPrTitleSubject = `${input.title} (#${input.number})`;

  if (input.mergeMethod === "merge") {
    if (input.mergeCommitMessage !== "PR_BODY") {
      return null;
    }
    const cleaned = stripAiCoAuthorTrailers(input.body);
    if (!cleaned.stripped) {
      return null;
    }
    const subject =
      input.mergeCommitTitle === "PR_TITLE"
        ? defaultPrTitleSubject
        : `Merge pull request #${input.number}${input.headRefName ? ` from ${input.headRefName}` : ""}`;
    return { subject, body: cleaned.text };
  }

  const messageMode = input.squashMergeCommitMessage ?? "COMMIT_MESSAGES";
  if (messageMode === "BLANK") {
    return null;
  }

  const singleCommit = input.commits.length === 1 ? input.commits[0] : undefined;
  const subject =
    input.squashMergeCommitTitle === "COMMIT_OR_PR_TITLE" &&
    singleCommit !== undefined &&
    singleCommit.headline.trim().length > 0
      ? singleCommit.headline.trim()
      : defaultPrTitleSubject;

  if (messageMode === "PR_BODY") {
    const cleaned = stripAiCoAuthorTrailers(input.body);
    return cleaned.stripped ? { subject, body: cleaned.text } : null;
  }

  if (input.commits.length === 0) {
    return null;
  }

  if (singleCommit !== undefined) {
    const cleaned = stripAiCoAuthorTrailers(singleCommit.body);
    return cleaned.stripped ? { subject, body: cleaned.text } : null;
  }

  let anyStripped = false;
  const blocks: string[] = [];
  const humanTrailers: string[] = [];
  const seenHumanTrailers = new Set<string>();
  for (const commit of input.commits) {
    const cleaned = stripAiCoAuthorTrailers(commit.body);
    if (cleaned.stripped) {
      anyStripped = true;
    }
    const { body: bodyWithoutTrailers, trailers } = extractTrailingCoAuthorTrailers(cleaned.text);
    for (const trailer of trailers) {
      const key = trailer.toLowerCase();
      if (!seenHumanTrailers.has(key)) {
        seenHumanTrailers.add(key);
        humanTrailers.push(trailer);
      }
    }
    const headline = commit.headline.trim();
    const trimmedBody = bodyWithoutTrailers.trim();
    if (headline.length > 0) {
      blocks.push(trimmedBody.length > 0 ? `* ${headline}\n\n${trimmedBody}` : `* ${headline}`);
    } else if (trimmedBody.length > 0) {
      blocks.push(trimmedBody);
    }
  }

  if (!anyStripped) {
    return null;
  }

  if (humanTrailers.length > 0) {
    blocks.push(humanTrailers.join("\n"));
  }

  return {
    subject,
    body: blocks.join("\n\n"),
  };
}
