import type * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import type * as Schema from "effect/Schema";

import type {
  PullRequestAction,
  PullRequestActivity,
  PullRequestCapabilities,
  PullRequestComment,
  PullRequestListState,
  PullRequestMergeMethod,
  PullRequestReviewer,
  PullRequestReviewThread,
} from "@threadlines/contracts";
import { formatSchemaError } from "@threadlines/shared/schemaJson";
import { canonicalSourceControlHost } from "@threadlines/shared/sourceControl";

import type * as GitLabCliModule from "../sourceControl/GitLabCli.ts";
import { GitLabCli } from "../sourceControl/GitLabCli.ts";
import {
  buildGitLabDiscussionJson,
  buildGitLabGraphQlRequestJson,
  buildGitLabMergeJson,
  buildGitLabMergeRequestUpdateJson,
  buildGitLabNoteBodyJson,
  buildGitLabResolutionJson,
  buildGitLabReviewerIdsJson,
  decodeGitLabApprovalsJson,
  decodeGitLabAwardsJson,
  decodeGitLabCommitsJson,
  decodeGitLabDiffsJson,
  decodeGitLabDiscussionsPageJson,
  decodeGitLabMergeRequestDetailJson,
  decodeGitLabMergeRequestListJson,
  decodeGitLabMergeRequestPageJson,
  decodeGitLabNotesPageJson,
  decodeGitLabOwnAwardIdJson,
  decodeGitLabPipelineJobsPageJson,
  decodeGitLabProjectJson,
  decodeGitLabProjectUsersJson,
  decodeGitLabViewerJson,
  GITLAB_AWARD_EMOJI_GRAPHQL_QUERY,
  gitLabAwardName,
  mergeGitLabPipelineChecks,
  type GitLabDiffRefs,
  type GitLabMergeRequestRow,
  type GitLabPipelineJobEntry,
} from "./gitLabMergeRequest.ts";
import { capPullRequestDiff, PULL_REQUEST_DIFF_MAX_BYTES } from "./pullRequestDiff.ts";
import {
  PullRequestProviderError,
  type ProviderChangeRequest,
  type ProviderChangeRequestLookup,
  type ProviderChangeRequestSummary,
  type ProviderRepositoryRef,
  type PullRequestProviderApi,
} from "./PullRequestProvider.ts";

const PROVIDER_KIND = "gitlab" as const;
const DIFF_TIMEOUT_MS = 60_000;
/** GitLab's own ceiling on `per_page`. */
const MAX_PAGE_SIZE = 100;
/** Maximum pages fetched for pipeline jobs or MR activity before capping. */
const MAX_PIPELINE_JOB_PAGES = 5;
const MAX_ACTIVITY_PAGES = 5;
const LOOKUP_NUMBER_BATCH_SIZE = 50;
/** A merge waits on GitLab settling its pipeline and its merge train. */
const MERGE_TIMEOUT_MS = 60_000;

/**
 * Everything GitLab lets a reader do here. The project narrows `mergeMethods`,
 * because GitLab settles on one strategy per project rather than per merge
 * request.
 */
export const GITLAB_PULL_REQUEST_CAPABILITIES: PullRequestCapabilities = {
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
  ],
  mergeMethods: ["merge", "squash", "rebase"],
  // Rebase alone: GitLab moves a stale branch onto its target by replaying it,
  // and has nothing that merges the target back in the way GitHub's update
  // button can. Declaring only what it does is what lets a request to merge the
  // target in be refused rather than quietly rebasing.
  updateMethods: ["rebase"],
  reactions: true,
  review: {
    inlineComment: true,
    reply: true,
    resolve: true,
    // GitLab's blocking "Request changes" reviewer state is tier-gated
    // (Premium/Ultimate GraphQL) and this provider neither reads it back nor
    // clears it. Declaring only the verdicts we truthfully record keeps a plain
    // note from posing as a blocking refusal.
    verdicts: ["comment", "approve"],
  },
  reviewers: { request: true, listCandidates: true },
  edit: { pullRequest: true, comment: true },
};

/** Turns a `glab` failure into the reason the page renders an action for. */
export function classifyGitLabFailure(detail: string): PullRequestProviderError["reason"] {
  const lower = detail.toLowerCase();
  if (
    lower.includes("not available on path") ||
    lower.includes("command not found") ||
    lower.includes("enoent")
  ) {
    return "missing-tool";
  }
  if (
    lower.includes("not authenticated") ||
    lower.includes("not logged in") ||
    lower.includes("authentication") ||
    lower.includes("auth login") ||
    lower.includes("401")
  ) {
    return "unauthenticated";
  }
  if (lower.includes("rate limit") || lower.includes("429")) {
    return "rate-limited";
  }
  return "failed";
}

/**
 * The line of a `glab` failure worth showing. The CLI stacks its own wrapper
 * around GitLab's complaint, and only the last line of that stack is the host
 * talking.
 */
