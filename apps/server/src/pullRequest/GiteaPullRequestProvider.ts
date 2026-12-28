import type * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import type * as Schema from "effect/Schema";
import type {
  PullRequestActivity,
  PullRequestCapabilities,
  PullRequestCheck,
  PullRequestReaction,
} from "@threadlines/contracts";
import { formatSchemaError } from "@threadlines/shared/schemaJson";

import { ServerSettingsService } from "../serverSettings.ts";
import {
  GiteaApi,
  normalizeGiteaAuthority,
  parseGiteaRepositorySlug,
  type GiteaApiError,
} from "../sourceControl/GiteaApi.ts";
import {
  aggregateGiteaReactions,
  applyGiteaBranchProtectionToChecks,
  buildGiteaCleanMergeMessage,
  buildGiteaConversationComments,
  buildGiteaMergeJson,
  buildGiteaReviewThreads,
  buildGiteaSubmitReviewJson,
  decodeGiteaBranchProtectionListJson,
  decodeGiteaCombinedStatusJson,
  decodeGiteaCommitsJson,
  decodeGiteaCompareBehindByJson,
  decodeGiteaIssueCommentsJson,
  decodeGiteaPullRequestJson,
  decodeGiteaPullRequestListJson,
  decodeGiteaReactionRowsJson,
  decodeGiteaRepositoryAccessJson,
  decodeGiteaReviewCommentsJson,
  decodeGiteaReviewerCandidatesJson,
  decodeGiteaReviewsJson,
  decodeGiteaRunPagesJson,
  decodeGiteaSingleIssueCommentJson,
  decodeGiteaViewerJson,
  deriveGiteaChecksState,
  doesGiteaCommentBelongToPullRequest,
  giteaRunPage,
  mergeGiteaRawChecks,
  parseGiteaNextLinkHeader,
  parseGiteaTotalCountHeader,
  resolveGiteaBranchProtectionForBranch,
  summarizeGiteaReviews,
  toGiteaReactionContent,
  toPullRequestCommit,
  type GiteaPullRequestRow,
  type GiteaRawCheck,
  type GiteaReactionRow,
  type GiteaReviewCommentRow,
  type GiteaReviewRow,
} from "./giteaPullRequest.ts";
import { capPullRequestDiff } from "./pullRequestDiff.ts";
import {
  PullRequestProviderError,
  type ProviderChangeRequest,
  type ProviderChangeRequestLookup,
  type ProviderChangeRequestSummary,
  type ProviderRepositoryRef,
  type PullRequestProviderApi,
} from "./PullRequestProvider.ts";

const PROVIDER_KIND = "gitea" as const;
const MAX_PAGE_SIZE = 50;
const MAX_LIST_PAGES = 10;
const MAX_MERGED_LIST_PAGES = 20;
const MAX_LOOKUP_PAGES = 10;
const MAX_STATUS_PAGES = 10;
const MAX_RUN_IDS = 500;
/** How long until a run the host didn't list is looked for again. */
const RUN_ID_RETRY_MS = 60_000;
const MAX_COMMENT_PAGES = 20;
const MAX_REVIEW_PAGES = 10;
const MAX_COMMIT_PAGES = 10;
const MAX_REACTION_PAGES = 5;
const MAX_REVIEWS_WITH_COMMENTS = 40;
const MAX_COMMENT_REACTION_FETCHES = 40;
const LOOKUP_CONCURRENCY = 4;
const REACTION_CONCURRENCY = 6;
const POSITIVE_INT_ID_PATTERN = /^[1-9]\d*$/u;

/**
 * Everything Gitea, Forgejo, and Codeberg support over REST API v1.
 *
 * - Draft toggling is omitted because Gitea REST v1 has no dedicated draft
 *   toggle endpoint and depends on instance-configured WIP title prefixes.
 * - Inline thread replies and thread resolution are omitted because Gitea REST
 *   v1 has no thread-resolution endpoint, and posting a reply via
 *   `POST /pulls/{index}/reviews` also publishes any pending review drafts.
 * - Inline review comment edits are disabled (`edit.reviewComment: false`)
 *   because `PATCH /issues/comments/{id}` only edits standard issue comments.
 */
export const GITEA_PULL_REQUEST_CAPABILITIES: PullRequestCapabilities = {
  diff: true,
  comment: true,
  actions: ["merge", "close", "reopen", "update-branch"],
  mergeMethods: ["merge", "squash", "rebase"],
  updateMethods: ["merge", "rebase"],
  reactions: true,
  review: {
    inlineComment: true,
    reply: false,
    resolve: false,
    verdicts: ["comment", "approve", "request-changes"],
  },
  reviewers: { request: true, listCandidates: true },
  edit: { pullRequest: true, comment: true, reviewComment: false },
};

export function classifyGiteaFailure(error: GiteaApiError): PullRequestProviderError["reason"] {
  if (error.status === 401 || /not signed in to gitea\/forgejo host/iu.test(error.detail)) {
    return "unauthenticated";
  }
  if (error.status === 429) {
    return "rate-limited";
  }
  return "failed";
}

function toProviderError(operation: string, error: GiteaApiError): PullRequestProviderError {
  return new PullRequestProviderError({
    provider: PROVIDER_KIND,
    operation,
    reason: classifyGiteaFailure(error),
    detail: error.detail,
  });
}

function decodeError(
  operation: string,
  subject: string,
  failure: Cause.Cause<Schema.SchemaError>,
): PullRequestProviderError {
  return new PullRequestProviderError({
    provider: PROVIDER_KIND,
    operation,
    reason: "failed",
    detail: `Gitea returned invalid ${subject} JSON: ${formatSchemaError(failure)}`,
  });
}

function unsupported(operation: string, detail: string) {
  return Effect.fail(
    new PullRequestProviderError({
      provider: PROVIDER_KIND,
      operation,
      reason: "failed",
      detail,
    }),
  );
}

