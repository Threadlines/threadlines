import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import type * as Schema from "effect/Schema";
import type {
  IssueActor,
  IssueCandidates,
  IssueCapabilities,
  IssueComment,
  IssueCommentResult,
  IssueCommentsPage,
  IssueCreateResult,
  IssueHostAvailability,
  IssueLabel,
  IssueReaction,
  IssueSetStateResult,
  IssueWriteAccess,
} from "@threadlines/contracts";
import { formatSchemaError } from "@threadlines/shared/schemaJson";

import {
  aggregateGiteaReactions,
  decodeGiteaReactionRowsJson,
  decodeGiteaViewerJson,
  parseGiteaNextLinkHeader,
  parseGiteaTotalCountHeader,
  toGiteaReactionContent,
  type GiteaReactionRow,
} from "../pullRequest/giteaPullRequest.ts";
import {
  GiteaApi,
  normalizeGiteaAuthority,
  parseGiteaRepositorySlug,
  type GiteaApiError,
} from "../sourceControl/GiteaApi.ts";
import {
  decodeGiteaAssigneeCandidatesJson,
  decodeGiteaIssueCommentRecordJson,
  decodeGiteaIssueCommentRecordsJson,
  decodeGiteaIssueJson,
  decodeGiteaIssueListJson,
  decodeGiteaLabelsJson,
  decodeGiteaRepositoryIssueMetaJson,
  decodeGiteaRepositoryListJson,
  decodeGiteaTimelineLinkedPullRequestsJson,
  doesGiteaCommentBelongToIssue,
  matchesGiteaIssueFilters,
  mergeGiteaLabels,
  normalizeGiteaIssueItem,
  resolveGiteaLabelIds,
  toIssueComment,
  type GiteaIssueCommentRecord,
  type GiteaLabelRecord,
  type GiteaRepositoryIssueMeta,
} from "./giteaIssue.ts";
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

const PROVIDER_KIND = "gitea" as const;
const MAX_PAGE_SIZE = 50;
const MAX_REPO_PAGES = 40;
const MAX_LABEL_PAGES = 20;
const MAX_ASSIGNEE_PAGES = 20;
const MAX_SORT_SCAN_PAGES = 50;
const MAX_FILTER_SCAN_PAGES_PER_STEP = 5;
const MAX_REACTION_PAGES = 20;
const MAX_TIMELINE_PAGES = 10;
const MAX_COMMENT_REACTION_FETCHES = MAX_PAGE_SIZE;
const REPO_CONCURRENCY = 4;
const REACTION_CONCURRENCY = 6;
const POSITIVE_INT_ID_PATTERN = /^[1-9]\d*$/u;

export const GITEA_ISSUE_CAPABILITIES: IssueCapabilities = {
  comment: true,
  editIssue: true,
  editComment: true,
  closeReopen: true,
  closeReasons: false,
  reactions: true,
  labels: true,
  assignees: true,
  create: true,
  listLabelCandidates: true,
  listAssigneeCandidates: true,
};

interface GiteaIssueCursorState {
  readonly version: 1;
  readonly sources: ReadonlyArray<MergeStreamSourceState<ProviderIssueItem>>;
  readonly seenKeys: ReadonlyArray<string>;
}

function classifyGiteaIssueFailure(error: GiteaApiError): IssueProviderError["reason"] {
  if (error.status === 401 || /not signed in to gitea\/forgejo host/iu.test(error.detail)) {
    return "unauthenticated";
  }
  if (error.status === 429) {
    return "rate-limited";
  }
  if (error.status === 404 || error.status === 410) {
    return "not-found";
  }
  return "failed";
}

function toProviderError(operation: string, error: GiteaApiError): IssueProviderError {
  return new IssueProviderError({
    provider: PROVIDER_KIND,
    operation,
    reason: classifyGiteaIssueFailure(error),
    detail: error.detail,
  });
}

function decodeError(
  operation: string,
  subject: string,
  error: Schema.SchemaError | Cause.Cause<Schema.SchemaError>,
): IssueProviderError {
  const cause = Cause.isCause(error) ? error : Cause.fail(error);
  return new IssueProviderError({
    provider: PROVIDER_KIND,
    operation,
    reason: "failed",
    detail: `Gitea returned invalid ${subject} JSON: ${formatSchemaError(cause)}`,
  });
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
}): string | null {
  const fromLink = parseGiteaNextLinkHeader(input.headers.link);
  if (fromLink !== null) {
    return fromLink;
  }
  const totalCount = parseGiteaTotalCountHeader(input.headers["x-total-count"]);
  if (totalCount !== null && input.totalCollected < totalCount && input.pageItemCount > 0) {
    return replacePageParam(input.currentPath, input.currentPage + 1);
  }
  return null;
}

function parseIssueCursor(raw: string | null | undefined): GiteaIssueCursorState | null {
  const trimmed = raw?.trim() ?? "";
  if (trimmed.length === 0) return null;
  try {
    const parsed = JSON.parse(trimmed) as Partial<GiteaIssueCursorState>;
    if (
      parsed &&
      parsed.version === 1 &&
      Array.isArray(parsed.sources) &&
      Array.isArray(parsed.seenKeys)
    ) {
      return {
        version: 1,
        sources: parsed.sources,
        seenKeys: parsed.seenKeys.filter((entry): entry is string => typeof entry === "string"),
      };
    }
  } catch {
    return null;
  }
  return null;
}

function parseCommentCursor(
  raw: string | undefined,
):
  | { readonly mode: "initial" }
  | { readonly mode: "page"; readonly page: number }
  | { readonly mode: "offset"; readonly offset: number } {
  const trimmed = raw?.trim() ?? "";
  if (trimmed.length === 0) return { mode: "initial" };
  const pageMatch = /^page:([1-9]\d*)$/u.exec(trimmed);
  if (pageMatch?.[1]) {
    return { mode: "page", page: Number.parseInt(pageMatch[1], 10) };
  }
  const offsetMatch = /^offset:([1-9]\d*)$/u.exec(trimmed);
  if (offsetMatch?.[1]) {
    return { mode: "offset", offset: Number.parseInt(offsetMatch[1], 10) };
  }
  if (POSITIVE_INT_ID_PATTERN.test(trimmed)) {
    return { mode: "page", page: Number.parseInt(trimmed, 10) };
  }
  return { mode: "initial" };
}

function queryString(entries: ReadonlyArray<readonly [string, string]>): string {
  const params = new URLSearchParams();
  for (const [key, value] of entries) {
    params.set(key, value);
  }
  return params.toString();
}

