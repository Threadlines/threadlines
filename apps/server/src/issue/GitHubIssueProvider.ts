import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import type {
  IssueActor,
  IssueCandidates,
  IssueCapabilities,
  IssueComment,
  IssueCommentResult,
  IssueCommentsPage,
  IssueCreateResult,
  IssueLabel,
  IssueLinkedPullRequest,
  IssueReaction,
  IssueReactionContent,
  IssueSetStateResult,
  IssueSort,
  IssueState,
  IssueStateReason,
  IssueWriteAccess,
} from "@threadlines/contracts";
import { decodeJsonResult } from "@threadlines/shared/schemaJson";
import { isCommandAvailable } from "@threadlines/shared/shell";
import { canonicalSourceControlHost } from "@threadlines/shared/sourceControl";

import { classifyGitHubFailure } from "../pullRequest/GitHubPullRequestProvider.ts";
import {
  ADD_REACTION_GRAPHQL_MUTATION,
  encodeGraphQlRequestJson,
  gitHubReactionContent,
  REMOVE_REACTION_GRAPHQL_MUTATION,
  UPDATE_ISSUE_COMMENT_GRAPHQL_MUTATION,
  type GitHubGraphQlVariable,
} from "../pullRequest/gitHubPullRequestGraphql.ts";
import * as GitHubCli from "../sourceControl/GitHubCli.ts";
import { parseGitHubAuthStatus } from "../sourceControl/gitHubAuthStatus.ts";
import {
  advanceMergedIssueStreams,
  compareIssues,
  type MergeStreamSourceState,
} from "./issuePagination.ts";
import {
  IssueProviderError,
  type DiscoveredIssueAccount,
  type DiscoveredIssueContainer,
  type IssueProviderApi,
  type ProviderIssueDetail,
  type ProviderIssueItem,
  type ProviderIssueListInput,
  type ProviderIssuePage,
} from "./IssueProvider.ts";

const PROVIDER_KIND = "github" as const;
const REPO_DISCOVERY_PAGE_SIZE = 100;
const REPO_BATCH_SIZE = 12;
const REPO_BATCH_CONCURRENCY = 4;
const SEARCH_MAX_QUERY_LENGTH = 235;
const SEARCH_WINDOW_LIMIT = 950;
const REACTION_GROUPS_FIELDS = "reactionGroups { content viewerHasReacted users { totalCount } }";
const ISSUE_COMMON_FIELDS = `
  id
  number
  title
  url
  state
  stateReason
  createdAt
  updatedAt
  closedAt
  author { login avatarUrl __typename }
  assignees(first: 10) { nodes { login avatarUrl __typename } }
  labels(first: 20) { nodes { name color } }
`;
const ISSUE_LIST_NODE_FIELDS = `
  ${ISSUE_COMMON_FIELDS}
  comments { totalCount }
`;

export const GITHUB_ISSUE_CAPABILITIES: IssueCapabilities = {
  comment: true,
  editIssue: true,
  editComment: true,
  closeReopen: true,
  closeReasons: true,
  reactions: true,
  labels: true,
  assignees: true,
  create: true,
  listLabelCandidates: true,
  listAssigneeCandidates: true,
};

function resolveHost(host: string | undefined): string {
  return canonicalSourceControlHost(host) ?? "github.com";
}

function apiHostArgs(host: string): ReadonlyArray<string> {
  return host === "github.com" ? [] : ["--hostname", host];
}

function splitRepository(
  repository: string,
): { readonly owner: string; readonly name: string } | null {
  const parts = repository
    .trim()
    .split("/")
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  if (parts.length !== 2) return null;
  return { owner: parts[0]!, name: parts[1]! };
}

function mapFailureReason(detail: string): IssueProviderError["reason"] {
  const lower = detail.toLowerCase();
  if (lower.includes("not found") || lower.includes("could not resolve to an issue")) {
    return "not-found";
  }
  return classifyGitHubFailure(detail);
}

function lastFailureLine(detail: string): string {
  const lines = detail
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  return lines.length > 1 ? (lines[lines.length - 1] ?? detail.trim()) : detail.trim();
}

function toProviderError(operation: string, error: GitHubCli.GitHubCliError): IssueProviderError {
  return new IssueProviderError({
    provider: PROVIDER_KIND,
    operation,
    reason: mapFailureReason(error.detail),
    detail: lastFailureLine(error.detail),
  });
}

function normalizePermission(value: string | null | undefined): IssueWriteAccess {
  switch (value?.trim().toUpperCase()) {
    case "ADMIN":
    case "MAINTAIN":
    case "WRITE":
      return "allowed";
    case "TRIAGE":
    case "READ":
    case "NONE":
      return "denied";
    default:
      return "unknown";
  }
}

function normalizeStateReason(value: string | null | undefined): IssueStateReason | null {
  switch (value?.trim().toUpperCase()) {
    case "COMPLETED":
      return "completed";
    case "NOT_PLANNED":
      return "not-planned";
    case "REOPENED":
      return "reopened";
    default:
      return null;
  }
}

function normalizeReactionContent(value: string | null | undefined): IssueReactionContent | null {
  switch (value?.trim().toUpperCase()) {
    case "THUMBS_UP":
      return "thumbs-up";
    case "THUMBS_DOWN":
      return "thumbs-down";
    case "LAUGH":
      return "laugh";
    case "HOORAY":
      return "hooray";
    case "CONFUSED":
      return "confused";
    case "HEART":
      return "heart";
    case "ROCKET":
      return "rocket";
    case "EYES":
      return "eyes";
    default:
      return null;
  }
}

interface RawActor {
  readonly login?: string | null;
  readonly avatarUrl?: string | null;
  readonly __typename?: string | null;
}

function normalizeActor(raw: RawActor | null | undefined): IssueActor | null {
  const login = raw?.login?.trim() ?? "";
  if (login.length === 0) return null;
  return {
    login,
    isBot: raw?.__typename === "Bot" || login.endsWith("[bot]"),
    avatarUrl: raw?.avatarUrl?.trim() || null,
  };
}

interface RawReactionGroup {
  readonly content?: string | null;
  readonly viewerHasReacted?: boolean | null;
  readonly users?: { readonly totalCount?: number | null } | null;
}

function normalizeReactions(
  groups: ReadonlyArray<RawReactionGroup> | null | undefined,
): ReadonlyArray<IssueReaction> {
  const result: IssueReaction[] = [];
  for (const group of groups ?? []) {
    const content = normalizeReactionContent(group.content);
    const count = group.users?.totalCount ?? 0;
    if (content !== null && count > 0) {
      result.push({
        content,
        count,
        viewerReacted: group.viewerHasReacted === true,
      });
    }
  }
  return result;
}

function normalizeLabels(
  nodes:
    | ReadonlyArray<{ readonly name?: string | null; readonly color?: string | null }>
    | null
    | undefined,
): ReadonlyArray<IssueLabel> {
  const result: IssueLabel[] = [];
  for (const label of nodes ?? []) {
    const name = label.name?.trim() ?? "";
    if (name.length > 0) {
      result.push({ name, color: label.color?.trim() || null });
    }
  }
  return result;
}

function quoteSearchValue(value: string): string {
  const trimmed = value.trim().replaceAll('"', '\\"');
  return /\s/u.test(trimmed) ? `"${trimmed}"` : trimmed;
}

function searchSortQualifier(sort: IssueSort): string {
  switch (sort) {
    case "created":
      return "sort:created-desc";
    case "oldest":
      return "sort:created-asc";
    case "updated":
    default:
      return "sort:updated-desc";
  }
}

/**
 * Builds one GitHub `search(type: ISSUE)` query string, including optional
 * time-window boundary when paging past GitHub's 1,000-result search ceiling.
 */
export function buildGitHubIssueSearchQuery(input: {
  readonly scope: "maintained" | "authored" | "assigned";
  readonly state: IssueState;
  readonly sort: IssueSort;
  readonly repositories?: ReadonlyArray<string>;
  readonly query?: string;
  readonly labels?: ReadonlyArray<string>;
  readonly assignee?: string;
  readonly author?: string;
  readonly windowBound?: string | null;
}): string {
  const parts: string[] = ["is:issue", input.state === "closed" ? "is:closed" : "is:open"];
  if (input.scope === "authored") {
    parts.push("author:@me");
  } else if (input.scope === "assigned") {
    parts.push("assignee:@me");
  }
  for (const repo of input.repositories ?? []) {
    parts.push(`repo:${repo.trim()}`);
  }
  if (input.author?.trim()) {
    parts.push(`author:${quoteSearchValue(input.author)}`);
  }
  if (input.assignee?.trim()) {
    const assignee = input.assignee.trim();
    if (assignee.toLowerCase() === "unassigned" || assignee.toLowerCase() === "none") {
      parts.push("no:assignee");
    } else {
      parts.push(`assignee:${quoteSearchValue(assignee)}`);
    }
  }
  for (const label of input.labels ?? []) {
    if (label.trim().length > 0) {
      parts.push(`label:${quoteSearchValue(label)}`);
    }
  }
  if (input.windowBound) {
    if (input.sort === "oldest") {
      parts.push(`created:>=${input.windowBound}`);
    } else if (input.sort === "created") {
      parts.push(`created:<=${input.windowBound}`);
    } else {
      parts.push(`updated:<=${input.windowBound}`);
    }
  }
  parts.push(searchSortQualifier(input.sort));
  if (input.query?.trim()) {
    parts.push(input.query.trim());
  }
  return parts.join(" ");
}