function lastFailureLine(detail: string): string {
  const lines = detail
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  return lines.length > 1 ? (lines[lines.length - 1] ?? detail.trim()) : detail.trim();
}

function toProviderError(operation: string, error: GitLabCliModule.GitLabCliError) {
  return new PullRequestProviderError({
    provider: PROVIDER_KIND,
    operation,
    reason: classifyGitLabFailure(error.detail),
    detail: lastFailureLine(error.detail),
  });
}

function isGitLabPipelineJobsAccessError(error: PullRequestProviderError): boolean {
  if (error.reason !== "failed") {
    return false;
  }
  const lower = error.detail.toLowerCase();
  return (
    /\b403\b/u.test(lower) ||
    /\b404\b/u.test(lower) ||
    lower.includes("forbidden") ||
    lower.includes("not found")
  );
}

function decodeError(operation: string, subject: string, failure: Cause.Cause<Schema.SchemaError>) {
  return new PullRequestProviderError({
    provider: PROVIDER_KIND,
    operation,
    reason: "failed",
    detail: `GitLab CLI returned invalid ${subject} JSON: ${formatSchemaError(failure)}`,
  });
}

function resolveGitLabHost(host: string | undefined): string {
  return canonicalSourceControlHost(host) ?? "gitlab.com";
}

function gitLabApiHostArgs(host: string | undefined): ReadonlyArray<string> {
  const resolved = resolveGitLabHost(host);
  return resolved === "gitlab.com" ? [] : ["--hostname", resolved];
}

function gitLabRepoArg(repository: string, host: string | undefined): string {
  const resolved = resolveGitLabHost(host);
  return resolved === "gitlab.com" ? repository : `${resolved}/${repository}`;
}

/** A GitLab project is addressed by its whole path, encoded as one segment. */
function projectPath(repository: string): string {
  return encodeURIComponent(repository.trim());
}

function query(params: ReadonlyArray<readonly [string, string]>): string {
  return params.map(([key, value]) => `${key}=${encodeURIComponent(value)}`).join("&");
}

function toLookupSummary(row: GitLabMergeRequestRow): ProviderChangeRequestSummary {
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
    ...(row.settledAt === undefined ? {} : { settledAt: row.settledAt }),
    ...(row.autoMergeEnabled === undefined ? {} : { autoMergeEnabled: row.autoMergeEnabled }),
  };
}

/**
 * GitLab reports neither added nor removed lines on a merge request, so the
 * row omits the stat rather than inventing one.
 */
function withoutLineCounts(row: GitLabMergeRequestRow): ProviderChangeRequest {
  return { ...row, additions: 0, deletions: 0 };
}

/** GitLab's own name for each slice; `closed` already excludes merged ones. */
function stateParam(state: PullRequestListState): string {
  return state === "open" ? "opened" : state;
}

function actionArgs(
  action: PullRequestAction,
  mergeMethod: PullRequestMergeMethod | undefined,
): ReadonlyArray<string> {
  const strategy =
    mergeMethod === "squash" ? ["--squash"] : mergeMethod === "rebase" ? ["--rebase"] : [];
  switch (action) {
    // glab arms auto-merge whenever a pipeline is running. The button means merge now.
    case "merge":
      return ["merge", "--auto-merge=false", "--yes", ...strategy];
    // The same command with the flag the other way up: here the wait is the point.
    case "enable-auto-merge":
      return ["merge", "--auto-merge=true", "--yes", ...strategy];
    case "ready":
      return ["update", "--ready"];
    case "draft":
      return ["update", "--draft"];
    case "close":
      return ["close"];
    case "reopen":
      return ["reopen"];
    // A rebase, because GitLab has no merge-the-target-in equivalent of
    // GitHub's update button, which is why this host declares `rebase` alone.
    case "update-branch":
      return ["rebase"];
    // Never reached: taking the arming back has no `glab mr` command, so the
    // provider sends it to the API instead; rerun-failed-checks is not declared.
    case "disable-auto-merge":
    case "rerun-failed-checks":
      return [];
  }
}

