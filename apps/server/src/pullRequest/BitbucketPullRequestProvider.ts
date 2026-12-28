import type * as Cause from "effect/Cause";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import type * as Schema from "effect/Schema";

import type {
  PullRequestActivity,
  PullRequestCapabilities,
  PullRequestListState,
  PullRequestReviewer,
  PullRequestWriteAccess,
} from "@threadlines/contracts";
import { formatSchemaError } from "@threadlines/shared/schemaJson";

import type * as BitbucketApiModule from "../sourceControl/BitbucketApi.ts";
import { BitbucketApi } from "../sourceControl/BitbucketApi.ts";
import {
  buildBitbucketCommentJson,
  buildBitbucketInlineCommentJson,
  buildBitbucketMergeJson,
  buildBitbucketPullRequestUpdateJson,
  buildBitbucketReplyJson,
  buildBitbucketReviewersJson,
  decodeBitbucketCommitsJson,
  decodeBitbucketConflictsJson,
  decodeBitbucketDiffStatJson,
  decodeBitbucketKeyedStatusesJson,
  decodeBitbucketMergeTaskStatusJson,
  decodeBitbucketPullRequestJson,
  decodeBitbucketPullRequestPageJson,
  decodeBitbucketRawCommentsPageJson,
  decodeBitbucketRepositoryJson,
  decodeBitbucketViewerJson,
  decodeBitbucketWorkspaceMembersJson,
  decodeBitbucketWorkspaceRepositoryMatchJson,
  deriveBitbucketChecksState,
  deriveBitbucketReviewDecision,
  mergeBitbucketKeyedChecks,
  partitionBitbucketComments,
  withPipelineRun,
  type BitbucketKeyedCheck,
  type BitbucketPage,
  type BitbucketPullRequestRow,
  type BitbucketRawComment,
} from "./bitbucketPullRequest.ts";
import { capPullRequestDiff } from "./pullRequestDiff.ts";
import {
  PullRequestProviderError,
  type ProviderChangeRequest,
  type ProviderChangeRequestLookup,
  type ProviderChangeRequestSummary,
  type ProviderRepositoryRef,
  type PullRequestProviderApi,
} from "./PullRequestProvider.ts";

const PROVIDER_KIND = "bitbucket" as const;
/** Bitbucket's own ceiling on `pagelen`. */
const MAX_PAGE_SIZE = 50;
/** Bounded pagination caps so large PRs stay responsive while reading late pages. */
const MAX_STATUS_PAGES = 20;
const MAX_COMMENT_PAGES = 40;
const MAX_MERGE_TASK_POLLS = 8;
const MERGE_TASK_POLL_DELAY = Duration.millis(500);
const LOOKUP_CONCURRENCY = 4;

/**
 * Everything Bitbucket lets a reader do here. Bitbucket publishes no
 * per-repository list of allowed strategies, so all three are offered and one
 * the repository forbids fails at the merge.
 */
export const BITBUCKET_PULL_REQUEST_CAPABILITIES: PullRequestCapabilities = {
  diff: true,
  comment: true,
  // Bitbucket has no endpoint that reopens a declined pull request, and nothing
  // documented that moves one in or out of draft, so neither is offered rather
  // than failing when pressed.
  actions: ["merge", "close"],
  mergeMethods: ["merge", "squash", "rebase"],
  updateMethods: [],
  // Bitbucket Cloud's API exposes no reaction on a pull request or a comment.
  reactions: false,
  review: {
    inlineComment: true,
    reply: true,
    resolve: true,
    verdicts: ["comment", "approve", "request-changes"],
  },
  reviewers: { request: true, listCandidates: true },
  edit: { pullRequest: true, comment: true },
};

/** The failures that mean the credentials are the problem, not one request. */
export function classifyBitbucketFailure(
  error: BitbucketApiModule.BitbucketApiError,
): PullRequestProviderError["reason"] {
  // Bitbucket is read over HTTP with credentials from the server's environment,
  // so there is no tool to be missing: unusable means absent or refused
  // credentials.
  if (error.status === 401 || error.status === 403) {
    return "unauthenticated";
  }
  if (error.status === 429) {
    return "rate-limited";
  }
  return "failed";
}

function toProviderError(operation: string, error: BitbucketApiModule.BitbucketApiError) {
  return new PullRequestProviderError({
    provider: PROVIDER_KIND,
    operation,
    reason: classifyBitbucketFailure(error),
    detail: error.detail,
  });
}

function decodeError(operation: string, subject: string, failure: Cause.Cause<Schema.SchemaError>) {
  return new PullRequestProviderError({
    provider: PROVIDER_KIND,
    operation,
    reason: "failed",
    detail: `Bitbucket returned invalid ${subject} JSON: ${formatSchemaError(failure)}`,
  });
}