function toChangeRequest(row: GiteaPullRequestRow): ProviderChangeRequest {
  return {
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
    ...(row.settledAt === undefined ? {} : { settledAt: row.settledAt }),
    ...(row.mergeCommitShas === undefined ? {} : { mergeCommitShas: row.mergeCommitShas }),
    reviewRequestedLogins: row.reviewRequestedLogins,
    labels: row.labels,
    mergeability: row.mergeability,
    ...(row.headSha === undefined ? {} : { headSha: row.headSha }),
    ...(row.isCrossRepository === undefined ? {} : { isCrossRepository: row.isCrossRepository }),
  };
}

function toLookupSummary(row: GiteaPullRequestRow): ProviderChangeRequestSummary {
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
    ...(row.settledAt === undefined ? {} : { settledAt: row.settledAt }),
    ...(row.isCrossRepository === undefined ? {} : { isCrossRepository: row.isCrossRepository }),
  };
}

function replacePageParam(path: string, nextPage: number): string {
  if (/([?&])page=\d+/iu.test(path)) {
    return path.replace(/([?&])page=\d+/iu, `$1page=${nextPage}`);
  }
  return `${path}${path.includes("?") ? "&" : "?"}page=${nextPage}`;
}

function resolveNextPagePath(input: {
  readonly currentPath: string;
  readonly currentPage: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly pageItemCount: number;
  readonly totalCollected: number;
  readonly explicitTotalCount?: number;
}): string | null {
  const fromLink = parseGiteaNextLinkHeader(input.headers.link);
  if (fromLink !== null) {
    return fromLink;
  }
  const totalCount =
    parseGiteaTotalCountHeader(input.headers["x-total-count"]) ??
    (input.explicitTotalCount !== undefined && input.explicitTotalCount > 0
      ? input.explicitTotalCount
      : null);
  if (totalCount !== null && input.totalCollected < totalCount && input.pageItemCount > 0) {
    return replacePageParam(input.currentPath, input.currentPage + 1);
  }
  return null;
}

function extractOptionalHtmlUrl(rawBody: string): string | null {
  try {
    const parsed = JSON.parse(rawBody) as { html_url?: unknown };
    return typeof parsed.html_url === "string" && parsed.html_url.trim().length > 0
      ? parsed.html_url.trim()
      : null;
  } catch {
    return null;
  }
}