function encodeRepoPath(owner: string, repo: string): string {
  return `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
}

export const make = Effect.fn("makeGiteaIssueProvider")(function* () {
  const gitea = yield* GiteaApi;

  let authGeneration = 0;
  const viewerLoginByHost = new Map<string, string | null>();

  const requireHost = (operation: string, rawHost: string | undefined) => {
    const host = rawHost ? normalizeGiteaAuthority(rawHost) : null;
    if (host === null) {
      return Effect.fail(
        new IssueProviderError({
          provider: PROVIDER_KIND,
          operation,
          reason: "failed",
          detail: "Gitea issue requests require an explicit HTTPS host authority.",
        }),
      );
    }
    return Effect.succeed(host);
  };

  const requireRepoSlug = (operation: string, container: string) => {
    const slug = parseGiteaRepositorySlug(container);
    if (slug === null) {
      return Effect.fail(
        new IssueProviderError({
          provider: PROVIDER_KIND,
          operation,
          reason: "not-found",
          detail: `Invalid Gitea repository "${container}". Expected owner/repo.`,
        }),
      );
    }
    return Effect.succeed({
      owner: slug.owner,
      repo: slug.repo,
      fullName: `${slug.owner}/${slug.repo}`,
    });
  };

  const request = (input: {
    readonly operation: string;
    readonly host: string;
    readonly method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
    readonly path: string;
    readonly body?: unknown;
  }) =>
    gitea
      .request({
        host: input.host,
        method: input.method,
        path: input.path,
        ...(input.body === undefined ? {} : { body: JSON.stringify(input.body) }),
      })
      .pipe(Effect.mapError((error) => toProviderError(input.operation, error)));

  const readViewerLogin = (
    operation: string,
    host: string,
  ): Effect.Effect<string | null, IssueProviderError> =>
    Effect.gen(function* () {
      const key = host.toLowerCase();
      if (viewerLoginByHost.has(key)) {
        return viewerLoginByHost.get(key) ?? null;
      }
      const genAtStart = authGeneration;
      const response = yield* request({
        operation: `${operation}.viewer`,
        host,
        method: "GET",
        path: "/user",
      });
      const decoded = decodeGiteaViewerJson(response.body);
      if (Result.isFailure(decoded)) {
        return yield* decodeError(`${operation}.viewer`, "viewer", decoded.failure);
      }
      const login = decoded.success;
      if (authGeneration === genAtStart) {
        viewerLoginByHost.set(key, login);
      }
      return login;
    });

  const readRepositoryMeta = (
    operation: string,
    host: string,
    slug: { readonly owner: string; readonly repo: string },
  ): Effect.Effect<GiteaRepositoryIssueMeta | null, IssueProviderError> =>
    request({
      operation: `${operation}.repo`,
      host,
      method: "GET",
      path: encodeRepoPath(slug.owner, slug.repo),
    }).pipe(
      Effect.flatMap((response) =>
        decodeGiteaRepositoryIssueMetaJson(response.body).pipe(
          Effect.mapError((cause) => decodeError(`${operation}.repo`, "repository", cause)),
        ),
      ),
    );

  /**
   * Fetches an issue by repository-local number and rejects pull requests,
   * because Gitea/Forgejo issues and pull requests share the same `/issues/{index}`
   * namespace and `PATCH /issues/{index}` can mutate pull request state.
   */
  const requireIssueRecord = (
    operation: string,
    host: string,
    slug: { readonly owner: string; readonly repo: string; readonly fullName: string },
    number: number,
  ) =>
    Effect.gen(function* () {
      const response = yield* request({
        operation: `${operation}.issue`,
        host,
        method: "GET",
        path: `${encodeRepoPath(slug.owner, slug.repo)}/issues/${number}`,
      });
      const record = yield* decodeGiteaIssueJson(response.body).pipe(
        Effect.mapError((cause) => decodeError(`${operation}.issue`, "issue", cause)),
      );
      if (record.isPullRequest) {
        return yield* new IssueProviderError({
          provider: PROVIDER_KIND,
          operation,
          reason: "not-found",
          detail: `#${number} in ${slug.fullName} is a pull request, not an issue.`,
        });
      }
      return record;
    });

  /**
   * Verifies that a comment ID belongs to the target repository and issue
   * (rejecting HTTP 204 non-ordinary comments, pull request comments, and
   * comments belonging to a different issue in the same repository).
   */
  const verifyCommentBelongsToIssue = (
    operation: string,
    host: string,
    slug: { readonly owner: string; readonly repo: string; readonly fullName: string },
    number: number,
    commentId: string,
  ) =>
    Effect.gen(function* () {
      const trimmedId = commentId.trim();
      if (!POSITIVE_INT_ID_PATTERN.test(trimmedId)) {
        return yield* new IssueProviderError({
          provider: PROVIDER_KIND,
          operation,
          reason: "not-found",
          detail: `Invalid Gitea comment ID "${commentId}".`,
        });
      }
      const response = yield* request({
        operation: `${operation}.verifyComment`,
        host,
        method: "GET",
        path: `${encodeRepoPath(slug.owner, slug.repo)}/issues/comments/${trimmedId}`,
      });
      if (response.status === 204 || response.body.trim().length === 0) {
        return yield* new IssueProviderError({
          provider: PROVIDER_KIND,
          operation,
          reason: "not-found",
          detail: `Comment ${trimmedId} is not an editable issue comment on ${slug.fullName}#${number}.`,
        });
      }
      const comment = yield* decodeGiteaIssueCommentRecordJson(response.body).pipe(
        Effect.mapError((cause) => decodeError(`${operation}.verifyComment`, "comment", cause)),
      );
      if (!doesGiteaCommentBelongToIssue(comment, slug.owner, slug.repo, number)) {
        return yield* new IssueProviderError({
          provider: PROVIDER_KIND,
          operation,
          reason: "not-found",
          detail: `Comment ${trimmedId} does not belong to issue ${slug.fullName}#${number}.`,
        });
      }
      return trimmedId;
    });

  const readAllReactions = (
    operation: string,
    host: string,
    basePath: string,
    viewerLogin: string | null,
  ): Effect.Effect<ReadonlyArray<IssueReaction>> =>
    Effect.gen(function* () {
      const allRows: GiteaReactionRow[] = [];
      const seenPaths = new Set<string>();
      let nextPath: string | null = `${basePath}?limit=${MAX_PAGE_SIZE}&page=1`;
      let page = 1;
      while (nextPath !== null && !seenPaths.has(nextPath) && page <= MAX_REACTION_PAGES) {
        seenPaths.add(nextPath);
        const result = yield* Effect.result(
          request({
            operation,
            host,
            method: "GET",
            path: nextPath,
          }),
        );
        if (Result.isFailure(result)) {
          break;
        }
        const decodedResult = decodeGiteaReactionRowsJson(result.success.body);
        const decoded: ReadonlyArray<GiteaReactionRow> = Result.isSuccess(decodedResult)
          ? decodedResult.success
          : [];
        allRows.push(...decoded);
        nextPath = resolveNextPagePath({
          currentPath: nextPath,
          currentPage: page,
          headers: result.success.headers,
          pageItemCount: decoded.length,
          totalCollected: allRows.length,
        });
        page += 1;
      }
      return aggregateGiteaReactions(allRows, viewerLogin);
    });

  const attachReactionsToComments = (input: {
    readonly operation: string;
    readonly host: string;
    readonly slug: { readonly owner: string; readonly repo: string };
    readonly records: ReadonlyArray<GiteaIssueCommentRecord>;
    readonly viewerLogin: string | null;
  }): Effect.Effect<ReadonlyArray<IssueComment>> =>
    Effect.gen(function* () {
      const reactionByCommentId = new Map<string, ReadonlyArray<IssueReaction>>();
      const reactionTargets = input.records.slice(0, MAX_COMMENT_REACTION_FETCHES);
      yield* Effect.forEach(
        reactionTargets,
        (record) =>
          readAllReactions(
            `${input.operation}.commentReactions`,
            input.host,
            `${encodeRepoPath(input.slug.owner, input.slug.repo)}/issues/comments/${record.id}/reactions`,
            input.viewerLogin,
          ).pipe(
            Effect.map((reactions) => {
              reactionByCommentId.set(record.id, reactions);
            }),
          ),
        { concurrency: REACTION_CONCURRENCY, discard: true },
      );

      return input.records.map((record) =>
        toIssueComment({
          record,
          viewerLogin: input.viewerLogin,
          reactions: reactionByCommentId.get(record.id) ?? [],
        }),
      );
    });

  const readPaginatedLabels = (
    operation: string,
    host: string,
    basePath: string,
  ): Effect.Effect<ReadonlyArray<GiteaLabelRecord>, IssueProviderError> =>
    Effect.gen(function* () {
      const collected: GiteaLabelRecord[] = [];
      const seenPaths = new Set<string>();
      let nextPath: string | null = `${basePath}?limit=${MAX_PAGE_SIZE}&page=1`;
      let page = 1;
      while (nextPath !== null && !seenPaths.has(nextPath) && page <= MAX_LABEL_PAGES) {
        seenPaths.add(nextPath);
        const response = yield* request({
          operation,
          host,
          method: "GET",
          path: nextPath,
        });
        const decoded = yield* decodeGiteaLabelsJson(response.body).pipe(
          Effect.mapError((cause) => decodeError(operation, "labels", cause)),
        );
        collected.push(...decoded);
        nextPath = resolveNextPagePath({
          currentPath: nextPath,
          currentPage: page,
          headers: response.headers,
          pageItemCount: decoded.length,
          totalCollected: collected.length,
        });
        page += 1;
      }
      return collected;
    });

  const readMergedLabels = (
    operation: string,
    host: string,
    slug: { readonly owner: string; readonly repo: string },
  ): Effect.Effect<ReadonlyArray<GiteaLabelRecord>, IssueProviderError> =>
    Effect.gen(function* () {
      const [repoLabels, orgLabels] = yield* Effect.all(
        [
          readPaginatedLabels(
            `${operation}.repoLabels`,
            host,
            `${encodeRepoPath(slug.owner, slug.repo)}/labels`,
          ),
          // Organization labels return 404 when the repository owner is a user account.
          readPaginatedLabels(
            `${operation}.orgLabels`,
            host,
            `/orgs/${encodeURIComponent(slug.owner)}/labels`,
          ).pipe(
            Effect.catch((error) =>
              error.reason === "not-found" || error.reason === "failed"
                ? Effect.succeed([] as ReadonlyArray<GiteaLabelRecord>)
                : Effect.fail(error),
            ),
          ),
        ],
        { concurrency: 2 },
      );
      return mergeGiteaLabels(repoLabels, orgLabels);
    });

  const readAssigneeCandidates = (
    operation: string,
    host: string,
    slug: { readonly owner: string; readonly repo: string },
  ): Effect.Effect<ReadonlyArray<IssueActor>, IssueProviderError> =>
    Effect.gen(function* () {
      const readFromEndpoint = (endpoint: "assignees" | "collaborators") =>
        Effect.gen(function* () {
          const seen = new Set<string>();
          const seenPaths = new Set<string>();
          const actors: IssueActor[] = [];
          let nextPath: string | null =
            `${encodeRepoPath(slug.owner, slug.repo)}/${endpoint}?limit=${MAX_PAGE_SIZE}&page=1`;
          let page = 1;
          let totalRaw = 0;
          while (nextPath !== null && !seenPaths.has(nextPath) && page <= MAX_ASSIGNEE_PAGES) {
            seenPaths.add(nextPath);
            const response = yield* request({
              operation: `${operation}.${endpoint}`,
              host,
              method: "GET",
              path: nextPath,
            });
            const decoded = yield* decodeGiteaAssigneeCandidatesJson(response.body).pipe(
              Effect.mapError((cause) => decodeError(`${operation}.${endpoint}`, endpoint, cause)),
            );
            totalRaw += decoded.length;
            for (const actor of decoded) {
              const key = actor.login.toLowerCase();
              if (seen.has(key)) continue;
              seen.add(key);
              actors.push(actor);
            }
            nextPath = resolveNextPagePath({
              currentPath: nextPath,
              currentPage: page,
              headers: response.headers,
              pageItemCount: decoded.length,
              totalCollected: totalRaw,
            });
            page += 1;
          }
          return actors.toSorted((left, right) => left.login.localeCompare(right.login));
        });

      const primary = yield* Effect.result(readFromEndpoint("assignees"));
      if (Result.isSuccess(primary)) {
        return primary.success;
      }
      if (primary.failure.reason === "not-found") {
        return yield* readFromEndpoint("collaborators").pipe(
          Effect.catch((fallbackError) =>
            fallbackError.reason === "not-found" || fallbackError.reason === "failed"
              ? Effect.succeed([] as ReadonlyArray<IssueActor>)
              : Effect.fail(fallbackError),
          ),
        );
      }
      return yield* Effect.fail(primary.failure);
    });

  const readLinkedPullRequests = (
    operation: string,
    host: string,
    slug: { readonly owner: string; readonly repo: string; readonly fullName: string },
    number: number,
  ) =>
    Effect.gen(function* () {
      const seen = new Set<string>();
      const seenPaths = new Set<string>();
      const linked = [];
      let nextPath: string | null =
        `${encodeRepoPath(slug.owner, slug.repo)}/issues/${number}/timeline?limit=${MAX_PAGE_SIZE}&page=1`;
      let page = 1;
      let totalEvents = 0;
      while (nextPath !== null && !seenPaths.has(nextPath) && page <= MAX_TIMELINE_PAGES) {
        seenPaths.add(nextPath);
        const res = yield* Effect.result(
          request({
            operation: `${operation}.timeline`,
            host,
            method: "GET",
            path: nextPath,
          }),
        );
        if (Result.isFailure(res)) {
          break;
        }
        const decoded = yield* decodeGiteaTimelineLinkedPullRequestsJson(
          res.success.body,
          host,
          slug.fullName,
        ).pipe(Effect.catch(() => Effect.succeed([])));
        for (const item of decoded) {
          const key = `${(item.host ?? host).toLowerCase()}|${item.repository.toLowerCase()}|${item.number}`;
          if (seen.has(key)) continue;
          seen.add(key);
          linked.push(item);
        }
        let rawCount = decoded.length;
        try {
          const raw = JSON.parse(res.success.body) as unknown;
          if (Array.isArray(raw)) rawCount = raw.length;
        } catch {
          rawCount = 0;
        }
        totalEvents += rawCount;
        nextPath = resolveNextPagePath({
          currentPath: nextPath,
          currentPage: page,
          headers: res.success.headers,
          pageItemCount: rawCount,
          totalCollected: totalEvents,
        });
        page += 1;
      }
      return linked;
    });

  const readCommentsPage = (input: {
    readonly operation: string;
    readonly host: string;
    readonly slug: { readonly owner: string; readonly repo: string; readonly fullName: string };
    readonly number: number;
    readonly cursor?: string;
    readonly limit: number;
    readonly viewerLogin: string | null;
  }): Effect.Effect<IssueCommentsPage, IssueProviderError> =>
    Effect.gen(function* () {
      const perPage = Math.max(1, Math.min(input.limit, MAX_PAGE_SIZE));
      const cursor = parseCommentCursor(input.cursor);
      const basePath = `${encodeRepoPath(input.slug.owner, input.slug.repo)}/issues/${input.number}/comments`;

      if (cursor.mode === "offset") {
        // Gitea 1.24 ignores `page` and `limit` on issue comments and returns
        // the full ordinary-comment list on every request, so slice locally.
        const response = yield* request({
          operation: input.operation,
          host: input.host,
          method: "GET",
          path: basePath,
        });
        const allRecords = yield* decodeGiteaIssueCommentRecordsJson(response.body).pipe(
          Effect.mapError((cause) => decodeError(input.operation, "issue comments", cause)),
        );
        const pageRecords = allRecords.slice(cursor.offset, cursor.offset + perPage);
        const nextOffset = cursor.offset + pageRecords.length;
        const hasMore = nextOffset < allRecords.length;
        const comments = yield* attachReactionsToComments({
          operation: input.operation,
          host: input.host,
          slug: input.slug,
          records: pageRecords,
          viewerLogin: input.viewerLogin,
        });
        return {
          comments: [...comments],
          hasMore,
          nextCursor: hasMore ? `offset:${nextOffset}` : null,
        };
      }

      const page = cursor.mode === "page" ? cursor.page : 1;
      const response = yield* request({
        operation: input.operation,
        host: input.host,
        method: "GET",
        path: `${basePath}?limit=${perPage}&page=${page}`,
      });
      const records = yield* decodeGiteaIssueCommentRecordsJson(response.body).pipe(
        Effect.mapError((cause) => decodeError(input.operation, "issue comments", cause)),
      );
      const hasNextLink = parseGiteaNextLinkHeader(response.headers.link) !== null;
      const totalCount = parseGiteaTotalCountHeader(response.headers["x-total-count"]);
      const hasMoreByTotal =
        totalCount !== null &&
        records.length > 0 &&
        records.length <= perPage &&
        page * perPage < totalCount;
      const upstreamPaginates = hasNextLink || hasMoreByTotal;

      if (page === 1 && (!upstreamPaginates || records.length > perPage)) {
        // Upstream returned all comments at once (or fit on page 1 without pagination).
        const pageRecords = records.slice(0, perPage);
        const hasMore = records.length > perPage;
        const comments = yield* attachReactionsToComments({
          operation: input.operation,
          host: input.host,
          slug: input.slug,
          records: pageRecords,
          viewerLogin: input.viewerLogin,
        });
        return {
          comments: [...comments],
          hasMore,
          nextCursor: hasMore ? `offset:${perPage}` : null,
        };
      }

      const comments = yield* attachReactionsToComments({
        operation: input.operation,
        host: input.host,
        slug: input.slug,
        records,
        viewerLogin: input.viewerLogin,
      });
      const hasMore = upstreamPaginates && records.length > 0;
      return {
        comments: [...comments],
        hasMore,
        nextCursor: hasMore ? `page:${page + 1}` : null,
      };
    });

  const buildRepoIssuesPath = (
    slug: { readonly owner: string; readonly repo: string },
    input: ProviderIssueListInput,
    viewerLogin: string | null,
    page: number,
  ): string => {
    const params: Array<readonly [string, string]> = [
      ["type", "issues"],
      ["state", input.state],
      ["limit", String(MAX_PAGE_SIZE)],
      ["page", String(page)],
    ];
    if (input.query?.trim()) {
      params.push(["q", input.query.trim()]);
    }
    if (input.labels && input.labels.length > 0) {
      params.push(["labels", input.labels.join(",")]);
    }
    const authorFilter = input.author?.trim() || (input.scope === "authored" ? viewerLogin : null);
    if (authorFilter) {
      params.push(["created_by", authorFilter]);
    }
    const rawAssignee = input.assignee?.trim() ?? "";
    const isUnassigned =
      rawAssignee.toLowerCase() === "unassigned" || rawAssignee.toLowerCase() === "none";
    const assigneeFilter =
      rawAssignee.length > 0 && !isUnassigned
        ? rawAssignee
        : input.scope === "assigned"
          ? viewerLogin
          : null;
    if (assigneeFilter) {
      params.push(["assigned_by", assigneeFilter]);
    }
    return `${encodeRepoPath(slug.owner, slug.repo)}/issues?${queryString(params)}`;
  };

  const buildHostSearchPath = (input: ProviderIssueListInput, page: number): string => {
    const params: Array<readonly [string, string]> = [
      ["type", "issues"],
      ["state", input.state],
      ["limit", String(MAX_PAGE_SIZE)],
      ["page", String(page)],
    ];
    if (input.scope === "authored") {
      params.push(["created", "true"]);
    } else if (input.scope === "assigned") {
      params.push(["assigned", "true"]);
    }
    if (input.query?.trim()) {
      params.push(["q", input.query.trim()]);
    }
    if (input.labels && input.labels.length > 0) {
      params.push(["labels", input.labels.join(",")]);
    }
    return `/repos/issues/search?${queryString(params)}`;
  };

  /**
   * Fetches one or more pages from a Gitea issue list or search stream:
   * - For `sort === "created"` (Gitea's native creation-descending order),
   *   streams lazily page-by-page while advancing through empty filtered pages.
   * - For `sort === "updated"` or `sort === "oldest"`, collects up to
   *   `MAX_SORT_SCAN_PAGES` and sorts globally before emitting page 1 so
   *   Gitea 1.24's hard-coded creation-descending order never produces a wrong
   *   first page or stale unread watermark.
   */
  const fetchGiteaIssueStream = (input: {
    readonly operation: string;
    readonly host: string;
    readonly listInput: ProviderIssueListInput;
    readonly viewerLogin: string | null;
    readonly maintainedMap: ReadonlyMap<string, DiscoveredIssueContainer>;
    readonly fallbackContainer?: string;
    readonly initialPath: string;
    readonly initialPage: number;
    readonly initialTotalRawCollected: number;
  }) =>
    Effect.gen(function* () {
      const mustScanForSort =
        input.listInput.sort === "updated" || input.listInput.sort === "oldest";
      const maxPagesThisStep = mustScanForSort
        ? MAX_SORT_SCAN_PAGES
        : MAX_FILTER_SCAN_PAGES_PER_STEP;

      const collected: ProviderIssueItem[] = [];
      const seenKeys = new Set<string>();
      const seenPaths = new Set<string>();
      let currentPath: string | null = input.initialPath;
      let currentPage = input.initialPage;
      let totalRawCollected = input.initialTotalRawCollected;
      let pagesFetched = 0;

      while (
        currentPath !== null &&
        !seenPaths.has(currentPath) &&
        pagesFetched < maxPagesThisStep
      ) {
        seenPaths.add(currentPath);
        const response = yield* request({
          operation: input.operation,
          host: input.host,
          method: "GET",
          path: currentPath,
        });
        const decoded = yield* decodeGiteaIssueListJson(response.body).pipe(
          Effect.mapError((cause) => decodeError(input.operation, "issues", cause)),
        );
        pagesFetched += 1;
        totalRawCollected += decoded.length;

        for (const record of decoded) {
          const containerKey = (
            record.repositoryFullName ??
            input.fallbackContainer ??
            ""
          ).toLowerCase();
          const matchedContainer = containerKey ? input.maintainedMap.get(containerKey) : undefined;
          const item = normalizeGiteaIssueItem({
            record,
            host: input.host,
            ...(input.fallbackContainer ? { fallbackContainer: input.fallbackContainer } : {}),
            viewerLogin: input.viewerLogin,
            viewerWriteAccess: matchedContainer?.viewerWriteAccess ?? "unknown",
            ...(matchedContainer ? { repositories: matchedContainer.repositories } : {}),
          });
          if (item === null) continue;
          if (
            !matchesGiteaIssueFilters(item, {
              scope: input.listInput.scope,
              state: input.listInput.state,
              ...(input.listInput.container ? { container: input.listInput.container } : {}),
              ...(input.listInput.labels ? { labels: input.listInput.labels } : {}),
              ...(input.listInput.assignee ? { assignee: input.listInput.assignee } : {}),
              ...(input.listInput.author ? { author: input.listInput.author } : {}),
              viewerLogin: input.viewerLogin,
            })
          ) {
            continue;
          }
          const dedupeKey = `${item.container.toLowerCase()}|${item.number}`;
          if (seenKeys.has(dedupeKey)) continue;
          seenKeys.add(dedupeKey);
          collected.push(item);
        }

        const nextPath = resolveNextPagePath({
          currentPath,
          currentPage,
          headers: response.headers,
          pageItemCount: decoded.length,
          totalCollected: totalRawCollected,
        });
        currentPath = nextPath;
        currentPage += 1;

        if (!mustScanForSort && collected.length > 0) {
          break;
        }
      }

      const sorted = collected.toSorted((left, right) =>
        compareIssues(left, right, input.listInput.sort),
      );
      return {
        items: sorted,
        nextCursor:
          currentPath !== null && !seenPaths.has(currentPath)
            ? JSON.stringify({ path: currentPath, page: currentPage, totalRawCollected })
            : null,
      };
    });

  const discoverAccounts: IssueProviderApi["discoverAccounts"] = (input) =>
    Effect.gen(function* () {
      const auth = yield* gitea.probeAuth;
      const byHost = new Map<string, DiscoveredIssueAccount>();
      for (const account of auth.accounts ?? []) {
        const host = normalizeGiteaAuthority(account.host);
        if (host === null) continue;
        const status: IssueHostAvailability =
          account.status === "authenticated"
            ? "ready"
            : account.status === "unauthenticated"
              ? "unauthenticated"
              : "failed";
        const login = Option.getOrNull(account.account);
        const detail = Option.getOrNull(account.detail);
        byHost.set(host.toLowerCase(), {
          provider: PROVIDER_KIND,
          host,
          account: login,
          status,
          detail,
        });
      }

      for (const rawWorkspaceHost of input.workspaceHosts) {
        const host = normalizeGiteaAuthority(rawWorkspaceHost);
        if (host === null) continue;
        const key = host.toLowerCase();
        if (!byHost.has(key)) {
          byHost.set(key, {
            provider: PROVIDER_KIND,
            host,
            account: null,
            status: "unauthenticated",
            detail: `Sign in to ${host} in Settings → Source Control to view its issues.`,
          });
        }
      }

      return [...byHost.values()];
    });

  const discoverMaintainedContainers: IssueProviderApi["discoverMaintainedContainers"] = (input) =>
    Effect.gen(function* () {
      const host = yield* requireHost("discoverMaintainedContainers", input.host);
      const byPath = new Map<string, DiscoveredIssueContainer>();

      const addRepo = (repo: GiteaRepositoryIssueMeta) => {
        if (!repo.hasInternalIssueTracker || repo.writeAccess !== "allowed") {
          return;
        }
        const key = repo.fullName.toLowerCase();
        if (byPath.has(key)) {
          return;
        }
        byPath.set(key, {
          provider: PROVIDER_KIND,
          host,
          container: repo.fullName,
          ...(input.account ? { account: input.account } : {}),
          label: repo.fullName,
          openIssueCount: repo.openIssueCount,
          viewerWriteAccess: "allowed",
          repositories: [
            {
              repository: repo.fullName,
              httpsUrl: repo.httpsUrl ?? `https://${host}/${repo.fullName}.git`,
              sshUrl: repo.sshUrl,
            },
          ],
        });
      };

      const seenPaths = new Set<string>();
      let nextPath: string | null = `/user/repos?limit=${MAX_PAGE_SIZE}&page=1`;
      let page = 1;
      let totalCollected = 0;
      while (nextPath !== null && !seenPaths.has(nextPath) && page <= MAX_REPO_PAGES) {
        seenPaths.add(nextPath);
        const response = yield* request({
          operation: "discoverMaintainedContainers",
          host,
          method: "GET",
          path: nextPath,
        });
        const repos = yield* decodeGiteaRepositoryListJson(response.body).pipe(
          Effect.mapError((cause) =>
            decodeError("discoverMaintainedContainers", "repositories", cause),
          ),
        );
        totalCollected += repos.length;
        for (const repo of repos) {
          addRepo(repo);
        }
        nextPath = resolveNextPagePath({
          currentPath: nextPath,
          currentPage: page,
          headers: response.headers,
          pageItemCount: repos.length,
          totalCollected,
        });
        page += 1;
      }

      // Inspect workspace repositories on this host that did not appear in `/user/repos`.
      const missingWorkspace = input.workspaceContainers
        .map((container) => container.trim())
        .filter((container) => container.length > 0 && !byPath.has(container.toLowerCase()));

      yield* Effect.forEach(
        missingWorkspace,
        (container) => {
          const slug = parseGiteaRepositorySlug(container);
          if (slug === null) return Effect.void;
          return readRepositoryMeta("discoverWorkspaceContainer", host, slug).pipe(
            Effect.map((meta) => {
              if (meta !== null) {
                addRepo(meta);
              }
            }),
            Effect.catch(() => Effect.void),
          );
        },
        { concurrency: REPO_CONCURRENCY, discard: true },
      );

      return [...byPath.values()];
    });

  const listIssues: IssueProviderApi["listIssues"] = (input: ProviderIssueListInput) =>
    Effect.gen(function* () {
      const host = yield* requireHost("listIssues", input.host);
      const parsedCursor = parseIssueCursor(input.cursor);
      const maintainedMap = new Map(
        (input.maintainedContainers ?? []).map((container) => [
          container.container.toLowerCase(),
          container,
        ]),
      );
      const viewerLogin = input.account?.trim() || (yield* readViewerLogin("listIssues", host));

      // Authored & Assigned:
      // - When a container is selected, query `/repos/{owner}/{repo}/issues` directly
      //   because `/repos/issues/search` ignores `repo` on Gitea and Forgejo.
      // - When no container is selected, query `/repos/issues/search?created=true|assigned=true`.
      if (input.scope === "authored" || input.scope === "assigned") {
        const containerFilter = input.container?.trim();
        const containerSlug = containerFilter
          ? yield* requireRepoSlug("listIssues", containerFilter)
          : null;
        const sourceId = containerSlug ? containerSlug.fullName.toLowerCase() : "__search__";
        const initialSources: ReadonlyArray<MergeStreamSourceState<ProviderIssueItem>> =
          parsedCursor?.sources ?? [
            {
              id: sourceId,
              cursor: null,
              exhausted: false,
              buffer: [],
            },
          ];

        const step = yield* advanceMergedIssueStreams({
          sources: initialSources,
          seenKeys: new Set(parsedCursor?.seenKeys ?? []),
          sort: input.sort,
          limit: input.limit,
          concurrency: 1,
          fetchNext: (_sourceId, rawStreamCursor) => {
            let initialPath: string;
            let initialPage = 1;
            let initialTotalRawCollected = 0;
            if (rawStreamCursor !== null) {
              try {
                const parsed = JSON.parse(rawStreamCursor) as {
                  path?: string;
                  page?: number;
                  totalRawCollected?: number;
                };
                initialPath =
                  parsed.path ??
                  (containerSlug
                    ? buildRepoIssuesPath(containerSlug, input, viewerLogin, 1)
                    : buildHostSearchPath(input, 1));
                initialPage = parsed.page ?? 1;
                initialTotalRawCollected = parsed.totalRawCollected ?? 0;
              } catch {
                initialPath = containerSlug
                  ? buildRepoIssuesPath(containerSlug, input, viewerLogin, 1)
                  : buildHostSearchPath(input, 1);
              }
            } else {
              initialPath = containerSlug
                ? buildRepoIssuesPath(containerSlug, input, viewerLogin, 1)
                : buildHostSearchPath(input, 1);
            }
            return fetchGiteaIssueStream({
              operation: containerSlug ? "listIssues.repoScoped" : "listIssues.search",
              host,
              listInput: input,
              viewerLogin,
              maintainedMap,
              ...(containerSlug ? { fallbackContainer: containerSlug.fullName } : {}),
              initialPath,
              initialPage,
              initialTotalRawCollected,
            });
          },
        });

        // For single-stream authored/assigned failures with zero emitted items,
        // propagate the provider error directly so unauthenticated/rate-limit states surface.
        if (step.items.length === 0 && step.errors.length > 0 && step.errors[0]) {
          return yield* Effect.fail(step.errors[0].error);
        }

        const pageErrors = step.errors.map(({ error }) => ({
          container: containerSlug ? containerSlug.fullName : null,
          reason: error.reason,
          detail: error.detail,
        }));

        return {
          items: step.items,
          nextCursor: step.hasMore
            ? JSON.stringify({
                version: 1,
                sources: step.sources,
                seenKeys: [...step.seenKeys],
              } satisfies GiteaIssueCursorState)
            : null,
          ...(pageErrors.length > 0 ? { errors: pageErrors } : {}),
        } satisfies ProviderIssuePage;
      }

      // Scope === "maintained": query each writable repository via `/repos/{owner}/{repo}/issues`
      // and merge losslessly with `advanceMergedIssueStreams`.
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

      const containerByKey = new Map(
        targetContainers.map((container) => [container.container.toLowerCase(), container]),
      );
      const initialSources: ReadonlyArray<MergeStreamSourceState<ProviderIssueItem>> =
        parsedCursor?.sources ??
        targetContainers.map((container) => ({
          id: container.container.toLowerCase(),
          cursor: null,
          exhausted: false,
          buffer: [],
        }));

      const step = yield* advanceMergedIssueStreams({
        sources: initialSources,
        seenKeys: new Set(parsedCursor?.seenKeys ?? []),
        sort: input.sort,
        limit: input.limit,
        concurrency: REPO_CONCURRENCY,
        fetchNext: (sourceId, rawStreamCursor) => {
          const container = containerByKey.get(sourceId);
          if (!container) {
            return Effect.succeed({ items: [], nextCursor: null });
          }
          const slug = parseGiteaRepositorySlug(container.container);
          if (slug === null) {
            return Effect.succeed({ items: [], nextCursor: null });
          }
          let initialPath: string;
          let initialPage = 1;
          let initialTotalRawCollected = 0;
          if (rawStreamCursor !== null) {
            try {
              const parsed = JSON.parse(rawStreamCursor) as {
                path?: string;
                page?: number;
                totalRawCollected?: number;
              };
              initialPath = parsed.path ?? buildRepoIssuesPath(slug, input, viewerLogin, 1);
              initialPage = parsed.page ?? 1;
              initialTotalRawCollected = parsed.totalRawCollected ?? 0;
            } catch {
              initialPath = buildRepoIssuesPath(slug, input, viewerLogin, 1);
            }
          } else {
            initialPath = buildRepoIssuesPath(slug, input, viewerLogin, 1);
          }
          return fetchGiteaIssueStream({
            operation: "listIssues.repo",
            host,
            listInput: input,
            viewerLogin,
            maintainedMap,
            fallbackContainer: container.container,
            initialPath,
            initialPage,
            initialTotalRawCollected,
          });
        },
      });

      const pageErrors = step.errors.map(({ sourceId, error }) => ({
        container: containerByKey.get(sourceId)?.container ?? sourceId,
        reason: error.reason,
        detail: error.detail,
      }));

      return {
        items: step.items,
        nextCursor: step.hasMore
          ? JSON.stringify({
              version: 1,
              sources: step.sources,
              seenKeys: [...step.seenKeys],
            } satisfies GiteaIssueCursorState)
          : null,
        ...(pageErrors.length > 0 ? { errors: pageErrors } : {}),
      } satisfies ProviderIssuePage;
    });

  const getIssue: IssueProviderApi["getIssue"] = (input) =>
    Effect.gen(function* () {
      const host = yield* requireHost("getIssue", input.host);
      const slug = yield* requireRepoSlug("getIssue", input.container);
      const [record, repoMeta, viewerLogin] = yield* Effect.all(
        [
          requireIssueRecord("getIssue", host, slug, input.number),
          readRepositoryMeta("getIssue", host, slug).pipe(
            Effect.catch((error) =>
              error.reason === "unauthenticated" || error.reason === "rate-limited"
                ? Effect.fail(error)
                : Effect.succeed(null),
            ),
          ),
          input.account?.trim()
            ? Effect.succeed(input.account.trim())
            : readViewerLogin("getIssue", host).pipe(
                Effect.catch((error) =>
                  error.reason === "unauthenticated" || error.reason === "rate-limited"
                    ? Effect.fail(error)
                    : Effect.succeed(null),
                ),
              ),
        ],
        { concurrency: 3 },
      );

      const [commentsPage, reactions, linkedPullRequests] = yield* Effect.all(
        [
          readCommentsPage({
            operation: "getIssue.comments",
            host,
            slug,
            number: input.number,
            limit: MAX_PAGE_SIZE,
            viewerLogin,
          }),
          readAllReactions(
            "getIssue.reactions",
            host,
            `${encodeRepoPath(slug.owner, slug.repo)}/issues/${input.number}/reactions`,
            viewerLogin,
          ),
          readLinkedPullRequests("getIssue", host, slug, input.number),
        ],
        { concurrency: 3 },
      );

      const writeAccess: IssueWriteAccess = repoMeta?.writeAccess ?? "unknown";
      const repositories = repoMeta
        ? [
            {
              repository: repoMeta.fullName,
              httpsUrl: repoMeta.httpsUrl ?? `https://${host}/${repoMeta.fullName}.git`,
              sshUrl: repoMeta.sshUrl,
            },
          ]
        : [
            {
              repository: slug.fullName,
              httpsUrl: `https://${host}/${slug.fullName}.git`,
              sshUrl: null,
            },
          ];

      const baseItem = normalizeGiteaIssueItem({
        record,
        host,
        fallbackContainer: slug.fullName,
        viewerLogin,
        viewerWriteAccess: writeAccess,
        repositories,
      });
      if (baseItem === null) {
        return yield* new IssueProviderError({
          provider: PROVIDER_KIND,
          operation: "getIssue",
          reason: "not-found",
          detail: `Issue #${input.number} was not found in ${slug.fullName}.`,
        });
      }

      const canWrite = writeAccess === "allowed";
      const canManage = canWrite || baseItem.viewerIsAuthor;

      return {
        ...baseItem,
        ...(input.account ? { account: input.account } : {}),
        body: record.body,
        bodyFormat: "markdown",
        canWrite,
        canManage,
        canComment: true,
        linkedPullRequests,
        reactions,
        comments: commentsPage.comments,
        commentsHasMore: commentsPage.hasMore,
        commentsNextCursor: commentsPage.nextCursor,
      } satisfies ProviderIssueDetail;
    });

  const listComments: IssueProviderApi["listComments"] = (input) =>
    Effect.gen(function* () {
      const host = yield* requireHost("listComments", input.host);
      const slug = yield* requireRepoSlug("listComments", input.container);
      // Reject pull request numbers before reading comments.
      yield* requireIssueRecord("listComments", host, slug, input.number);
      const viewerLogin =
        input.account?.trim() ||
        (yield* readViewerLogin("listComments", host).pipe(
          Effect.catch((error) =>
            error.reason === "unauthenticated" || error.reason === "rate-limited"
              ? Effect.fail(error)
              : Effect.succeed(null),
          ),
        ));
      return yield* readCommentsPage({
        operation: "listComments",
        host,
        slug,
        number: input.number,
        ...(input.cursor ? { cursor: input.cursor } : {}),
        limit: input.limit,
        viewerLogin,
      });
    });

  const listCandidates: IssueProviderApi["listCandidates"] = (input) =>
    Effect.gen(function* () {
      const host = yield* requireHost("listCandidates", input.host);
      const slug = yield* requireRepoSlug("listCandidates", input.container);
      const [mergedLabels, rawAssignees] = yield* Effect.all(
        [
          readMergedLabels("listCandidates", host, slug),
          readAssigneeCandidates("listCandidates", host, slug),
        ],
        { concurrency: 2 },
      );

      const needle = input.query?.trim().toLowerCase() ?? "";
      const labels: IssueLabel[] = mergedLabels
        .filter((label) => needle.length === 0 || label.name.toLowerCase().includes(needle))
        .map((label) => ({
          name: label.name,
          color: label.color,
          ...(label.description ? { description: label.description } : {}),
        }));
      const assignees: IssueActor[] = rawAssignees.filter(
        (actor) => needle.length === 0 || actor.login.toLowerCase().includes(needle),
      );

      return { labels, assignees } satisfies IssueCandidates;
    });

  const createIssue: IssueProviderApi["createIssue"] = (input) =>
    Effect.gen(function* () {
      const host = yield* requireHost("createIssue", input.host);
      const slug = yield* requireRepoSlug("createIssue", input.container);
      const requestedLabels = input.labels ?? [];
      const requestedAssignees = input.assignees ?? [];

      // Gitea silently drops labels/assignees on create when the caller lacks
      // issue-write permission, so check write access before creating.
      let repoMeta: GiteaRepositoryIssueMeta | null = null;
      if (requestedLabels.length > 0 || requestedAssignees.length > 0) {
        repoMeta = yield* readRepositoryMeta("createIssue", host, slug);
        if (repoMeta !== null && repoMeta.writeAccess === "denied") {
          return yield* new IssueProviderError({
            provider: PROVIDER_KIND,
            operation: "createIssue",
            reason: "failed",
            detail: `You need write access to ${slug.fullName} to set labels or assignees when creating an issue.`,
          });
        }
      }

      let labelIds: ReadonlyArray<number> | undefined;
      if (requestedLabels.length > 0) {
        const available = yield* readMergedLabels("createIssue", host, slug);
        const resolved = resolveGiteaLabelIds(requestedLabels, available);
        if (!resolved.ok) {
          return yield* new IssueProviderError({
            provider: PROVIDER_KIND,
            operation: "createIssue",
            reason: "not-found",
            detail: `Unknown label${resolved.missingNames.length === 1 ? "" : "s"} in ${slug.fullName}: ${resolved.missingNames.join(", ")}.`,
          });
        }
        labelIds = resolved.ids;
      }

      const payload: Record<string, unknown> = {
        title: input.title,
        ...(input.body !== undefined ? { body: input.body } : {}),
        ...(labelIds !== undefined && labelIds.length > 0 ? { labels: [...labelIds] } : {}),
        ...(requestedAssignees.length > 0 ? { assignees: [...requestedAssignees] } : {}),
      };

      const response = yield* request({
        operation: "createIssue",
        host,
        method: "POST",
        path: `${encodeRepoPath(slug.owner, slug.repo)}/issues`,
        body: payload,
      });
      const created = yield* decodeGiteaIssueJson(response.body).pipe(
        Effect.mapError((cause) => decodeError("createIssue", "created issue", cause)),
      );

      // When repository permissions were unavailable (`unknown`), verify Gitea
      // did not silently drop requested labels or assignees on creation.
      if (
        (requestedLabels.length > 0 || requestedAssignees.length > 0) &&
        repoMeta?.writeAccess !== "allowed"
      ) {
        const appliedLabels = new Set(created.labels.map((label) => label.name.toLowerCase()));
        const missingLabels = requestedLabels.filter(
          (name) => !appliedLabels.has(name.trim().toLowerCase()),
        );
        const appliedAssignees = new Set(
          created.assignees.map((actor) => actor.login.toLowerCase()),
        );
        const missingAssignees = requestedAssignees.filter(
          (login) => !appliedAssignees.has(login.trim().toLowerCase()),
        );
        if (missingLabels.length > 0 || missingAssignees.length > 0) {
          return yield* new IssueProviderError({
            provider: PROVIDER_KIND,
            operation: "createIssue",
            reason: "failed",
            detail: `Created issue #${created.number} in ${slug.fullName}, but Gitea did not apply requested labels or assignees (write access required).`,
          });
        }
      }

      return {
        provider: PROVIDER_KIND,
        host,
        container: slug.fullName,
        ...(input.account ? { account: input.account } : {}),
        number: created.number,
        title: created.title,
        url: created.url ?? `https://${host}/${slug.fullName}/issues/${created.number}`,
        state: created.state,
      } satisfies IssueCreateResult;
    });

  const comment: IssueProviderApi["comment"] = (input) =>
    Effect.gen(function* () {
      const host = yield* requireHost("comment", input.host);
      const slug = yield* requireRepoSlug("comment", input.container);
      yield* requireIssueRecord("comment", host, slug, input.number);

      const response = yield* request({
        operation: "comment",
        host,
        method: "POST",
        path: `${encodeRepoPath(slug.owner, slug.repo)}/issues/${input.number}/comments`,
        body: { body: input.body },
      });
      const created = yield* decodeGiteaIssueCommentRecordJson(response.body).pipe(
        Effect.mapError((cause) => decodeError("comment", "created comment", cause)),
      );
      return {
        id: created.id,
        url: created.url,
      } satisfies IssueCommentResult;
    });

  const updateIssue: IssueProviderApi["updateIssue"] = (input) =>
    Effect.gen(function* () {
      const host = yield* requireHost("updateIssue", input.host);
      const slug = yield* requireRepoSlug("updateIssue", input.container);
      yield* requireIssueRecord("updateIssue", host, slug, input.number);

      let updateRepoMeta: GiteaRepositoryIssueMeta | null = null;
      if (input.labels !== undefined || input.assignees !== undefined) {
        updateRepoMeta = yield* readRepositoryMeta("updateIssue", host, slug);
        if (updateRepoMeta !== null && updateRepoMeta.writeAccess === "denied") {
          return yield* new IssueProviderError({
            provider: PROVIDER_KIND,
            operation: "updateIssue",
            reason: "failed",
            detail: `You need write access to ${slug.fullName} to edit labels or assignees.`,
          });
        }
      }

      // Resolve every label name -> numeric ID before issuing any write.
      let resolvedLabelIds: ReadonlyArray<number> | undefined;
      if (input.labels !== undefined) {
        if (input.labels.length === 0) {
          resolvedLabelIds = [];
        } else {
          const available = yield* readMergedLabels("updateIssue", host, slug);
          const resolved = resolveGiteaLabelIds(input.labels, available);
          if (!resolved.ok) {
            return yield* new IssueProviderError({
              provider: PROVIDER_KIND,
              operation: "updateIssue",
              reason: "not-found",
              detail: `Unknown label${resolved.missingNames.length === 1 ? "" : "s"} in ${slug.fullName}: ${resolved.missingNames.join(", ")}.`,
            });
          }
          resolvedLabelIds = resolved.ids;
        }
      }

      const patchPayload: Record<string, unknown> = {};
      if (input.title !== undefined) {
        patchPayload.title = input.title;
      }
      if (input.body !== undefined) {
        patchPayload.body = input.body;
      }
      if (input.assignees !== undefined) {
        patchPayload.assignees = [...input.assignees];
      }

      let patchedIssue = false;
      if (Object.keys(patchPayload).length > 0) {
        const patchResponse = yield* request({
          operation: "updateIssue.patch",
          host,
          method: "PATCH",
          path: `${encodeRepoPath(slug.owner, slug.repo)}/issues/${input.number}`,
          body: patchPayload,
        });
        patchedIssue = true;
        if (input.assignees !== undefined && updateRepoMeta?.writeAccess !== "allowed") {
          const decodedPatched = yield* decodeGiteaIssueJson(patchResponse.body).pipe(
            Effect.catch(() => Effect.succeed(null)),
          );
          if (decodedPatched !== null) {
            const expectedSet = new Set(
              input.assignees.map((login) => login.trim().toLowerCase()).filter(Boolean),
            );
            const actualSet = new Set(
              decodedPatched.assignees.map((actor) => actor.login.toLowerCase()),
            );
            const mismatch =
              expectedSet.size !== actualSet.size ||
              [...expectedSet].some((login) => !actualSet.has(login));
            if (mismatch) {
              return yield* new IssueProviderError({
                provider: PROVIDER_KIND,
                operation: "updateIssue",
                reason: "failed",
                detail: `Gitea did not apply the requested assignees on ${slug.fullName}#${input.number} (write access required).`,
              });
            }
          }
        }
      }

      if (resolvedLabelIds !== undefined) {
        yield* request({
          operation: "updateIssue.labels",
          host,
          method: "PUT",
          path: `${encodeRepoPath(slug.owner, slug.repo)}/issues/${input.number}/labels`,
          body: { labels: [...resolvedLabelIds] },
        }).pipe(
          Effect.mapError((error) =>
            patchedIssue
              ? new IssueProviderError({
                  provider: PROVIDER_KIND,
                  operation: "updateIssue",
                  reason: error.reason,
                  detail: `Updated issue details, but updating labels failed: ${error.detail}`,
                })
              : error,
          ),
        );
      }
    });

  const updateComment: IssueProviderApi["updateComment"] = (input) =>
    Effect.gen(function* () {
      const host = yield* requireHost("updateComment", input.host);
      const slug = yield* requireRepoSlug("updateComment", input.container);
      yield* requireIssueRecord("updateComment", host, slug, input.number);
      const verifiedCommentId = yield* verifyCommentBelongsToIssue(
        "updateComment",
        host,
        slug,
        input.number,
        input.commentId,
      );
      yield* request({
        operation: "updateComment",
        host,
        method: "PATCH",
        path: `${encodeRepoPath(slug.owner, slug.repo)}/issues/comments/${verifiedCommentId}`,
        body: { body: input.body },
      });
    });

  const setState: IssueProviderApi["setState"] = (input) =>
    Effect.gen(function* () {
      const host = yield* requireHost("setState", input.host);
      const slug = yield* requireRepoSlug("setState", input.container);
      yield* requireIssueRecord("setState", host, slug, input.number);
      const response = yield* request({
        operation: "setState",
        host,
        method: "PATCH",
        path: `${encodeRepoPath(slug.owner, slug.repo)}/issues/${input.number}`,
        body: { state: input.state },
      });
      const updated = yield* decodeGiteaIssueJson(response.body).pipe(
        Effect.mapError((cause) => decodeError("setState", "updated issue", cause)),
      );
      return {
        state: updated.state,
        stateReason: null,
      } satisfies IssueSetStateResult;
    });

  const setReaction: IssueProviderApi["setReaction"] = (input) =>
    Effect.gen(function* () {
      const host = yield* requireHost("setReaction", input.host);
      const slug = yield* requireRepoSlug("setReaction", input.container);
      yield* requireIssueRecord("setReaction", host, slug, input.number);
      const content = toGiteaReactionContent(input.content);
      const method = input.reacted ? "POST" : "DELETE";

      if (input.subjectId !== undefined) {
        const verifiedCommentId = yield* verifyCommentBelongsToIssue(
          "setReaction",
          host,
          slug,
          input.number,
          input.subjectId,
        );
        yield* request({
          operation: "setReaction",
          host,
          method,
          path: `${encodeRepoPath(slug.owner, slug.repo)}/issues/comments/${verifiedCommentId}/reactions`,
          body: { content },
        });
        return;
      }

      yield* request({
        operation: "setReaction",
        host,
        method,
        path: `${encodeRepoPath(slug.owner, slug.repo)}/issues/${input.number}/reactions`,
        body: { content },
      });
    });

  const invalidateAuthCaches = Effect.sync(() => {
    authGeneration += 1;
    viewerLoginByHost.clear();
  });

  return {
    kind: PROVIDER_KIND,
    capabilities: GITEA_ISSUE_CAPABILITIES,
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