/**
 * Bin-packs `repo:owner/name` qualifiers so each search shard stays strictly
 * below GitHub's 256-character search query limit (even after URL encoding).
 */
export function shardGitHubSearchRepositories(input: {
  readonly repositories: ReadonlyArray<string>;
  readonly baseQueryLength: number;
}): ReadonlyArray<ReadonlyArray<string>> {
  const shards: Array<Array<string>> = [];
  let current: string[] = [];
  let currentLen = input.baseQueryLength;

  for (const repo of input.repositories) {
    const token = ` repo:${repo}`;
    // Conservatively reserve room for window bounds (` updated:<=2026-12-07T00:00:00Z` = 32 chars).
    if (current.length > 0 && currentLen + token.length + 34 > SEARCH_MAX_QUERY_LENGTH) {
      shards.push(current);
      current = [repo];
      currentLen = input.baseQueryLength + token.length;
    } else {
      current.push(repo);
      currentLen += token.length;
    }
  }
  if (current.length > 0) {
    shards.push(current);
  }
  return shards;
}

const decodeUnknownJson = decodeJsonResult(Schema.Unknown);

function parseGraphQlData(
  operation: string,
  raw: string,
  options?: {
    readonly allowPartialErrors?: boolean;
    readonly fallbackErrorDetail?: string;
  },
): Effect.Effect<Record<string, unknown>, IssueProviderError> {
  const decoded = decodeUnknownJson(raw);
  if (
    !Result.isSuccess(decoded) ||
    typeof decoded.success !== "object" ||
    decoded.success === null
  ) {
    const detail = options?.fallbackErrorDetail?.trim()
      ? lastFailureLine(options.fallbackErrorDetail)
      : "GitHub CLI returned invalid GraphQL JSON.";
    return Effect.fail(
      new IssueProviderError({
        provider: PROVIDER_KIND,
        operation,
        reason: mapFailureReason(detail),
        detail,
      }),
    );
  }
  const body = decoded.success as {
    readonly data?: Record<string, unknown> | null;
    readonly errors?: ReadonlyArray<{ readonly message?: string }>;
  };
  const errorMessages =
    body.errors?.map((err) => err.message?.trim()).filter((msg): msg is string => Boolean(msg)) ??
    [];
  if (errorMessages.length > 0 && options?.allowPartialErrors !== true) {
    const message = errorMessages.join("; ");
    return Effect.fail(
      new IssueProviderError({
        provider: PROVIDER_KIND,
        operation,
        reason: mapFailureReason(message),
        detail: message,
      }),
    );
  }
  if (body.data && typeof body.data === "object") {
    return Effect.succeed(body.data);
  }
  const message =
    errorMessages.join("; ") ||
    (options?.fallbackErrorDetail?.trim()
      ? lastFailureLine(options.fallbackErrorDetail)
      : "GitHub GraphQL returned no data.");
  return Effect.fail(
    new IssueProviderError({
      provider: PROVIDER_KIND,
      operation,
      reason: mapFailureReason(message),
      detail: message,
    }),
  );
}

interface RawGitHubIssueNode {
  readonly id?: string;
  readonly number?: number;
  readonly title?: string;
  readonly url?: string;
  readonly state?: string;
  readonly stateReason?: string | null;
  readonly body?: string | null;
  readonly createdAt?: string;
  readonly updatedAt?: string;
  readonly closedAt?: string | null;
  readonly viewerCanUpdate?: boolean;
  readonly author?: RawActor | null;
  readonly assignees?: { readonly nodes?: ReadonlyArray<RawActor | null> | null } | null;
  readonly labels?: {
    readonly nodes?: ReadonlyArray<{
      readonly name?: string | null;
      readonly color?: string | null;
    } | null> | null;
  } | null;
  readonly comments?: {
    readonly totalCount?: number | null;
    readonly pageInfo?: {
      readonly hasNextPage?: boolean;
      readonly endCursor?: string | null;
    } | null;
    readonly nodes?: ReadonlyArray<RawGitHubCommentNode | null> | null;
  } | null;
  readonly reactionGroups?: ReadonlyArray<RawReactionGroup> | null;
  readonly repository?: {
    readonly nameWithOwner?: string | null;
    readonly url?: string | null;
    readonly sshUrl?: string | null;
    readonly viewerPermission?: string | null;
  } | null;
  readonly timelineItems?: {
    readonly nodes?: ReadonlyArray<RawGitHubTimelineNode | null> | null;
  } | null;
}

interface RawGitHubCommentNode {
  readonly id?: string;
  readonly body?: string | null;
  readonly createdAt?: string;
  readonly updatedAt?: string | null;
  readonly url?: string | null;
  readonly viewerDidAuthor?: boolean;
  readonly author?: RawActor | null;
  readonly reactionGroups?: ReadonlyArray<RawReactionGroup> | null;
}

interface RawGitHubTimelineNode {
  readonly __typename?: string;
  readonly source?: RawGitHubLinkedPr | null;
  readonly subject?: RawGitHubLinkedPr | null;
}

interface RawGitHubLinkedPr {
  readonly __typename?: string;
  readonly number?: number;
  readonly title?: string;
  readonly url?: string;
  readonly state?: string;
  readonly isDraft?: boolean;
  readonly repository?: { readonly nameWithOwner?: string | null } | null;
}

function normalizeIssueNode(input: {
  readonly node: RawGitHubIssueNode;
  readonly host: string;
  readonly account?: string;
  readonly viewerLogin: string | null;
  readonly fallbackRepo?: {
    readonly nameWithOwner: string;
    readonly url: string | null;
    readonly sshUrl: string | null;
    readonly viewerWriteAccess: IssueWriteAccess;
  };
}): ProviderIssueItem | null {
  const { node } = input;
  if (typeof node.number !== "number" || !node.title?.trim() || !node.url?.trim()) {
    return null;
  }
  const repoName = node.repository?.nameWithOwner?.trim() || input.fallbackRepo?.nameWithOwner;
  if (!repoName) {
    return null;
  }
  const author = normalizeActor(node.author);
  const assignees = (node.assignees?.nodes ?? [])
    .map((candidate) => normalizeActor(candidate))
    .filter((actor): actor is IssueActor => actor !== null);
  const viewerLower = (input.viewerLogin ?? input.account ?? "").trim().toLowerCase();
  const viewerIsAuthor = viewerLower.length > 0 && author?.login.toLowerCase() === viewerLower;
  const viewerIsAssigned =
    viewerLower.length > 0 &&
    assignees.some((assignee) => assignee.login.toLowerCase() === viewerLower);
  const viewerWriteAccess = node.repository?.viewerPermission
    ? normalizePermission(node.repository.viewerPermission)
    : (input.fallbackRepo?.viewerWriteAccess ?? "unknown");
  const httpsUrl =
    node.repository?.url?.trim() ||
    input.fallbackRepo?.url ||
    `https://${input.host}/${repoName}.git`;
  const sshUrl =
    node.repository?.sshUrl?.trim() ||
    input.fallbackRepo?.sshUrl ||
    `git@${input.host}:${repoName}.git`;

  return {
    provider: PROVIDER_KIND,
    host: input.host,
    container: repoName,
    ...(input.account ? { account: input.account } : {}),
    number: node.number,
    title: node.title.trim(),
    url: node.url.trim(),
    state: node.state?.toUpperCase() === "CLOSED" ? "closed" : "open",
    stateReason: normalizeStateReason(node.stateReason),
    author,
    assignees,
    labels: normalizeLabels(
      (node.labels?.nodes ?? []).filter(
        (item): item is { readonly name?: string | null; readonly color?: string | null } =>
          item !== null,
      ),
    ),
    commentCount: node.comments?.totalCount ?? 0,
    createdAt: node.createdAt ?? new Date(0).toISOString(),
    updatedAt: node.updatedAt ?? node.createdAt ?? new Date(0).toISOString(),
    closedAt: node.closedAt ?? null,
    viewerIsAuthor,
    viewerIsAssigned,
    viewerWriteAccess,
    repositories: [{ repository: repoName, httpsUrl, sshUrl }],
  };
}

function normalizeCommentNode(node: RawGitHubCommentNode | null | undefined): IssueComment | null {
  if (!node?.id?.trim() || !node.createdAt) return null;
  return {
    id: node.id.trim(),
    author: normalizeActor(node.author),
    body: node.body ?? "",
    bodyFormat: "markdown",
    createdAt: node.createdAt,
    ...(node.updatedAt ? { updatedAt: node.updatedAt } : {}),
    url: node.url?.trim() || null,
    reactions: normalizeReactions(node.reactionGroups),
    viewerIsAuthor: node.viewerDidAuthor === true,
  };
}