export const make = Effect.fn("makeGiteaPullRequestProvider")(function* () {
  const gitea = yield* GiteaApi;
  /** A run's id by its host and page. Null, for one the host didn't list, holds until its time. */
  const runIds = new Map<string, { readonly runId: string | null; readonly until: number }>();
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

  const requireHost = (
    operation: string,
    rawHost: string | undefined,
  ): Effect.Effect<string, PullRequestProviderError> => {
    const authority = normalizeGiteaAuthority(rawHost);
    return authority !== null
      ? Effect.succeed(authority)
      : Effect.fail(
          new PullRequestProviderError({
            provider: PROVIDER_KIND,
            operation,
            reason: "failed",
            detail: "A concrete Gitea/Forgejo host is required.",
          }),
        );
  };

  const withRepository = <A>(
    operation: string,
    input: Pick<ProviderRepositoryRef, "host" | "repository">,
    use: (resolved: {
      readonly host: string;
      readonly owner: string;
      readonly repo: string;
      readonly repoPath: string;
    }) => Effect.Effect<A, PullRequestProviderError>,
  ) =>
    requireHost(operation, input.host).pipe(
      Effect.flatMap((host) => {
        const slug = parseGiteaRepositorySlug(input.repository);
        if (slug === null) {
          return Effect.fail(
            new PullRequestProviderError({
              provider: PROVIDER_KIND,
              operation,
              reason: "failed",
              detail: "Gitea repositories are addressed as owner/repository.",
            }),
          );
        }
        return use({
          host,
          owner: slug.owner,
          repo: slug.repo,
          repoPath: `/repos/${encodeURIComponent(slug.owner)}/${encodeURIComponent(slug.repo)}`,
        });
      }),
    );

  const request = (input: {
    readonly operation: string;
    readonly host: string;
    readonly method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
    readonly path: string;
    readonly body?: string;
    readonly accept?: string;
  }) =>
    gitea
      .request({
        host: input.host,
        method: input.method,
        path: input.path,
        ...(input.body === undefined ? {} : { body: input.body }),
        ...(input.accept === undefined ? {} : { accept: input.accept }),
      })
      .pipe(Effect.mapError((error) => toProviderError(input.operation, error)));

  const readJson = <A>(input: {
    readonly operation: string;
    readonly subject: string;
    readonly host: string;
    readonly path: string;
    readonly decode: (raw: string) => Result.Result<A, Cause.Cause<Schema.SchemaError>>;
  }) =>
    request({
      operation: input.operation,
      host: input.host,
      method: "GET",
      path: input.path,
    }).pipe(
      Effect.flatMap((response) => {
        const decoded = input.decode(response.body);
        return Result.isSuccess(decoded)
          ? Effect.succeed({ data: decoded.success, headers: response.headers })
          : Effect.fail(decodeError(input.operation, input.subject, decoded.failure));
      }),
    );

  const readPaginatedArray = <A>(input: {
    readonly operation: string;
    readonly subject: string;
    readonly host: string;
    readonly path: string;
    readonly maxPages: number;
    readonly decode: (
      raw: string,
    ) => Result.Result<ReadonlyArray<A>, Cause.Cause<Schema.SchemaError>>;
  }) =>
    Effect.gen(function* () {
      const items: A[] = [];
      let nextPath: string | null = input.path;
      let pagesRead = 0;
      while (nextPath !== null && pagesRead < input.maxPages) {
        const currentPath: string = nextPath;
        const page = yield* readJson({
          operation: input.operation,
          subject: input.subject,
          host: input.host,
          path: currentPath,
          decode: input.decode,
        });
        items.push(...page.data);
        pagesRead += 1;
        nextPath = resolveNextPagePath({
          currentPath,
          currentPage: pagesRead,
          headers: page.headers,
          pageItemCount: page.data.length,
          totalCollected: items.length,
        });
      }
      return { items, truncated: nextPath !== null };
    });

  const readViewer = (operation: string, rawHost: string | undefined) =>
    requireHost(operation, rawHost).pipe(
      Effect.flatMap((host) =>
        readJson({
          operation,
          subject: "user",
          host,
          path: "/user",
          decode: decodeGiteaViewerJson,
        }),
      ),
      Effect.map(({ data }) => data),
    );

  const readPullRequest = (
    operation: string,
    resolved: { readonly host: string; readonly repoPath: string },
    number: number,
  ) =>
    readJson({
      operation,
      subject: "pull request",
      host: resolved.host,
      path: `${resolved.repoPath}/pulls/${number}`,
      decode: decodeGiteaPullRequestJson,
    }).pipe(
      Effect.flatMap(({ data }) =>
        data !== null
          ? Effect.succeed(data)
          : Effect.fail(
              new PullRequestProviderError({
                provider: PROVIDER_KIND,
                operation,
                reason: "failed",
                detail: `Gitea pull request #${number} is missing required branch details.`,
              }),
            ),
      ),
    );

  const readCommitChecks = (input: {
    readonly operation: string;
    readonly host: string;
    readonly repoPath: string;
    readonly headSha: string;
  }) =>
    Effect.gen(function* () {
      const pages: ReadonlyArray<GiteaRawCheck>[] = [];
      let nextPath: string | null =
        `${input.repoPath}/commits/${encodeURIComponent(input.headSha)}/status?limit=${MAX_PAGE_SIZE}&page=1`;
      let pagesRead = 0;
      let rawCount = 0;
      while (nextPath !== null && pagesRead < MAX_STATUS_PAGES) {
        const currentPath: string = nextPath;
        const page = yield* readJson({
          operation: input.operation,
          subject: "commit status",
          host: input.host,
          path: currentPath,
          decode: (raw) => decodeGiteaCombinedStatusJson(raw, input.host),
        });
        pages.push(page.data.checks);
        rawCount += page.data.checks.length;
        pagesRead += 1;
        nextPath = resolveNextPagePath({
          currentPath,
          currentPage: pagesRead,
          headers: page.headers,
          pageItemCount: page.data.checks.length,
          totalCollected: rawCount,
          explicitTotalCount: page.data.totalCount,
        });
      }
      return {
        checks: mergeGiteaRawChecks(pages),
        truncated: nextPath !== null,
      };
    });

  /** Which run each check is of, so its jobs can be read in place. */
  const withRuns = (input: {
    readonly host: string;
    readonly repoPath: string;
    readonly headSha: string;
    readonly checks: ReadonlyArray<PullRequestCheck>;
  }) =>
    Effect.gen(function* () {
      const { host, checks } = input;
      const keyOf = (check: PullRequestCheck) => {
        const page = giteaRunPage(check.url);
        return page !== null && check.url?.startsWith(`https://${host}/`) ? `${host}${page}` : null;
      };
      const keys = new Set(checks.flatMap((check) => keyOf(check) ?? []));
      const now = yield* Clock.currentTimeMillis;
      if ([...keys].some((key) => (runIds.get(key)?.until ?? 0) <= now)) {
        const answer = yield* gitea
          .request({
            host,
            method: "GET",
            path: `${input.repoPath}/actions/runs?head_sha=${encodeURIComponent(input.headSha)}&limit=${MAX_PAGE_SIZE}`,
          })
          .pipe(
            Effect.map(({ body }) => body),
            // An older server has no list of runs.
            Effect.catch((error) =>
              error.status === 404 ? Effect.succeed('{"workflow_runs":[]}') : Effect.fail(error),
            ),
          );
        const found = yield* Effect.fromResult(decodeGiteaRunPagesJson(answer));
        for (const key of keys) {
          const runId = found.get(key.slice(host.length)) ?? runIds.get(key)?.runId ?? null;
          runIds.delete(key);
          runIds.set(key, {
            runId,
            until: runId === null ? now + RUN_ID_RETRY_MS : Number.POSITIVE_INFINITY,
          });
        }
        for (const oldest of runIds.keys()) {
          if (runIds.size <= MAX_RUN_IDS) break;
          runIds.delete(oldest);
        }
      }
      return checks.map((check): PullRequestCheck => {
        const runId = runIds.get(keyOf(check) ?? "")?.runId ?? null;
        return runId === null ? check : { ...check, ci: { runId, jobId: null } };
      });
    }).pipe(Effect.orElseSucceed(() => input.checks));

  const readAllReviewCommentsForPullRequest = (input: {
    readonly operation: string;
    readonly host: string;
    readonly repoPath: string;
    readonly number: number;
    readonly reviews: ReadonlyArray<GiteaReviewRow>;
  }) =>
    Effect.gen(function* () {
      const reviewsWithComments = input.reviews.filter(
        (review) => review.commentsCount > 0 && review.rawState !== "PENDING",
      );
      const truncated = reviewsWithComments.length > MAX_REVIEWS_WITH_COMMENTS;
      const selected = reviewsWithComments.slice(0, MAX_REVIEWS_WITH_COMMENTS);
      const chunks = yield* Effect.forEach(
        selected,
        (review) =>
          readJson({
            operation: input.operation,
            subject: "review comments",
            host: input.host,
            path: `${input.repoPath}/pulls/${input.number}/reviews/${review.id}/comments`,
            decode: decodeGiteaReviewCommentsJson,
          }).pipe(Effect.map(({ data }) => data)),
        { concurrency: LOOKUP_CONCURRENCY },
      );
      const comments: GiteaReviewCommentRow[] = [];
      for (const chunk of chunks) {
        comments.push(...chunk);
      }
      return { comments, truncated };
    });

  const verifyCommentBelongsToPullRequest = (input: {
    readonly operation: string;
    readonly host: string;
    readonly owner: string;
    readonly repo: string;
    readonly repoPath: string;
    readonly number: number;
    readonly commentId: string;
    readonly allowReviewComment: boolean;
  }) =>
    Effect.gen(function* () {
      if (!POSITIVE_INT_ID_PATTERN.test(input.commentId)) {
        return yield* new PullRequestProviderError({
          provider: PROVIDER_KIND,
          operation: input.operation,
          reason: "failed",
          detail: "That comment cannot be updated or reacted to on Gitea.",
        });
      }
      const response = yield* request({
        operation: input.operation,
        host: input.host,
        method: "GET",
        path: `${input.repoPath}/issues/comments/${input.commentId}`,
      });
      if (response.status === 200) {
        const decoded = decodeGiteaSingleIssueCommentJson(response.body);
        if (Result.isFailure(decoded)) {
          return yield* decodeError(input.operation, "issue comment", decoded.failure);
        }
        if (
          !doesGiteaCommentBelongToPullRequest(decoded.success, {
            owner: input.owner,
            repo: input.repo,
            number: input.number,
          })
        ) {
          return yield* new PullRequestProviderError({
            provider: PROVIDER_KIND,
            operation: input.operation,
            reason: "failed",
            detail: "Comment does not belong to this pull request.",
          });
        }
        return;
      }
      // Gitea returns 204 No Content from GET /issues/comments/{id} for inline
      // code review comments (CommentTypeCode). Only reactions support them;
      // confirm membership against this pull request's own review comments.
      if (response.status === 204 && input.allowReviewComment) {
        const numericId = Number(input.commentId);
        const reviews = yield* readPaginatedArray({
          operation: input.operation,
          subject: "reviews",
          host: input.host,
          path: `${input.repoPath}/pulls/${input.number}/reviews?limit=${MAX_PAGE_SIZE}&page=1`,
          maxPages: MAX_REVIEW_PAGES,
          decode: decodeGiteaReviewsJson,
        });
        const reviewComments = yield* readAllReviewCommentsForPullRequest({
          operation: input.operation,
          host: input.host,
          repoPath: input.repoPath,
          number: input.number,
          reviews: reviews.items,
        });
        if (reviewComments.comments.some((comment) => comment.id === numericId)) {
          return;
        }
      }
      return yield* new PullRequestProviderError({
        provider: PROVIDER_KIND,
        operation: input.operation,
        reason: "failed",
        detail: "Comment does not belong to this pull request.",
      });
    });

  return {
    kind: PROVIDER_KIND,
    capabilities: GITEA_PULL_REQUEST_CAPABILITIES,

    getViewer: (input) => readViewer("getViewer", input.host),

    getRepositoryAccess: (input) =>
      withRepository("getRepositoryAccess", input, ({ host, repoPath }) =>
        readJson({
          operation: "getRepositoryAccess",
          subject: "repository",
          host,
          path: repoPath,
          decode: decodeGiteaRepositoryAccessJson,
        }).pipe(Effect.map(({ data }) => data)),
      ),

    listChangeRequests: (input) =>
      withRepository("list", input, ({ host, repoPath }) =>
        Effect.gen(function* () {
          const queryState = input.state === "open" ? "open" : "closed";
          const limit = Math.max(1, input.limit);
          const matched: ProviderChangeRequest[] = [];
          let nextPath: string | null =
            `${repoPath}/pulls?state=${queryState}&sort=recentupdate&limit=${MAX_PAGE_SIZE}&page=1`;
          let pagesRead = 0;
          let totalSeen = 0;
          while (nextPath !== null && matched.length < limit && pagesRead < MAX_LIST_PAGES) {
            const currentPath: string = nextPath;
            const page = yield* readJson({
              operation: "list",
              subject: "pull request list",
              host,
              path: currentPath,
              decode: decodeGiteaPullRequestListJson,
            });
            pagesRead += 1;
            totalSeen += page.data.length;
            for (const row of page.data) {
              if (row.state === input.state) {
                matched.push(toChangeRequest(row));
                if (matched.length >= limit) {
                  break;
                }
              }
            }
            nextPath = resolveNextPagePath({
              currentPath,
              currentPage: pagesRead,
              headers: page.headers,
              pageItemCount: page.data.length,
              totalCollected: totalSeen,
            });
          }
          return matched;
        }),
      ),

    // Gitea cannot filter by time or base, so this reads back from the latest
    // update until one from before the span: nothing further back merged in it.
    listMergedChangeRequests: (input) =>
      withRepository("list", input, ({ host, repoPath }) =>
        Effect.gen(function* () {
          const sinceMs = Date.parse(input.mergedSince);
          const rows: ProviderChangeRequest[] = [];
          let nextPath: string | null =
            `${repoPath}/pulls?state=closed&sort=recentupdate&limit=${MAX_PAGE_SIZE}&page=1`;
          let totalSeen = 0;
          for (let pagesRead = 1; nextPath !== null; pagesRead += 1) {
            if (rows.length >= input.limit || pagesRead > MAX_MERGED_LIST_PAGES) {
              return { rows, capped: true };
            }
            const currentPath: string = nextPath;
            const page = yield* readJson({
              operation: "list",
              subject: "pull request list",
              host,
              path: currentPath,
              decode: decodeGiteaPullRequestListJson,
            });
            totalSeen += page.data.length;
            for (const row of page.data) {
              if (Date.parse(row.updatedAt) < sinceMs) return { rows, capped: false };
              if (row.state === "merged" && row.baseBranch === input.baseBranch) {
                rows.push(toChangeRequest(row));
              }
            }
            nextPath = resolveNextPagePath({
              currentPath,
              currentPage: pagesRead,
              headers: page.headers,
              pageItemCount: page.data.length,
              totalCollected: totalSeen,
            });
          }
          return { rows, capped: false };
        }),
      ),

    lookupChangeRequests: (input) =>
      withRepository("lookup", input, ({ host, repoPath }) =>
        Effect.gen(function* () {
          const numbers = new Map<number, ProviderChangeRequestSummary | null>();
          const branches = new Map<string, ProviderChangeRequestSummary | null>();

          const uniqueNumbers = [...new Set(input.numbers)];
          if (uniqueNumbers.length > 0) {
            yield* Effect.forEach(
              uniqueNumbers,
              (number) =>
                gitea
                  .request({
                    host,
                    method: "GET",
                    path: `${repoPath}/pulls/${number}`,
                  })
                  .pipe(
                    Effect.flatMap((response) => {
                      const decoded = decodeGiteaPullRequestJson(response.body);
                      if (Result.isFailure(decoded) || decoded.success === null) {
                        return Effect.void;
                      }
                      numbers.set(number, toLookupSummary(decoded.success));
                      return Effect.void;
                    }),
                    Effect.catch((error) => {
                      if (error.status === 404) {
                        numbers.set(number, null);
                      }
                      return Effect.void;
                    }),
                  ),
              { concurrency: LOOKUP_CONCURRENCY, discard: true },
            );
          }

          const uniqueBranches = [...new Set(input.branches)];
          if (uniqueBranches.length > 0) {
            const defaultBranch = yield* readJson({
              operation: "lookup",
              subject: "repository",
              host,
              path: repoPath,
              decode: decodeGiteaRepositoryAccessJson,
            }).pipe(
              Effect.map(({ data }) => Option.fromNullishOr(data.defaultBranch)),
              Effect.catch(() => Effect.succeed(Option.none<string>())),
            );

            const wanted = new Set(uniqueBranches);
            const openScan = yield* readPaginatedArray({
              operation: "lookup",
              subject: "open pull requests",
              host,
              path: `${repoPath}/pulls?state=open&sort=recentupdate&limit=${MAX_PAGE_SIZE}&page=1`,
              maxPages: MAX_LOOKUP_PAGES,
              decode: decodeGiteaPullRequestListJson,
            });
            for (const row of openScan.items) {
              if (row.isCrossRepository !== false) {
                continue;
              }
              if (wanted.has(row.headBranch) && !branches.has(row.headBranch)) {
                branches.set(row.headBranch, toLookupSummary(row));
              }
            }

            if (!openScan.truncated) {
              const remainingForClosed: string[] = [];
              for (const branch of uniqueBranches) {
                if (branches.has(branch)) {
                  continue;
                }
                if (Option.isSome(defaultBranch) && branch === defaultBranch.value) {
                  branches.set(branch, null);
                  continue;
                }
                // Only look up settled PRs when defaultBranch is proven; otherwise
                // leave omitted rather than attaching a historical PR to main.
                if (Option.isSome(defaultBranch)) {
                  remainingForClosed.push(branch);
                }
              }

              if (remainingForClosed.length > 0) {
                const closedWanted = new Set(remainingForClosed);
                const closedScan = yield* readPaginatedArray({
                  operation: "lookup",
                  subject: "closed pull requests",
                  host,
                  path: `${repoPath}/pulls?state=closed&sort=recentupdate&limit=${MAX_PAGE_SIZE}&page=1`,
                  maxPages: MAX_LOOKUP_PAGES,
                  decode: decodeGiteaPullRequestListJson,
                });
                for (const row of closedScan.items) {
                  if (row.isCrossRepository !== false) {
                    continue;
                  }
                  if (closedWanted.has(row.headBranch) && !branches.has(row.headBranch)) {
                    branches.set(row.headBranch, toLookupSummary(row));
                  }
                }
                if (!closedScan.truncated) {
                  for (const branch of remainingForClosed) {
                    if (!branches.has(branch)) {
                      branches.set(branch, null);
                    }
                  }
                }
              }
            }
          }

          return { numbers, branches } satisfies ProviderChangeRequestLookup;
        }),
      ),

    getChangeRequest: (input) =>
      withRepository("detail", input, ({ host, repoPath }) =>
        Effect.gen(function* () {
          const row = yield* readPullRequest("detail", { host, repoPath }, input.number);

          const { headSha } = row;
          const checksEffect =
            headSha === undefined
              ? Effect.succeed({
                  checks: [] as ReturnType<typeof mergeGiteaRawChecks>,
                  truncated: false,
                })
              : readCommitChecks({
                  operation: "detail",
                  host,
                  repoPath,
                  headSha,
                }).pipe(
                  Effect.flatMap((result) =>
                    withRuns({ host, repoPath, headSha, checks: result.checks }).pipe(
                      Effect.map((checks) => ({ ...result, checks })),
                    ),
                  ),
                  input.fresh === true
                    ? Effect.flatMap((result) =>
                        result.truncated
                          ? Effect.fail(
                              new PullRequestProviderError({
                                provider: PROVIDER_KIND,
                                operation: "detail",
                                reason: "failed",
                                detail: `Gitea commit statuses exceeded the ${MAX_STATUS_PAGES}-page limit.`,
                              }),
                            )
                          : Effect.succeed(result),
                      )
                    : Effect.catch(() =>
                        Effect.succeed({
                          checks: [] as ReturnType<typeof mergeGiteaRawChecks>,
                          truncated: false,
                        }),
                      ),
                );

          const reviewsEffect = readPaginatedArray({
            operation: "detail",
            subject: "reviews",
            host,
            path: `${repoPath}/pulls/${input.number}/reviews?limit=${MAX_PAGE_SIZE}&page=1`,
            maxPages: MAX_REVIEW_PAGES,
            decode: decodeGiteaReviewsJson,
          }).pipe(
            Effect.map((result) => result.items),
            Effect.catch(() => Effect.succeed([] as ReadonlyArray<GiteaReviewRow>)),
          );

          const behindByEffect =
            row.headSha !== undefined && row.baseSha !== undefined
              ? readJson({
                  operation: "detail",
                  subject: "branch comparison",
                  host,
                  path: `${repoPath}/compare/${encodeURIComponent(row.headSha)}...${encodeURIComponent(row.baseSha)}`,
                  decode: decodeGiteaCompareBehindByJson,
                }).pipe(
                  Effect.map(({ data }) => data),
                  Effect.catch(() => Effect.succeed(null)),
                )
              : Effect.succeed(null);

          const protectionEffect = readJson({
            operation: "detail",
            subject: "branch protection",
            host,
            path: `${repoPath}/branch_protections`,
            decode: decodeGiteaBranchProtectionListJson,
          }).pipe(
            Effect.map(({ data }) => resolveGiteaBranchProtectionForBranch(data, row.baseBranch)),
            Effect.catch(() => Effect.succeed(null)),
          );

          const [rawChecksResult, reviews, behindBy, protection] = yield* Effect.all(
            [checksEffect, reviewsEffect, behindByEffect, protectionEffect],
            { concurrency: 4 },
          );

          const checks = applyGiteaBranchProtectionToChecks(rawChecksResult.checks, protection);
          const derivedChecksState = deriveGiteaChecksState(checks);
          // Never report a green rollup when status pagination was truncated
          // before reading every page.
          const checksState =
            rawChecksResult.truncated && derivedChecksState === "success"
              ? undefined
              : derivedChecksState;
          const { reviewers, reviewDecision } = summarizeGiteaReviews({
            requestedReviewers: row.requestedReviewers,
            reviews,
          });
          const baseComparison =
            behindBy === null ? "unknown" : behindBy > 0 ? "behind" : "up-to-date";

          return {
            ...toChangeRequest(row),
            body: row.body,
            changedFiles: row.changedFiles,
            mergeability: row.mergeability,
            mergedAt: row.mergedAt,
            closedAt: row.closedAt,
            reviewers,
            ...(reviewDecision === undefined ? {} : { reviewDecision }),
            checks,
            ...(checksState === undefined ? {} : { checksState }),
            baseComparison,
            behindBy,
            ...(protection?.blockOnOutdatedBranch === true ? { requiresUpToDateBranch: true } : {}),
          };
        }),
      ),

    getChangeRequestActivity: (input) =>
      withRepository("activity", input, ({ host, repoPath }) =>
        Effect.gen(function* () {
          const [viewer, issueCommentsPage, reviewsPage, commitsPage, prReactionRows] =
            yield* Effect.all(
              [
                readViewer("activity", host).pipe(Effect.catch(() => Effect.succeed(null))),
                readPaginatedArray({
                  operation: "activity",
                  subject: "issue comments",
                  host,
                  path: `${repoPath}/issues/${input.number}/comments?limit=${MAX_PAGE_SIZE}&page=1`,
                  maxPages: MAX_COMMENT_PAGES,
                  decode: decodeGiteaIssueCommentsJson,
                }),
                readPaginatedArray({
                  operation: "activity",
                  subject: "reviews",
                  host,
                  path: `${repoPath}/pulls/${input.number}/reviews?limit=${MAX_PAGE_SIZE}&page=1`,
                  maxPages: MAX_REVIEW_PAGES,
                  decode: decodeGiteaReviewsJson,
                }),
                readPaginatedArray({
                  operation: "activity",
                  subject: "commits",
                  host,
                  path: `${repoPath}/pulls/${input.number}/commits?limit=${MAX_PAGE_SIZE}&page=1`,
                  maxPages: MAX_COMMIT_PAGES,
                  decode: decodeGiteaCommitsJson,
                }),
                readPaginatedArray({
                  operation: "activity",
                  subject: "reactions",
                  host,
                  path: `${repoPath}/issues/${input.number}/reactions?limit=${MAX_PAGE_SIZE}&page=1`,
                  maxPages: MAX_REACTION_PAGES,
                  decode: decodeGiteaReactionRowsJson,
                }).pipe(
                  Effect.map((result) => result.items),
                  Effect.catch(() => Effect.succeed([] as ReadonlyArray<GiteaReactionRow>)),
                ),
              ],
              { concurrency: 5 },
            );

          const resolvedPrReactions: ReadonlyArray<PullRequestReaction> = aggregateGiteaReactions(
            prReactionRows,
            viewer,
          );

          const reviewCommentsResult = yield* readAllReviewCommentsForPullRequest({
            operation: "activity",
            host,
            repoPath,
            number: input.number,
            reviews: reviewsPage.items,
          });

          const commentIdsForReactions: number[] = [];
          for (const comment of issueCommentsPage.items) {
            commentIdsForReactions.push(comment.id);
          }
          for (const comment of reviewCommentsResult.comments) {
            commentIdsForReactions.push(comment.id);
          }
          const uniqueReactionTargetIds = [...new Set(commentIdsForReactions)].slice(
            -MAX_COMMENT_REACTION_FETCHES,
          );
          const reactionsByCommentId = new Map<number, ReadonlyArray<PullRequestReaction>>();
          if (uniqueReactionTargetIds.length > 0) {
            yield* Effect.forEach(
              uniqueReactionTargetIds,
              (commentId) =>
                readPaginatedArray({
                  operation: "activity",
                  subject: "comment reactions",
                  host,
                  path: `${repoPath}/issues/comments/${commentId}/reactions?limit=${MAX_PAGE_SIZE}&page=1`,
                  maxPages: MAX_REACTION_PAGES,
                  decode: decodeGiteaReactionRowsJson,
                }).pipe(
                  Effect.map(({ items }) => {
                    const aggregated = aggregateGiteaReactions(items, viewer);
                    if (aggregated.length > 0) {
                      reactionsByCommentId.set(commentId, aggregated);
                    }
                  }),
                  Effect.catch(() => Effect.void),
                ),
              { concurrency: REACTION_CONCURRENCY, discard: true },
            );
          }

          const comments = buildGiteaConversationComments({
            issueComments: issueCommentsPage.items,
            reviews: reviewsPage.items,
            viewer,
            reactionsByCommentId,
          });
          const reviewThreads = buildGiteaReviewThreads({
            comments: reviewCommentsResult.comments,
            viewer,
            reactionsByCommentId,
          });
          const truncated =
            issueCommentsPage.truncated ||
            reviewsPage.truncated ||
            commitsPage.truncated ||
            reviewCommentsResult.truncated;

          return {
            comments,
            commits: commitsPage.items.map(toPullRequestCommit),
            reviewThreads,
            reactions: resolvedPrReactions,
            ...(truncated ? { truncated: true } : {}),
            viewerKnown: viewer !== null,
          } satisfies PullRequestActivity;
        }),
      ),

    getDiff: (input) =>
      withRepository("diff", input, ({ host, repoPath }) =>
        Effect.gen(function* () {
          const [diffResponse, headSha] = yield* Effect.all(
            [
              request({
                operation: "diff",
                host,
                method: "GET",
                path: `${repoPath}/pulls/${input.number}.diff`,
                accept: "text/plain",
              }),
              readPullRequest("diff", { host, repoPath }, input.number).pipe(
                Effect.map((row) => row.headSha),
                Effect.catch(() => Effect.succeed(undefined)),
              ),
            ],
            { concurrency: 2 },
          );
          const capped = capPullRequestDiff({ patch: diffResponse.body, truncated: false });
          return {
            ...capped,
            ...(headSha === undefined ? {} : { headSha }),
          };
        }),
      ),

    runAction: (input) =>
      withRepository("runAction", input, ({ host, repoPath }) => {
        const prPath = `${repoPath}/pulls/${input.number}`;
        switch (input.action) {
          case "close":
          case "reopen":
            return request({
              operation: "runAction",
              host,
              method: "PATCH",
              path: prPath,
              body: JSON.stringify({ state: input.action === "close" ? "closed" : "open" }),
            }).pipe(Effect.asVoid);

          case "update-branch": {
            const style =
              input.updateMethod === "rebase"
                ? "rebase"
                : input.updateMethod === "merge"
                  ? "merge"
                  : null;
            return request({
              operation: "runAction",
              host,
              method: "POST",
              path: style === null ? `${prPath}/update` : `${prPath}/update?style=${style}`,
            }).pipe(Effect.asVoid);
          }

          case "merge":
            return Effect.gen(function* () {
              const mergeMethod = input.mergeMethod ?? "merge";
              const stripCredits =
                input.removeAgentCreditsOnMerge ?? (yield* shouldStripAiCoAuthorTrailersOnMerge);
              let cleanMessage: { readonly title: string; readonly message: string } | null = null;
              if (stripCredits && mergeMethod !== "rebase") {
                const pr = yield* readPullRequest("runAction", { host, repoPath }, input.number);
                const commitsPage =
                  mergeMethod === "squash"
                    ? yield* readPaginatedArray({
                        operation: "runAction",
                        subject: "commits",
                        host,
                        path: `${prPath}/commits?limit=${MAX_PAGE_SIZE}&page=1`,
                        maxPages: MAX_COMMIT_PAGES,
                        decode: decodeGiteaCommitsJson,
                      })
                    : { items: [], truncated: false };
                if (commitsPage.truncated) {
                  return yield* new PullRequestProviderError({
                    provider: PROVIDER_KIND,
                    operation: "runAction",
                    reason: "failed",
                    detail:
                      "This pull request has too many commits to safely rewrite the squash commit message without dropping commit history.",
                  });
                }
                cleanMessage = buildGiteaCleanMergeMessage({
                  mergeMethod,
                  number: input.number,
                  title: pr.title,
                  body: pr.body,
                  headBranch: pr.headBranch,
                  baseBranch: pr.baseBranch,
                  commits: commitsPage.items,
                });
              }
              yield* request({
                operation: "runAction",
                host,
                method: "POST",
                path: `${prPath}/merge`,
                body: buildGiteaMergeJson({
                  mergeMethod,
                  deleteBranch: input.deleteBranch === true,
                  ...(input.expectedHeadSha === undefined
                    ? {}
                    : { expectedHeadSha: input.expectedHeadSha }),
                  cleanMessage,
                }),
              });
            });

          default:
            return unsupported(
              "runAction",
              `Gitea and Forgejo do not support the "${input.action}" pull request action.`,
            );
        }
      }),

    comment: (input) =>
      withRepository("comment", input, ({ host, repoPath }) =>
        request({
          operation: "comment",
          host,
          method: "POST",
          path: `${repoPath}/issues/${input.number}/comments`,
          body: JSON.stringify({ body: input.body }),
        }).pipe(Effect.map((response) => ({ url: extractOptionalHtmlUrl(response.body) }))),
      ),

    submitReview: (input) =>
      withRepository("submitReview", input, ({ host, repoPath }) =>
        Effect.gen(function* () {
          // Gitea's POST /pulls/{index}/reviews also publishes any pending
          // review drafts the viewer started on the web UI. Guard against
          // silently publishing private drafts before posting.
          const [viewer, existingReviews] = yield* Effect.all(
            [
              readViewer("submitReview", host),
              readPaginatedArray({
                operation: "submitReview",
                subject: "reviews",
                host,
                path: `${repoPath}/pulls/${input.number}/reviews?limit=${MAX_PAGE_SIZE}&page=1`,
                maxPages: MAX_REVIEW_PAGES,
                decode: decodeGiteaReviewsJson,
              }),
            ],
            { concurrency: 2 },
          );
          const viewerLower = viewer?.trim().toLowerCase() ?? null;
          const hasPendingDraft = existingReviews.items.some(
            (review) =>
              review.rawState === "PENDING" &&
              (viewerLower === null ||
                review.author === null ||
                review.author.login.toLowerCase() === viewerLower),
          );
          if (hasPendingDraft) {
            return yield* new PullRequestProviderError({
              provider: PROVIDER_KIND,
              operation: "submitReview",
              reason: "failed",
              detail:
                "You have a pending review draft on Gitea for this pull request. Submit or discard it on the host before submitting a review from Threadlines.",
            });
          }
          const response = yield* request({
            operation: "submitReview",
            host,
            method: "POST",
            path: `${repoPath}/pulls/${input.number}/reviews`,
            body: buildGiteaSubmitReviewJson({
              verdict: input.verdict,
              body: input.body,
              comments: input.comments,
              ...(input.commitId === undefined ? {} : { commitId: input.commitId }),
            }),
          });
          return { url: extractOptionalHtmlUrl(response.body) };
        }),
      ),

    replyToThread: () =>
      unsupported(
        "replyToThread",
        "Gitea and Forgejo REST API v1 do not support replying to individual review threads safely.",
      ),

    setThreadResolution: () =>
      unsupported(
        "setThreadResolution",
        "Gitea and Forgejo REST API v1 do not support resolving review threads.",
      ),

    setReaction: (input) =>
      withRepository("setReaction", input, ({ host, owner, repo, repoPath }) =>
        Effect.gen(function* () {
          const content = toGiteaReactionContent(input.content);
          const method = input.reacted ? "POST" : "DELETE";
          if (input.subjectId === undefined) {
            yield* request({
              operation: "setReaction",
              host,
              method,
              path: `${repoPath}/issues/${input.number}/reactions`,
              body: JSON.stringify({ content }),
            });
            return;
          }
          yield* verifyCommentBelongsToPullRequest({
            operation: "setReaction",
            host,
            owner,
            repo,
            repoPath,
            number: input.number,
            commentId: input.subjectId,
            allowReviewComment: true,
          });
          yield* request({
            operation: "setReaction",
            host,
            method,
            path: `${repoPath}/issues/comments/${input.subjectId}/reactions`,
            body: JSON.stringify({ content }),
          });
        }),
      ),

    updateChangeRequest: (input) =>
      withRepository("updateChangeRequest", input, ({ host, repoPath }) => {
        const payload: Record<string, unknown> = {};
        if (input.title !== undefined) {
          payload["title"] = input.title;
        }
        if (input.body !== undefined) {
          payload["body"] = input.body;
        }
        return request({
          operation: "updateChangeRequest",
          host,
          method: "PATCH",
          path: `${repoPath}/pulls/${input.number}`,
          body: JSON.stringify(payload),
        }).pipe(Effect.asVoid);
      }),

    updateComment: (input) =>
      withRepository("updateComment", input, ({ host, owner, repo, repoPath }) =>
        Effect.gen(function* () {
          if (input.kind === "review-comment") {
            return yield* unsupported(
              "updateComment",
              "Gitea and Forgejo do not support editing inline review comments.",
            );
          }
          yield* verifyCommentBelongsToPullRequest({
            operation: "updateComment",
            host,
            owner,
            repo,
            repoPath,
            number: input.number,
            commentId: input.commentId,
            allowReviewComment: false,
          });
          yield* request({
            operation: "updateComment",
            host,
            method: "PATCH",
            path: `${repoPath}/issues/comments/${input.commentId}`,
            body: JSON.stringify({ body: input.body }),
          });
        }),
      ),

    listReviewerCandidates: (input) =>
      withRepository("listReviewerCandidates", input, ({ host, repoPath }) =>
        Effect.gen(function* () {
          const [pr, rawCandidates] = yield* Effect.all(
            [
              readPullRequest("listReviewerCandidates", { host, repoPath }, input.number),
              gitea
                .request({
                  host,
                  method: "GET",
                  path: `${repoPath}/reviewers`,
                })
                .pipe(
                  Effect.catch((error) =>
                    error.status === 404
                      ? gitea.request({
                          host,
                          method: "GET",
                          path: `${repoPath}/collaborators?limit=${MAX_PAGE_SIZE}&page=1`,
                        })
                      : Effect.fail(error),
                  ),
                  Effect.mapError((error) => toProviderError("listReviewerCandidates", error)),
                ),
            ],
            { concurrency: 2 },
          );
          const requestedLogins = new Set(
            pr.reviewRequestedLogins.map((login) => login.toLowerCase()),
          );
          const decoded = decodeGiteaReviewerCandidatesJson(rawCandidates.body, {
            authorLogin: pr.author?.login ?? null,
            requestedLogins,
          });
          if (Result.isFailure(decoded)) {
            return yield* decodeError(
              "listReviewerCandidates",
              "reviewer candidates",
              decoded.failure,
            );
          }
          return { candidates: decoded.success };
        }),
      ),

    setReviewerRequest: (input) =>
      withRepository("setReviewerRequest", input, ({ host, repoPath }) => {
        const reviewers = input.reviewers
          .filter((entry) => entry.kind === "user")
          .map((entry) => entry.id);
        const teamReviewers = input.reviewers
          .filter((entry) => entry.kind === "team")
          .map((entry) => entry.id);
        return request({
          operation: "setReviewerRequest",
          host,
          method: input.requested ? "POST" : "DELETE",
          path: `${repoPath}/pulls/${input.number}/requested_reviewers`,
          body: JSON.stringify({
            reviewers,
            team_reviewers: teamReviewers,
          }),
        }).pipe(Effect.asVoid);
      }),
  } satisfies PullRequestProviderApi;
});
