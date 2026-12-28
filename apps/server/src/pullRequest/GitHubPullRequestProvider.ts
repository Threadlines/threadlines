import type * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import type * as Schema from "effect/Schema";

import { pullRequestChecksInMotion } from "@threadlines/shared/pullRequestPolling";
import { isGraphQlListSchemaFallbackDetail } from "../sourceControl/gitHubPullRequests.ts";
import { withGitHubMergeQueue } from "../sourceControl/gitHubMergeQueue.ts";
import type {
  PullRequestAction,
  PullRequestActivity,
  PullRequestActor,
  PullRequestBaseComparison,
  PullRequestCapabilities,
  PullRequestComment,
  PullRequestFileViewedState,
  PullRequestListState,
  PullRequestMergeMethod,
  PullRequestMergeQueueStatus,
  PullRequestReviewer,
  PullRequestReviewerCandidate,
  PullRequestReviewThread,
  PullRequestUpdateMethod,
} from "@threadlines/contracts";
import { formatSchemaError } from "@threadlines/shared/schemaJson";
import { canonicalSourceControlHost } from "@threadlines/shared/sourceControl";

import * as GitHubCli from "../sourceControl/GitHubCli.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import {
  findAuthenticatedGitHubAccount,
  parseGitHubAuthStatus,
} from "../sourceControl/gitHubAuthStatus.ts";
import {
  AVATAR_NODES_GRAPHQL_QUERY,
  decodeGitHubAvatarNodesJson,
  derivedGitHubAvatarUrl,
  gitHubHostFromUrl,
} from "./gitHubAvatar.ts";
import {
  applyRequiredStatusChecks,
  decodeGitHubPullRequestActivityJson,
  decodeGitHubPullRequestDetailJson,
  decodeGitHubRepositoryJson,
  GITHUB_PULL_REQUEST_ACTIVITY_FIELDS,
  GITHUB_PULL_REQUEST_DETAIL_FIELDS,
  type GitHubPullRequestDetailRow,
} from "./gitHubPullRequestDetail.ts";
import {
  ADD_REACTION_GRAPHQL_MUTATION,
  buildGitHubAuthoredPullRequestsQuery,
  AUTHORED_QUEUE_CHECKS_QUERY,
  decodeAuthoredQueueChecks,
  AUTO_MERGE_READINESS_GRAPHQL_QUERY,
  branchRulesRequest,
  buildCleanedGitHubMergeMessage,
  buildGitHubListBehindCheckRequest,
  buildGitHubRepositoryPullRequestsListQuery,
  buildGitHubReviewerRequestJson,
  buildGitHubReviewSubmissionJson,
  decodeGitHubAuthoredPullRequestsJson,
  decodeGitHubBranchRulesJson,
  decodeGitHubDetailBaseStateJson,
  decodeGitHubFailedWorkflowRunsPageJson,
  decodeGitHubImmediatelyMergeableJson,
  decodeGitHubListBehindCheckJson,
  decodeGitHubMergeCreditsPageJson,
  decodeGitHubMergeQueueStandingJson,
  decodeGitHubOrgTeamsJson,
  decodeGitHubPullRequestConversationJson,
  decodeGitHubPullRequestLookupJson,
  decodeGitHubPullRequestNodeIdJson,
  decodeGitHubPullRequestReviewThreadsPageJson,
  decodeGitHubPullRequestViewedFilesPageJson,
  decodeGitHubRepositoryPullRequestsListJson,
  decodeGitHubReviewThreadResolutionPageJson,
  type GitHubBranchRules,
  type GitHubFailedWorkflowRunsPage,
  type GitHubMergeCommitEntry,
  type GitHubPullRequestViewedFilesPage,
  type GitHubReviewThreadResolutionPage,
  type GitHubWorkflowCheckRunEntry,
  decodeGitHubReviewerCandidatesJson,
  decodeGitHubSubjectScopeJson,
  DEQUEUE_PULL_REQUEST_GRAPHQL_MUTATION,
  DETAIL_BASE_STATE_GRAPHQL_QUERY,
  DETAIL_BASE_STATE_WITHOUT_COMPARE_GRAPHQL_QUERY,
  encodeGraphQlRequestJson,
  FAILED_WORKFLOW_RUNS_GRAPHQL_QUERY,
  gitHubAuthoredSearchQuery,
  MARK_FILE_AS_VIEWED_GRAPHQL_MUTATION,
  ORG_TEAMS_GRAPHQL_QUERY,
  PULL_REQUEST_FILES_VIEWED_GRAPHQL_QUERY,
  PULL_REQUEST_MERGE_CREDITS_GRAPHQL_QUERY,
  PULL_REQUEST_REVIEW_THREADS_PAGE_GRAPHQL_QUERY,
  resolveFailedGitHubWorkflowRunIds,
  REVIEW_THREAD_RESOLUTION_PAGE_GRAPHQL_QUERY,
  UNMARK_FILE_AS_VIEWED_GRAPHQL_MUTATION,
  gitHubPullRequestLookupRequest,
  gitHubReactionContent,
  type GitHubDetailBaseState,
  type GitHubGraphQlVariable,
  MERGE_QUEUE_STANDING_GRAPHQL_QUERY,
  PULL_REQUEST_CONVERSATION_GRAPHQL_QUERY,
  PULL_REQUEST_NODE_ID_GRAPHQL_QUERY,
  REACTION_SUBJECT_SCOPE_GRAPHQL_QUERY,
  REMOVE_REACTION_GRAPHQL_MUTATION,
  RESOLVE_REVIEW_THREAD_GRAPHQL_MUTATION,
  REVIEW_THREAD_REPLY_GRAPHQL_MUTATION,
  REVIEWER_CANDIDATES_GRAPHQL_QUERY,
  UNRESOLVE_REVIEW_THREAD_GRAPHQL_MUTATION,
  UPDATE_ISSUE_COMMENT_GRAPHQL_MUTATION,
  UPDATE_REVIEW_COMMENT_GRAPHQL_MUTATION,
} from "./gitHubPullRequestGraphql.ts";
import {
  type GitHubPullRequestListRow,
  decodeGitHubPullRequestListJson,
  decodeGitHubPullRequestPageJson,
  GITHUB_PULL_REQUEST_LIST_CHECKS_FIELD,
  GITHUB_PULL_REQUEST_LIST_FIELDS,
  GITHUB_PULL_REQUEST_LIST_MERGE_COMMIT_FIELD,
} from "./gitHubPullRequestList.ts";
import { capPullRequestDiff, PULL_REQUEST_DIFF_MAX_BYTES } from "./pullRequestDiff.ts";
import {
  PullRequestProviderError,
  type PullRequestProviderApi,
  type ProviderChangeRequest,
  type ProviderChangeRequestLookup,
  type ProviderRepositoryRef,
} from "./PullRequestProvider.ts";

const PROVIDER_KIND = "github" as const;
const DIFF_TIMEOUT_MS = 60_000;
/** A merge waits on the host settling its checks and its queue. */
const MERGE_TIMEOUT_MS = 60_000;
/** How long a detail read reuses the comparison with the base; see `readBaseState`. */
const BASE_STATE_HOLD_MS = 120_000;
const HELD_BASE_STATES_MAX = 200;
/** How long branch protection rules are cached per `(host, repository, baseBranch)`. */
const BRANCH_RULES_HOLD_MS = 600_000;
const HELD_BRANCH_RULES_MAX = 128;
/** Maximum GraphQL pages read for review threads or head check runs. */
const MAX_GRAPHQL_PAGES = 5;

const EMPTY_BRANCH_RULES: GitHubBranchRules = { requiredStatusChecks: [] };

/** Everything GitHub lets a reader do here. The repository narrows `mergeMethods`. */
export const GITHUB_PULL_REQUEST_CAPABILITIES: PullRequestCapabilities = {
  diff: true,
  comment: true,
  actions: [
    "merge",
    "close",
    "reopen",
    "ready",
    "draft",
    "update-branch",
    "enable-auto-merge",
    "disable-auto-merge",
    "rerun-failed-checks",
  ],
  mergeMethods: ["merge", "squash", "rebase"],
  updateMethods: ["merge", "rebase"],
  reactions: true,
  review: {
    inlineComment: true,
    reply: true,
    resolve: true,
    verdicts: ["comment", "approve", "request-changes"],
  },
  reviewers: { request: true, listCandidates: true },
  edit: { pullRequest: true, comment: true },
};

/** Turns a `gh` failure into the reason the page renders an action for. */
export function classifyGitHubFailure(detail: string): PullRequestProviderError["reason"] {
  const lower = detail.toLowerCase();
  if (
    lower.includes("not available on path") ||
    lower.includes("command not found") ||
    lower.includes("enoent")
  ) {
    return "missing-tool";
  }
  if (
    lower.includes("not logged in") ||
    lower.includes("not authenticated") ||
    lower.includes("authentication") ||
    lower.includes("auth login")
  ) {
    return "unauthenticated";
  }
  if (lower.includes("rate limit")) {
    return "rate-limited";
  }
  return "failed";
}

/**
 * The line of a `gh` failure worth showing. The CLI stacks its own wrapper
 * around the host's complaint, and only the last line of that stack is the host
 * talking; a single-line failure is already that line.
 */
function lastFailureLine(detail: string): string {
  const lines = detail
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  return lines.length > 1 ? (lines[lines.length - 1] ?? detail.trim()) : detail.trim();
}

function toProviderError(operation: string, error: GitHubCli.GitHubCliError) {
  return new PullRequestProviderError({
    provider: PROVIDER_KIND,
    operation,
    reason: classifyGitHubFailure(error.detail),
    detail: lastFailureLine(error.detail),
  });
}

function decodeError(operation: string, subject: string, failure: Cause.Cause<Schema.SchemaError>) {
  return new PullRequestProviderError({
    provider: PROVIDER_KIND,
    operation,
    reason: "failed",
    detail: `GitHub CLI returned invalid ${subject} JSON: ${formatSchemaError(failure)}`,
  });
}