/**
 * Bitbucket unions repeated `state` parameters, so a slice that spans several of
 * its states asks for each. It separates a declined pull request from one
 * superseded by another, and both read as closed here.
 */
function stateParams(state: PullRequestListState): ReadonlyArray<string> {
  switch (state) {
    case "open":
      return ["OPEN"];
    case "merged":
      return ["MERGED"];
    case "closed":
      return ["DECLINED", "SUPERSEDED"];
  }
}

function toChangeRequest(row: BitbucketPullRequestRow): ProviderChangeRequest {
  const reviewDecision = deriveBitbucketReviewDecision(row.reviews);
  return {
    number: row.number,
    title: row.title,
    url: row.url,
    author: row.author,
    headBranch: row.headBranch,
    baseBranch: row.baseBranch,
    state: row.state,
    isDraft: row.isDraft,
    // Line counts are a read of their own, worth spending only on the detail.
    additions: 0,
    deletions: 0,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    ...(row.mergeCommitShas === undefined ? {} : { mergeCommitShas: row.mergeCommitShas }),
    reviewRequestedLogins: row.reviewRequestedLogins,
    ...(reviewDecision === undefined ? {} : { reviewDecision }),
    // Bitbucket has no labels on a pull request.
    labels: [],
    ...(row.isCrossRepository === undefined ? {} : { isCrossRepository: row.isCrossRepository }),
  };
}

function toLookupSummary(row: BitbucketPullRequestRow): ProviderChangeRequestSummary {
  return {
    number: row.number,
    title: row.title,
    url: row.url,
    headBranch: row.headBranch,
    state: row.state,
    isDraft: row.isDraft,
    additions: 0,
    deletions: 0,
    updatedAt: row.updatedAt,
    ...(row.state === "open" ? {} : { settledAt: row.updatedAt }),
  };
}

function escapeBitbucketQueryValue(value: string): string {
  return value.replaceAll("\\", "\\\\").replaceAll('"', '\\"');
}