function normalizeLinkedPullRequests(
  nodes: ReadonlyArray<RawGitHubTimelineNode | null> | null | undefined,
  host: string,
): ReadonlyArray<IssueLinkedPullRequest> {
  const seen = new Set<string>();
  const result: IssueLinkedPullRequest[] = [];
  for (const item of nodes ?? []) {
    const pr =
      item?.source?.__typename === "PullRequest"
        ? item.source
        : item?.subject?.__typename === "PullRequest"
          ? item.subject
          : null;
    if (!pr || typeof pr.number !== "number" || !pr.title?.trim() || !pr.url?.trim()) continue;
    const repository = pr.repository?.nameWithOwner?.trim();
    if (!repository) continue;
    const key = `${repository.toLowerCase()}#${pr.number}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const upperState = pr.state?.toUpperCase();
    result.push({
      number: pr.number,
      title: pr.title.trim(),
      url: pr.url.trim(),
      state: upperState === "MERGED" ? "merged" : upperState === "CLOSED" ? "closed" : "open",
      isDraft: pr.isDraft === true,
      repository,
      host,
    });
  }
  return result;
}

const VIEWER_REPOSITORIES_QUERY = `query($first: Int!, $after: String) {
  viewer {
    login
    repositories(
      first: $first
      after: $after
      affiliations: [OWNER, COLLABORATOR, ORGANIZATION_MEMBER]
      ownerAffiliations: [OWNER, COLLABORATOR, ORGANIZATION_MEMBER]
      orderBy: { field: UPDATED_AT, direction: DESC }
    ) {
      pageInfo { hasNextPage endCursor }
      nodes {
        nameWithOwner
        url
        sshUrl
        isArchived
        hasIssuesEnabled
        viewerPermission
        issues(states: [OPEN]) { totalCount }
      }
    }
  }
}`;

const ISSUE_SEARCH_QUERY = `query($q: String!, $first: Int!, $after: String) {
  search(query: $q, type: ISSUE, first: $first, after: $after) {
    issueCount
    pageInfo { hasNextPage endCursor }
    nodes {
      ... on Issue {
        ${ISSUE_LIST_NODE_FIELDS}
        repository {
          nameWithOwner
          url
          sshUrl
          viewerPermission
        }
      }
    }
  }
}`;

const ISSUE_DETAIL_QUERY = `query($owner: String!, $name: String!, $number: Int!) {
  viewer { login }
  repository(owner: $owner, name: $name) {
    nameWithOwner
    url
    sshUrl
    viewerPermission
    issue(number: $number) {
      ${ISSUE_COMMON_FIELDS}
      body
      viewerCanUpdate
      ${REACTION_GROUPS_FIELDS}
      comments(first: 50) {
        totalCount
        pageInfo { hasNextPage endCursor }
        nodes {
          id
          body
          createdAt
          updatedAt
          url
          viewerDidAuthor
          author { login avatarUrl __typename }
          ${REACTION_GROUPS_FIELDS}
        }
      }
      timelineItems(first: 30, itemTypes: [CROSS_REFERENCED_EVENT, CONNECTED_EVENT]) {
        nodes {
          __typename
          ... on CrossReferencedEvent {
            source {
              __typename
              ... on PullRequest {
                number title url state isDraft
                repository { nameWithOwner }
              }
            }
          }
          ... on ConnectedEvent {
            source {
              __typename
              ... on PullRequest {
                number title url state isDraft
                repository { nameWithOwner }
              }
            }
            subject {
              __typename
              ... on PullRequest {
                number title url state isDraft
                repository { nameWithOwner }
              }
            }
          }
        }
      }
    }
  }
}`;

const ISSUE_COMMENTS_PAGE_QUERY = `query($owner: String!, $name: String!, $number: Int!, $first: Int!, $after: String) {
  repository(owner: $owner, name: $name) {
    issue(number: $number) {
      comments(first: $first, after: $after) {
        pageInfo { hasNextPage endCursor }
        nodes {
          id
          body
          createdAt
          updatedAt
          url
          viewerDidAuthor
          author { login avatarUrl __typename }
          ${REACTION_GROUPS_FIELDS}
        }
      }
    }
  }
}`;

const ISSUE_CANDIDATES_QUERY = `query($owner: String!, $name: String!, $query: String) {
  repository(owner: $owner, name: $name) {
    labels(first: 100, query: $query) {
      nodes { name color }
    }
    assignableUsers(first: 100, query: $query) {
      nodes { login avatarUrl __typename }
    }
  }
}`;

const ISSUE_NODE_IDS_QUERY = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    id
    issue(number: $number) {
      id
      state
      stateReason
    }
  }
}`;

const CLOSE_ISSUE_MUTATION = `mutation($issueId: ID!, $stateReason: IssueClosedStateReason) {
  closeIssue(input: { issueId: $issueId, stateReason: $stateReason }) {
    issue { state stateReason }
  }
}`;

const REOPEN_ISSUE_MUTATION = `mutation($issueId: ID!) {
  reopenIssue(input: { issueId: $issueId }) {
    issue { state stateReason }
  }
}`;

interface SearchCursorState {
  readonly mode: "search";
  readonly after: string | null;
  readonly windowBound: string | null;
  readonly emittedInWindow: number;
}

interface MultiStreamCursorState {
  readonly mode: "multi";
  readonly sources: ReadonlyArray<MergeStreamSourceState<ProviderIssueItem>>;
  readonly seenKeys: ReadonlyArray<string>;
}

type GitHubListCursorState = SearchCursorState | MultiStreamCursorState;

function parseCursorState(raw: string | null | undefined): GitHubListCursorState | null {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as GitHubListCursorState;
  } catch {
    return null;
  }
}

export interface GitHubIssueProviderOptions {
  readonly commandAvailable?: (command: string) => boolean;
}

export const make = Effect.fn("makeGitHubIssueProvider")(function* (
  options?: GitHubIssueProviderOptions,
) {
  const github = yield* GitHubCli.GitHubCli;
  const commandAvailable =
    options?.commandAvailable ??
    ((command: string) => isCommandAvailable(command, { bypassCache: true }));
  let cachedMissingToolDetail: string | null = null;

  // Per-(host, account) token cache so multi-account GitHub hosts pin the exact
  // acting account via GH_TOKEN without leaking tokens to argv.
  const tokenCache = new Map<string, string | null>();
  const activeAccountByHost = new Map<string, string>();
  const accountCountByHost = new Map<string, number>();
  let authGeneration = 0;

  const invalidateAuthCaches = Effect.sync(() => {
    authGeneration += 1;
    cachedMissingToolDetail = null;
    tokenCache.clear();
    activeAccountByHost.clear();
    accountCountByHost.clear();
  });

  const resolveAccountToken = (
    cwd: string,
    host: string,
    account: string | undefined,
  ): Effect.Effect<string | undefined, IssueProviderError> =>
    Effect.gen(function* () {
      const normalizedAccount = account?.trim();
      if (!normalizedAccount) {
        return undefined;
      }
      const gen = authGeneration;
      const key = `${host.toLowerCase()}|${normalizedAccount.toLowerCase()}`;
      if (tokenCache.has(key)) {
        return tokenCache.get(key) ?? undefined;
      }
      // If we know this host has only one active account and it matches, we can
      // still fetch the token when multi-account or skip if single-account.
      const isSingleActive =
        (accountCountByHost.get(host.toLowerCase()) ?? 0) === 1 &&
        activeAccountByHost.get(host.toLowerCase())?.toLowerCase() ===
          normalizedAccount.toLowerCase();
      if (isSingleActive) {
        if (authGeneration === gen) {
          tokenCache.set(key, null);
        }
        return undefined;
      }
      const tokenResult = yield* github
        .execute({
          cwd,
          host,
          args: ["auth", "token", "--hostname", host, "--user", normalizedAccount],
        })
        .pipe(
          Effect.map((out) => out.stdout.trim() || null),
          Effect.catch(() => Effect.succeed<string | null>(null)),
        );
      if (authGeneration === gen) {
        tokenCache.set(key, tokenResult);
      }
      return tokenResult ?? undefined;
    });

  const graphql = (input: {
    readonly operation: string;
    readonly cwd: string;
    readonly host: string;
    readonly account?: string;
    readonly query: string;
    readonly variables: Readonly<Record<string, GitHubGraphQlVariable>>;
    readonly allowPartialErrors?: boolean;
  }) =>
    Effect.gen(function* () {
      const token = yield* resolveAccountToken(input.cwd, input.host, input.account);
      const output = yield* github
        .execute({
          cwd: input.cwd,
          host: input.host,
          ...(token ? { token } : {}),
          // `gh api graphql` writes partial `data` to stdout and exits 1 when
          // `errors` is present; keep stdout intact for partial-tolerant batches.
          ...(input.allowPartialErrors === true ? { allowNonZeroExit: true } : {}),
          args: ["api", "graphql", ...apiHostArgs(input.host), "--input", "-"],
          stdin: encodeGraphQlRequestJson({
            query: input.query,
            variables: input.variables,
          }),
        })
        .pipe(Effect.mapError((error) => toProviderError(input.operation, error)));
      const fallbackErrorDetail =
        output.exitCode !== 0 ? output.stderr.trim() || output.stdout.trim() : undefined;
      return yield* parseGraphQlData(input.operation, output.stdout, {
        ...(input.allowPartialErrors !== undefined
          ? { allowPartialErrors: input.allowPartialErrors }
          : {}),
        ...(fallbackErrorDetail ? { fallbackErrorDetail } : {}),
      });
    });

  const rest = (input: {
    readonly operation: string;
    readonly cwd: string;
    readonly host: string;
    readonly account?: string;
    readonly method: "GET" | "POST" | "PATCH";
    readonly path: string;
    readonly body?: unknown;
  }) =>
    Effect.gen(function* () {
      const token = yield* resolveAccountToken(input.cwd, input.host, input.account);
      const output = yield* github
        .execute({
          cwd: input.cwd,
          host: input.host,
          ...(token ? { token } : {}),
          args: [
            "api",
            ...apiHostArgs(input.host),
            "--method",
            input.method,
            input.path,
            ...(input.body !== undefined ? ["--input", "-"] : []),
          ],
          ...(input.body !== undefined ? { stdin: JSON.stringify(input.body) } : {}),
        })
        .pipe(Effect.mapError((error) => toProviderError(input.operation, error)));
      return output.stdout.trim();
    });

  const discoverAccounts: IssueProviderApi["discoverAccounts"] = (input) =>
    Effect.gen(function* () {
      if (cachedMissingToolDetail !== null) {
        if (!commandAvailable("gh")) {
          if (input.workspaceHosts.length === 0) {
            return [];
          }
          const detail = cachedMissingToolDetail;
          return input.workspaceHosts.map((host): DiscoveredIssueAccount => ({
            provider: PROVIDER_KIND,
            host: resolveHost(host),
            account: null,
            status: "missing-tool",
            detail,
          }));
        }
        cachedMissingToolDetail = null;
      }

      const result = yield* github
        .execute({
          cwd: input.cwd,
          args: ["auth", "status", "--json", "hosts"],
          allowNonZeroExit: true,
        })
        .pipe(Effect.result);

      if (result._tag === "Failure") {
        const mapped = toProviderError("discoverAccounts", result.failure);
        if (mapped.reason === "missing-tool" && !commandAvailable("gh")) {
          cachedMissingToolDetail = mapped.detail;
        }
        if (input.workspaceHosts.length === 0 && mapped.reason === "missing-tool") {
          return [];
        }
        const hosts = input.workspaceHosts.length > 0 ? input.workspaceHosts : ["github.com"];
        return hosts.map((host): DiscoveredIssueAccount => ({
          provider: PROVIDER_KIND,
          host: resolveHost(host),
          account: null,
          status:
            mapped.reason === "missing-tool"
              ? "missing-tool"
              : mapped.reason === "unauthenticated"
                ? "unauthenticated"
                : "failed",
          detail: mapped.detail,
        }));
      }

      cachedMissingToolDetail = null;

      const parsed = parseGitHubAuthStatus(result.success.stdout);
      const discovered: DiscoveredIssueAccount[] = [];
      const coveredHosts = new Set<string>();

      activeAccountByHost.clear();
      accountCountByHost.clear();
      for (const account of parsed.accounts) {
        const host = resolveHost(account.host);
        coveredHosts.add(host);
        if (account.authenticated) {
          accountCountByHost.set(host, (accountCountByHost.get(host) ?? 0) + 1);
          if (account.active || !activeAccountByHost.has(host)) {
            activeAccountByHost.set(host, account.account);
          }
        }
        discovered.push({
          provider: PROVIDER_KIND,
          host,
          account: account.account,
          status: account.authenticated
            ? "ready"
            : account.unreachable
              ? "failed"
              : "unauthenticated",
          detail: account.authenticated
            ? null
            : (account.error ?? "Run `gh auth login` to authenticate this GitHub account."),
        });
      }

      for (const workspaceHost of input.workspaceHosts) {
        const host = resolveHost(workspaceHost);
        if (!coveredHosts.has(host)) {
          coveredHosts.add(host);
          const unreachable = parsed.unreachableHosts?.get(host);
          discovered.push({
            provider: PROVIDER_KIND,
            host,
            account: null,
            status: unreachable ? "failed" : "unauthenticated",
            detail: unreachable ?? `Sign in to ${host} with GitHub CLI to browse its issues.`,
          });
        }
      }

      if (discovered.length === 0 && input.workspaceHosts.length > 0) {
        discovered.push({
          provider: PROVIDER_KIND,
          host: "github.com",
          account: null,
          status: "unauthenticated",
          detail: "Sign in to GitHub CLI (`gh auth login`) to browse issues.",
        });
      }

      return discovered;
    });

  const discoverMaintainedContainers: IssueProviderApi["discoverMaintainedContainers"] = (input) =>
    Effect.gen(function* () {
      const host = resolveHost(input.host);
      const byName = new Map<string, DiscoveredIssueContainer>();
      const seenCursors = new Set<string>();
      let after: string | null = null;
      let viewerLogin = input.account ?? null;

      // Paginate viewer.repositories to exhaustion so maintained repo #501+ is never dropped.
      while (true) {
        const data = yield* graphql({
          operation: "discoverMaintainedContainers",
          cwd: input.cwd,
          host,
          ...(input.account ? { account: input.account } : {}),
          query: VIEWER_REPOSITORIES_QUERY,
          variables: { first: REPO_DISCOVERY_PAGE_SIZE, after },
        });
        const viewer = data.viewer as
          | {
              readonly login?: string | null;
              readonly repositories?: {
                readonly pageInfo?: {
                  readonly hasNextPage?: boolean;
                  readonly endCursor?: string | null;
                };
                readonly nodes?: ReadonlyArray<{
                  readonly nameWithOwner?: string | null;
                  readonly url?: string | null;
                  readonly sshUrl?: string | null;
                  readonly isArchived?: boolean | null;
                  readonly hasIssuesEnabled?: boolean | null;
                  readonly viewerPermission?: string | null;
                  readonly issues?: { readonly totalCount?: number | null } | null;
                } | null>;
              };
            }
          | undefined;
        if (!viewerLogin && viewer?.login) {
          viewerLogin = viewer.login;
        }
        const nodes = viewer?.repositories?.nodes ?? [];
        for (const repo of nodes) {
          if (!repo?.nameWithOwner?.trim()) continue;
          if (repo.isArchived === true || repo.hasIssuesEnabled === false) continue;
          const access = normalizePermission(repo.viewerPermission);
          if (access !== "allowed") continue;
          const name = repo.nameWithOwner.trim();
          const key = name.toLowerCase();
          if (byName.has(key)) continue;
          byName.set(key, {
            provider: PROVIDER_KIND,
            host,
            container: name,
            ...(viewerLogin
              ? { account: viewerLogin }
              : input.account
                ? { account: input.account }
                : {}),
            label: name,
            openIssueCount: repo.issues?.totalCount ?? null,
            viewerWriteAccess: access,
            repositories: [
              {
                repository: name,
                httpsUrl: repo.url?.trim()
                  ? `${repo.url.trim().replace(/\.git$/u, "")}.git`
                  : `https://${host}/${name}.git`,
                sshUrl: repo.sshUrl?.trim() || `git@${host}:${name}.git`,
              },
            ],
          });
        }

        const pageInfo = viewer?.repositories?.pageInfo;
        if (
          !pageInfo?.hasNextPage ||
          !pageInfo.endCursor ||
          nodes.length === 0 ||
          seenCursors.has(pageInfo.endCursor)
        ) {
          break;
        }
        seenCursors.add(pageInfo.endCursor);
        after = pageInfo.endCursor;
      }

      // Verify any workspace repos on this host that did not show up in viewer.repositories.
      const missingWorkspaceRepos = input.workspaceContainers
        .map((repo) => repo.trim())
        .filter((repo) => repo.length > 0 && !byName.has(repo.toLowerCase()))
        .map((repo) => ({ repo, parts: splitRepository(repo) }))
        .filter(
          (item): item is { repo: string; parts: { owner: string; name: string } } =>
            item.parts !== null,
        );

      for (let start = 0; start < missingWorkspaceRepos.length; start += REPO_BATCH_SIZE) {
        const batch = missingWorkspaceRepos.slice(start, start + REPO_BATCH_SIZE);
        const declarations: string[] = [];
        const selections: string[] = [];
        const variables: Record<string, GitHubGraphQlVariable> = {};
        batch.forEach((item, index) => {
          declarations.push(`$o${index}: String!`, `$n${index}: String!`);
          variables[`o${index}`] = item.parts.owner;
          variables[`n${index}`] = item.parts.name;
          selections.push(
            `r${index}: repository(owner: $o${index}, name: $n${index}) { nameWithOwner url sshUrl isArchived hasIssuesEnabled viewerPermission issues(states: [OPEN]) { totalCount } }`,
          );
        });
        const query = `query(${declarations.join(", ")}) { ${selections.join(" ")} }`;
        const extraData = yield* graphql({
          operation: "discoverWorkspaceContainers",
          cwd: input.cwd,
          host,
          ...(input.account ? { account: input.account } : {}),
          query,
          variables,
          allowPartialErrors: true,
        }).pipe(Effect.catch(() => Effect.succeed<Record<string, unknown>>({})));

        for (let index = 0; index < batch.length; index += 1) {
          const repo = extraData[`r${index}`] as
            | {
                readonly nameWithOwner?: string | null;
                readonly url?: string | null;
                readonly sshUrl?: string | null;
                readonly isArchived?: boolean | null;
                readonly hasIssuesEnabled?: boolean | null;
                readonly viewerPermission?: string | null;
                readonly issues?: { readonly totalCount?: number | null } | null;
              }
            | null
            | undefined;
          if (!repo?.nameWithOwner?.trim()) continue;
          if (repo.isArchived === true || repo.hasIssuesEnabled === false) continue;
          const access = normalizePermission(repo.viewerPermission);
          if (access !== "allowed") continue;
          const name = repo.nameWithOwner.trim();
          byName.set(name.toLowerCase(), {
            provider: PROVIDER_KIND,
            host,
            container: name,
            ...(viewerLogin
              ? { account: viewerLogin }
              : input.account
                ? { account: input.account }
                : {}),
            label: name,
            openIssueCount: repo.issues?.totalCount ?? null,
            viewerWriteAccess: access,
            repositories: [
              {
                repository: name,
                httpsUrl: repo.url?.trim()
                  ? `${repo.url.trim().replace(/\.git$/u, "")}.git`
                  : `https://${host}/${name}.git`,
                sshUrl: repo.sshUrl?.trim() || `git@${host}:${name}.git`,
              },
            ],
          });
        }
      }

      return [...byName.values()];
    });

  /**
   * Executes one GraphQL Search page and transparently transitions to a date-windowed
   * continuation if a query hits GitHub's 1,000-result search ceiling.
   */
  const runSearchPage = (input: {
    readonly cwd: string;
    readonly host: string;
    readonly account?: string;
    readonly scope: "maintained" | "authored" | "assigned";
    readonly state: IssueState;
    readonly sort: IssueSort;
    readonly repositories?: ReadonlyArray<string>;
    readonly query?: string;
    readonly labels?: ReadonlyArray<string>;
    readonly assignee?: string;
    readonly author?: string;
    readonly limit: number;
    readonly stateCursor: SearchCursorState | null;
  }): Effect.Effect<
    { readonly items: ReadonlyArray<ProviderIssueItem>; readonly next: SearchCursorState | null },
    IssueProviderError
  > =>
    Effect.gen(function* () {
      const after = input.stateCursor?.after ?? null;
      const windowBound = input.stateCursor?.windowBound ?? null;
      const emittedSoFar = input.stateCursor?.emittedInWindow ?? 0;
      const searchQuery = buildGitHubIssueSearchQuery({
        scope: input.scope,
        state: input.state,
        sort: input.sort,
        ...(input.repositories ? { repositories: input.repositories } : {}),
        ...(input.query ? { query: input.query } : {}),
        ...(input.labels ? { labels: input.labels } : {}),
        ...(input.assignee ? { assignee: input.assignee } : {}),
        ...(input.author ? { author: input.author } : {}),
        windowBound,
      });
      const data = yield* graphql({
        operation: "listIssues.search",
        cwd: input.cwd,
        host: input.host,
        ...(input.account ? { account: input.account } : {}),
        query: ISSUE_SEARCH_QUERY,
        variables: { q: searchQuery, first: Math.min(input.limit, 100), after },
      });
      const search = data.search as
        | {
            readonly issueCount?: number;
            readonly pageInfo?: {
              readonly hasNextPage?: boolean;
              readonly endCursor?: string | null;
            };
            readonly nodes?: ReadonlyArray<RawGitHubIssueNode | null>;
          }
        | undefined;
      const items = (search?.nodes ?? [])
        .map((node) =>
          node
            ? normalizeIssueNode({
                node,
                host: input.host,
                ...(input.account ? { account: input.account } : {}),
                viewerLogin: input.account ?? null,
              })
            : null,
        )
        .filter((item): item is ProviderIssueItem => item !== null);

      const emittedInWindow = emittedSoFar + items.length;
      const hasNextPage = search?.pageInfo?.hasNextPage === true;
      const endCursor = search?.pageInfo?.endCursor ?? null;
      const totalCount = search?.issueCount ?? items.length;

      let next: SearchCursorState | null = null;
      if (hasNextPage && endCursor && emittedInWindow < SEARCH_WINDOW_LIMIT) {
        next = {
          mode: "search",
          after: endCursor,
          windowBound,
          emittedInWindow,
        };
      } else if ((hasNextPage || totalCount > emittedInWindow) && items.length > 0) {
        // GitHub GraphQL Search stops at 1,000 results per query. Partition by
        // the last item's timestamp so results 1,001+ remain reachable cleanly.
        const lastItem = items[items.length - 1]!;
        const nextBound = input.sort === "updated" ? lastItem.updatedAt : lastItem.createdAt;
        if (nextBound !== windowBound) {
          next = {
            mode: "search",
            after: null,
            windowBound: nextBound,
            emittedInWindow: 0,
          };
        }
      }

      return { items, next };
    });

  /**
   * Batched GraphQL `repository { issues(...) }` connection read for up to 12 repos at once.
   * Avoids Search's 256-character cap, 1,000-result cap, and 30-req/min search rate limit.
   */
  const fetchRepositoryIssuesBatch = (input: {
    readonly cwd: string;
    readonly host: string;
    readonly account?: string;
    readonly repos: ReadonlyArray<{
      readonly container: DiscoveredIssueContainer;
      readonly after: string | null;
    }>;
    readonly state: IssueState;
    readonly sort: IssueSort;
    readonly labels?: ReadonlyArray<string>;
    readonly assignee?: string;
    readonly author?: string;
    readonly perRepoLimit: number;
  }): Effect.Effect<
    ReadonlyMap<
      string,
      { readonly items: ReadonlyArray<ProviderIssueItem>; readonly nextCursor: string | null }
    >,
    IssueProviderError
  > =>
    Effect.gen(function* () {
      const valid = input.repos
        .map((entry) => ({ ...entry, parts: splitRepository(entry.container.container) }))
        .filter(
          (entry): entry is typeof entry & { readonly parts: { owner: string; name: string } } =>
            entry.parts !== null,
        );

      if (valid.length === 0) {
        return new Map();
      }

      const declarations = ["$first: Int!"];
      const variables: Record<string, GitHubGraphQlVariable> = { first: input.perRepoLimit };
      const orderField = input.sort === "updated" ? "UPDATED_AT" : "CREATED_AT";
      const orderDir = input.sort === "oldest" ? "ASC" : "DESC";
      const statesEnum = input.state === "closed" ? "[CLOSED]" : "[OPEN]";

      const filterParts: string[] = [];
      if (input.labels && input.labels.length > 0) {
        declarations.push("$labels: [String!]");
        variables.labels = [...input.labels];
        filterParts.push("labels: $labels");
      }
      if (input.assignee?.trim()) {
        const assignee = input.assignee.trim();
        declarations.push("$assignee: String");
        // GitHub GraphQL IssueFilters uses `null` for unassigned issues (not `"none"`).
        variables.assignee =
          assignee.toLowerCase() === "unassigned" || assignee.toLowerCase() === "none"
            ? null
            : assignee;
        filterParts.push("assignee: $assignee");
      }
      if (input.author?.trim()) {
        declarations.push("$createdBy: String");
        variables.createdBy = input.author.trim();
        filterParts.push("createdBy: $createdBy");
      }
      const filterArg = filterParts.length > 0 ? `, filterBy: { ${filterParts.join(", ")} }` : "";

      const selections: string[] = [];
      valid.forEach((entry, index) => {
        declarations.push(`$o${index}: String!`, `$n${index}: String!`, `$a${index}: String`);
        variables[`o${index}`] = entry.parts.owner;
        variables[`n${index}`] = entry.parts.name;
        variables[`a${index}`] = entry.after;
        selections.push(`
          r${index}: repository(owner: $o${index}, name: $n${index}) {
            nameWithOwner
            url
            sshUrl
            viewerPermission
            issues(first: $first, after: $a${index}, states: ${statesEnum}, orderBy: { field: ${orderField}, direction: ${orderDir} }${filterArg}) {
              pageInfo { hasNextPage endCursor }
              nodes { ${ISSUE_LIST_NODE_FIELDS} }
            }
          }
        `);
      });

      const query = `query(${declarations.join(", ")}) { ${selections.join("\n")} }`;
      const data = yield* graphql({
        operation: "listIssues.repositories",
        cwd: input.cwd,
        host: input.host,
        ...(input.account ? { account: input.account } : {}),
        query,
        variables,
        allowPartialErrors: true,
      });

      const results = new Map<
        string,
        { readonly items: ReadonlyArray<ProviderIssueItem>; readonly nextCursor: string | null }
      >();
      valid.forEach((entry, index) => {
        const repoData = data[`r${index}`] as
          | {
              readonly nameWithOwner?: string | null;
              readonly url?: string | null;
              readonly sshUrl?: string | null;
              readonly viewerPermission?: string | null;
              readonly issues?: {
                readonly pageInfo?: {
                  readonly hasNextPage?: boolean;
                  readonly endCursor?: string | null;
                };
                readonly nodes?: ReadonlyArray<RawGitHubIssueNode | null>;
              };
            }
          | null
          | undefined;
        const primaryRepo = entry.container.repositories[0];
        const fallbackRepo = {
          nameWithOwner: repoData?.nameWithOwner?.trim() || entry.container.container,
          url: repoData?.url?.trim() || primaryRepo?.httpsUrl || null,
          sshUrl: repoData?.sshUrl?.trim() || primaryRepo?.sshUrl || null,
          viewerWriteAccess: repoData?.viewerPermission
            ? normalizePermission(repoData.viewerPermission)
            : entry.container.viewerWriteAccess,
        };
        const items = (repoData?.issues?.nodes ?? [])
          .map((node) =>
            node
              ? normalizeIssueNode({
                  node,
                  host: input.host,
                  ...(input.account ? { account: input.account } : {}),
                  viewerLogin: input.account ?? null,
                  fallbackRepo,
                })
              : null,
          )
          .filter((item): item is ProviderIssueItem => item !== null);
        const pageInfo = repoData?.issues?.pageInfo;
        results.set(entry.container.container.toLowerCase(), {
          items,
          nextCursor: pageInfo?.hasNextPage && pageInfo.endCursor ? pageInfo.endCursor : null,
        });
      });

      return results;
    });

  const listIssues: IssueProviderApi["listIssues"] = (input: ProviderIssueListInput) =>
    Effect.gen(function* () {
      const host = resolveHost(input.host);
      const parsedCursor = parseCursorState(input.cursor);

      // Authored & Assigned always run via account-wide Search (with 1,000-result window continuation).
      if (input.scope === "authored" || input.scope === "assigned") {
        const page = yield* runSearchPage({
          cwd: input.cwd,
          host,
          ...(input.account ? { account: input.account } : {}),
          scope: input.scope,
          state: input.state,
          sort: input.sort,
          ...(input.container ? { repositories: [input.container] } : {}),
          ...(input.query ? { query: input.query } : {}),
          ...(input.labels ? { labels: input.labels } : {}),
          ...(input.assignee ? { assignee: input.assignee } : {}),
          ...(input.author ? { author: input.author } : {}),
          limit: input.limit,
          stateCursor: parsedCursor?.mode === "search" ? parsedCursor : null,
        });
        return {
          items: page.items,
          nextCursor: page.next ? JSON.stringify(page.next) : null,
        } satisfies ProviderIssuePage;
      }

      // Scope === "maintained"
      const allMaintained = input.maintainedContainers ?? [];
      const alwaysInclude = new Set(
        (input.alwaysIncludeContainers ?? []).map((name) => name.trim().toLowerCase()),
      );
      const targetContainers = input.container
        ? allMaintained.filter(
            (candidate) =>
              candidate.container.toLowerCase() === input.container!.trim().toLowerCase(),
          )
        : input.state === "open"
          ? allMaintained.filter(
              (candidate) =>
                candidate.openIssueCount !== 0 ||
                alwaysInclude.has(candidate.container.toLowerCase()),
            )
          : allMaintained;

      if (targetContainers.length === 0) {
        return { items: [], nextCursor: null } satisfies ProviderIssuePage;
      }

      const trimmedQuery = input.query?.trim() ?? "";

      // When a free-text search query is present, use sharded GraphQL Search under 256 chars.
      if (trimmedQuery.length > 0) {
        const baseQuery = buildGitHubIssueSearchQuery({
          scope: "maintained",
          state: input.state,
          sort: input.sort,
          query: trimmedQuery,
          ...(input.labels ? { labels: input.labels } : {}),
          ...(input.assignee ? { assignee: input.assignee } : {}),
          ...(input.author ? { author: input.author } : {}),
        });
        const shards = shardGitHubSearchRepositories({
          repositories: targetContainers.map((container) => container.container),
          baseQueryLength: baseQuery.length,
        });
        const shardMap = new Map(shards.map((repos, idx) => [`shard:${idx}`, repos]));
        const initialSources: ReadonlyArray<MergeStreamSourceState<ProviderIssueItem>> =
          parsedCursor?.mode === "multi"
            ? parsedCursor.sources
            : shards.map((_, idx) => ({
                id: `shard:${idx}`,
                cursor: null,
                exhausted: false,
                buffer: [],
              }));
        const step = yield* advanceMergedIssueStreams({
          sources: initialSources,
          seenKeys: new Set(parsedCursor?.mode === "multi" ? parsedCursor.seenKeys : []),
          sort: input.sort,
          limit: input.limit,
          concurrency: REPO_BATCH_CONCURRENCY,
          fetchNext: (sourceId, rawCursor) => {
            const repos = shardMap.get(sourceId) ?? [];
            const searchCursor = rawCursor ? (JSON.parse(rawCursor) as SearchCursorState) : null;
            return runSearchPage({
              cwd: input.cwd,
              host,
              ...(input.account ? { account: input.account } : {}),
              scope: "maintained",
              state: input.state,
              sort: input.sort,
              repositories: repos,
              query: trimmedQuery,
              ...(input.labels ? { labels: input.labels } : {}),
              ...(input.assignee ? { assignee: input.assignee } : {}),
              ...(input.author ? { author: input.author } : {}),
              limit: input.limit,
              stateCursor: searchCursor,
            }).pipe(
              Effect.map((page) => ({
                items: page.items,
                nextCursor: page.next ? JSON.stringify(page.next) : null,
              })),
            );
          },
        });
        const pageErrors = step.errors.map(({ error }) => ({
          container: input.container ?? null,
          reason: error.reason,
          detail: error.detail,
        }));
        return {
          items: step.items,
          nextCursor: step.hasMore
            ? JSON.stringify({
                mode: "multi",
                sources: step.sources,
                seenKeys: [...step.seenKeys],
              } satisfies MultiStreamCursorState)
            : null,
          ...(pageErrors.length > 0 ? { errors: pageErrors } : {}),
        } satisfies ProviderIssuePage;
      }

      // No free-text query: use batched GraphQL repository { issues(...) } connections
      // with lossless per-repository buffering across pages.
      const containerByKey = new Map(
        targetContainers.map((container) => [container.container.toLowerCase(), container]),
      );
      const initialSources: ReadonlyArray<MergeStreamSourceState<ProviderIssueItem>> =
        parsedCursor?.mode === "multi"
          ? parsedCursor.sources
          : targetContainers.map((container) => ({
              id: container.container.toLowerCase(),
              cursor: null,
              exhausted: false,
              buffer: [],
            }));

      // Prefetch all currently empty non-exhausted repos in batched GraphQL calls (12 repos/call).
      const states = initialSources.map((source) => ({
        id: source.id,
        cursor: source.cursor,
        exhausted: source.exhausted,
        buffer: [...source.buffer],
      }));
      const emptyToPrefetch = states.filter(
        (source) => !source.exhausted && source.buffer.length === 0,
      );
      const perRepoLimit =
        targetContainers.length === 1
          ? Math.min(input.limit, 100)
          : Math.min(Math.max(20, Math.ceil(input.limit / 2)), 50);

      if (emptyToPrefetch.length > 0) {
        const batches: Array<typeof emptyToPrefetch> = [];
        for (let i = 0; i < emptyToPrefetch.length; i += REPO_BATCH_SIZE) {
          batches.push(emptyToPrefetch.slice(i, i + REPO_BATCH_SIZE));
        }
        const batchResults = yield* Effect.forEach(
          batches,
          (batch) =>
            fetchRepositoryIssuesBatch({
              cwd: input.cwd,
              host,
              ...(input.account ? { account: input.account } : {}),
              repos: batch.flatMap((source) => {
                const container = containerByKey.get(source.id);
                return container ? [{ container, after: source.cursor }] : [];
              }),
              state: input.state,
              sort: input.sort,
              ...(input.labels ? { labels: input.labels } : {}),
              ...(input.assignee ? { assignee: input.assignee } : {}),
              ...(input.author ? { author: input.author } : {}),
              perRepoLimit,
            }),
          { concurrency: REPO_BATCH_CONCURRENCY },
        );
        const mergedPrefetch = new Map<
          string,
          { readonly items: ReadonlyArray<ProviderIssueItem>; readonly nextCursor: string | null }
        >();
        for (const map of batchResults) {
          for (const [key, value] of map) {
            mergedPrefetch.set(key, value);
          }
        }
        for (const source of emptyToPrefetch) {
          const fetched = mergedPrefetch.get(source.id);
          if (!fetched) {
            source.exhausted = true;
            source.cursor = null;
          } else {
            source.buffer = [...fetched.items].toSorted((a, b) => compareIssues(a, b, input.sort));
            source.cursor = fetched.nextCursor;
            if (fetched.nextCursor === null) {
              source.exhausted = true;
            }
          }
        }
      }

      const step = yield* advanceMergedIssueStreams({
        sources: states,
        seenKeys: new Set(parsedCursor?.mode === "multi" ? parsedCursor.seenKeys : []),
        sort: input.sort,
        limit: input.limit,
        concurrency: REPO_BATCH_CONCURRENCY,
        fetchNext: (sourceId, after) => {
          const container = containerByKey.get(sourceId);
          if (!container) {
            return Effect.succeed({ items: [], nextCursor: null });
          }
          return fetchRepositoryIssuesBatch({
            cwd: input.cwd,
            host,
            ...(input.account ? { account: input.account } : {}),
            repos: [{ container, after }],
            state: input.state,
            sort: input.sort,
            ...(input.labels ? { labels: input.labels } : {}),
            ...(input.assignee ? { assignee: input.assignee } : {}),
            ...(input.author ? { author: input.author } : {}),
            perRepoLimit,
          }).pipe(Effect.map((map) => map.get(sourceId) ?? { items: [], nextCursor: null }));
        },
      });

      const pageErrors = step.errors.map(({ sourceId, error }) => ({
        container: sourceId,
        reason: error.reason,
        detail: error.detail,
      }));

      return {
        items: step.items,
        nextCursor: step.hasMore
          ? JSON.stringify({
              mode: "multi",
              sources: step.sources,
              seenKeys: [...step.seenKeys],
            } satisfies MultiStreamCursorState)
          : null,
        ...(pageErrors.length > 0 ? { errors: pageErrors } : {}),
      } satisfies ProviderIssuePage;
    });

  const getIssue: IssueProviderApi["getIssue"] = (input) =>
    Effect.gen(function* () {
      const host = resolveHost(input.host);
      const parts = splitRepository(input.container);
      if (!parts) {
        return yield* new IssueProviderError({
          provider: PROVIDER_KIND,
          operation: "getIssue",
          reason: "failed",
          detail: `Invalid GitHub repository "${input.container}". Expected owner/name.`,
        });
      }
      const data = yield* graphql({
        operation: "getIssue",
        cwd: input.cwd,
        host,
        ...(input.account ? { account: input.account } : {}),
        query: ISSUE_DETAIL_QUERY,
        variables: { owner: parts.owner, name: parts.name, number: input.number },
      });
      const viewerLogin =
        (data.viewer as { readonly login?: string | null } | undefined)?.login?.trim() ||
        input.account ||
        null;
      const repo = data.repository as
        | {
            readonly nameWithOwner?: string | null;
            readonly url?: string | null;
            readonly sshUrl?: string | null;
            readonly viewerPermission?: string | null;
            readonly issue?: RawGitHubIssueNode | null;
          }
        | null
        | undefined;
      const rawIssue = repo?.issue;
      if (!repo || !rawIssue) {
        return yield* new IssueProviderError({
          provider: PROVIDER_KIND,
          operation: "getIssue",
          reason: "not-found",
          detail: `Issue #${input.number} was not found in ${input.container}.`,
        });
      }
      const writeAccess = normalizePermission(repo.viewerPermission);
      const base = normalizeIssueNode({
        node: rawIssue,
        host,
        ...(viewerLogin
          ? { account: viewerLogin }
          : input.account
            ? { account: input.account }
            : {}),
        viewerLogin,
        fallbackRepo: {
          nameWithOwner: repo.nameWithOwner?.trim() || input.container,
          url: repo.url?.trim() || null,
          sshUrl: repo.sshUrl?.trim() || null,
          viewerWriteAccess: writeAccess,
        },
      });
      if (!base) {
        return yield* new IssueProviderError({
          provider: PROVIDER_KIND,
          operation: "getIssue",
          reason: "failed",
          detail: "GitHub returned an incomplete issue payload.",
        });
      }
      const comments = (rawIssue.comments?.nodes ?? [])
        .map((node) => normalizeCommentNode(node))
        .filter((comment): comment is IssueComment => comment !== null);
      const commentsPageInfo = rawIssue.comments?.pageInfo;

      return {
        ...base,
        body: rawIssue.body ?? "",
        bodyFormat: "markdown",
        canWrite: writeAccess === "allowed",
        canManage:
          rawIssue.viewerCanUpdate === true || writeAccess === "allowed" || base.viewerIsAuthor,
        canComment: viewerLogin !== null,
        linkedPullRequests: normalizeLinkedPullRequests(rawIssue.timelineItems?.nodes, host),
        reactions: normalizeReactions(rawIssue.reactionGroups),
        comments,
        commentsHasMore:
          commentsPageInfo?.hasNextPage === true && Boolean(commentsPageInfo?.endCursor),
        commentsNextCursor: commentsPageInfo?.hasNextPage
          ? (commentsPageInfo.endCursor ?? null)
          : null,
      } satisfies ProviderIssueDetail;
    });

  const listComments: IssueProviderApi["listComments"] = (input) =>
    Effect.gen(function* () {
      const host = resolveHost(input.host);
      const parts = splitRepository(input.container);
      if (!parts) {
        return yield* new IssueProviderError({
          provider: PROVIDER_KIND,
          operation: "listComments",
          reason: "failed",
          detail: `Invalid GitHub repository "${input.container}".`,
        });
      }
      const data = yield* graphql({
        operation: "listComments",
        cwd: input.cwd,
        host,
        ...(input.account ? { account: input.account } : {}),
        query: ISSUE_COMMENTS_PAGE_QUERY,
        variables: {
          owner: parts.owner,
          name: parts.name,
          number: input.number,
          first: Math.min(input.limit, 100),
          after: input.cursor ?? null,
        },
      });
      const repo = data.repository as
        | { readonly issue?: { readonly comments?: RawGitHubIssueNode["comments"] } | null }
        | null
        | undefined;
      const conn = repo?.issue?.comments;
      const comments = (conn?.nodes ?? [])
        .map((node) => normalizeCommentNode(node))
        .filter((comment): comment is IssueComment => comment !== null);
      return {
        comments,
        hasMore: conn?.pageInfo?.hasNextPage === true && Boolean(conn?.pageInfo?.endCursor),
        nextCursor: conn?.pageInfo?.hasNextPage ? (conn.pageInfo.endCursor ?? null) : null,
      } satisfies IssueCommentsPage;
    });

  const listCandidates: IssueProviderApi["listCandidates"] = (input) =>
    Effect.gen(function* () {
      const host = resolveHost(input.host);
      const parts = splitRepository(input.container);
      if (!parts) {
        return { labels: [], assignees: [] } satisfies IssueCandidates;
      }
      const data = yield* graphql({
        operation: "listCandidates",
        cwd: input.cwd,
        host,
        ...(input.account ? { account: input.account } : {}),
        query: ISSUE_CANDIDATES_QUERY,
        variables: {
          owner: parts.owner,
          name: parts.name,
          query: input.query?.trim() || null,
        },
      });
      const repo = data.repository as
        | {
            readonly labels?: {
              readonly nodes?: ReadonlyArray<{
                readonly name?: string | null;
                readonly color?: string | null;
              } | null>;
            };
            readonly assignableUsers?: { readonly nodes?: ReadonlyArray<RawActor | null> };
          }
        | null
        | undefined;
      return {
        labels: normalizeLabels(
          (repo?.labels?.nodes ?? []).filter(
            (item): item is { readonly name?: string | null; readonly color?: string | null } =>
              item !== null,
          ),
        ),
        assignees: (repo?.assignableUsers?.nodes ?? [])
          .map((node) => normalizeActor(node))
          .filter((actor): actor is IssueActor => actor !== null),
      } satisfies IssueCandidates;
    });

  const createIssue: IssueProviderApi["createIssue"] = (input) =>
    Effect.gen(function* () {
      const host = resolveHost(input.host);
      const parts = splitRepository(input.container);
      if (!parts) {
        return yield* new IssueProviderError({
          provider: PROVIDER_KIND,
          operation: "createIssue",
          reason: "failed",
          detail: `Invalid GitHub repository "${input.container}".`,
        });
      }
      const raw = yield* rest({
        operation: "createIssue",
        cwd: input.cwd,
        host,
        ...(input.account ? { account: input.account } : {}),
        method: "POST",
        path: `repos/${encodeURIComponent(parts.owner)}/${encodeURIComponent(parts.name)}/issues`,
        body: {
          title: input.title,
          ...(input.body !== undefined ? { body: input.body } : {}),
          ...(input.labels && input.labels.length > 0 ? { labels: input.labels } : {}),
          ...(input.assignees && input.assignees.length > 0 ? { assignees: input.assignees } : {}),
        },
      });
      const decoded = decodeUnknownJson(raw);
      if (
        !Result.isSuccess(decoded) ||
        typeof decoded.success !== "object" ||
        decoded.success === null
      ) {
        return yield* new IssueProviderError({
          provider: PROVIDER_KIND,
          operation: "createIssue",
          reason: "failed",
          detail: "GitHub returned invalid JSON when creating the issue.",
        });
      }
      const created = decoded.success as {
        readonly number?: number;
        readonly title?: string;
        readonly html_url?: string;
        readonly state?: string;
      };
      if (typeof created.number !== "number" || !created.html_url) {
        return yield* new IssueProviderError({
          provider: PROVIDER_KIND,
          operation: "createIssue",
          reason: "failed",
          detail: "GitHub did not return the created issue number.",
        });
      }
      return {
        provider: PROVIDER_KIND,
        host,
        container: input.container,
        ...(input.account ? { account: input.account } : {}),
        number: created.number,
        title: created.title?.trim() || input.title,
        url: created.html_url,
        state: created.state === "closed" ? "closed" : "open",
      } satisfies IssueCreateResult;
    });

  const comment: IssueProviderApi["comment"] = (input) =>
    Effect.gen(function* () {
      const host = resolveHost(input.host);
      const parts = splitRepository(input.container);
      if (!parts) {
        return yield* new IssueProviderError({
          provider: PROVIDER_KIND,
          operation: "comment",
          reason: "failed",
          detail: `Invalid GitHub repository "${input.container}".`,
        });
      }
      const raw = yield* rest({
        operation: "comment",
        cwd: input.cwd,
        host,
        ...(input.account ? { account: input.account } : {}),
        method: "POST",
        path: `repos/${encodeURIComponent(parts.owner)}/${encodeURIComponent(parts.name)}/issues/${input.number}/comments`,
        body: { body: input.body },
      });
      const decoded = decodeUnknownJson(raw);
      const parsed =
        Result.isSuccess(decoded) && typeof decoded.success === "object" && decoded.success !== null
          ? (decoded.success as { readonly node_id?: string; readonly html_url?: string })
          : null;
      return {
        id: parsed?.node_id?.trim() || null,
        url: parsed?.html_url?.trim() || null,
      } satisfies IssueCommentResult;
    });

  const updateIssue: IssueProviderApi["updateIssue"] = (input) =>
    Effect.gen(function* () {
      const host = resolveHost(input.host);
      const parts = splitRepository(input.container);
      if (!parts) {
        return yield* new IssueProviderError({
          provider: PROVIDER_KIND,
          operation: "updateIssue",
          reason: "failed",
          detail: `Invalid GitHub repository "${input.container}".`,
        });
      }
      const payload: Record<string, unknown> = {};
      if (input.title !== undefined) payload.title = input.title;
      if (input.body !== undefined) payload.body = input.body;
      if (input.labels !== undefined) payload.labels = [...input.labels];
      if (input.assignees !== undefined) payload.assignees = [...input.assignees];
      yield* rest({
        operation: "updateIssue",
        cwd: input.cwd,
        host,
        ...(input.account ? { account: input.account } : {}),
        method: "PATCH",
        path: `repos/${encodeURIComponent(parts.owner)}/${encodeURIComponent(parts.name)}/issues/${input.number}`,
        body: payload,
      });
    });

  const updateComment: IssueProviderApi["updateComment"] = (input) =>
    graphql({
      operation: "updateComment",
      cwd: input.cwd,
      host: resolveHost(input.host),
      ...(input.account ? { account: input.account } : {}),
      query: UPDATE_ISSUE_COMMENT_GRAPHQL_MUTATION,
      variables: { commentId: input.commentId, body: input.body },
    }).pipe(Effect.asVoid);

  const setState: IssueProviderApi["setState"] = (input) =>
    Effect.gen(function* () {
      const host = resolveHost(input.host);
      const parts = splitRepository(input.container);
      if (!parts) {
        return yield* new IssueProviderError({
          provider: PROVIDER_KIND,
          operation: "setState",
          reason: "failed",
          detail: `Invalid GitHub repository "${input.container}".`,
        });
      }
      const idData = yield* graphql({
        operation: "setState.resolve",
        cwd: input.cwd,
        host,
        ...(input.account ? { account: input.account } : {}),
        query: ISSUE_NODE_IDS_QUERY,
        variables: { owner: parts.owner, name: parts.name, number: input.number },
      });
      const issueId = (
        idData.repository as { readonly issue?: { readonly id?: string } | null } | null | undefined
      )?.issue?.id;
      if (!issueId) {
        return yield* new IssueProviderError({
          provider: PROVIDER_KIND,
          operation: "setState",
          reason: "not-found",
          detail: `Issue #${input.number} was not found in ${input.container}.`,
        });
      }

      if (input.state === "closed") {
        const reasonEnum = input.stateReason === "not-planned" ? "NOT_PLANNED" : "COMPLETED";
        const data = yield* graphql({
          operation: "setState.close",
          cwd: input.cwd,
          host,
          ...(input.account ? { account: input.account } : {}),
          query: CLOSE_ISSUE_MUTATION,
          variables: { issueId, stateReason: reasonEnum },
        });
        const closed = (
          data.closeIssue as
            | { readonly issue?: { readonly stateReason?: string | null } }
            | undefined
        )?.issue;
        return {
          state: "closed",
          stateReason:
            normalizeStateReason(closed?.stateReason) ??
            (input.stateReason === "not-planned" ? "not-planned" : "completed"),
        } satisfies IssueSetStateResult;
      }

      const data = yield* graphql({
        operation: "setState.reopen",
        cwd: input.cwd,
        host,
        ...(input.account ? { account: input.account } : {}),
        query: REOPEN_ISSUE_MUTATION,
        variables: { issueId },
      });
      const reopened = (
        data.reopenIssue as
          | { readonly issue?: { readonly stateReason?: string | null } }
          | undefined
      )?.issue;
      return {
        state: "open",
        stateReason: normalizeStateReason(reopened?.stateReason) ?? "reopened",
      } satisfies IssueSetStateResult;
    });

  const setReaction: IssueProviderApi["setReaction"] = (input) =>
    Effect.gen(function* () {
      const host = resolveHost(input.host);
      const parts = splitRepository(input.container);
      if (!parts) {
        return yield* new IssueProviderError({
          provider: PROVIDER_KIND,
          operation: "setReaction",
          reason: "failed",
          detail: `Invalid GitHub repository "${input.container}".`,
        });
      }
      let subjectId = input.subjectId?.trim();
      if (!subjectId) {
        const idData = yield* graphql({
          operation: "setReaction.resolve",
          cwd: input.cwd,
          host,
          ...(input.account ? { account: input.account } : {}),
          query: ISSUE_NODE_IDS_QUERY,
          variables: { owner: parts.owner, name: parts.name, number: input.number },
        });
        subjectId = (
          idData.repository as
            | { readonly issue?: { readonly id?: string } | null }
            | null
            | undefined
        )?.issue?.id;
      } else {
        // Confirm the caller-provided node belongs to this exact repository and issue.
        const scopeData = yield* graphql({
          operation: "setReaction.verify",
          cwd: input.cwd,
          host,
          ...(input.account ? { account: input.account } : {}),
          query: `query($id: ID!) {
            node(id: $id) {
              __typename
              ... on Issue { number repository { nameWithOwner } }
              ... on IssueComment { issue { number repository { nameWithOwner } } }
            }
          }`,
          variables: { id: subjectId },
        });
        const node = scopeData.node as
          | {
              readonly __typename?: string;
              readonly number?: number;
              readonly repository?: { readonly nameWithOwner?: string | null } | null;
              readonly issue?: {
                readonly number?: number;
                readonly repository?: { readonly nameWithOwner?: string | null } | null;
              } | null;
            }
          | null
          | undefined;
        const ownerRepo =
          node?.__typename === "Issue"
            ? node.repository?.nameWithOwner
            : node?.__typename === "IssueComment"
              ? node.issue?.repository?.nameWithOwner
              : null;
        const ownerNumber =
          node?.__typename === "Issue"
            ? node.number
            : node?.__typename === "IssueComment"
              ? node.issue?.number
              : null;
        if (
          !ownerRepo ||
          ownerRepo.toLowerCase() !== input.container.trim().toLowerCase() ||
          ownerNumber !== input.number
        ) {
          return yield* new IssueProviderError({
            provider: PROVIDER_KIND,
            operation: "setReaction",
            reason: "failed",
            detail: "Reaction target does not belong to this issue.",
          });
        }
      }
      if (!subjectId) {
        return yield* new IssueProviderError({
          provider: PROVIDER_KIND,
          operation: "setReaction",
          reason: "not-found",
          detail: `Issue #${input.number} was not found in ${input.container}.`,
        });
      }
      yield* graphql({
        operation: "setReaction",
        cwd: input.cwd,
        host,
        ...(input.account ? { account: input.account } : {}),
        query: input.reacted ? ADD_REACTION_GRAPHQL_MUTATION : REMOVE_REACTION_GRAPHQL_MUTATION,
        variables: {
          subjectId,
          content: gitHubReactionContent(input.content),
        },
      });
    });

  return {
    kind: PROVIDER_KIND,
    capabilities: GITHUB_ISSUE_CAPABILITIES,
    discoverAccounts,
    discoverMaintainedContainers,
    listIssues,
    getIssue,
    listComments,
    listCandidates,
    createIssue,
    comment,
    updateIssue,
    updateComment,
    setState,
    setReaction,
    invalidateAuthCaches,
  } satisfies IssueProviderApi;
});