/** `gh pr comment` and `gh pr review` print the new URL; nothing else is on stdout. */
function parseResultUrl(stdout: string): string | null {
  const match = stdout.match(/https?:\/\/\S+/);
  return match === null ? null : match[0];
}

const GITHUB_REPOSITORY_PATTERN = /^[^/\s-][^/\s]*\/[^/\s]+$/u;

function resolveHost(host: string | undefined): string {
  return canonicalSourceControlHost(host) ?? "github.com";
}

function apiHostArgs(host: string | undefined): ReadonlyArray<string> {
  const resolved = resolveHost(host);
  return resolved === "github.com" ? [] : ["--hostname", resolved];
}

function requireGitHubRepository(
  operation: string,
  repository: string,
): Effect.Effect<string, PullRequestProviderError> {
  const trimmed = repository.trim();
  return GITHUB_REPOSITORY_PATTERN.test(trimmed)
    ? Effect.succeed(trimmed)
    : Effect.fail(
        new PullRequestProviderError({
          provider: PROVIDER_KIND,
          operation,
          reason: "failed",
          detail: `Invalid GitHub repository "${repository}". Expected owner/name.`,
        }),
      );
}

/** `owner/name` split for the endpoints and GraphQL variables that need the halves. */
function repositoryParts(repository: string): { readonly owner: string; readonly name: string } {
  const [owner = "", name = ""] = repository.trim().split("/");
  return { owner, name };
}

/** A merged row says nothing about merging, and asking GitHub to work it out is slow. */
const MERGED_LIST_FIELDS = [
  ...GITHUB_PULL_REQUEST_LIST_FIELDS.filter(
    (field) => field !== "mergeable" && field !== "mergeStateStatus",
  ),
  GITHUB_PULL_REQUEST_LIST_MERGE_COMMIT_FIELD,
].join(",");
/** Several pages of search results, one after another. */
const MERGED_LIST_TIMEOUT_MS = 90_000;

function listFieldsFor(state: PullRequestListState): string {
  if (state === "open") {
    return [...GITHUB_PULL_REQUEST_LIST_FIELDS, GITHUB_PULL_REQUEST_LIST_CHECKS_FIELD].join(",");
  }
  if (state === "merged") {
    return [...GITHUB_PULL_REQUEST_LIST_FIELDS, GITHUB_PULL_REQUEST_LIST_MERGE_COMMIT_FIELD].join(
      ",",
    );
  }
  return GITHUB_PULL_REQUEST_LIST_FIELDS.join(",");
}

function actionArgs(input: {
  readonly action: PullRequestAction;
  readonly mergeMethod: PullRequestMergeMethod | undefined;
  readonly updateMethod: PullRequestUpdateMethod | undefined;
  readonly deleteBranch: boolean | undefined;
}): ReadonlyArray<string> {
  switch (input.action) {
    case "merge":
      return [
        "merge",
        `--${input.mergeMethod ?? "merge"}`,
        ...(input.deleteBranch === true ? ["--delete-branch"] : []),
      ];
    // `--auto` arms the same command instead of running it, and still needs a
    // strategy: GitHub stores one with the standing instruction.
    case "enable-auto-merge":
      return ["merge", "--auto", `--${input.mergeMethod ?? "merge"}`];
    case "disable-auto-merge":
      return ["merge", "--disable-auto"];
    // `gh` updates with a merge commit unless asked to rebase, GitHub's own default.
    case "update-branch":
      return ["update-branch", ...(input.updateMethod === "rebase" ? ["--rebase"] : [])];
    case "ready":
      return ["ready"];
    // Turning a pull request back into a draft is the host's `ready --undo`.
    case "draft":
      return ["ready", "--undo"];
    case "close":
      return ["close"];
    case "reopen":
      return ["reopen"];
    // Handled directly through `gh run rerun` before reaching `gh pr`.
    case "rerun-failed-checks":
      return [];
  }
}

/** Where the head branch stands, from the count of commits the base is ahead by. */
function toBaseComparison(behindBy: number | null): PullRequestBaseComparison {
  return behindBy === null ? "unknown" : behindBy > 0 ? "behind" : "up-to-date";
}