export const make = Effect.fn("makeBitbucketPullRequestProvider")(function* () {
  const bitbucket = yield* BitbucketApi;

  const request = (input: {
    readonly operation: string;
    readonly method: "GET" | "POST" | "PUT" | "DELETE";
    readonly path: string;
    readonly body?: string;
  }) =>
    bitbucket
      .request({
        method: input.method,
        path: input.path,
        ...(input.body === undefined ? {} : { body: input.body }),
      })
      .pipe(Effect.mapError((error) => toProviderError(input.operation, error)));

  const read = <A>(input: {
    readonly operation: string;
    readonly subject: string;
    readonly path: string;
    readonly decode: (raw: string) => Result.Result<A, Cause.Cause<Schema.SchemaError>>;
  }) =>
    request({ operation: input.operation, method: "GET", path: input.path }).pipe(
      Effect.flatMap((response) => {
        const decoded = input.decode(response.body);
        return Result.isSuccess(decoded)
          ? Effect.succeed(decoded.success)
          : Effect.fail(decodeError(input.operation, input.subject, decoded.failure));
      }),
    );

  /** `workspace/slug`; Bitbucket has no deeper nesting to address. */
  const repositoryPath = (operation: string, repository: string) => {
    const segments = repository
      .split("/")
      .map((segment) => segment.trim())
      .filter((segment) => segment.length > 0);
    const [workspace, slug] = segments;
    return segments.length === 2 && workspace !== undefined && slug !== undefined
      ? Effect.succeed({
          path: `/repositories/${encodeURIComponent(workspace)}/${encodeURIComponent(slug)}`,
          workspace,
          slug,
          fullName: `${workspace}/${slug}`,
        })
      : Effect.fail(
          new PullRequestProviderError({
            provider: PROVIDER_KIND,
            operation,
            reason: "failed",
            detail: "Bitbucket repositories are addressed as workspace/repository.",
          }),
        );
  };

  const withRepository = <A>(
    operation: string,
    repository: string,
    use: (input: {
      readonly path: string;
      readonly workspace: string;
      readonly slug: string;
      readonly fullName: string;
    }) => Effect.Effect<A, PullRequestProviderError>,
  ) => repositoryPath(operation, repository).pipe(Effect.flatMap(use));

  const pullRequestPath = (path: string, number: number) => `${path}/pullrequests/${number}`;

  const readPages = <A>(input: Parameters<typeof readPagesUpToLimit<A>>[0]) =>
    readPagesUpToLimit(input).pipe(Effect.map(({ items }) => items));

  const readPagesUpToLimit = <A>(input: {
    readonly operation: string;
    readonly subject: string;
    readonly path: string;
    readonly maxPages: number;
    readonly failOnTruncated?: boolean;
    readonly decode: (
      raw: string,
    ) => Result.Result<BitbucketPage<A>, Cause.Cause<Schema.SchemaError>>;
  }) =>
    Effect.gen(function* () {
      const items: A[] = [];
      let nextPath: string | null = input.path;
      for (let pageIndex = 0; pageIndex < input.maxPages && nextPath !== null; pageIndex += 1) {
        const page: BitbucketPage<A> = yield* read({
          operation: input.operation,
          subject: input.subject,
          path: nextPath,
          decode: input.decode,
        });
        items.push(...page.items);
        nextPath = page.next;
      }
      if (nextPath !== null && input.failOnTruncated === true) {
        return yield* new PullRequestProviderError({
          provider: PROVIDER_KIND,
          operation: input.operation,
          reason: "failed",
          detail: `Bitbucket ${input.subject} exceeded the ${input.maxPages}-page pagination limit.`,
        });
      }
      return { items, truncated: nextPath !== null };
    });

  const readViewer = (operation: string) =>
    read({ operation, subject: "user", path: "/user", decode: decodeBitbucketViewerJson });

  const readPullRequest = (
    operation: string,
    input: ProviderRepositoryRef & { readonly number: number },
    viewer: string | null = null,
  ) =>
    withRepository(operation, input.repository, ({ path }) =>
      read({
        operation,
        subject: "pull request",
        path: pullRequestPath(path, input.number),
        decode: (raw) => decodeBitbucketPullRequestJson(raw, viewer),
      }),
    );

  const isStatusError = (error: BitbucketApiModule.BitbucketApiError, status: number): boolean =>
    error.status === status || error.detail.includes(`HTTP ${status}`);

  /**
   * Whether the credentials may push to `workspace/slug`. Since Bitbucket
   * retired `/user/permissions/repositories` (CHANGE-2770), check workspace
   * repository membership roles (`role=contributor` covers write and admin;
   * `role=member` confirms read-only access). Workspace and repository access
   * tokens without user membership or workspace listing permission report
   * `unknown` so interactive actions remain usable while the host enforces
   * permissions.
   */
  const readWriteAccess = (
    operation: string,
    input: {
      readonly workspace: string;
      readonly slug: string;
      readonly fullName: string;
    },
  ): Effect.Effect<PullRequestWriteAccess, PullRequestProviderError> =>
    Effect.gen(function* () {
      const queryRole = (role: "contributor" | "member") =>
        bitbucket
          .request({
            method: "GET",
            path: `/repositories/${encodeURIComponent(input.workspace)}?role=${role}&q=${encodeURIComponent(
              `slug="${escapeBitbucketQueryValue(input.slug)}"`,
            )}&pagelen=1`,
          })
          .pipe(
            Effect.map((response) => Option.some(response.body)),
            Effect.catchIf(
              (error) => isStatusError(error, 403) || isStatusError(error, 410),
              () => Effect.succeed(Option.none<string>()),
            ),
            Effect.mapError((error) => toProviderError(operation, error)),
            Effect.flatMap((maybeBody) => {
              if (Option.isNone(maybeBody)) {
                return Effect.succeed(Option.none<boolean>());
              }
              const decoded = decodeBitbucketWorkspaceRepositoryMatchJson(
                maybeBody.value,
                input.fullName,
              );
              return Result.isSuccess(decoded)
                ? Effect.succeed(Option.some(decoded.success))
                : Effect.fail(decodeError(operation, "permissions", decoded.failure));
            }),
          );

      const contributor = yield* queryRole("contributor");
      if (Option.isNone(contributor)) {
        return "unknown";
      }
      if (contributor.value) {
        return "allowed";
      }
      const member = yield* queryRole("member");
      if (Option.isNone(member)) {
        return "unknown";
      }
      if (member.value) {
        return "denied";
      }
      // Neither contributor nor member: a normal user account has no write
      // role on this repository (e.g. a public repo), whereas a workspace
      // access token has no `/user` identity and reports `unknown`.
      const viewer = yield* readViewer(operation).pipe(
        Effect.catch(() => Effect.succeed<string | null>(null)),
      );
      return viewer !== null ? "denied" : "unknown";
    });

  const provider: PullRequestProviderApi = {
    kind: PROVIDER_KIND,
    capabilities: BITBUCKET_PULL_REQUEST_CAPABILITIES,

    // Bitbucket credentials come from the server's environment rather than a
    // checkout, so the account is the same whichever workspace asks.
    getViewer: () => readViewer("getViewer"),

    listChangeRequests: (input) =>
      withRepository("list", input.repository, ({ path }) =>
        read({
          operation: "list",
          subject: "PR list",
          // Reviewers are left off a listing by default, and the viewer's own
          // review request is worked out from them.
          path: `${path}/pullrequests?${stateParams(input.state)
            .map((state) => `state=${state}`)
            .join(
              "&",
            )}&pagelen=${Math.min(input.limit, MAX_PAGE_SIZE)}&sort=-updated_on&fields=%2Bvalues.reviewers`,
          decode: decodeBitbucketPullRequestPageJson,
        }).pipe(Effect.map((page) => page.items.map(toChangeRequest))),
      ),

    // Bitbucket filters on the last update, which is never before the merge. A
    // later comment can move a row past the end of the span, so only the start
    // is asked for. The state belongs in the query: Bitbucket ignores the
    // `state` parameter beside one.
    listMergedChangeRequests: (input) =>
      withRepository("list", input.repository, ({ path }) =>
        readPagesUpToLimit({
          operation: "list",
          subject: "PR list",
          path: `${path}/pullrequests?q=${encodeURIComponent(
            `state = "MERGED" AND updated_on >= ${input.mergedSince.replace("Z", "+00:00")} AND destination.branch.name = "${escapeBitbucketQueryValue(input.baseBranch)}"`,
          )}&pagelen=${MAX_PAGE_SIZE}&sort=updated_on&fields=%2Bvalues.reviewers`,
          maxPages: Math.ceil(input.limit / MAX_PAGE_SIZE),
          decode: decodeBitbucketPullRequestPageJson,
        }).pipe(
          Effect.map(({ items, truncated }) => ({
            rows: items.map(toChangeRequest),
            capped: truncated,
          })),
        ),
      ),

    getChangeRequest: (input) =>
      withRepository("detail", input.repository, ({ path, fullName }) =>
        Effect.gen(function* () {
          const target = pullRequestPath(path, input.number);
          // Read the pull request first so status lookups bind directly to its
          // current source commit instead of racing PR head updates.
          const row = yield* read({
            operation: "detail",
            subject: "pull request",
            path: target,
            decode: decodeBitbucketPullRequestJson,
          });
          const sourceRepoPath = (() => {
            if (row.sourceRepository === undefined) {
              return null;
            }
            const segments = row.sourceRepository
              .split("/")
              .map((segment) => segment.trim())
              .filter((segment) => segment.length > 0);
            const [workspace, slug] = segments;
            return segments.length === 2 && workspace !== undefined && slug !== undefined
              ? `/repositories/${encodeURIComponent(workspace)}/${encodeURIComponent(slug)}`
              : null;
          })();
          const commitStatusesPath =
            row.headSha === undefined
              ? null
              : row.isCrossRepository === true
                ? sourceRepoPath !== null
                  ? `${sourceRepoPath}/commit/${encodeURIComponent(row.headSha)}/statuses?pagelen=${MAX_PAGE_SIZE}`
                  : null
                : `${path}/commit/${encodeURIComponent(row.headSha)}/statuses?pagelen=${MAX_PAGE_SIZE}`;
          const fallbackStatusesPath = `${target}/statuses?pagelen=${MAX_PAGE_SIZE}`;
          const readConflicts = read({
            operation: "detail",
            subject: "conflicts",
            path: `${target}/conflicts`,
            decode: decodeBitbucketConflictsJson,
          });
          const readStatusesFrom = (statusesPath: string) =>
            readPages({
              operation: "detail",
              subject: "statuses",
              path: statusesPath,
              maxPages: MAX_STATUS_PAGES,
              failOnTruncated: input.fresh === true,
              decode: decodeBitbucketKeyedStatusesJson,
            });
          // Bind checks directly to the decoded head SHA (including cross-repo
          // forks via source repository) so a push between PR and status reads
          // cannot attach a newer commit's checks to an older SHA. For deleted
          // or inaccessible fork repositories (403/404), fall back to PR statuses.
          const readStatuses =
            commitStatusesPath === null
              ? readStatusesFrom(fallbackStatusesPath)
              : row.isCrossRepository === true
                ? readStatusesFrom(commitStatusesPath).pipe(
                    Effect.catchIf(
                      (error) =>
                        error.detail.includes("HTTP 403") || error.detail.includes("HTTP 404"),
                      () => readStatusesFrom(fallbackStatusesPath),
                    ),
                  )
                : readStatusesFrom(commitStatusesPath);
          const [diffStat, mergeability, keyedStatuses] = yield* Effect.all(
            [
              read({
                operation: "detail",
                subject: "diffstat",
                path: `${target}/diffstat?pagelen=${MAX_PAGE_SIZE}`,
                decode: decodeBitbucketDiffStatJson,
              }),
              // Bitbucket reports no conflict state on a pull request itself;
              // UI reads degrade to unknown on error, while fresh automation
              // reads propagate transient errors instead of guessing.
              input.fresh === true
                ? readConflicts
                : readConflicts.pipe(Effect.catch(() => Effect.succeed("unknown" as const))),
              input.fresh === true
                ? readStatuses
                : readStatuses.pipe(
                    Effect.catch(() => Effect.succeed<ReadonlyArray<BitbucketKeyedCheck>>([])),
                  ),
            ],
            { concurrency: 3 },
          );
          const checks = mergeBitbucketKeyedChecks(keyedStatuses).map((check) =>
            withPipelineRun(check, fullName),
          );
          const checksState = deriveBitbucketChecksState(checks);
          const reviewDecision = deriveBitbucketReviewDecision(row.reviews);
          return {
            ...toChangeRequest(row),
            ...(row.headSha === undefined ? {} : { headSha: row.headSha }),
            additions: diffStat.additions,
            deletions: diffStat.deletions,
            changedFiles: diffStat.changedFiles,
            body: row.body,
            mergeability,
            // Bitbucket stamps no separate merged or closed time; the pull
            // request's last update is when it settled.
            mergedAt: row.state === "merged" ? row.updatedAt : null,
            closedAt: row.state === "closed" ? row.updatedAt : null,
            reviewers: row.reviewers.map((reviewer): PullRequestReviewer => ({
              id: reviewer.id,
              kind: "user",
              login: reviewer.login,
              state:
                row.reviews.find(
                  (review) => review.author?.login.toLowerCase() === reviewer.login.toLowerCase(),
                )?.reviewState ?? "pending",
              avatarUrl: reviewer.avatarUrl,
            })),
            ...(reviewDecision === undefined ? {} : { reviewDecision }),
            checks,
            ...(checksState === undefined ? {} : { checksState }),
            // Bitbucket compares no branch with its base.
            baseComparison: "unknown" as const,
            behindBy: null,
          };
        }),
      ),

    lookupChangeRequests: (input) =>
      withRepository("lookup", input.repository, ({ path, fullName }) =>
        Effect.gen(function* () {
          const numbers = new Map<number, ProviderChangeRequestSummary | null>();
          const branches = new Map<string, ProviderChangeRequestSummary | null>();

          const uniqueNumbers = [...new Set(input.numbers)];
          yield* Effect.forEach(
            uniqueNumbers,
            (number) =>
              bitbucket
                .request({
                  method: "GET",
                  path: pullRequestPath(path, number),
                })
                .pipe(
                  Effect.map((response) => Option.some(response.body)),
                  Effect.catchIf(
                    (error) => isStatusError(error, 404),
                    () => Effect.succeed(Option.none<string>()),
                  ),
                  Effect.mapError((error) => toProviderError("lookup", error)),
                  Effect.flatMap((maybeBody) => {
                    if (Option.isNone(maybeBody)) {
                      return Effect.succeed<ProviderChangeRequestSummary | null>(null);
                    }
                    const decoded = decodeBitbucketPullRequestJson(maybeBody.value);
                    return Result.isSuccess(decoded)
                      ? Effect.succeed<ProviderChangeRequestSummary | null>(
                          toLookupSummary(decoded.success),
                        )
                      : Effect.fail(decodeError("lookup", "PR lookup", decoded.failure));
                  }),
                  Effect.tap((summary) =>
                    Effect.sync(() => {
                      numbers.set(number, summary);
                    }),
                  ),
                ),
            { concurrency: LOOKUP_CONCURRENCY, discard: true },
          );

          const uniqueBranches = [...new Set(input.branches)];
          if (uniqueBranches.length > 0) {
            const defaultBranch = yield* read({
              operation: "lookup",
              subject: "repository",
              path,
              decode: decodeBitbucketRepositoryJson,
            }).pipe(
              Effect.map((branch) => Option.fromNullishOr(branch)),
              Effect.catch(() => Effect.succeed(Option.none<string>())),
            );
            const escapedRepo = escapeBitbucketQueryValue(fullName);
            yield* Effect.forEach(
              uniqueBranches,
              (branch) =>
                Effect.gen(function* () {
                  const branchQuery = `source.branch.name = "${escapeBitbucketQueryValue(branch)}" AND source.repository.full_name = "${escapedRepo}"`;
                  const openPage = yield* read({
                    operation: "lookup",
                    subject: "PR branch lookup",
                    path: `${path}/pullrequests?state=OPEN&sort=-updated_on&pagelen=${MAX_PAGE_SIZE}&q=${encodeURIComponent(branchQuery)}`,
                    decode: decodeBitbucketPullRequestPageJson,
                  });
                  const sameRepoOpen = openPage.items.find(
                    (row) => row.state === "open" && row.isCrossRepository !== true,
                  );
                  if (sameRepoOpen !== undefined) {
                    branches.set(branch, toLookupSummary(sameRepoOpen));
                    return;
                  }
                  if (openPage.next !== null || openPage.items.length >= MAX_PAGE_SIZE) {
                    return;
                  }
                  if (Option.isSome(defaultBranch) && branch === defaultBranch.value) {
                    branches.set(branch, null);
                    return;
                  }

                  const allPage = yield* read({
                    operation: "lookup",
                    subject: "PR branch lookup",
                    path: `${path}/pullrequests?state=OPEN&state=MERGED&state=DECLINED&state=SUPERSEDED&sort=-updated_on&pagelen=${MAX_PAGE_SIZE}&q=${encodeURIComponent(branchQuery)}`,
                    decode: decodeBitbucketPullRequestPageJson,
                  });
                  const sameRepoAll = allPage.items.filter((row) => row.isCrossRepository !== true);
                  const openRow = sameRepoAll.find((row) => row.state === "open");
                  if (openRow !== undefined) {
                    branches.set(branch, toLookupSummary(openRow));
                    return;
                  }
                  if (sameRepoAll.length === 0) {
                    if (allPage.next === null && allPage.items.length < MAX_PAGE_SIZE) {
                      branches.set(branch, null);
                    }
                    return;
                  }
                  if (Option.isNone(defaultBranch)) {
                    // Cannot prove this branch is not the default branch; leave
                    // omitted rather than attaching a settled PR to main.
                    return;
                  }
                  const chosen = sameRepoAll[0];
                  branches.set(
                    branch,
                    chosen === undefined || branch === defaultBranch.value
                      ? null
                      : toLookupSummary(chosen),
                  );
                }),
              { concurrency: LOOKUP_CONCURRENCY, discard: true },
            );
          }

          return { numbers, branches } satisfies ProviderChangeRequestLookup;
        }),
      ),

    getChangeRequestActivity: (input) =>
      Effect.gen(function* () {
        // Bitbucket names who wrote a remark but never whether that is the
        // reader, so the account is read once and the comparison made here.
        // Scoped workspace/repository access tokens receive HTTP 403 from `/user`;
        // treat only HTTP 403 as an unknown viewer and propagate transient errors
        // so a `/user` outage cannot mislabel the viewer's own comments as
        // reviewer feedback.
        const viewer = yield* bitbucket.request({ method: "GET", path: "/user" }).pipe(
          Effect.map((response) => Option.some(response.body)),
          Effect.catchIf(
            (error) => isStatusError(error, 403),
            () => Effect.succeed(Option.none<string>()),
          ),
          Effect.mapError((error) => toProviderError("activity", error)),
          Effect.flatMap((maybeBody) => {
            if (Option.isNone(maybeBody)) {
              return Effect.succeed<string | null>(null);
            }
            const decoded = decodeBitbucketViewerJson(maybeBody.value);
            return Result.isSuccess(decoded)
              ? Effect.succeed(decoded.success)
              : Effect.fail(decodeError("activity", "user", decoded.failure));
          }),
        );
        return yield* withRepository("activity", input.repository, ({ path }) => {
          const target = pullRequestPath(path, input.number);
          return Effect.all(
            [
              // The verdicts ride on the pull request itself.
              read({
                operation: "activity",
                subject: "pull request",
                path: target,
                decode: (raw) => decodeBitbucketPullRequestJson(raw, viewer),
              }),
              readPagesUpToLimit<BitbucketRawComment>({
                operation: "activity",
                subject: "comments",
                path: `${target}/comments?pagelen=${MAX_PAGE_SIZE}`,
                maxPages: MAX_COMMENT_PAGES,
                decode: decodeBitbucketRawCommentsPageJson,
              }),
              read({
                operation: "activity",
                subject: "commits",
                path: `${target}/commits?pagelen=${MAX_PAGE_SIZE}`,
                decode: decodeBitbucketCommitsJson,
              }),
            ],
            { concurrency: 3 },
          ).pipe(
            Effect.map(([row, rawComments, commits]): PullRequestActivity => {
              const partitioned = partitionBitbucketComments(rawComments.items, viewer);
              return {
                comments: [...partitioned.comments, ...row.reviews].toSorted((left, right) =>
                  left.createdAt.localeCompare(right.createdAt),
                ),
                commits: commits.items,
                reviewThreads: partitioned.reviewThreads,
                reactions: [],
                ...(rawComments.truncated ? { truncated: true } : {}),
                viewerKnown: viewer !== null,
              };
            }),
          );
        });
      }),

    // `/diff` answers with the whole patch and pages nothing.
    getDiff: (input) =>
      withRepository("diff", input.repository, ({ path }) =>
        request({
          operation: "diff",
          method: "GET",
          path: `${pullRequestPath(path, input.number)}/diff`,
        }).pipe(
          Effect.map((response) => capPullRequestDiff({ patch: response.body, truncated: false })),
        ),
      ),

    runAction: (input) =>
      withRepository("runAction", input.repository, ({ path }) => {
        const target = pullRequestPath(path, input.number);
        // Only merge and close reach here: the provider declares nothing else,
        // and the service refuses an action the capabilities do not carry.
        if (input.action !== "merge") {
          return request({
            operation: "runAction",
            method: "POST",
            path: `${target}/decline`,
          }).pipe(Effect.asVoid);
        }
        return Effect.gen(function* () {
          const response = yield* request({
            operation: "runAction",
            method: "POST",
            path: `${target}/merge`,
            body: buildBitbucketMergeJson(input.mergeMethod, {
              ...(input.deleteBranch === undefined
                ? {}
                : { closeSourceBranch: input.deleteBranch }),
            }),
          });
          // Bitbucket can answer a synchronous merge request with HTTP 202 and
          // a task-status URL while finishing the merge asynchronously. Poll it
          // until completion so we never falsely report a pending task as merged.
          if (response.status === 202) {
            if (!response.location) {
              return yield* new PullRequestProviderError({
                provider: PROVIDER_KIND,
                operation: "runAction",
                reason: "failed",
                detail:
                  "Bitbucket accepted the merge asynchronously without a status URL. Refresh the pull request in a moment to confirm whether it merged.",
              });
            }
            const taskUrl = response.location;
            for (let attempt = 0; attempt < MAX_MERGE_TASK_POLLS; attempt += 1) {
              if (attempt > 0) {
                yield* Effect.sleep(MERGE_TASK_POLL_DELAY);
              }
              const task = yield* read({
                operation: "runAction",
                subject: "merge task status",
                path: taskUrl,
                decode: decodeBitbucketMergeTaskStatusJson,
              });
              if (task.merged) {
                return;
              }
              if (
                task.taskStatus !== null &&
                task.taskStatus !== "PENDING" &&
                task.taskStatus !== "IN_PROGRESS"
              ) {
                return yield* new PullRequestProviderError({
                  provider: PROVIDER_KIND,
                  operation: "runAction",
                  reason: "failed",
                  detail: `Bitbucket merge task ended with status ${task.taskStatus}.`,
                });
              }
            }
            return yield* new PullRequestProviderError({
              provider: PROVIDER_KIND,
              operation: "runAction",
              reason: "failed",
              detail:
                "Bitbucket is still processing the merge. Refresh the pull request in a moment to confirm whether it merged.",
            });
          }
        });
      }),

    comment: (input) =>
      withRepository("comment", input.repository, ({ path }) =>
        request({
          operation: "comment",
          method: "POST",
          path: `${pullRequestPath(path, input.number)}/comments`,
          body: buildBitbucketCommentJson(input.body),
        }).pipe(Effect.as({ url: null })),
      ),

    submitReview: (input) =>
      withRepository("submitReview", input.repository, ({ path }) =>
        Effect.gen(function* () {
          const target = pullRequestPath(path, input.number);
          // Bitbucket has no pending review, so a review is replayed as the
          // requests it is made of: the line comments, then the summary, then
          // the verdict. The verdict goes last so a review that fails part-way
          // is never left standing as an approval.
          yield* Effect.forEach(
            input.comments,
            (comment) =>
              request({
                operation: "submitReview",
                method: "POST",
                path: `${target}/comments`,
                body: buildBitbucketInlineCommentJson(comment),
              }),
            { discard: true },
          );
          if (input.body.trim().length > 0) {
            yield* request({
              operation: "submitReview",
              method: "POST",
              path: `${target}/comments`,
              body: buildBitbucketCommentJson(input.body),
            });
          }
          if (input.verdict === "approve") {
            yield* request({
              operation: "submitReview",
              method: "POST",
              path: `${target}/approve`,
            });
          }
          if (input.verdict === "request-changes") {
            yield* request({
              operation: "submitReview",
              method: "POST",
              path: `${target}/request-changes`,
            });
          }
          return { url: null };
        }),
      ),

    replyToThread: (input) =>
      withRepository("replyToThread", input.repository, ({ path }) =>
        request({
          operation: "replyToThread",
          method: "POST",
          path: `${pullRequestPath(path, input.number)}/comments`,
          body: buildBitbucketReplyJson({ parentId: input.threadId, body: input.body }),
        }).pipe(Effect.asVoid),
      ),

    setThreadResolution: (input) =>
      withRepository("setThreadResolution", input.repository, ({ path }) =>
        request({
          operation: "setThreadResolution",
          // Resolving is a sub-resource that is created and deleted, not a field.
          method: input.resolved ? "POST" : "DELETE",
          path: `${pullRequestPath(path, input.number)}/comments/${encodeURIComponent(
            input.threadId,
          )}/resolve`,
        }).pipe(Effect.asVoid),
      ),

    // Never called: `capabilities.reactions` is false, and the service refuses
    // without it. It exists because every provider answers the whole port.
    setReaction: () =>
      Effect.fail(
        new PullRequestProviderError({
          provider: PROVIDER_KIND,
          operation: "setReaction",
          reason: "failed",
          detail: "Bitbucket does not support reactions.",
        }),
      ),

    updateChangeRequest: (input) =>
      withRepository("update", input.repository, ({ path }) =>
        request({
          operation: "update",
          method: "PUT",
          path: pullRequestPath(path, input.number),
          body: buildBitbucketPullRequestUpdateJson({
            ...(input.title === undefined ? {} : { title: input.title }),
            ...(input.body === undefined ? {} : { body: input.body }),
          }),
        }).pipe(Effect.asVoid),
      ),

    // The kind is not read: Bitbucket keeps a pull request's remarks and its
    // line comments in one collection, and this endpoint rewrites either.
    updateComment: (input) =>
      withRepository("updateComment", input.repository, ({ path }) =>
        request({
          operation: "updateComment",
          method: "PUT",
          path: `${pullRequestPath(path, input.number)}/comments/${encodeURIComponent(
            input.commentId,
          )}`,
          body: buildBitbucketCommentJson(input.body),
        }).pipe(Effect.asVoid),
      ),

    // Users only: Bitbucket asks an account for a review, and has no group that
    // stands in for one on a pull request.
    listReviewerCandidates: (input) =>
      withRepository("reviewerCandidates", input.repository, ({ path, workspace }) =>
        Effect.all(
          [
            read({
              operation: "reviewerCandidates",
              subject: "pull request",
              path: pullRequestPath(path, input.number),
              decode: decodeBitbucketPullRequestJson,
            }),
            read({
              operation: "reviewerCandidates",
              subject: "workspace members",
              path: `/workspaces/${encodeURIComponent(workspace)}/members?pagelen=${MAX_PAGE_SIZE}`,
              decode: decodeBitbucketWorkspaceMembersJson,
            }),
          ],
          { concurrency: 2 },
        ).pipe(
          Effect.map(([row, members]) => {
            const requested = new Set(row.reviewers.map((reviewer) => reviewer.id));
            const author = row.author?.login.toLowerCase() ?? null;
            return {
              // The author is dropped rather than shown unusable: Bitbucket
              // refuses to make whoever opened a pull request its reviewer.
              candidates: members.items.flatMap((candidate) =>
                candidate.login.toLowerCase() === author
                  ? []
                  : [{ ...candidate, requested: requested.has(candidate.id) }],
              ),
            };
          }),
        ),
      ),

    setReviewerRequest: (input) =>
      withRepository("requestReviewers", input.repository, ({ path }) =>
        readPullRequest("requestReviewers", input).pipe(
          Effect.flatMap((row) =>
            request({
              operation: "requestReviewers",
              method: "PUT",
              path: pullRequestPath(path, input.number),
              body: buildBitbucketReviewersJson({
                current: row.reviewers.map((reviewer) => reviewer.id),
                reviewers: input.reviewers,
                requested: input.requested,
              }),
            }),
          ),
          Effect.asVoid,
        ),
      ),

    getRepositoryAccess: (input) =>
      withRepository("repository", input.repository, ({ path, workspace, slug, fullName }) =>
        Effect.all(
          [
            readWriteAccess("repository", { workspace, slug, fullName }),
            read({
              operation: "repository",
              subject: "repository",
              path,
              decode: decodeBitbucketRepositoryJson,
            }),
          ],
          { concurrency: 2 },
        ).pipe(
          Effect.map(([writeAccess, defaultBranch]) => ({
            writeAccess,
            mergeMethods: BITBUCKET_PULL_REQUEST_CAPABILITIES.mergeMethods,
            defaultBranch,
          })),
        ),
      ),
  };

  return provider;
});