export const make = Effect.fn("makeGitLabPullRequestProvider")(function* () {
  const gitlab = yield* GitLabCli;

  const run = (input: {
    readonly operation: string;
    readonly cwd: string;
    readonly args: ReadonlyArray<string>;
    readonly stdin?: string;
    readonly timeoutMs?: number;
    readonly maxOutputBytes?: number;
  }) =>
    gitlab
      .execute({
        cwd: input.cwd,
        args: input.args,
        ...(input.stdin === undefined ? {} : { stdin: input.stdin }),
        ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
        ...(input.maxOutputBytes === undefined ? {} : { maxOutputBytes: input.maxOutputBytes }),
      })
      .pipe(Effect.mapError((error) => toProviderError(input.operation, error)));

  /**
   * One REST call through `glab api`. A body travels on stdin, so a reader's
   * own words never reach argv; unlike `gh`, `glab api --input` sends no content
   * type at all and GitLab answers a bodyless one with HTTP 415.
   */
  const api = (input: {
    readonly operation: string;
    readonly cwd: string;
    readonly host?: string;
    readonly path: string;
    readonly method?: "POST" | "PUT" | "DELETE";
    readonly stdin?: string;
    readonly timeoutMs?: number;
    readonly maxOutputBytes?: number;
  }) =>
    run({
      operation: input.operation,
      cwd: input.cwd,
      args: [
        "api",
        ...gitLabApiHostArgs(input.host),
        input.path,
        ...(input.method === undefined ? [] : ["--method", input.method]),
        ...(input.stdin === undefined
          ? []
          : ["--input", "-", "--header", "Content-Type: application/json"]),
      ],
      ...(input.stdin === undefined ? {} : { stdin: input.stdin }),
      ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
      ...(input.maxOutputBytes === undefined ? {} : { maxOutputBytes: input.maxOutputBytes }),
    });

  const apiRead = <A>(input: {
    readonly operation: string;
    readonly subject: string;
    readonly cwd: string;
    readonly host?: string;
    readonly path: string;
    readonly timeoutMs?: number;
    readonly maxOutputBytes?: number;
    readonly decode: (raw: string) => Result.Result<A, Cause.Cause<Schema.SchemaError>>;
  }) =>
    api(input).pipe(
      Effect.flatMap((output) => {
        const decoded = input.decode(output.stdout.trim());
        return Result.isSuccess(decoded)
          ? Effect.succeed(decoded.success)
          : Effect.fail(decodeError(input.operation, input.subject, decoded.failure));
      }),
    );

  const mergeRequestPath = (input: ProviderRepositoryRef & { readonly number: number }) =>
    `projects/${projectPath(input.repository)}/merge_requests/${input.number}`;

  const hostOpt = (host: string | undefined): { readonly host?: string } =>
    host === undefined ? {} : { host };

  const readViewer = (operation: string, cwd: string, host?: string) =>
    apiRead({
      operation,
      subject: "user",
      cwd,
      ...hostOpt(host),
      path: "user",
      decode: decodeGitLabViewerJson,
    });

  /** The merge request itself, which several calls need different parts of. */
  const readDetail = (
    operation: string,
    input: ProviderRepositoryRef & { readonly number: number },
  ) =>
    apiRead({
      operation,
      subject: "merge request",
      cwd: input.cwd,
      ...hostOpt(input.host),
      // How far behind the target branch this one is comes only when asked for
      // by name, and it is asked for here because it is the same merge request.
      path: `${mergeRequestPath(input)}?${query([["include_diverged_commits_count", "true"]])}`,
      decode: decodeGitLabMergeRequestDetailJson,
    });

  const requireDiffRefs = (
    operation: string,
    input: ProviderRepositoryRef & { readonly number: number },
  ) =>
    readDetail(operation, input).pipe(
      Effect.flatMap((row): Effect.Effect<GitLabDiffRefs, PullRequestProviderError> =>
        row.diffRefs === null
          ? Effect.fail(
              new PullRequestProviderError({
                provider: PROVIDER_KIND,
                operation,
                reason: "failed",
                detail: "This merge request reported no revisions to place a comment against.",
              }),
            )
          : Effect.succeed(row.diffRefs),
      ),
    );

  /** Where an award is written: a note of the merge request, or the request. */
  const awardPath = (
    input: ProviderRepositoryRef & { readonly number: number; readonly subjectId?: string },
  ) => {
    const base = mergeRequestPath(input);
    return input.subjectId === undefined
      ? `${base}/award_emoji`
      : `${base}/notes/${encodeURIComponent(input.subjectId)}/award_emoji`;
  };

  const provider: PullRequestProviderApi = {
    kind: PROVIDER_KIND,
    capabilities: GITLAB_PULL_REQUEST_CAPABILITIES,

    getViewer: (input) => readViewer("getViewer", input.cwd, input.host),

    listChangeRequests: (input) =>
      apiRead({
        operation: "list",
        subject: "MR list",
        cwd: input.cwd,
        ...hostOpt(input.host),
        path: `projects/${projectPath(input.repository)}/merge_requests?${query([
          ["state", stateParam(input.state)],
          ["order_by", "updated_at"],
          ["sort", "desc"],
          ["per_page", String(Math.min(input.limit, MAX_PAGE_SIZE))],
        ])}`,
        decode: decodeGitLabMergeRequestListJson,
      }).pipe(Effect.map((rows) => rows.map(withoutLineCounts))),

    // Only the start of the span is asked for: a fast-forward merge keeps its
    // commit's older date, so it can land long after the release seems to end.
    listMergedChangeRequests: (input) =>
      Effect.gen(function* () {
        const rows: ProviderChangeRequest[] = [];
        for (let pageNumber = 1; rows.length < input.limit; pageNumber += 1) {
          const page = yield* apiRead({
            operation: "list",
            subject: "MR list",
            cwd: input.cwd,
            ...hostOpt(input.host),
            path: `projects/${projectPath(input.repository)}/merge_requests?${query([
              ["state", "merged"],
              ["target_branch", input.baseBranch],
              ["merged_after", input.mergedSince],
              // A merge updates the request, so this narrows the answer of an
              // older GitLab that does not know the one above.
              ["updated_after", input.mergedSince],
              ["order_by", "updated_at"],
              ["sort", "asc"],
              ["per_page", String(MAX_PAGE_SIZE)],
              ["page", String(pageNumber)],
            ])}`,
            decode: decodeGitLabMergeRequestPageJson,
          });
          rows.push(...page.rows.map(withoutLineCounts));
          if (page.rawCount < MAX_PAGE_SIZE) return { rows, capped: false };
        }
        return { rows, capped: true };
      }),

    getChangeRequest: (input) =>
      Effect.gen(function* () {
        const [row, approvals] = yield* Effect.all(
          [
            readDetail("detail", input),
            // Approval is the only per-reviewer verdict GitLab records, and it
            // lives on an endpoint of its own. A refusal to answer costs the
            // reviewers their verdicts, not the reader their detail.
            apiRead({
              operation: "detail",
              subject: "approvals",
              cwd: input.cwd,
              ...hostOpt(input.host),
              path: `${mergeRequestPath(input)}/approvals`,
              decode: decodeGitLabApprovalsJson,
            }).pipe(Effect.catch(() => Effect.succeed<ReadonlyArray<string>>([]))),
          ],
          { concurrency: 2 },
        );

        const { headPipelineId } = row;
        const checks =
          headPipelineId === null
            ? row.checks
            : yield* Effect.gen(function* () {
                const jobs: GitLabPipelineJobEntry[] = [];
                for (let pageNumber = 1; pageNumber <= MAX_PIPELINE_JOB_PAGES; pageNumber += 1) {
                  const page = yield* apiRead({
                    operation: "detail",
                    subject: "pipeline jobs",
                    cwd: input.cwd,
                    ...hostOpt(input.host),
                    path: `projects/${projectPath(input.repository)}/pipelines/${headPipelineId}/jobs?${query(
                      [
                        ["per_page", String(MAX_PAGE_SIZE)],
                        ["page", String(pageNumber)],
                      ],
                    )}`,
                    decode: decodeGitLabPipelineJobsPageJson,
                  });
                  jobs.push(...page.entries);
                  if (page.rawCount < MAX_PAGE_SIZE) {
                    break;
                  }
                }
                return mergeGitLabPipelineChecks({
                  jobs,
                  headPipelineCheck: row.checks[0] ?? null,
                  // GitLab found it in this project, or the jobs would be a 404.
                  pipelineId: headPipelineId,
                });
              }).pipe(
                // UI reads can degrade to the summary pipeline check on any
                // jobs error, while fresh automation reads only fall back on
                // permanent access errors (403/404) so transient outages never
                // flap check names between real jobs and the fallback "Pipeline".
                Effect.catchIf(
                  (error) => input.fresh !== true || isGitLabPipelineJobsAccessError(error),
                  () => Effect.succeed(row.checks),
                ),
              );

        const approved = new Set(approvals.map((login) => login.toLowerCase()));
        const reviewers = row.reviewers.map((reviewer): PullRequestReviewer => ({
          id: reviewer.id,
          kind: "user",
          login: reviewer.login,
          state: approved.has(reviewer.login.toLowerCase()) ? "approved" : "pending",
          avatarUrl: reviewer.avatarUrl,
        }));
        // Somebody may approve without having been asked, which GitLab
        // reports on the approvals endpoint alone.
        const listed = new Set(reviewers.map((reviewer) => reviewer.login.toLowerCase()));
        for (const login of approvals) {
          if (!listed.has(login.toLowerCase())) {
            // The approvals endpoint names no picture with the account.
            reviewers.push({
              id: login,
              kind: "user",
              login,
              state: "approved",
              avatarUrl: null,
            });
          }
        }
        return {
          ...row,
          additions: 0,
          deletions: 0,
          checks,
          reviewers,
          // A GitLab too old to count the divergence says nothing rather than
          // "up to date": a missing banner beats a wrong all-clear.
          baseComparison:
            row.behindBy === null ? "unknown" : row.behindBy > 0 ? "behind" : "up-to-date",
          ...(approvals.length > 0 ? { reviewDecision: "approved" as const } : {}),
          ...(row.headSha === undefined ? {} : { headSha: row.headSha }),
        };
      }),

    lookupChangeRequests: (input) =>
      Effect.gen(function* () {
        const numbers = new Map<number, ProviderChangeRequestSummary | null>();
        const branches = new Map<string, ProviderChangeRequestSummary | null>();

        const uniqueNumbers = [...new Set(input.numbers)];
        for (let offset = 0; offset < uniqueNumbers.length; offset += LOOKUP_NUMBER_BATCH_SIZE) {
          const batch = uniqueNumbers.slice(offset, offset + LOOKUP_NUMBER_BATCH_SIZE);
          const rows = yield* apiRead({
            operation: "lookup",
            subject: "MR lookup",
            cwd: input.cwd,
            ...hostOpt(input.host),
            path: `projects/${projectPath(input.repository)}/merge_requests?${query([
              ["state", "all"],
              ["per_page", String(MAX_PAGE_SIZE)],
              ...batch.map((number): readonly [string, string] => ["iids[]", String(number)]),
            ])}`,
            decode: decodeGitLabMergeRequestListJson,
          });
          const byNumber = new Map(rows.map((row) => [row.number, row]));
          for (const number of batch) {
            const matched = byNumber.get(number);
            numbers.set(number, matched === undefined ? null : toLookupSummary(matched));
          }
        }

        const uniqueBranches = [...new Set(input.branches)];
        if (uniqueBranches.length > 0) {
          const defaultBranch = yield* apiRead({
            operation: "lookup",
            subject: "project",
            cwd: input.cwd,
            ...hostOpt(input.host),
            path: `projects/${projectPath(input.repository)}`,
            decode: decodeGitLabProjectJson,
          }).pipe(
            Effect.map((access) => Option.some(access.defaultBranch)),
            Effect.catch(() => Effect.succeed(Option.none<string | null>())),
          );
          yield* Effect.forEach(
            uniqueBranches,
            (branch) =>
              Effect.gen(function* () {
                const openRows = yield* apiRead({
                  operation: "lookup",
                  subject: "MR branch lookup",
                  cwd: input.cwd,
                  ...hostOpt(input.host),
                  path: `projects/${projectPath(input.repository)}/merge_requests?${query([
                    ["state", "opened"],
                    ["source_branch", branch],
                    ["order_by", "updated_at"],
                    ["sort", "desc"],
                    ["per_page", String(MAX_PAGE_SIZE)],
                  ])}`,
                  decode: decodeGitLabMergeRequestListJson,
                });
                const sameRepoOpen = openRows.find((row) => row.isCrossRepository !== true);
                if (sameRepoOpen !== undefined) {
                  branches.set(branch, toLookupSummary(sameRepoOpen));
                  return;
                }
                if (openRows.length >= MAX_PAGE_SIZE) {
                  // Page was filled with fork MRs; leave omitted as inconclusive.
                  return;
                }
                if (Option.isSome(defaultBranch) && branch === defaultBranch.value) {
                  branches.set(branch, null);
                  return;
                }

                const allRows = yield* apiRead({
                  operation: "lookup",
                  subject: "MR branch lookup",
                  cwd: input.cwd,
                  ...hostOpt(input.host),
                  path: `projects/${projectPath(input.repository)}/merge_requests?${query([
                    ["state", "all"],
                    ["source_branch", branch],
                    ["order_by", "updated_at"],
                    ["sort", "desc"],
                    ["per_page", String(MAX_PAGE_SIZE)],
                  ])}`,
                  decode: decodeGitLabMergeRequestListJson,
                });
                const sameRepoAll = allRows.filter((row) => row.isCrossRepository !== true);
                const openRow = sameRepoAll.find((row) => row.state === "open");
                if (openRow !== undefined) {
                  branches.set(branch, toLookupSummary(openRow));
                  return;
                }
                if (sameRepoAll.length === 0) {
                  if (allRows.length < MAX_PAGE_SIZE) {
                    branches.set(branch, null);
                  }
                  return;
                }
                if (Option.isNone(defaultBranch)) {
                  // Cannot prove this branch is not the default branch; leave
                  // omitted rather than attaching a settled MR to main.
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
            { concurrency: 4, discard: true },
          );
        }

        return { numbers, branches } satisfies ProviderChangeRequestLookup;
      }),

    getChangeRequestActivity: (input) =>
      Effect.gen(function* () {
        // GitLab names who wrote a note but never whether that is the reader,
        // so the account must resolve before classifying notes; failing here
        // avoids misclassifying the viewer's own comments as external review.
        const viewer = yield* readViewer("activity", input.cwd, input.host);
        if (viewer === null) {
          return yield* new PullRequestProviderError({
            provider: PROVIDER_KIND,
            operation: "activity",
            reason: "unauthenticated",
            detail: "GitLab did not name the signed-in account.",
          });
        }
        const page = query([["per_page", String(MAX_PAGE_SIZE)]]);
        const [comments, threads, commits, awards] = yield* Effect.all(
          [
            Effect.gen(function* () {
              const byId = new Map<string, PullRequestComment>();
              let truncated = true;
              // Read newest first so long-running MRs with hundreds of older
              // system notes still surface recent reviewer comments within the
              // page cap, then sort ascending chronologically for display.
              for (let pageNumber = 1; pageNumber <= MAX_ACTIVITY_PAGES; pageNumber += 1) {
                const notesPage = yield* apiRead({
                  operation: "activity",
                  subject: "notes",
                  cwd: input.cwd,
                  ...hostOpt(input.host),
                  path: `${mergeRequestPath(input)}/notes?${query([
                    ["per_page", String(MAX_PAGE_SIZE)],
                    ["page", String(pageNumber)],
                    ["order_by", "created_at"],
                    ["sort", "desc"],
                  ])}`,
                  decode: (raw) => decodeGitLabNotesPageJson(raw, viewer),
                });
                for (const comment of notesPage.comments) {
                  if (!byId.has(comment.id)) {
                    byId.set(comment.id, comment);
                  }
                }
                if (notesPage.rawCount < MAX_PAGE_SIZE) {
                  truncated = false;
                  break;
                }
              }
              const items = [...byId.values()].toSorted((left, right) => {
                const byTime = left.createdAt.localeCompare(right.createdAt);
                return byTime !== 0 ? byTime : Number(left.id) - Number(right.id);
              });
              return { items, truncated };
            }),
            Effect.gen(function* () {
              const byId = new Map<string, PullRequestReviewThread>();
              for (let pageNumber = 1; pageNumber <= MAX_ACTIVITY_PAGES; pageNumber += 1) {
                const discussionsPage = yield* apiRead({
                  operation: "activity",
                  subject: "discussions",
                  cwd: input.cwd,
                  ...hostOpt(input.host),
                  path: `${mergeRequestPath(input)}/discussions?${query([
                    ["per_page", String(MAX_PAGE_SIZE)],
                    ["page", String(pageNumber)],
                  ])}`,
                  decode: (raw) => decodeGitLabDiscussionsPageJson(raw, viewer),
                });
                for (const thread of discussionsPage.threads) {
                  if (!byId.has(thread.id)) {
                    byId.set(thread.id, thread);
                  }
                }
                if (discussionsPage.rawCount < MAX_PAGE_SIZE) {
                  break;
                }
              }
              return [...byId.values()];
            }),
            apiRead({
              operation: "activity",
              subject: "commits",
              cwd: input.cwd,
              ...hostOpt(input.host),
              path: `${mergeRequestPath(input)}/commits?${page}`,
              decode: decodeGitLabCommitsJson,
            }),
            // The notes endpoint carries no award of any kind, so they are read
            // beside it. A failed read costs the conversation its reactions
            // rather than its words.
            api({
              operation: "activity",
              cwd: input.cwd,
              ...hostOpt(input.host),
              path: "graphql",
              method: "POST",
              stdin: buildGitLabGraphQlRequestJson({
                query: GITLAB_AWARD_EMOJI_GRAPHQL_QUERY,
                variables: { fullPath: input.repository, iid: String(input.number) },
              }),
            }).pipe(
              Effect.flatMap((output) => {
                const decoded = decodeGitLabAwardsJson(output.stdout.trim(), viewer);
                return Result.isSuccess(decoded)
                  ? Effect.succeed(decoded.success)
                  : Effect.fail(decodeError("activity", "awards", decoded.failure));
              }),
              Effect.catch(() =>
                Effect.succeed({
                  reactions: [],
                  reactionsByNoteId: new Map<string, ReadonlyArray<never>>(),
                }),
              ),
            ),
          ],
          { concurrency: 4 },
        );

        return {
          comments: comments.items.map((comment): PullRequestComment => ({
            ...comment,
            reactions: awards.reactionsByNoteId.get(comment.id) ?? [],
          })),
          commits,
          reviewThreads: threads.map((thread): PullRequestReviewThread => ({
            ...thread,
            comments: thread.comments.map((comment) => ({
              ...comment,
              reactions: awards.reactionsByNoteId.get(comment.id) ?? [],
            })),
          })),
          reactions: awards.reactions,
          ...(comments.truncated ? { truncated: true } : {}),
        } satisfies PullRequestActivity;
      }),

    getDiff: (input) =>
      api({
        operation: "diff",
        cwd: input.cwd,
        ...hostOpt(input.host),
        path: `${mergeRequestPath(input)}/diffs?${query([
          ["per_page", String(MAX_PAGE_SIZE)],
          ["page", "1"],
        ])}`,
        timeoutMs: DIFF_TIMEOUT_MS,
        maxOutputBytes: PULL_REQUEST_DIFF_MAX_BYTES,
      }).pipe(
        Effect.flatMap((output) => {
          // GitLab hands its diff over as JSON, so a byte-truncated answer is a
          // broken document rather than a short patch: there is nothing to
          // salvage, and saying so beats a decode failure nobody can read.
          if (output.stdoutTruncated) {
            return Effect.fail(
              new PullRequestProviderError({
                provider: PROVIDER_KIND,
                operation: "diff",
                reason: "failed",
                detail: "This merge request's diff was too large to read.",
              }),
            );
          }
          const decoded = decodeGitLabDiffsJson(output.stdout.trim());
          return Result.isSuccess(decoded)
            ? Effect.succeed(
                capPullRequestDiff({
                  patch: decoded.success.patch,
                  // A full page means GitLab has more files than this read asked
                  // for, so the patch stops short of the whole change set.
                  truncated: decoded.success.truncated || decoded.success.rawCount >= MAX_PAGE_SIZE,
                }),
              )
            : Effect.fail(decodeError("diff", "diff", decoded.failure));
        }),
      ),

    runAction: (input) => {
      // `glab mr merge` arms auto-merge and never disarms it, so the one
      // direction the CLI has no flag for goes to the API instead.
      if (input.action === "disable-auto-merge") {
        return api({
          operation: "runAction",
          cwd: input.cwd,
          ...hostOpt(input.host),
          path: `${mergeRequestPath(input)}/cancel_merge_when_pipeline_succeeds`,
          method: "POST",
        }).pipe(Effect.asVoid);
      }
      // Automated merges supply `expectedHeadSha`; use GitLab's REST merge
      // endpoint with `sha` so GitLab rejects HTTP 409 if a newer commit landed.
      if (input.action === "merge" && input.expectedHeadSha !== undefined) {
        return api({
          operation: "runAction",
          cwd: input.cwd,
          ...hostOpt(input.host),
          path: `${mergeRequestPath(input)}/merge`,
          method: "PUT",
          stdin: buildGitLabMergeJson({
            sha: input.expectedHeadSha,
            ...(input.mergeMethod === "squash" ? { squash: true } : {}),
            ...(input.deleteBranch === true ? { shouldRemoveSourceBranch: true } : {}),
          }),
          timeoutMs: MERGE_TIMEOUT_MS,
        }).pipe(Effect.asVoid);
      }
      const [subcommand = input.action, ...flags] = actionArgs(input.action, input.mergeMethod);
      return run({
        operation: "runAction",
        cwd: input.cwd,
        args: [
          "mr",
          subcommand,
          String(input.number),
          "--repo",
          gitLabRepoArg(input.repository, input.host),
          ...flags,
        ],
        ...(input.action === "merge" ? { timeoutMs: MERGE_TIMEOUT_MS } : {}),
      }).pipe(Effect.asVoid);
    },

    comment: (input) =>
      api({
        operation: "comment",
        cwd: input.cwd,
        ...hostOpt(input.host),
        path: `${mergeRequestPath(input)}/notes`,
        method: "POST",
        stdin: buildGitLabNoteBodyJson(input.body),
      }).pipe(
        // GitLab answers with the note, whose own URL it does not carry; the
        // merge request page is where the reader finds it.
        Effect.as({ url: null }),
      ),

    submitReview: (input) =>
      Effect.gen(function* () {
        if (input.verdict === "request-changes") {
          return yield* Effect.fail(
            new PullRequestProviderError({
              provider: PROVIDER_KIND,
              operation: "submitReview",
              reason: "failed",
              detail: "GitLab does not support requesting changes as a blocking review verdict.",
            }),
          );
        }

        // GitLab has no pending review to attach comments to, so a review is
        // replayed as the requests it is made of: the line comments, then the
        // summary, then the verdict. A failure part-way leaves what already
        // landed in place, which is why the verdict goes last: a half-sent
        // review is never an approval.
        if (input.comments.length > 0) {
          const refs = yield* requireDiffRefs("submitReview", input);
          yield* Effect.forEach(
            input.comments,
            (comment) =>
              api({
                operation: "submitReview",
                cwd: input.cwd,
                ...hostOpt(input.host),
                path: `${mergeRequestPath(input)}/discussions`,
                method: "POST",
                stdin: buildGitLabDiscussionJson({ comment, refs }),
              }),
            { discard: true },
          );
        }

        const body = input.body.trim();
        if (body.length > 0) {
          yield* api({
            operation: "submitReview",
            cwd: input.cwd,
            ...hostOpt(input.host),
            path: `${mergeRequestPath(input)}/notes`,
            method: "POST",
            stdin: buildGitLabNoteBodyJson(input.body),
          });
        }

        if (input.verdict === "approve") {
          yield* api({
            operation: "submitReview",
            cwd: input.cwd,
            ...hostOpt(input.host),
            path: `${mergeRequestPath(input)}/approve`,
            method: "POST",
          });
        }

        return { url: null };
      }),

    replyToThread: (input) =>
      api({
        operation: "replyToThread",
        cwd: input.cwd,
        ...hostOpt(input.host),
        path: `${mergeRequestPath(input)}/discussions/${encodeURIComponent(input.threadId)}/notes`,
        method: "POST",
        stdin: buildGitLabNoteBodyJson(input.body),
      }).pipe(Effect.asVoid),

    setThreadResolution: (input) =>
      api({
        operation: "setThreadResolution",
        cwd: input.cwd,
        ...hostOpt(input.host),
        path: `${mergeRequestPath(input)}/discussions/${encodeURIComponent(input.threadId)}`,
        method: "PUT",
        stdin: buildGitLabResolutionJson(input.resolved),
      }).pipe(Effect.asVoid),

    // Every subject reachable here is addressed under this merge request's own
    // path, so an id from elsewhere cannot be written to: GitLab answers 404
    // for a note that does not hang off it.
    setReaction: (input) =>
      Effect.gen(function* () {
        const subject = awardPath(input);
        if (input.reacted) {
          yield* api({
            operation: "setReaction",
            cwd: input.cwd,
            ...hostOpt(input.host),
            path: `${subject}?${query([["name", gitLabAwardName(input.content)]])}`,
            method: "POST",
          });
          return;
        }
        // GitLab deletes an award by its id and takes no emoji name there, so
        // the reader's own award is looked up first. Nothing to delete is
        // success: the reaction the caller asked to take back is already gone.
        const viewer = yield* readViewer("setReaction", input.cwd, input.host);
        if (viewer === null) {
          return yield* Effect.fail(
            new PullRequestProviderError({
              provider: PROVIDER_KIND,
              operation: "setReaction",
              reason: "unauthenticated",
              detail: "GitLab did not name the signed-in account.",
            }),
          );
        }
        const listed = yield* api({
          operation: "setReaction",
          cwd: input.cwd,
          ...hostOpt(input.host),
          path: subject,
        });
        const own = decodeGitLabOwnAwardIdJson(listed.stdout.trim(), {
          content: input.content,
          viewer,
        });
        if (!Result.isSuccess(own)) {
          return yield* Effect.fail(decodeError("setReaction", "awards", own.failure));
        }
        if (own.success === null) {
          return;
        }
        yield* api({
          operation: "setReaction",
          cwd: input.cwd,
          ...hostOpt(input.host),
          path: `${subject}/${own.success}`,
          method: "DELETE",
        });
      }),

    updateChangeRequest: (input) =>
      api({
        operation: "update",
        cwd: input.cwd,
        ...hostOpt(input.host),
        path: mergeRequestPath(input),
        method: "PUT",
        stdin: buildGitLabMergeRequestUpdateJson({
          ...(input.title === undefined ? {} : { title: input.title }),
          ...(input.body === undefined ? {} : { body: input.body }),
        }),
      }).pipe(Effect.asVoid),

    // The kind is not read: every remark this provider hands out, positioned or
    // not, carries a plain REST note id, and one endpoint rewrites both.
    updateComment: (input) =>
      api({
        operation: "updateComment",
        cwd: input.cwd,
        ...hostOpt(input.host),
        path: `${mergeRequestPath(input)}/notes/${encodeURIComponent(input.commentId)}`,
        method: "PUT",
        stdin: buildGitLabNoteBodyJson(input.body),
      }).pipe(Effect.asVoid),

    // Users only: GitLab asks a person for a review, and the groups that stand
    // in for one live in approval rules rather than on a merge request.
    listReviewerCandidates: (input) =>
      Effect.all(
        [
          apiRead({
            operation: "reviewerCandidates",
            subject: "project users",
            cwd: input.cwd,
            ...hostOpt(input.host),
            path: `projects/${projectPath(input.repository)}/users?${query([
              ["per_page", String(MAX_PAGE_SIZE)],
            ])}`,
            decode: decodeGitLabProjectUsersJson,
          }),
          readDetail("reviewerCandidates", input),
        ],
        { concurrency: 2 },
      ).pipe(
        Effect.map(([users, row]) => {
          const requested = new Set(row.reviewers.map((reviewer) => reviewer.login.toLowerCase()));
          const author = row.author?.login.toLowerCase() ?? null;
          return {
            // The author is dropped rather than shown unusable: GitLab refuses
            // to make whoever opened a merge request its reviewer.
            candidates: users.candidates.flatMap((candidate) =>
              candidate.login.toLowerCase() === author
                ? []
                : [{ ...candidate, requested: requested.has(candidate.login.toLowerCase()) }],
            ),
          };
        }),
      ),

    setReviewerRequest: (input) =>
      readDetail("requestReviewers", input).pipe(
        Effect.flatMap((row) =>
          api({
            operation: "requestReviewers",
            cwd: input.cwd,
            ...hostOpt(input.host),
            path: mergeRequestPath(input),
            method: "PUT",
            stdin: buildGitLabReviewerIdsJson({
              current: row.reviewers.map((reviewer) => reviewer.id),
              reviewers: input.reviewers,
              requested: input.requested,
            }),
          }),
        ),
        Effect.asVoid,
      ),

    getRepositoryAccess: (input) =>
      apiRead({
        operation: "repository",
        subject: "project",
        cwd: input.cwd,
        ...hostOpt(input.host),
        path: `projects/${projectPath(input.repository)}?license=false`,
        decode: decodeGitLabProjectJson,
      }),
  };

  return provider;
});