export const make = Effect.fn("makeGitHubPullRequestProvider")(function* () {
  const github = yield* GitHubCli.GitHubCli;
  const fileSystem = yield* FileSystem.FileSystem;
  const serverSettings = yield* Effect.serviceOption(ServerSettingsService);
  const shouldStripAiCoAuthorTrailersOnMerge: Effect.Effect<boolean> = Option.match(
    serverSettings,
    {
      onNone: () => Effect.succeed(false),
      onSome: (service) =>
        service.readStored.pipe(
          Effect.map((settings) => settings.removeAgentCreditsOnMerge),
          Effect.catch(() => Effect.succeed(false)),
        ),
    },
  );

  const run = (input: {
    readonly operation: string;
    readonly cwd: string;
    readonly host?: string;
    readonly args: ReadonlyArray<string>;
    readonly stdin?: string;
    readonly timeoutMs?: number;
    readonly maxOutputBytes?: number;
  }) =>
    github
      .execute({
        cwd: input.cwd,
        ...(input.host === undefined ? {} : { host: resolveHost(input.host) }),
        args: input.args,
        ...(input.stdin === undefined ? {} : { stdin: input.stdin }),
        ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
        ...(input.maxOutputBytes === undefined ? {} : { maxOutputBytes: input.maxOutputBytes }),
      })
      .pipe(Effect.mapError((error) => toProviderError(input.operation, error)));

  /**
   * A GraphQL request. The document and its variables travel together on stdin,
   * so a reader's own words never reach argv, where they would show up in
   * process listings and inside process-runner failure messages.
   */
  const graphql = (input: {
    readonly operation: string;
    readonly cwd: string;
    readonly host?: string;
    readonly query: string;
    readonly variables: Readonly<Record<string, GitHubGraphQlVariable>>;
    readonly maxOutputBytes?: number;
  }) =>
    run({
      operation: input.operation,
      cwd: input.cwd,
      host: resolveHost(input.host),
      args: ["api", "graphql", ...apiHostArgs(input.host), "--input", "-"],
      stdin: encodeGraphQlRequestJson({ query: input.query, variables: input.variables }),
      ...(input.maxOutputBytes === undefined ? {} : { maxOutputBytes: input.maxOutputBytes }),
    });

  const recordBytes = (output: { readonly stdout: string }) =>
    Effect.annotateCurrentSpan({ responseBytes: Buffer.byteLength(output.stdout) });

  const graphqlRead = <A>(input: {
    readonly operation: string;
    readonly cwd: string;
    readonly host?: string;
    readonly query: string;
    readonly variables: Readonly<Record<string, GitHubGraphQlVariable>>;
    readonly maxOutputBytes?: number;
    readonly traceResponse?: boolean;
    readonly decode: (raw: string) => Result.Result<A, Cause.Cause<Schema.SchemaError>>;
  }) =>
    graphql(input).pipe(
      Effect.tap((output) => (input.traceResponse ? recordBytes(output) : Effect.void)),
      Effect.flatMap((output) => {
        const decoded = input.decode(output.stdout.trim());
        return Result.isSuccess(decoded)
          ? Effect.succeed(decoded.success)
          : Effect.fail(decodeError(input.operation, "GraphQL", decoded.failure));
      }),
    );

  /**
   * Fails where GitHub would merge the pull request the moment it is armed. The
   * refusal is this app's own sentence, since the host never gets asked.
   *
   * A base guarded by a merge queue is never refused: there the same call adds
   * the pull request to the queue rather than merging it, which is exactly what
   * arming means under a queue.
   */
  const refuseIfImmediatelyMergeable = (
    input: ProviderRepositoryRef & { readonly number: number },
  ) =>
    graphqlRead({
      operation: "runAction",
      cwd: input.cwd,
      ...(input.host === undefined ? {} : { host: input.host }),
      query: AUTO_MERGE_READINESS_GRAPHQL_QUERY,
      variables: graphQlVariables(input),
      decode: decodeGitHubImmediatelyMergeableJson,
    }).pipe(
      Effect.flatMap((immediatelyMergeable) =>
        immediatelyMergeable
          ? Effect.fail(
              new PullRequestProviderError({
                provider: PROVIDER_KIND,
                operation: "runAction",
                reason: "failed",
                detail: "This pull request can merge right now. Use Merge instead.",
              }),
            )
          : Effect.void,
      ),
    );

  /**
   * The pictures for a set of rows, in as few requests as possible. A plain
   * login's picture is at a known URL on the host the row is on, so most rows
   * cost nothing; the accounts left over (an app account such as
   * `dependabot[bot]`) are looked up together in one request by the node id
   * `gh pr list --json author` already reports.
   *
   * A lookup that fails costs the pictures, not the listing: the client draws
   * initials wherever a picture is missing.
   */
  const withAuthorAvatars = <
    A extends {
      readonly url: string;
      readonly author: PullRequestActor | null;
      readonly authorId: string | null;
    },
  >(input: {
    readonly operation: string;
    readonly cwd: string;
    readonly host?: string;
    readonly rows: ReadonlyArray<A>;
  }): Effect.Effect<ReadonlyArray<A>, PullRequestProviderError> => {
    const derived = (row: A) =>
      row.author === null
        ? null
        : (row.author.avatarUrl ??
          derivedGitHubAvatarUrl({
            host: gitHubHostFromUrl(row.url),
            login: row.author.login,
            isBot: row.author.isBot,
          }));

    const ids = new Set(
      input.rows.flatMap((row) =>
        row.author !== null && row.authorId !== null && derived(row) === null ? [row.authorId] : [],
      ),
    );

    const lookup =
      ids.size === 0
        ? Effect.succeed<ReadonlyMap<string, string>>(new Map())
        : graphqlRead({
            operation: input.operation,
            cwd: input.cwd,
            ...(input.host === undefined ? {} : { host: input.host }),
            query: AVATAR_NODES_GRAPHQL_QUERY,
            variables: { ids: [...ids] },
            decode: decodeGitHubAvatarNodesJson,
          }).pipe(Effect.catch(() => Effect.succeed<ReadonlyMap<string, string>>(new Map())));

    return lookup.pipe(
      Effect.map((byLogin) =>
        input.rows.map((row) => {
          const author = row.author;
          if (author === null) {
            return row;
          }
          const avatarUrl = derived(row) ?? byLogin.get(author.login.toLowerCase()) ?? null;
          return avatarUrl === author.avatarUrl
            ? row
            : { ...row, author: { ...author, avatarUrl } };
        }),
      ),
    );
  };

  /**
   * A reviewer's picture, derived from their login. GitHub reports no picture
   * with a review request, and a team is not an account the host serves one
   * for, so a team keeps none.
   */
  const withReviewerAvatar = (host: string | null) => (reviewer: PullRequestReviewer) =>
    reviewer.avatarUrl !== null || reviewer.kind !== "user"
      ? reviewer
      : {
          ...reviewer,
          avatarUrl: derivedGitHubAvatarUrl({ host, login: reviewer.login, isBot: false }),
        };

  /**
   * `gh` takes a body by path. In argv it would show up in process listings and
   * run into the command length limit.
   */
  const withBodyFile = (operation: string, body: string) =>
    fileSystem.makeTempFileScoped({ prefix: "threadlines-pr-body-", suffix: ".md" }).pipe(
      Effect.tap((filePath) => fileSystem.writeFileString(filePath, body)),
      Effect.mapError(
        (cause) =>
          new PullRequestProviderError({
            provider: PROVIDER_KIND,
            operation,
            reason: "failed",
            detail: `Failed to write the body to a temp file: ${cause.message}`,
          }),
      ),
    );

  /**
   * Every number and branch in one GraphQL request. GitHub fails the whole
   * request over one number that names no pull request, so a failure of that
   * kind is split until the number behind it stands alone, which is then
   * answered as none; the branches never cause it and go on their own.
   */
  /**
   * The base comparison a detail read reuses, by repository and number. Polling
   * an open pull request on screen reads its detail every half minute, and the
   * comparison with the base (how far behind, the merge queue) is a second
   * call that rarely moves: it is kept up to {@link BASE_STATE_HOLD_MS} while
   * the head commit and the pull request's own last update stay the same.
   * Never while it is queued or armed to merge, when the queue moves it, and
   * never for a read asked to be fresh (the Refresh control).
   */
  // Monotonic auth generation incremented on sign-in, switch, or sign-out so
  // in-flight reads from an earlier account cannot repopulate provider caches.
  let authGeneration = 0;

  const heldBaseStates = new Map<
    string,
    {
      readonly head: string;
      readonly state: GitHubDetailBaseState;
      readonly readAtMs: number;
    }
  >();
  // Incremented when `runAction` succeeds so an in-flight base-state read that
  // started before the write cannot repopulate `heldBaseStates` with stale data.
  const baseStateEpochs = new Map<string, number>();

  const baseStateKey = (input: {
    readonly host?: string;
    readonly repository: string;
    readonly number: number;
  }) => `${resolveHost(input.host)}/${input.repository.toLowerCase()}#${input.number}`;

  // Cached PR GraphQL node ids keyed by host/repository#number so marking files
  // viewed skips an extra lookup round trip.
  const pullRequestNodeIds = new Map<string, string>();
  const rememberPullRequestNodeId = (
    input: { readonly host?: string; readonly repository: string; readonly number: number },
    nodeId: string,
    generationAtRead: number,
  ) => {
    if (authGeneration !== generationAtRead) {
      return;
    }
    const key = baseStateKey(input);
    pullRequestNodeIds.delete(key);
    pullRequestNodeIds.set(key, nodeId);
    if (pullRequestNodeIds.size > HELD_BASE_STATES_MAX) {
      const oldest = pullRequestNodeIds.keys().next().value;
      if (oldest !== undefined) pullRequestNodeIds.delete(oldest);
    }
  };

  const invalidateBaseState = (input: {
    readonly host?: string;
    readonly repository: string;
    readonly number: number;
  }) => {
    const key = baseStateKey(input);
    heldBaseStates.delete(key);
    const nextEpoch = (baseStateEpochs.get(key) ?? 0) + 1;
    baseStateEpochs.delete(key);
    baseStateEpochs.set(key, nextEpoch);
    if (baseStateEpochs.size > HELD_BASE_STATES_MAX) {
      const oldest = baseStateEpochs.keys().next().value;
      if (oldest !== undefined) baseStateEpochs.delete(oldest);
    }
  };

  const heldBranchRules = new Map<
    string,
    {
      readonly rules: GitHubBranchRules;
      readonly readAtMs: number;
    }
  >();

  const branchRulesKey = (input: {
    readonly host?: string;
    readonly repository: string;
    readonly baseBranch: string;
  }) => `${resolveHost(input.host)}/${input.repository.toLowerCase()}#${input.baseBranch}`;

  const readBranchRules = (
    input: ProviderRepositoryRef & { readonly fresh?: boolean },
    branches: ReadonlySet<string>,
  ) =>
    Effect.gen(function* () {
      const rules = new Map<string, GitHubBranchRules>();
      const missing: string[] = [];
      const nowMs = yield* Clock.currentTimeMillis;
      for (const baseBranch of branches) {
        const held = heldBranchRules.get(branchRulesKey({ ...input, baseBranch }));
        if (input.fresh !== true && held && nowMs - held.readAtMs < BRANCH_RULES_HOLD_MS) {
          rules.set(baseBranch, held.rules);
        } else {
          missing.push(baseBranch);
        }
      }
      yield* Effect.annotateCurrentSpan({
        count: branches.size,
        cacheHit: missing.length === 0,
        missingCount: missing.length,
      });
      if (missing.length === 0) return rules;
      const authGenBeforeRead = authGeneration;
      const { owner, name } = repositoryParts(input.repository);
      const read = yield* graphqlRead({
        operation: "detail",
        cwd: input.cwd,
        ...(input.host === undefined ? {} : { host: input.host }),
        traceResponse: true,
        ...branchRulesRequest(owner, name, missing),
        decode: (raw) => decodeGitHubBranchRulesJson(raw, missing),
      }).pipe(
        // Missing permission to read rules must not hide the pull requests.
        Effect.orElseSucceed(() => new Map<string, GitHubBranchRules>()),
      );
      for (const [baseBranch, value] of read) {
        rules.set(baseBranch, value);
        if (authGeneration !== authGenBeforeRead) continue;
        const key = branchRulesKey({ ...input, baseBranch });
        heldBranchRules.delete(key);
        heldBranchRules.set(key, { rules: value, readAtMs: nowMs });
        if (heldBranchRules.size > HELD_BRANCH_RULES_MAX) {
          const oldest = heldBranchRules.keys().next().value;
          if (oldest !== undefined) heldBranchRules.delete(oldest);
        }
      }
      return rules;
    }).pipe(Effect.withSpan("GitHubPullRequestProvider.branchRules"));

  const completeUnresolvedThreadCount = (
    input: ProviderRepositoryRef & { readonly number: number },
    initial: GitHubDetailBaseState,
  ): Effect.Effect<GitHubDetailBaseState> =>
    Effect.gen(function* () {
      let pageInfo = initial.unresolvedThreadsPageInfo;
      if (!pageInfo?.hasNextPage || pageInfo.endCursor === null) {
        return initial;
      }
      let unresolvedThreadCount = initial.unresolvedThreadCount ?? 0;
      let incomplete = false;
      for (let page = 1; page < MAX_GRAPHQL_PAGES; page += 1) {
        if (!pageInfo.hasNextPage || pageInfo.endCursor === null) {
          break;
        }
        const nextPage: GitHubReviewThreadResolutionPage | null = yield* graphqlRead({
          operation: "detail",
          cwd: input.cwd,
          ...(input.host === undefined ? {} : { host: input.host }),
          query: REVIEW_THREAD_RESOLUTION_PAGE_GRAPHQL_QUERY,
          variables: { ...graphQlVariables(input), after: pageInfo.endCursor },
          decode: decodeGitHubReviewThreadResolutionPageJson,
        }).pipe(Effect.catch(() => Effect.succeed(null)));
        if (nextPage === null) {
          incomplete = true;
          break;
        }
        unresolvedThreadCount += nextPage.unresolvedCount;
        pageInfo = { hasNextPage: nextPage.hasNextPage, endCursor: nextPage.endCursor };
      }
      if (pageInfo.hasNextPage) {
        incomplete = true;
      }
      const { unresolvedThreadsPageInfo: _dropped, ...rest } = initial;
      return {
        ...rest,
        unresolvedThreadCount,
        ...(incomplete ? { unresolvedThreadCountIncomplete: true } : {}),
      };
    });

  const readBaseState = (
    input: ProviderRepositoryRef & { readonly number: number; readonly fresh?: boolean },
    row: GitHubPullRequestDetailRow,
  ): Effect.Effect<GitHubDetailBaseState> =>
    Effect.gen(function* () {
      const key = baseStateKey(input);
      const head = `${row.headSha ?? ""}@${row.baseSha ?? ""}@${row.updatedAt}`;
      const nowMs = yield* Clock.currentTimeMillis;
      const held = heldBaseStates.get(key);
      const holdable =
        input.fresh !== true &&
        row.state === "open" &&
        row.autoMergeEnabled !== true &&
        row.headSha !== undefined;
      if (
        holdable &&
        held !== undefined &&
        held.head === head &&
        held.state.mergeQueue?.position == null &&
        nowMs - held.readAtMs < BASE_STATE_HOLD_MS
      ) {
        return held.state;
      }
      const authGenBeforeRead = authGeneration;
      const epochBeforeRead = baseStateEpochs.get(key) ?? 0;
      const baseState = {
        operation: "detail",
        cwd: input.cwd,
        ...(input.host === undefined ? {} : { host: input.host }),
        variables: graphQlVariables(input),
        decode: decodeGitHubDetailBaseStateJson,
      };
      const withoutCompare = () =>
        graphqlRead({ ...baseState, query: DETAIL_BASE_STATE_WITHOUT_COMPARE_GRAPHQL_QUERY });
      // Settled PRs need no comparison and their branches may already be gone.
      const read = yield* (
        row.state !== "open"
          ? withoutCompare()
          : graphqlRead({
              ...baseState,
              query: DETAIL_BASE_STATE_GRAPHQL_QUERY,
              variables: {
                ...baseState.variables,
                headRef:
                  row.headSha ??
                  (row.headRepositoryOwnerLogin === null
                    ? row.headBranch
                    : `${row.headRepositoryOwnerLogin}:${row.headBranch}`),
              },
            }).pipe(Effect.catch(withoutCompare))
      ).pipe(
        Effect.flatMap((initial) => completeUnresolvedThreadCount(input, initial)),
        Effect.map((state) => ({ state, answered: true })),
        Effect.catch(() =>
          Effect.succeed({ state: { behindBy: null } as GitHubDetailBaseState, answered: false }),
        ),
      );
      if (
        authGeneration === authGenBeforeRead &&
        (baseStateEpochs.get(key) ?? 0) === epochBeforeRead
      ) {
        heldBaseStates.delete(key);
        if (read.answered) {
          heldBaseStates.set(key, { head, state: read.state, readAtMs: nowMs });
          if (heldBaseStates.size > HELD_BASE_STATES_MAX) {
            const oldest = heldBaseStates.keys().next().value;
            if (oldest !== undefined) heldBaseStates.delete(oldest);
          }
        }
      }
      return read.state;
    });

  const lookupChangeRequests = (
    input: ProviderRepositoryRef & {
      readonly numbers: ReadonlyArray<number>;
      readonly branches: ReadonlyArray<string>;
    },
  ): Effect.Effect<ProviderChangeRequestLookup, PullRequestProviderError> => {
    if (input.numbers.length === 0 && input.branches.length === 0) {
      return Effect.succeed({ numbers: new Map(), branches: new Map() });
    }
    return requireGitHubRepository("lookup", input.repository).pipe(
      Effect.flatMap((validatedRepository) => {
        const normalizedInput = { ...input, repository: validatedRepository };
        const { owner, name } = repositoryParts(validatedRepository);
        const request = gitHubPullRequestLookupRequest({
          owner,
          name,
          numbers: input.numbers,
          branches: input.branches,
        });
        const split = (): Effect.Effect<ProviderChangeRequestLookup, PullRequestProviderError> => {
          const [first] = input.numbers;
          if (input.numbers.length === 1 && input.branches.length === 0 && first !== undefined) {
            return Effect.succeed({ numbers: new Map([[first, null]]), branches: new Map() });
          }
          const middle = Math.ceil(input.numbers.length / 2);
          const halves =
            input.branches.length > 0
              ? [
                  { numbers: input.numbers, branches: [] },
                  { numbers: [], branches: input.branches },
                ]
              : [
                  { numbers: input.numbers.slice(0, middle), branches: [] },
                  { numbers: input.numbers.slice(middle), branches: [] },
                ];
          return Effect.forEach(halves, (half) =>
            lookupChangeRequests({ ...normalizedInput, ...half }),
          ).pipe(
            Effect.map((reads) => ({
              numbers: new Map(reads.flatMap((read) => [...read.numbers])),
              branches: new Map(reads.flatMap((read) => [...read.branches])),
            })),
          );
        };
        return github
          .execute({
            cwd: input.cwd,
            host: resolveHost(input.host),
            args: ["api", "graphql", ...apiHostArgs(input.host), "--input", "-"],
            stdin: encodeGraphQlRequestJson(request),
          })
          .pipe(
            Effect.tap(recordBytes),
            Effect.withSpan("GitHubPullRequestProvider.branchLookup", {
              attributes: { branchCount: input.branches.length, numberCount: input.numbers.length },
            }),
            Effect.catch((error) =>
              GitHubCli.isGitHubPullRequestNotFound(error) && input.numbers.length > 0
                ? Effect.succeed(null)
                : Effect.fail(toProviderError("lookup", error)),
            ),
            Effect.flatMap((output) => {
              if (output === null) {
                return split();
              }
              const decoded = decodeGitHubPullRequestLookupJson(
                output.stdout.trim(),
                normalizedInput,
              );
              return Result.isSuccess(decoded)
                ? Effect.succeed<ProviderChangeRequestLookup>(decoded.success)
                : Effect.fail(decodeError("lookup", "GraphQL", decoded.failure));
            }),
          );
      }),
    );
  };

  const graphQlVariables = (input: ProviderRepositoryRef & { readonly number: number }) => {
    const { owner, name } = repositoryParts(input.repository);
    return { owner, name, number: input.number };
  };

  /**
   * The pull request's own node id, which is what a mutation against the pull
   * request itself is addressed by. Read only when one is being written: the
   * conversation carries an id for every remark in it, and the pull request is
   * the one subject nothing in it names.
   */
  const pullRequestNodeId = (
    operation: string,
    input: ProviderRepositoryRef & { readonly number: number },
  ) =>
    graphqlRead({
      operation,
      cwd: input.cwd,
      ...(input.host === undefined ? {} : { host: input.host }),
      query: PULL_REQUEST_NODE_ID_GRAPHQL_QUERY,
      variables: graphQlVariables(input),
      decode: decodeGitHubPullRequestNodeIdJson,
    }).pipe(
      Effect.flatMap((id) =>
        id === null
          ? Effect.fail(
              new PullRequestProviderError({
                provider: PROVIDER_KIND,
                operation,
                reason: "failed",
                detail: "GitHub did not report an id for this pull request.",
              }),
            )
          : Effect.succeed(id),
      ),
    );

  /**
   * Whether a client-given subject really belongs to the pull request the
   * request names. A subject id is trusted to be whatever node it names, and
   * that node can hang off any pull request on the host, so the mutation would
   * otherwise write wherever the id actually points.
   */
  const requireSubjectInPullRequest = (
    operation: string,
    input: ProviderRepositoryRef & { readonly number: number; readonly subjectId: string },
  ) =>
    graphqlRead({
      operation,
      cwd: input.cwd,
      ...(input.host === undefined ? {} : { host: input.host }),
      query: REACTION_SUBJECT_SCOPE_GRAPHQL_QUERY,
      variables: { ...graphQlVariables(input), subjectId: input.subjectId },
      decode: decodeGitHubSubjectScopeJson,
    }).pipe(
      Effect.flatMap((belongs) =>
        belongs
          ? Effect.succeed(input.subjectId)
          : Effect.fail(
              new PullRequestProviderError({
                provider: PROVIDER_KIND,
                operation,
                reason: "failed",
                detail: "That comment does not belong to this pull request.",
              }),
            ),
      ),
    );

  const repositoryArgs = (repository: string, host: string | undefined) => {
    const resolvedHost = resolveHost(host);
    return ["--repo", resolvedHost === "github.com" ? repository : `${resolvedHost}/${repository}`];
  };

  const withValidatedRef = <T extends ProviderRepositoryRef, A>(
    operation: string,
    input: T,
    body: (validated: T) => Effect.Effect<A, PullRequestProviderError>,
  ): Effect.Effect<A, PullRequestProviderError> =>
    requireGitHubRepository(operation, input.repository).pipe(
      Effect.flatMap((repository) => body({ ...input, repository })),
    );

  function missingQueueChecks(
    row: Pick<GitHubPullRequestListRow, "state" | "updatedAt" | "mergeability">,
    checks: GitHubPullRequestDetailRow["checks"],
    now: number,
  ): boolean {
    return (
      !checks.some((check) => check.status === "failure") &&
      checks.some((check) => check.expected) &&
      !pullRequestChecksInMotion(
        {
          state: row.state,
          updatedAt: row.updatedAt,
          mergeability: row.mergeability ?? "unknown",
          checks,
        },
        now,
      )
    );
  }

  function detailQueueStatus(
    queue: GitHubDetailBaseState["mergeQueue"],
    row: GitHubPullRequestDetailRow,
    checks: GitHubPullRequestDetailRow["checks"],
    now: number,
  ): PullRequestMergeQueueStatus | undefined {
    if (queue === undefined) return undefined;
    if (queue === null) return "disabled";
    if (queue.position !== null) return "queued";
    if (queue.removal && !row.autoMergeEnabled) return "failed";
    return missingQueueChecks(row, checks, now) ? "missing-checks" : "enabled";
  }

  function waitingForQueue(row: GitHubPullRequestListRow) {
    return (
      row.mergeQueueStatus === "enabled" &&
      row.mergeGate !== "clear" &&
      row.checksState !== "pending" &&
      row.checksState !== "failure" &&
      !row.isDraft &&
      row.mergeability !== "conflicting"
    );
  }

  function withQueueChecks<A extends GitHubPullRequestListRow>(
    row: A,
    reported: GitHubPullRequestDetailRow["checks"] | undefined,
    rules: GitHubBranchRules | undefined,
    now: number,
  ): A {
    if (!waitingForQueue(row) || !reported || !rules?.requiredStatusChecks.length) return row;
    const { checks } = applyRequiredStatusChecks({
      state: row.state,
      checks: reported,
      requiredChecks: rules.requiredStatusChecks,
    });
    return missingQueueChecks(row, checks, now)
      ? { ...row, mergeQueueStatus: "missing-checks", checksState: "pending" }
      : row;
  }

  /**
   * On open listings where a base branch enforces strict status checks, GitHub
   * reports `mergeStateStatus: "BLOCKED"` instead of `"BEHIND"` whenever
   * required checks are missing too. Enrich blocked rows with one cached rules
   * lookup and one batched `baseRef.compare` query (failing open on any error)
   * so a fresh list still shows "update branch" before detail is opened.
   */
  const LIST_STRICT_BEHIND_MAX_ITEMS = 15;
  const withBranchRequirements = (
    input: ProviderRepositoryRef & { readonly state: PullRequestListState },
    rows: ReadonlyArray<GitHubPullRequestListRow>,
  ): Effect.Effect<ReadonlyArray<ProviderChangeRequest>> =>
    Effect.gen(function* () {
      if (input.state !== "open") {
        return rows;
      }
      const blocked = rows.filter(
        (row): row is GitHubPullRequestListRow & { readonly headSha: string } =>
          (row.mergeQueueStatus === undefined || row.mergeQueueStatus === "disabled") &&
          row.state === "open" &&
          !row.isDraft &&
          row.mergeability !== "conflicting" &&
          row.mergeGate === "blocked" &&
          typeof row.headSha === "string" &&
          row.headSha.length > 0,
      );
      // The queue tests against the latest base. Check for missing requirements
      // once CI settles, without comparing the head against a moving base.
      const waiting = rows.filter(
        (row) => waitingForQueue(row) && row.reportedChecks !== undefined,
      );
      if (blocked.length === 0 && waiting.length === 0) return rows;
      const baseBranches = new Set([...blocked, ...waiting].map((row) => row.baseBranch));
      const rulesByBase = yield* readBranchRules(input, baseBranches);
      const now = yield* Clock.currentTimeMillis;
      const checkedRows = rows.map((row) =>
        withQueueChecks(row, row.reportedChecks, rulesByBase.get(row.baseBranch), now),
      );
      const candidates = blocked
        .filter((row) => rulesByBase.get(row.baseBranch)?.requiresUpToDateBranch === true)
        .slice(0, LIST_STRICT_BEHIND_MAX_ITEMS);
      if (candidates.length === 0) {
        return checkedRows;
      }
      const { owner, name } = repositoryParts(input.repository);
      const request = buildGitHubListBehindCheckRequest({
        owner,
        name,
        items: candidates.map((row) => ({ number: row.number, headSha: row.headSha })),
      });
      const numbers = candidates.map((row) => row.number);
      const behindNumbers = yield* graphqlRead({
        operation: "list",
        cwd: input.cwd,
        ...(input.host === undefined ? {} : { host: input.host }),
        query: request.query,
        variables: request.variables,
        traceResponse: true,
        decode: (raw) => decodeGitHubListBehindCheckJson(raw, numbers),
      }).pipe(
        Effect.withSpan("GitHubPullRequestProvider.behindChecks", {
          attributes: { count: numbers.length },
        }),
        Effect.catch(() => Effect.succeed<ReadonlySet<number>>(new Set())),
      );
      if (behindNumbers.size === 0) {
        return checkedRows;
      }
      return checkedRows.map((row) =>
        behindNumbers.has(row.number) ? { ...row, needsBranchUpdate: true } : row,
      );
    });

  /**
   * 50 PRs with up to 100 detailed check contexts each can exceed the default
   * 1 MB process output cap on busy repositories; allow up to 16 MiB for list
   * payloads so large repos never fail decoding from truncated JSON.
   */
  const LIST_MAX_OUTPUT_BYTES = 16 * 1024 * 1024;

  /** Hosts (such as older GHES) whose GraphQL schema lacks fields in the unified list query. */
  const graphqlListUnsupportedHosts = new Set<string>();

  const listChangeRequestsViaCli = (
    validated: ProviderRepositoryRef & {
      readonly state: PullRequestListState;
      readonly limit: number;
    },
  ): Effect.Effect<ReadonlyArray<GitHubPullRequestListRow>, PullRequestProviderError> =>
    run({
      operation: "list",
      cwd: validated.cwd,
      host: resolveHost(validated.host),
      maxOutputBytes: LIST_MAX_OUTPUT_BYTES,
      args: [
        "pr",
        "list",
        ...repositoryArgs(validated.repository, validated.host),
        "--state",
        validated.state,
        "--limit",
        String(validated.limit),
        "--json",
        listFieldsFor(validated.state),
      ],
    }).pipe(
      Effect.tap(recordBytes),
      Effect.flatMap((output) => {
        const raw = output.stdout.trim();
        if (raw.length === 0) {
          return Effect.succeed([]);
        }
        const decoded = decodeGitHubPullRequestListJson(raw);
        return Result.isSuccess(decoded)
          ? Effect.succeed(decoded.success)
          : Effect.fail(decodeError("list", "PR list", decoded.failure));
      }),
      Effect.flatMap((rows) => withGitHubMergeQueue(github.execute, validated.cwd, rows, true)),
    );

  const listChangeRequestsViaGraphql = (
    validated: ProviderRepositoryRef & {
      readonly onViewer?: (login: string) => void;
      readonly state: PullRequestListState;
      readonly limit: number;
    },
  ): Effect.Effect<
    ReadonlyArray<GitHubPullRequestListRow> | "schema-fallback",
    PullRequestProviderError
  > => {
    const { owner, name } = repositoryParts(validated.repository);
    return github
      .execute({
        cwd: validated.cwd,
        host: resolveHost(validated.host),
        args: ["api", "graphql", ...apiHostArgs(validated.host), "--input", "-"],
        stdin: encodeGraphQlRequestJson({
          query: buildGitHubRepositoryPullRequestsListQuery(validated.state),
          variables: { owner, name, first: validated.limit },
        }),
        maxOutputBytes: LIST_MAX_OUTPUT_BYTES,
      })
      .pipe(
        Effect.tap(recordBytes),
        Effect.matchEffect({
          onFailure: (error) => {
            const providerError = toProviderError("list", error);
            if (
              providerError.reason === "failed" &&
              isGraphQlListSchemaFallbackDetail(error.detail)
            ) {
              return Effect.succeed<"schema-fallback">("schema-fallback");
            }
            return Effect.fail(providerError);
          },
          onSuccess: (output) => {
            const decoded = decodeGitHubRepositoryPullRequestsListJson(
              output.stdout.trim(),
              validated.onViewer,
            );
            if (!Result.isSuccess(decoded)) {
              return Effect.fail(decodeError("list", "GraphQL", decoded.failure));
            }
            const rows = decoded.success;
            return rows === null
              ? Effect.fail(
                  new PullRequestProviderError({
                    provider: PROVIDER_KIND,
                    operation: "list",
                    reason: "failed",
                    detail: `Could not resolve to a Repository with the name '${validated.repository}'.`,
                  }),
                )
              : Effect.succeed(rows);
          },
        }),
      );
  };

  const provider: PullRequestProviderApi = {
    kind: PROVIDER_KIND,
    capabilities: GITHUB_PULL_REQUEST_CAPABILITIES,

    getViewer: (input) =>
      run({
        operation: "getViewer",
        cwd: input.cwd,
        args: ["auth", "status", "--json", "hosts"],
      }).pipe(
        Effect.tap(recordBytes),
        Effect.withSpan("GitHubPullRequestProvider.viewer"),
        Effect.map((output): string | null => {
          const status = parseGitHubAuthStatus(output.stdout);
          const account = findAuthenticatedGitHubAccount(status.accounts, resolveHost(input.host));
          return account?.account ?? null;
        }),
      ),

    listIncludesWriteAccess: (host) => !graphqlListUnsupportedHosts.has(resolveHost(host)),
    listChangeRequests: (input) =>
      withValidatedRef("list", input, (validated) => {
        const host = resolveHost(validated.host);
        const readRows = graphqlListUnsupportedHosts.has(host)
          ? listChangeRequestsViaCli(validated)
          : listChangeRequestsViaGraphql(validated).pipe(
              Effect.flatMap((rows) => {
                if (rows === "schema-fallback") {
                  graphqlListUnsupportedHosts.add(host);
                  return listChangeRequestsViaCli(validated);
                }
                return Effect.succeed(rows);
              }),
            );
        return readRows.pipe(
          Effect.tap((rows) => Effect.annotateCurrentSpan({ count: rows.length })),
          Effect.withSpan("GitHubPullRequestProvider.repositoryList", {
            attributes: { state: validated.state },
          }),
          Effect.flatMap((rows) =>
            withAuthorAvatars({
              operation: "list",
              cwd: validated.cwd,
              ...(validated.host === undefined ? {} : { host: validated.host }),
              rows,
            }),
          ),
          Effect.flatMap((rows) => withBranchRequirements(validated, rows)),
        );
      }),

    // `gh` pages through the search itself, up to the limit.
    listMergedChangeRequests: (input) =>
      withValidatedRef("list", input, (validated) =>
        run({
          operation: "list",
          cwd: validated.cwd,
          host: resolveHost(validated.host),
          timeoutMs: MERGED_LIST_TIMEOUT_MS,
          maxOutputBytes: LIST_MAX_OUTPUT_BYTES,
          args: [
            "pr",
            "list",
            ...repositoryArgs(validated.repository, validated.host),
            "--state",
            "merged",
            "--base",
            validated.baseBranch,
            "--search",
            `merged:${validated.mergedSince}..${validated.mergedUntil}`,
            "--limit",
            String(validated.limit),
            "--json",
            MERGED_LIST_FIELDS,
          ],
        }).pipe(
          Effect.tap(recordBytes),
          Effect.flatMap((output) => {
            const decoded = decodeGitHubPullRequestPageJson(output.stdout.trim() || "[]");
            return Result.isSuccess(decoded)
              ? Effect.succeed(decoded.success)
              : Effect.fail(decodeError("list", "PR list", decoded.failure));
          }),
          Effect.tap(({ rows }) => Effect.annotateCurrentSpan({ count: rows.length })),
          Effect.withSpan("GitHubPullRequestProvider.mergedList"),
          Effect.flatMap(({ rows, rawCount }) =>
            withAuthorAvatars({
              operation: "list",
              cwd: validated.cwd,
              ...(validated.host === undefined ? {} : { host: validated.host }),
              rows,
            }).pipe(
              Effect.map((withAvatars) => ({
                rows: withAvatars,
                capped: rawCount >= validated.limit,
              })),
            ),
          ),
        ),
      ),

    lookupChangeRequests: (input) => lookupChangeRequests(input),

    listAuthoredChangeRequests: (input) =>
      graphqlRead({
        operation: "listAuthored",
        cwd: input.cwd,
        ...(input.host === undefined ? {} : { host: input.host }),
        query: buildGitHubAuthoredPullRequestsQuery(input.state),
        variables: {
          q: gitHubAuthoredSearchQuery(input),
          first: input.limit,
        },
        traceResponse: true,
        decode: (raw) => decodeGitHubAuthoredPullRequestsJson(raw, input.onViewer),
      }).pipe(
        Effect.tap((rows) => Effect.annotateCurrentSpan({ count: rows.length })),
        Effect.withSpan("GitHubPullRequestProvider.authoredSearch", {
          attributes: { state: input.state },
        }),
        Effect.flatMap((rows) =>
          Effect.gen(function* () {
            const ids = rows.flatMap((row) =>
              row.id &&
              row.viewerCanWrite !== false &&
              waitingForQueue(row) &&
              input.includeRepository?.(row.repository) !== false
                ? [row.id]
                : [],
            );
            if (!ids.length) return rows;
            const byId = yield* graphqlRead({
              operation: "listAuthored",
              cwd: input.cwd,
              ...(input.host === undefined ? {} : { host: input.host }),
              query: AUTHORED_QUEUE_CHECKS_QUERY,
              variables: { ids },
              traceResponse: true,
              decode: decodeAuthoredQueueChecks,
            }).pipe(
              Effect.withSpan("GitHubPullRequestProvider.mergeQueueChecks", {
                attributes: { count: ids.length },
              }),
              Effect.catch(() => Effect.succeed(null)),
            );
            if (!byId) return rows;
            const now = yield* Clock.currentTimeMillis;
            return rows.map((row) => {
              const info = row.id ? byId.get(row.id) : undefined;
              return info ? withQueueChecks(row, info.checks, info.rules, now) : row;
            });
          }),
        ),
      ),

    getChangeRequest: (input) =>
      withValidatedRef("detail", input, (validated) =>
        run({
          operation: "detail",
          cwd: validated.cwd,
          host: resolveHost(validated.host),
          args: [
            "pr",
            "view",
            String(validated.number),
            ...repositoryArgs(validated.repository, validated.host),
            "--json",
            GITHUB_PULL_REQUEST_DETAIL_FIELDS.join(","),
          ],
        }).pipe(
          Effect.flatMap((output) => {
            const decoded = decodeGitHubPullRequestDetailJson(output.stdout.trim());
            return Result.isSuccess(decoded)
              ? Effect.succeed(decoded.success)
              : Effect.fail(decodeError("detail", "pull request", decoded.failure));
          }),
          Effect.flatMap((row) =>
            withAuthorAvatars({
              operation: "detail",
              cwd: validated.cwd,
              ...(validated.host === undefined ? {} : { host: validated.host }),
              rows: [row],
            }).pipe(
              Effect.map((rows) => rows[0] ?? row),
              Effect.map((withAvatar) => ({
                ...withAvatar,
                reviewers: withAvatar.reviewers.map(
                  withReviewerAvatar(gitHubHostFromUrl(withAvatar.url)),
                ),
              })),
            ),
          ),
          Effect.flatMap((row) =>
            Effect.all(
              [
                readBaseState(validated, row),
                row.state === "open"
                  ? readBranchRules(validated, new Set([row.baseBranch])).pipe(
                      Effect.map((rules) => rules.get(row.baseBranch)),
                    )
                  : Effect.succeed(EMPTY_BRANCH_RULES),
                Clock.currentTimeMillis,
              ],
              {
                concurrency: 3,
              },
            ).pipe(
              Effect.map(([base, readRules, now]) => {
                const rules = readRules ?? EMPTY_BRANCH_RULES;
                const { checks, checksState } = applyRequiredStatusChecks({
                  state: row.state,
                  checks: row.checks,
                  requiredChecks: rules.requiredStatusChecks,
                });
                const { checksState: _previousChecksState, ...restRow } = row;
                const mergeQueueStatus = detailQueueStatus(base.mergeQueue, row, checks, now);
                return {
                  ...restRow,
                  gitHubObservation: {
                    rulesKnown: readRules !== undefined && !readRules.missingRef,
                    queueKnown: base.mergeQueue !== undefined && base.queueUnsettled !== true,
                    queueExitId: base.queueExitId ?? null,
                  },
                  checks,
                  ...(checksState === undefined ? {} : { checksState }),
                  baseComparison: toBaseComparison(base.behindBy),
                  behindBy: base.behindBy,
                  ...(base.mergeQueue == null ? {} : { mergeQueue: base.mergeQueue }),
                  ...(mergeQueueStatus === undefined ? {} : { mergeQueueStatus }),
                  ...(base.viewerCanUpdateBranch === undefined
                    ? {}
                    : { viewerCanUpdateBranch: base.viewerCanUpdateBranch }),
                  ...(rules.requiresUpToDateBranch === undefined
                    ? {}
                    : { requiresUpToDateBranch: rules.requiresUpToDateBranch }),
                  ...(rules.requiresConversationResolution === undefined
                    ? {}
                    : { requiresConversationResolution: rules.requiresConversationResolution }),
                  ...(base.unresolvedThreadCount === undefined
                    ? {}
                    : { unresolvedThreadCount: base.unresolvedThreadCount }),
                  ...(base.unresolvedThreadCountIncomplete === true
                    ? { unresolvedThreadCountIncomplete: true }
                    : {}),
                };
              }),
            ),
          ),
        ),
      ),

    getChangeRequestActivity: (input) =>
      withValidatedRef("activity", input, (validated) =>
        Effect.all(
          [
            run({
              operation: "activity",
              cwd: validated.cwd,
              host: resolveHost(validated.host),
              args: [
                "pr",
                "view",
                String(validated.number),
                ...repositoryArgs(validated.repository, validated.host),
                "--json",
                GITHUB_PULL_REQUEST_ACTIVITY_FIELDS.join(","),
              ],
            }).pipe(
              Effect.flatMap((output) => {
                const decoded = decodeGitHubPullRequestActivityJson(output.stdout.trim());
                return Result.isSuccess(decoded)
                  ? Effect.succeed(decoded.success)
                  : Effect.fail(decodeError("activity", "activity", decoded.failure));
              }),
            ),
            Effect.gen(function* () {
              const first = yield* graphqlRead({
                operation: "activity",
                cwd: validated.cwd,
                ...(validated.host === undefined ? {} : { host: validated.host }),
                query: PULL_REQUEST_CONVERSATION_GRAPHQL_QUERY,
                variables: graphQlVariables(validated),
                decode: decodeGitHubPullRequestConversationJson,
              });
              const reviewThreads: PullRequestReviewThread[] = [...first.reviewThreads];
              let truncated = first.truncated;
              let pageInfo = first.reviewThreadsPageInfo;
              for (let page = 1; page < MAX_GRAPHQL_PAGES; page += 1) {
                if (!pageInfo.hasNextPage || pageInfo.endCursor === null) {
                  break;
                }
                const next = yield* graphqlRead({
                  operation: "activity",
                  cwd: validated.cwd,
                  ...(validated.host === undefined ? {} : { host: validated.host }),
                  query: PULL_REQUEST_REVIEW_THREADS_PAGE_GRAPHQL_QUERY,
                  variables: { ...graphQlVariables(validated), after: pageInfo.endCursor },
                  decode: decodeGitHubPullRequestReviewThreadsPageJson,
                }).pipe(Effect.catch(() => Effect.succeed(null)));
                if (next === null) {
                  truncated = true;
                  break;
                }
                reviewThreads.push(...next.reviewThreads);
                if (next.commentsTruncated) {
                  truncated = true;
                }
                pageInfo = { hasNextPage: next.hasNextPage, endCursor: next.endCursor };
              }
              if (pageInfo.hasNextPage) {
                truncated = true;
              }
              return {
                reviewThreads,
                reactions: first.reactions,
                annotationsByCommentId: first.annotationsByCommentId,
                truncated,
              };
            }),
          ],
          { concurrency: 2 },
        ).pipe(
          Effect.map(([activity, conversation]): PullRequestActivity => ({
            comments: activity.comments.map((comment): PullRequestComment => {
              const annotation = conversation.annotationsByCommentId.get(comment.id);
              return annotation === undefined
                ? comment
                : {
                    ...comment,
                    reactions: annotation.reactions,
                    viewerIsAuthor: annotation.viewerIsAuthor,
                    // The GraphQL read is the only one that names a picture.
                    author: annotation.author ?? comment.author,
                  };
            }),
            commits: activity.commits,
            reviewThreads: conversation.reviewThreads,
            reactions: conversation.reactions,
            ...(conversation.truncated ? { truncated: true } : {}),
          })),
        ),
      ),

    getDiff: (input) =>
      withValidatedRef("diff", input, (validated) =>
        run({
          operation: "diff",
          cwd: validated.cwd,
          host: resolveHost(validated.host),
          args: [
            "pr",
            "diff",
            String(validated.number),
            ...repositoryArgs(validated.repository, validated.host),
            "--color",
            "never",
          ],
          timeoutMs: DIFF_TIMEOUT_MS,
          maxOutputBytes: PULL_REQUEST_DIFF_MAX_BYTES,
        }).pipe(
          Effect.map((output) =>
            capPullRequestDiff({ patch: output.stdout, truncated: output.stdoutTruncated }),
          ),
        ),
      ),

    getViewedFiles: (input) =>
      withValidatedRef("viewedFiles", input, (validated) =>
        Effect.gen(function* () {
          const files = new Map<string, PullRequestFileViewedState>();
          let cursor: string | null = null;
          let hasNextPage = false;
          const maxPages = 10;

          const authGenBeforeRead = authGeneration;
          for (let page = 0; page < maxPages; page += 1) {
            const result: GitHubPullRequestViewedFilesPage = yield* graphqlRead({
              operation: "viewedFiles",
              cwd: validated.cwd,
              ...(validated.host === undefined ? {} : { host: validated.host }),
              query: PULL_REQUEST_FILES_VIEWED_GRAPHQL_QUERY,
              variables: {
                ...graphQlVariables(validated),
                ...(cursor === null ? {} : { after: cursor }),
              },
              decode: decodeGitHubPullRequestViewedFilesPageJson,
            });
            if (result.pullRequestId !== null) {
              rememberPullRequestNodeId(validated, result.pullRequestId, authGenBeforeRead);
            }
            for (const entry of result.files) {
              files.set(entry.path, entry.state);
            }
            hasNextPage = result.hasNextPage;
            cursor = result.endCursor;
            if (!hasNextPage || cursor === null) {
              break;
            }
          }

          return {
            files: files as ReadonlyMap<string, PullRequestFileViewedState>,
            complete: !hasNextPage,
          };
        }),
      ),

    setFileViewed: (input) =>
      withValidatedRef("setFileViewed", input, (validated) =>
        Effect.gen(function* () {
          const authGenBeforeRead = authGeneration;
          const cachedNodeId = pullRequestNodeIds.get(baseStateKey(validated));
          const id =
            cachedNodeId ??
            (yield* pullRequestNodeId("setFileViewed", validated).pipe(
              Effect.tap((resolved) =>
                Effect.sync(() => {
                  rememberPullRequestNodeId(validated, resolved, authGenBeforeRead);
                }),
              ),
            ));
          yield* graphql({
            operation: "setFileViewed",
            cwd: validated.cwd,
            ...(validated.host === undefined ? {} : { host: validated.host }),
            query: validated.viewed
              ? MARK_FILE_AS_VIEWED_GRAPHQL_MUTATION
              : UNMARK_FILE_AS_VIEWED_GRAPHQL_MUTATION,
            variables: { pullRequestId: id, path: validated.path },
          });
        }),
      ),

    runAction: (input) =>
      withValidatedRef("runAction", input, (validated) => {
        if (validated.action === "rerun-failed-checks") {
          return Effect.gen(function* () {
            const entries: GitHubWorkflowCheckRunEntry[] = [];
            let cursor: string | null = null;
            for (let page = 0; page < MAX_GRAPHQL_PAGES; page += 1) {
              const response: GitHubFailedWorkflowRunsPage = yield* graphqlRead({
                operation: "runAction",
                cwd: validated.cwd,
                ...(validated.host === undefined ? {} : { host: validated.host }),
                query: FAILED_WORKFLOW_RUNS_GRAPHQL_QUERY,
                variables: {
                  ...graphQlVariables(validated),
                  ...(cursor === null ? {} : { after: cursor }),
                },
                decode: decodeGitHubFailedWorkflowRunsPageJson,
              });
              entries.push(...response.entries);
              if (!response.hasNextPage || response.endCursor === null) {
                break;
              }
              cursor = response.endCursor;
            }
            const runIds = resolveFailedGitHubWorkflowRunIds(entries);
            if (runIds.length === 0) {
              return yield* Effect.fail(
                new PullRequestProviderError({
                  provider: PROVIDER_KIND,
                  operation: "runAction",
                  reason: "failed",
                  detail: "There are no failed GitHub Actions checks to re-run.",
                }),
              );
            }
            yield* Effect.forEach(
              runIds,
              (runId) =>
                run({
                  operation: "runAction",
                  cwd: validated.cwd,
                  host: resolveHost(validated.host),
                  args: [
                    "run",
                    "rerun",
                    runId,
                    "--failed",
                    ...repositoryArgs(validated.repository, validated.host),
                  ],
                }).pipe(Effect.asVoid),
              { concurrency: 2 },
            );
          }).pipe(
            Effect.tap(() =>
              Effect.sync(() => {
                invalidateBaseState(validated);
              }),
            ),
          );
        }

        const prepareCleanedMergeMessage = (): Effect.Effect<
          {
            readonly subject: string;
            readonly body: string;
            readonly headRefOid: string | null;
          } | null,
          PullRequestProviderError
        > =>
          Effect.gen(function* () {
            if (validated.action !== "merge" && validated.action !== "enable-auto-merge") {
              return null;
            }
            const effectiveMethod = validated.mergeMethod ?? "merge";
            if (effectiveMethod === "rebase") {
              return null;
            }
            const shouldStripCredits =
              validated.removeAgentCreditsOnMerge ?? (yield* shouldStripAiCoAuthorTrailersOnMerge);
            if (!shouldStripCredits) {
              return null;
            }

            const commits: GitHubMergeCommitEntry[] = [];
            let after: string | null = null;
            let firstPage: {
              readonly squashMergeCommitTitle: string | null;
              readonly squashMergeCommitMessage: string | null;
              readonly mergeCommitTitle: string | null;
              readonly mergeCommitMessage: string | null;
              readonly title: string | null;
              readonly body: string;
              readonly headRefName: string | null;
              readonly headRefOid: string | null;
            } | null = null;

            // Paginate up to 500 commits (5 pages of 100) only when the merge
            // template actually uses commit messages. Templates that use PR_BODY,
            // PR_TITLE, or BLANK finish on page 1 regardless of commit count.
            const MAX_COMMIT_PAGES = 5;
            for (let page = 0; page < MAX_COMMIT_PAGES; page += 1) {
              const response: {
                readonly squashMergeCommitTitle: string | null;
                readonly squashMergeCommitMessage: string | null;
                readonly mergeCommitTitle: string | null;
                readonly mergeCommitMessage: string | null;
                readonly title: string | null;
                readonly body: string;
                readonly headRefName: string | null;
                readonly headRefOid: string | null;
                readonly commits: ReadonlyArray<GitHubMergeCommitEntry>;
                readonly hasNextPage: boolean;
                readonly endCursor: string | null;
              } = yield* graphqlRead({
                operation: "runAction",
                cwd: validated.cwd,
                ...(validated.host === undefined ? {} : { host: validated.host }),
                query: PULL_REQUEST_MERGE_CREDITS_GRAPHQL_QUERY,
                variables: {
                  ...graphQlVariables(validated),
                  after,
                },
                decode: decodeGitHubMergeCreditsPageJson,
              });
              firstPage ??= response;
              commits.push(...response.commits);
              const needsAllCommits =
                effectiveMethod === "squash" &&
                (firstPage.squashMergeCommitMessage === null ||
                  firstPage.squashMergeCommitMessage === "COMMIT_MESSAGES");
              if (!needsAllCommits || !response.hasNextPage) {
                after = null;
                break;
              }
              if (page === MAX_COMMIT_PAGES - 1) {
                yield* Effect.logWarning("pull-request.merge.strip-credits.too-many-commits", {
                  repository: validated.repository,
                  number: validated.number,
                });
                return null;
              }
              after = response.endCursor;
            }

            if (firstPage === null || firstPage.title === null) {
              return null;
            }

            const cleaned = buildCleanedGitHubMergeMessage({
              mergeMethod: effectiveMethod,
              number: validated.number,
              title: firstPage.title,
              body: firstPage.body,
              headRefName: firstPage.headRefName,
              commits,
              squashMergeCommitTitle: firstPage.squashMergeCommitTitle,
              squashMergeCommitMessage: firstPage.squashMergeCommitMessage,
              mergeCommitTitle: firstPage.mergeCommitTitle,
              mergeCommitMessage: firstPage.mergeCommitMessage,
            });
            if (cleaned === null) {
              return null;
            }
            return { ...cleaned, headRefOid: firstPage.headRefOid };
          });

        const [subcommand = validated.action, ...baseFlags] = actionArgs({
          action: validated.action,
          mergeMethod: validated.mergeMethod,
          updateMethod: validated.updateMethod,
          deleteBranch: validated.deleteBranch,
        });
        const action = (
          cleanedMessage: {
            readonly subject: string;
            readonly body: string;
            readonly headRefOid: string | null;
          } | null,
        ) => {
          // Caller-supplied `expectedHeadSha` (automated merges) always takes
          // precedence over a later GraphQL read so an unchecked commit cannot
          // slip in between evaluation and `gh pr merge`.
          const matchHeadCommit =
            validated.action === "merge"
              ? (validated.expectedHeadSha ?? cleanedMessage?.headRefOid ?? null)
              : (cleanedMessage?.headRefOid ?? null);
          const messageFlags = [
            ...(matchHeadCommit !== null ? ["--match-head-commit", matchHeadCommit] : []),
            ...(cleanedMessage === null
              ? []
              : [
                  "--subject",
                  cleanedMessage.subject,
                  ...(cleanedMessage.body.length > 0 ? ["--body-file", "-"] : ["--body", ""]),
                ]),
          ];
          return run({
            operation: "runAction",
            cwd: validated.cwd,
            host: resolveHost(validated.host),
            args: [
              "pr",
              subcommand,
              String(validated.number),
              ...repositoryArgs(validated.repository, validated.host),
              ...baseFlags,
              ...messageFlags,
            ],
            ...(cleanedMessage !== null && cleanedMessage.body.length > 0
              ? { stdin: cleanedMessage.body }
              : {}),
            ...(validated.action === "merge" ? { timeoutMs: MERGE_TIMEOUT_MS } : {}),
          }).pipe(Effect.asVoid);
        };
        const execute =
          validated.action === "enable-auto-merge"
            ? prepareCleanedMergeMessage().pipe(
                Effect.flatMap((cleanedMessage) =>
                  refuseIfImmediatelyMergeable(validated).pipe(
                    Effect.flatMap(() => action(cleanedMessage)),
                  ),
                ),
              )
            : validated.action === "disable-auto-merge"
              ? graphqlRead({
                  operation: "runAction",
                  cwd: validated.cwd,
                  ...(validated.host === undefined ? {} : { host: validated.host }),
                  query: MERGE_QUEUE_STANDING_GRAPHQL_QUERY,
                  variables: graphQlVariables(validated),
                  traceResponse: true,
                  decode: decodeGitHubMergeQueueStandingJson,
                }).pipe(
                  Effect.withSpan("GitHubPullRequestProvider.mergeQueueLookup"),
                  Effect.flatMap((queuedId) =>
                    queuedId === null
                      ? action(null)
                      : graphql({
                          operation: "runAction",
                          cwd: validated.cwd,
                          ...(validated.host === undefined ? {} : { host: validated.host }),
                          query: DEQUEUE_PULL_REQUEST_GRAPHQL_MUTATION,
                          variables: { id: queuedId },
                        }).pipe(Effect.asVoid),
                  ),
                )
              : prepareCleanedMergeMessage().pipe(Effect.flatMap(action));
        return execute.pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              invalidateBaseState(validated);
            }),
          ),
        );
      }),

    comment: (input) =>
      withValidatedRef("comment", input, (validated) =>
        withBodyFile("comment", validated.body).pipe(
          Effect.flatMap((bodyFile) =>
            run({
              operation: "comment",
              cwd: validated.cwd,
              host: resolveHost(validated.host),
              args: [
                "pr",
                "comment",
                String(validated.number),
                ...repositoryArgs(validated.repository, validated.host),
                "--body-file",
                bodyFile,
              ],
            }),
          ),
          Effect.map((output) => ({ url: parseResultUrl(output.stdout) })),
          Effect.scoped,
        ),
      ),

    submitReview: (input) =>
      withValidatedRef("submitReview", input, (validated) => {
        if (validated.comments.length > 0) {
          const { owner, name } = repositoryParts(validated.repository);
          return run({
            operation: "submitReview",
            cwd: validated.cwd,
            host: resolveHost(validated.host),
            args: [
              "api",
              ...apiHostArgs(validated.host),
              "--method",
              "POST",
              `repos/${owner}/${name}/pulls/${validated.number}/reviews`,
              "--input",
              "-",
            ],
            stdin: buildGitHubReviewSubmissionJson({
              verdict: validated.verdict,
              body: validated.body,
              comments: validated.comments,
              ...(validated.commitId === undefined ? {} : { commitId: validated.commitId }),
            }),
          }).pipe(
            Effect.tap(() =>
              Effect.sync(() => {
                invalidateBaseState(validated);
              }),
            ),
            Effect.map((output) => ({ url: parseResultUrl(output.stdout) })),
          );
        }

        return Effect.gen(function* () {
          const bodyArgs =
            validated.body.trim().length === 0
              ? []
              : ["--body-file", yield* withBodyFile("submitReview", validated.body)];
          const output = yield* run({
            operation: "submitReview",
            cwd: validated.cwd,
            host: resolveHost(validated.host),
            args: [
              "pr",
              "review",
              String(validated.number),
              ...repositoryArgs(validated.repository, validated.host),
              `--${validated.verdict}`,
              ...bodyArgs,
            ],
          });
          return { url: parseResultUrl(output.stdout) };
        }).pipe(Effect.scoped);
      }),

    replyToThread: (input) =>
      withValidatedRef("replyToThread", input, (validated) =>
        graphql({
          operation: "replyToThread",
          cwd: validated.cwd,
          ...(validated.host === undefined ? {} : { host: validated.host }),
          query: REVIEW_THREAD_REPLY_GRAPHQL_MUTATION,
          variables: { threadId: validated.threadId, body: validated.body },
        }).pipe(Effect.asVoid),
      ),

    setThreadResolution: (input) =>
      withValidatedRef("setThreadResolution", input, (validated) =>
        graphql({
          operation: "setThreadResolution",
          cwd: validated.cwd,
          ...(validated.host === undefined ? {} : { host: validated.host }),
          query: validated.resolved
            ? RESOLVE_REVIEW_THREAD_GRAPHQL_MUTATION
            : UNRESOLVE_REVIEW_THREAD_GRAPHQL_MUTATION,
          variables: { threadId: validated.threadId },
        }).pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              invalidateBaseState(validated);
            }),
          ),
          Effect.asVoid,
        ),
      ),

    setReaction: (input) =>
      withValidatedRef("setReaction", input, (validated) => {
        const given = validated.subjectId;
        const subjectId =
          given === undefined
            ? pullRequestNodeId("setReaction", validated)
            : requireSubjectInPullRequest("setReaction", { ...validated, subjectId: given });
        return subjectId.pipe(
          Effect.flatMap((resolved) =>
            graphql({
              operation: "setReaction",
              cwd: validated.cwd,
              ...(validated.host === undefined ? {} : { host: validated.host }),
              query: validated.reacted
                ? ADD_REACTION_GRAPHQL_MUTATION
                : REMOVE_REACTION_GRAPHQL_MUTATION,
              variables: { subjectId: resolved, content: gitHubReactionContent(validated.content) },
            }),
          ),
          Effect.asVoid,
        );
      }),

    updateChangeRequest: (input) =>
      withValidatedRef("update", input, (validated) =>
        Effect.gen(function* () {
          const bodyArgs =
            validated.body === undefined
              ? []
              : ["--body-file", yield* withBodyFile("update", validated.body)];
          yield* run({
            operation: "update",
            cwd: validated.cwd,
            host: resolveHost(validated.host),
            args: [
              "pr",
              "edit",
              String(validated.number),
              ...repositoryArgs(validated.repository, validated.host),
              ...(validated.title === undefined ? [] : ["--title", validated.title]),
              ...bodyArgs,
            ],
          });
        }).pipe(Effect.scoped),
      ),

    updateComment: (input) =>
      withValidatedRef("updateComment", input, (validated) =>
        requireSubjectInPullRequest("updateComment", {
          ...validated,
          subjectId: validated.commentId,
        }).pipe(
          Effect.flatMap((commentId) =>
            graphql({
              operation: "updateComment",
              cwd: validated.cwd,
              ...(validated.host === undefined ? {} : { host: validated.host }),
              query:
                validated.kind === "issue-comment"
                  ? UPDATE_ISSUE_COMMENT_GRAPHQL_MUTATION
                  : UPDATE_REVIEW_COMMENT_GRAPHQL_MUTATION,
              variables: { commentId, body: validated.body },
            }),
          ),
          Effect.asVoid,
        ),
      ),

    listReviewerCandidates: (input) =>
      withValidatedRef("reviewerCandidates", input, (validated) => {
        const { owner, name } = repositoryParts(validated.repository);
        return Effect.all(
          [
            graphqlRead({
              operation: "reviewerCandidates",
              cwd: validated.cwd,
              ...(validated.host === undefined ? {} : { host: validated.host }),
              query: REVIEWER_CANDIDATES_GRAPHQL_QUERY,
              variables: graphQlVariables(validated),
              decode: decodeGitHubReviewerCandidatesJson,
            }),
            // Organization teams require `read:org` on some tokens; keep the
            // read isolated so missing org scope never breaks user suggestions.
            graphqlRead({
              operation: "reviewerCandidates",
              cwd: validated.cwd,
              ...(validated.host === undefined ? {} : { host: validated.host }),
              query: ORG_TEAMS_GRAPHQL_QUERY,
              variables: { owner, name },
              decode: decodeGitHubOrgTeamsJson,
            }).pipe(
              Effect.catch(() => Effect.succeed<ReadonlyArray<PullRequestReviewerCandidate>>([])),
            ),
          ],
          { concurrency: 2 },
        ).pipe(
          Effect.map(([base, teams]) => {
            if (teams.length === 0) {
              return base;
            }
            const seen = new Set(
              base.candidates.map((candidate) => `${candidate.kind}:${candidate.id.toLowerCase()}`),
            );
            const extra = teams.filter(
              (team) => !seen.has(`${team.kind}:${team.id.toLowerCase()}`),
            );
            return extra.length === 0 ? base : { candidates: [...base.candidates, ...extra] };
          }),
        );
      }),

    setReviewerRequest: (input) =>
      withValidatedRef("requestReviewers", input, (validated) => {
        const { owner, name } = repositoryParts(validated.repository);
        return run({
          operation: "requestReviewers",
          cwd: validated.cwd,
          host: resolveHost(validated.host),
          // GitHub takes a request back from exactly whoever it was made of, so
          // the same body serves both methods.
          args: [
            "api",
            ...apiHostArgs(validated.host),
            "--method",
            validated.requested ? "POST" : "DELETE",
            `repos/${owner}/${name}/pulls/${validated.number}/requested_reviewers`,
            "--input",
            "-",
          ],
          stdin: buildGitHubReviewerRequestJson(validated.reviewers),
        }).pipe(Effect.asVoid);
      }),

    getRepositoryAccess: (input) =>
      withValidatedRef("repository", input, (validated) =>
        run({
          operation: "repository",
          cwd: validated.cwd,
          host: resolveHost(validated.host),
          args: ["api", ...apiHostArgs(validated.host), `repos/${validated.repository}`],
        }).pipe(
          Effect.flatMap((output) => {
            const decoded = decodeGitHubRepositoryJson(output.stdout.trim());
            return Result.isSuccess(decoded)
              ? Effect.succeed(decoded.success)
              : Effect.fail(decodeError("repository", "repository", decoded.failure));
          }),
        ),
      ),

    invalidateAuthCaches: Effect.sync(() => {
      authGeneration += 1;
      heldBaseStates.clear();
      pullRequestNodeIds.clear();
      heldBranchRules.clear();
      graphqlListUnsupportedHosts.clear();
    }),
  };

  return provider;
});
