import type * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import {
  TrimmedNonEmptyString,
  type PullRequestActor,
  type PullRequestCheck,
  type PullRequestCheckStatus,
  type PullRequestChecksState,
  type PullRequestComment,
  type PullRequestCommit,
  type PullRequestDiffSide,
  type PullRequestLabel,
  type PullRequestMergeability,
  type PullRequestMergeMethod,
  type PullRequestReaction,
  type PullRequestReactionContent,
  type PullRequestReviewCommentDraft,
  type PullRequestReviewDecision,
  type PullRequestReviewer,
  type PullRequestReviewerCandidate,
  type PullRequestReviewPosition,
  type PullRequestReviewState,
  type PullRequestReviewThread,
  type PullRequestReviewVerdict,
  type PullRequestState,
  type PullRequestThreadComment,
  type PullRequestWriteAccess,
} from "@threadlines/contracts";
import { decodeJsonResult } from "@threadlines/shared/schemaJson";
import {
  extractTrailingCoAuthorTrailers,
  stripAiCoAuthorTrailers,
} from "@threadlines/shared/sourceControl";

import {
  GiteaPullRequestBranchSchema,
  resolveGiteaPullRequestBranchName,
} from "../sourceControl/giteaPullRequests.ts";

type DecodeFailure = Cause.Cause<Schema.SchemaError>;

const REACTION_TO_GITEA: Readonly<Record<PullRequestReactionContent, string>> = {
  "thumbs-up": "+1",
  "thumbs-down": "-1",
  laugh: "laugh",
  hooray: "hooray",
  confused: "confused",
  heart: "heart",
  rocket: "rocket",
  eyes: "eyes",
};

const GITEA_TO_REACTION: Readonly<Record<string, PullRequestReactionContent>> = {
  "+1": "thumbs-up",
  "-1": "thumbs-down",
  laugh: "laugh",
  hooray: "hooray",
  confused: "confused",
  heart: "heart",
  rocket: "rocket",
  eyes: "eyes",
};

const REACTION_ORDER: ReadonlyArray<PullRequestReactionContent> = [
  "thumbs-up",
  "thumbs-down",
  "laugh",
  "hooray",
  "confused",
  "heart",
  "rocket",
  "eyes",
];

const GiteaUserSchema = Schema.Struct({
  id: Schema.optional(Schema.NullOr(Schema.Int)),
  login: Schema.optional(Schema.NullOr(Schema.String)),
  username: Schema.optional(Schema.NullOr(Schema.String)),
  full_name: Schema.optional(Schema.NullOr(Schema.String)),
  avatar_url: Schema.optional(Schema.NullOr(Schema.String)),
  user_type: Schema.optional(Schema.NullOr(Schema.String)),
  is_bot: Schema.optional(Schema.NullOr(Schema.Boolean)),
});

const GiteaTeamSchema = Schema.Struct({
  id: Schema.optional(Schema.NullOr(Schema.Int)),
  name: Schema.optional(Schema.NullOr(Schema.String)),
});

const GiteaLabelSchema = Schema.Struct({
  name: Schema.optional(Schema.NullOr(Schema.String)),
  color: Schema.optional(Schema.NullOr(Schema.String)),
});

const GiteaPullRequestBranchInfoSchema = Schema.Struct({
  ...GiteaPullRequestBranchSchema.fields,
  repo_id: Schema.optional(Schema.NullOr(Schema.Int)),
});

const GiteaPullRequestRowSchema = Schema.Struct({
  number: Schema.Int,
  title: TrimmedNonEmptyString,
  body: Schema.optional(Schema.NullOr(Schema.String)),
  state: Schema.optional(Schema.NullOr(Schema.String)),
  draft: Schema.optional(Schema.NullOr(Schema.Boolean)),
  merged: Schema.optional(Schema.NullOr(Schema.Boolean)),
  mergeable: Schema.optional(Schema.NullOr(Schema.Boolean)),
  additions: Schema.optional(Schema.NullOr(Schema.Int)),
  deletions: Schema.optional(Schema.NullOr(Schema.Int)),
  changed_files: Schema.optional(Schema.NullOr(Schema.Int)),
  created_at: Schema.optional(Schema.NullOr(Schema.String)),
  updated_at: Schema.optional(Schema.NullOr(Schema.String)),
  merged_at: Schema.optional(Schema.NullOr(Schema.String)),
  merge_commit_sha: Schema.optional(Schema.NullOr(Schema.String)),
  closed_at: Schema.optional(Schema.NullOr(Schema.String)),
  html_url: TrimmedNonEmptyString,
  user: Schema.optional(Schema.NullOr(GiteaUserSchema)),
  head: GiteaPullRequestBranchInfoSchema,
  base: GiteaPullRequestBranchInfoSchema,
  labels: Schema.optional(Schema.NullOr(Schema.Array(GiteaLabelSchema))),
  requested_reviewers: Schema.optional(Schema.NullOr(Schema.Array(GiteaUserSchema))),
  requested_reviewers_teams: Schema.optional(Schema.NullOr(Schema.Array(GiteaTeamSchema))),
});

const GiteaRepositorySchema = Schema.Struct({
  default_branch: Schema.optional(Schema.NullOr(Schema.String)),
  allow_merge_commits: Schema.optional(Schema.NullOr(Schema.Boolean)),
  allow_squash_merge: Schema.optional(Schema.NullOr(Schema.Boolean)),
  allow_rebase: Schema.optional(Schema.NullOr(Schema.Boolean)),
  allow_rebase_explicit: Schema.optional(Schema.NullOr(Schema.Boolean)),
  allow_fast_forward_only_merge: Schema.optional(Schema.NullOr(Schema.Boolean)),
  permissions: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        admin: Schema.optional(Schema.NullOr(Schema.Boolean)),
        push: Schema.optional(Schema.NullOr(Schema.Boolean)),
        pull: Schema.optional(Schema.NullOr(Schema.Boolean)),
      }),
    ),
  ),
});

const GiteaCommitStatusSchema = Schema.Struct({
  id: Schema.optional(Schema.NullOr(Schema.Int)),
  context: Schema.optional(Schema.NullOr(Schema.String)),
  status: Schema.optional(Schema.NullOr(Schema.String)),
  description: Schema.optional(Schema.NullOr(Schema.String)),
  target_url: Schema.optional(Schema.NullOr(Schema.String)),
  created_at: Schema.optional(Schema.NullOr(Schema.String)),
  updated_at: Schema.optional(Schema.NullOr(Schema.String)),
});

const GiteaCombinedStatusSchema = Schema.Struct({
  state: Schema.optional(Schema.NullOr(Schema.String)),
  sha: Schema.optional(Schema.NullOr(Schema.String)),
  total_count: Schema.optional(Schema.NullOr(Schema.Int)),
  statuses: Schema.optional(Schema.NullOr(Schema.Array(GiteaCommitStatusSchema))),
});

const GiteaBranchProtectionSchema = Schema.Struct({
  rule_name: Schema.optional(Schema.NullOr(Schema.String)),
  branch_name: Schema.optional(Schema.NullOr(Schema.String)),
  enable_status_check: Schema.optional(Schema.NullOr(Schema.Boolean)),
  status_check_contexts: Schema.optional(Schema.NullOr(Schema.Array(Schema.String))),
  required_approvals: Schema.optional(Schema.NullOr(Schema.Int)),
  block_on_rejected_reviews: Schema.optional(Schema.NullOr(Schema.Boolean)),
  block_on_outdated_branch: Schema.optional(Schema.NullOr(Schema.Boolean)),
});

const GiteaCompareSchema = Schema.Struct({
  total_commits: Schema.optional(Schema.NullOr(Schema.Int)),
});

const GiteaReviewSchema = Schema.Struct({
  id: Schema.Int,
  user: Schema.optional(Schema.NullOr(GiteaUserSchema)),
  team: Schema.optional(Schema.NullOr(GiteaTeamSchema)),
  body: Schema.optional(Schema.NullOr(Schema.String)),
  state: Schema.optional(Schema.NullOr(Schema.String)),
  stale: Schema.optional(Schema.NullOr(Schema.Boolean)),
  dismissed: Schema.optional(Schema.NullOr(Schema.Boolean)),
  comments_count: Schema.optional(Schema.NullOr(Schema.Int)),
  submitted_at: Schema.optional(Schema.NullOr(Schema.String)),
  html_url: Schema.optional(Schema.NullOr(Schema.String)),
});

const GiteaReviewCommentSchema = Schema.Struct({
  id: Schema.Int,
  body: Schema.optional(Schema.NullOr(Schema.String)),
  user: Schema.optional(Schema.NullOr(GiteaUserSchema)),
  path: Schema.optional(Schema.NullOr(Schema.String)),
  commit_id: Schema.optional(Schema.NullOr(Schema.String)),
  original_commit_id: Schema.optional(Schema.NullOr(Schema.String)),
  diff_hunk: Schema.optional(Schema.NullOr(Schema.String)),
  position: Schema.optional(Schema.NullOr(Schema.Int)),
  original_position: Schema.optional(Schema.NullOr(Schema.Int)),
  created_at: Schema.optional(Schema.NullOr(Schema.String)),
  updated_at: Schema.optional(Schema.NullOr(Schema.String)),
  html_url: Schema.optional(Schema.NullOr(Schema.String)),
  resolver: Schema.optional(Schema.NullOr(GiteaUserSchema)),
});

const GiteaIssueCommentSchema = Schema.Struct({
  id: Schema.Int,
  body: Schema.optional(Schema.NullOr(Schema.String)),
  user: Schema.optional(Schema.NullOr(GiteaUserSchema)),
  created_at: Schema.optional(Schema.NullOr(Schema.String)),
  updated_at: Schema.optional(Schema.NullOr(Schema.String)),
  html_url: Schema.optional(Schema.NullOr(Schema.String)),
  issue_url: Schema.optional(Schema.NullOr(Schema.String)),
  pull_request_url: Schema.optional(Schema.NullOr(Schema.String)),
});

const GiteaCommitSchema = Schema.Struct({
  sha: TrimmedNonEmptyString,
  created: Schema.optional(Schema.NullOr(Schema.String)),
  author: Schema.optional(Schema.NullOr(GiteaUserSchema)),
  commit: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        message: Schema.optional(Schema.NullOr(Schema.String)),
        author: Schema.optional(
          Schema.NullOr(
            Schema.Struct({
              name: Schema.optional(Schema.NullOr(Schema.String)),
              date: Schema.optional(Schema.NullOr(Schema.String)),
            }),
          ),
        ),
        committer: Schema.optional(
          Schema.NullOr(
            Schema.Struct({
              date: Schema.optional(Schema.NullOr(Schema.String)),
            }),
          ),
        ),
      }),
    ),
  ),
});

const GiteaReactionSchema = Schema.Struct({
  user: Schema.optional(Schema.NullOr(GiteaUserSchema)),
  content: Schema.optional(Schema.NullOr(Schema.String)),
});

export interface GiteaPullRequestRow {
  readonly number: number;
  readonly title: string;
  readonly body: string;
  readonly url: string;
  readonly author: PullRequestActor | null;
  readonly headBranch: string;
  readonly baseBranch: string;
  readonly headSha?: string;
  readonly baseSha?: string;
  readonly state: PullRequestState;
  readonly isDraft: boolean;
  readonly mergeability: PullRequestMergeability;
  readonly additions: number;
  readonly deletions: number;
  readonly changedFiles: number;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly mergedAt: string | null;
  readonly mergeCommitShas?: ReadonlyArray<string>;
  readonly closedAt: string | null;
  readonly settledAt?: string | null;
  readonly labels: ReadonlyArray<PullRequestLabel>;
  readonly requestedReviewers: ReadonlyArray<{
    readonly id: string;
    readonly kind: "user" | "team";
    readonly login: string;
    readonly avatarUrl: string | null;
  }>;
  readonly reviewRequestedLogins: ReadonlyArray<string>;
  /** Confirmed same-repo (`false`) or fork (`true`), or undefined if indeterminate. */
  readonly isCrossRepository?: boolean;
}

export interface GiteaRepositoryAccessRow {
  readonly writeAccess: PullRequestWriteAccess;
  readonly mergeMethods: ReadonlyArray<PullRequestMergeMethod>;
  readonly defaultBranch: string | null;
}

export interface GiteaStatusPage {
  readonly checks: ReadonlyArray<GiteaRawCheck>;
  readonly totalCount: number;
}

export interface GiteaRawCheck {
  readonly id?: string;
  readonly name: string;
  readonly status: PullRequestCheckStatus;
  readonly description: string | null;
  readonly url: string | null;
  readonly timestampMs: number;
}

export interface GiteaBranchProtectionRow {
  readonly ruleName: string | null;
  readonly enableStatusCheck: boolean;
  readonly statusCheckContexts: ReadonlyArray<string>;
  readonly requiredApprovals: number;
  readonly blockOnRejectedReviews: boolean;
  readonly blockOnOutdatedBranch: boolean;
}

export interface GiteaReviewRow {
  readonly id: number;
  readonly author: PullRequestActor | null;
  readonly body: string;
  readonly rawState: string;
  readonly reviewState: PullRequestReviewState | null;
  readonly stale: boolean;
  readonly dismissed: boolean;
  readonly commentsCount: number;
  readonly submittedAt: string | null;
  readonly url: string | null;
}

export interface GiteaReviewCommentRow {
  readonly id: number;
  readonly author: PullRequestActor | null;
  readonly body: string;
  readonly path: string;
  readonly line: number | null;
  readonly side: PullRequestDiffSide;
  readonly isOutdated: boolean;
  readonly isResolved: boolean;
  readonly createdAt: string;
  readonly url: string | null;
  readonly diffHunk: string;
  readonly commitId: string | null;
}

export interface GiteaReactionRow {
  readonly content: PullRequestReactionContent;
  readonly userLogin: string | null;
}

export interface GiteaIssueCommentRow {
  readonly id: number;
  readonly author: PullRequestActor | null;
  readonly body: string;
  readonly createdAt: string;
  readonly url: string | null;
  readonly issueUrl: string | null;
  readonly pullRequestUrl: string | null;
}

export interface GiteaCommitRow {
  readonly oid: string;
  readonly message: string;
  readonly messageHeadline: string;
  readonly messageBody: string;
  readonly committedDate: string;
  readonly authorLogin: string | null;
}

function trimOptional(value: string | null | undefined): string | null {
  const trimmed = value?.trim() ?? "";
  return trimmed.length > 0 ? trimmed : null;
}

function safeHttpUrl(value: string | null | undefined): string | null {
  const trimmed = trimOptional(value);
  if (trimmed === null) {
    return null;
  }
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "https:" || parsed.protocol === "http:" ? trimmed : null;
  } catch {
    return null;
  }
}

function normalizeIsoTimestamp(value: string | null | undefined): string | null {
  const trimmed = trimOptional(value);
  if (trimmed === null) {
    return null;
  }
  const dt = DateTime.make(trimmed);
  if (Option.isSome(dt)) {
    return DateTime.formatIso(dt.value);
  }
  const parsedMs = Date.parse(trimmed);
  return Number.isFinite(parsedMs) ? new Date(parsedMs).toISOString() : null;
}

function normalizeUserLogin(
  user: Schema.Schema.Type<typeof GiteaUserSchema> | null | undefined,
): string | null {
  return trimOptional(user?.login) ?? trimOptional(user?.username);
}

function normalizeActor(
  user: Schema.Schema.Type<typeof GiteaUserSchema> | null | undefined,
): PullRequestActor | null {
  const login = normalizeUserLogin(user);
  if (login === null) {
    return null;
  }
  const userType = user?.user_type?.trim().toLowerCase();
  const isBot =
    user?.is_bot === true || userType === "bot" || login.toLowerCase().endsWith("[bot]");
  return {
    login,
    isBot,
    avatarUrl: safeHttpUrl(user?.avatar_url),
  };
}

function normalizeLabelColor(raw: string | null | undefined): string | null {
  const trimmed = trimOptional(raw)?.replace(/^#/u, "") ?? "";
  return /^[0-9a-f]{6}$/iu.test(trimmed) ? trimmed.toLowerCase() : null;
}

function normalizeNonNegativeInt(value: number | null | undefined): number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : 0;
}

function normalizeState(
  raw: Pick<Schema.Schema.Type<typeof GiteaPullRequestRowSchema>, "state" | "merged" | "merged_at">,
): PullRequestState {
  if (raw.merged === true || trimOptional(raw.merged_at) !== null) {
    return "merged";
  }
  return raw.state?.trim().toLowerCase() === "closed" ? "closed" : "open";
}

function ownerFromBranchLabel(label: string | null | undefined): string | null {
  const trimmed = trimOptional(label);
  if (trimmed === null) {
    return null;
  }
  const colonIndex = trimmed.indexOf(":");
  if (colonIndex <= 0) {
    return null;
  }
  const owner = trimmed.slice(0, colonIndex).trim();
  return owner.length > 0 ? owner : null;
}

function resolveCrossRepository(
  raw: Pick<Schema.Schema.Type<typeof GiteaPullRequestRowSchema>, "head" | "base">,
): boolean | undefined {
  if (
    typeof raw.head.repo_id === "number" &&
    typeof raw.base.repo_id === "number" &&
    raw.head.repo_id > 0 &&
    raw.base.repo_id > 0
  ) {
    return raw.head.repo_id !== raw.base.repo_id;
  }
  const headFullName = trimOptional(raw.head.repo?.full_name)?.toLowerCase() ?? null;
  const baseFullName = trimOptional(raw.base.repo?.full_name)?.toLowerCase() ?? null;
  if (headFullName !== null && baseFullName !== null) {
    return headFullName !== baseFullName;
  }
  const headOwner = (
    trimOptional(raw.head.repo?.owner?.login) ??
    trimOptional(raw.head.repo?.owner?.username) ??
    ownerFromBranchLabel(raw.head.label)
  )?.toLowerCase();
  const baseOwner = (
    trimOptional(raw.base.repo?.owner?.login) ??
    trimOptional(raw.base.repo?.owner?.username) ??
    (baseFullName?.includes("/") ? baseFullName.split("/")[0]?.trim() : null) ??
    ownerFromBranchLabel(raw.base.label)
  )?.toLowerCase();
  if (headOwner && baseOwner && headOwner !== baseOwner) {
    return true;
  }
  return undefined;
}

function normalizePullRequestRow(
  raw: Schema.Schema.Type<typeof GiteaPullRequestRowSchema>,
): GiteaPullRequestRow | null {
  if (!Number.isInteger(raw.number) || raw.number <= 0) {
    return null;
  }
  const headBranch = resolveGiteaPullRequestBranchName(raw.head).trim();
  const baseBranch = resolveGiteaPullRequestBranchName(raw.base).trim();
  if (headBranch.length === 0 || baseBranch.length === 0) {
    return null;
  }
  const state = normalizeState(raw);
  const createdAt =
    normalizeIsoTimestamp(raw.created_at) ??
    normalizeIsoTimestamp(raw.updated_at) ??
    new Date(0).toISOString();
  const updatedAt = normalizeIsoTimestamp(raw.updated_at) ?? createdAt;
  const mergedAt = normalizeIsoTimestamp(raw.merged_at);
  const closedAt = normalizeIsoTimestamp(raw.closed_at);
  const settledAt =
    state === "merged"
      ? (mergedAt ?? closedAt ?? updatedAt)
      : state === "closed"
        ? (closedAt ?? updatedAt)
        : undefined;
  const mergeCommitSha = state === "merged" ? trimOptional(raw.merge_commit_sha) : null;
  const headSha = trimOptional(raw.head.sha) ?? undefined;
  const baseSha = trimOptional(raw.base.sha) ?? undefined;
  const mergeability: PullRequestMergeability =
    raw.mergeable === true ? "mergeable" : raw.mergeable === false ? "conflicting" : "unknown";
  const labels: PullRequestLabel[] = [];
  for (const label of raw.labels ?? []) {
    const name = trimOptional(label.name);
    if (name !== null) {
      labels.push({ name, color: normalizeLabelColor(label.color) });
    }
  }
  const requestedReviewers: Array<{
    readonly id: string;
    readonly kind: "user" | "team";
    readonly login: string;
    readonly avatarUrl: string | null;
  }> = [];
  const reviewRequestedLogins: string[] = [];
  const seenRequested = new Set<string>();
  for (const user of raw.requested_reviewers ?? []) {
    const actor = normalizeActor(user);
    if (actor === null) continue;
    const key = `user:${actor.login.toLowerCase()}`;
    if (seenRequested.has(key)) continue;
    seenRequested.add(key);
    requestedReviewers.push({
      id: actor.login,
      kind: "user",
      login: actor.login,
      avatarUrl: actor.avatarUrl,
    });
    reviewRequestedLogins.push(actor.login);
  }
  for (const team of raw.requested_reviewers_teams ?? []) {
    const name = trimOptional(team.name);
    if (name === null) continue;
    const key = `team:${name.toLowerCase()}`;
    if (seenRequested.has(key)) continue;
    seenRequested.add(key);
    requestedReviewers.push({
      id: name,
      kind: "team",
      login: name,
      avatarUrl: null,
    });
  }
  const isCrossRepository = resolveCrossRepository(raw);
  return {
    number: raw.number,
    title: raw.title,
    body: raw.body ?? "",
    url: raw.html_url,
    author: normalizeActor(raw.user),
    headBranch,
    baseBranch,
    ...(headSha === undefined ? {} : { headSha }),
    ...(baseSha === undefined ? {} : { baseSha }),
    state,
    isDraft: raw.draft === true,
    mergeability,
    additions: normalizeNonNegativeInt(raw.additions),
    deletions: normalizeNonNegativeInt(raw.deletions),
    changedFiles: normalizeNonNegativeInt(raw.changed_files),
    createdAt,
    updatedAt,
    mergedAt,
    ...(mergeCommitSha === null ? {} : { mergeCommitShas: [mergeCommitSha] }),
    closedAt,
    ...(settledAt === undefined ? {} : { settledAt }),
    labels,
    requestedReviewers,
    reviewRequestedLogins,
    ...(isCrossRepository === undefined ? {} : { isCrossRepository }),
  };
}

export function decodeGiteaViewerJson(raw: string): Result.Result<string | null, DecodeFailure> {
  return Result.map(decodeJsonResult(GiteaUserSchema)(raw), (user) => normalizeUserLogin(user));
}

export function decodeGiteaRepositoryAccessJson(
  raw: string,
): Result.Result<GiteaRepositoryAccessRow, DecodeFailure> {
  return Result.map(decodeJsonResult(GiteaRepositorySchema)(raw), (repo) => {
    const writeAccess: PullRequestWriteAccess =
      repo.permissions == null
        ? "unknown"
        : repo.permissions.admin === true || repo.permissions.push === true
          ? "allowed"
          : repo.permissions.admin === false || repo.permissions.push === false
            ? "denied"
            : "unknown";
    const hasAnyMergeFlag =
      repo.allow_merge_commits != null ||
      repo.allow_squash_merge != null ||
      repo.allow_rebase != null ||
      repo.allow_rebase_explicit != null ||
      repo.allow_fast_forward_only_merge != null;
    const mergeMethods: PullRequestMergeMethod[] = [];
    if (!hasAnyMergeFlag) {
      mergeMethods.push("merge", "squash", "rebase");
    } else {
      if (repo.allow_merge_commits === true) {
        mergeMethods.push("merge");
      }
      if (repo.allow_squash_merge === true) {
        mergeMethods.push("squash");
      }
      if (repo.allow_rebase === true) {
        mergeMethods.push("rebase");
      }
    }
    return {
      writeAccess,
      mergeMethods,
      defaultBranch: trimOptional(repo.default_branch),
    };
  });
}

export function decodeGiteaPullRequestJson(
  raw: string,
): Result.Result<GiteaPullRequestRow | null, DecodeFailure> {
  return Result.map(decodeJsonResult(GiteaPullRequestRowSchema)(raw), normalizePullRequestRow);
}

export function decodeGiteaPullRequestListJson(
  raw: string,
): Result.Result<ReadonlyArray<GiteaPullRequestRow>, DecodeFailure> {
  return Result.map(decodeJsonResult(Schema.Array(GiteaPullRequestRowSchema))(raw), (rows) =>
    rows.map(normalizePullRequestRow).filter((row): row is GiteaPullRequestRow => row !== null),
  );
}

function normalizeCheckStatus(raw: string | null | undefined): PullRequestCheckStatus {
  switch (raw?.trim().toLowerCase()) {
    case "success":
    case "skipped":
      return "success";
    case "failure":
    case "error":
      return "failure";
    case "pending":
    case "warning":
    default:
      return "pending";
  }
}

/** Both hosts link a check of their own Actions by path alone: "/acme/app/actions/runs/12/jobs/0". */
const checkUrl = (target: string | null | undefined, host: string | undefined) =>
  safeHttpUrl(
    host !== undefined && /^\/(?!\/)/u.test(target?.trim() ?? "")
      ? `https://${host}${target!.trim()}`
      : target,
  );

const RUN_PAGE = /^https?:\/\/[^/]+(\/[^/]+\/[^/]+\/actions\/runs\/\d+)(?:[/?#]|$)/u;

/** The path of a run's page in a link to it or to one of its jobs. The number in it is not the run's id. */
export const giteaRunPage = (url: string | null | undefined): string | null =>
  RUN_PAGE.exec(url ?? "")?.[1]?.toLowerCase() ?? null;

const decodeRunsJson = decodeJsonResult(
  Schema.Struct({
    workflow_runs: Schema.NullOr(
      Schema.Array(Schema.Struct({ id: Schema.Int, html_url: Schema.String })),
    ),
  }),
);

/** A commit's Actions runs by the path of their page. */
export const decodeGiteaRunPagesJson = (
  raw: string,
): Result.Result<ReadonlyMap<string, string>, DecodeFailure> =>
  Result.map(
    decodeRunsJson(raw),
    ({ workflow_runs: runs }) =>
      new Map(
        (runs ?? []).flatMap((run) => {
          const page = giteaRunPage(run.html_url);
          return page === null ? [] : [[page, String(run.id)] as const];
        }),
      ),
  );

/** `host` completes the links that come without one. */
export function decodeGiteaCombinedStatusJson(
  raw: string,
  host?: string,
): Result.Result<GiteaStatusPage, DecodeFailure> {
  return Result.map(decodeJsonResult(GiteaCombinedStatusSchema)(raw), (combined) => {
    const checks: GiteaRawCheck[] = [];
    for (const entry of combined.statuses ?? []) {
      const name = trimOptional(entry.context);
      if (name === null) continue;
      const updatedMs = Date.parse(entry.updated_at ?? entry.created_at ?? "");
      checks.push({
        ...(typeof entry.id === "number" && entry.id > 0 ? { id: String(entry.id) } : {}),
        name,
        status: normalizeCheckStatus(entry.status),
        description: trimOptional(entry.description),
        url: checkUrl(entry.target_url, host),
        timestampMs: Number.isFinite(updatedMs) ? updatedMs : 0,
      });
    }
    return {
      checks,
      totalCount: normalizeNonNegativeInt(combined.total_count),
    };
  });
}

export function mergeGiteaRawChecks(
  pages: ReadonlyArray<ReadonlyArray<GiteaRawCheck>>,
): ReadonlyArray<PullRequestCheck> {
  // Gitea commit status contexts are case-sensitive (`CI/build` !== `ci/build`).
  const byContext = new Map<string, GiteaRawCheck>();
  for (const page of pages) {
    for (const check of page) {
      const key = check.name;
      const existing = byContext.get(key);
      if (existing === undefined || check.timestampMs > existing.timestampMs) {
        byContext.set(key, check);
      }
    }
  }
  return Array.from(byContext.values(), (check): PullRequestCheck => ({
    ...(check.id === undefined ? {} : { id: check.id }),
    name: check.name,
    status: check.status,
    description: check.description,
    url: check.url,
  }));
}

/** Glob matcher for Gitea branch-protection rule names and status check patterns (`*` and `?`). */
export function matchesGiteaGlob(pattern: string, value: string): boolean {
  if (pattern === value) {
    return true;
  }
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/gu, "\\$&");
  const regexSource = `^${escaped.replaceAll("*", ".*").replaceAll("?", ".")}$`;
  try {
    return new RegExp(regexSource, "u").test(value);
  } catch {
    return false;
  }
}

function normalizeBranchProtection(
  protection: Schema.Schema.Type<typeof GiteaBranchProtectionSchema>,
): GiteaBranchProtectionRow {
  return {
    ruleName: trimOptional(protection.rule_name) ?? trimOptional(protection.branch_name),
    enableStatusCheck: protection.enable_status_check === true,
    statusCheckContexts: (protection.status_check_contexts ?? [])
      .map((context) => context.trim())
      .filter((context) => context.length > 0),
    requiredApprovals: normalizeNonNegativeInt(protection.required_approvals),
    blockOnRejectedReviews: protection.block_on_rejected_reviews === true,
    blockOnOutdatedBranch: protection.block_on_outdated_branch === true,
  };
}

export function decodeGiteaBranchProtectionJson(
  raw: string,
): Result.Result<GiteaBranchProtectionRow, DecodeFailure> {
  return Result.map(decodeJsonResult(GiteaBranchProtectionSchema)(raw), normalizeBranchProtection);
}

export function decodeGiteaBranchProtectionListJson(
  raw: string,
): Result.Result<ReadonlyArray<GiteaBranchProtectionRow>, DecodeFailure> {
  return Result.map(decodeJsonResult(Schema.Array(GiteaBranchProtectionSchema))(raw), (rules) =>
    rules.map(normalizeBranchProtection),
  );
}

export function resolveGiteaBranchProtectionForBranch(
  rules: ReadonlyArray<GiteaBranchProtectionRow>,
  branch: string,
): GiteaBranchProtectionRow | null {
  const matched = rules.filter(
    (rule) => rule.ruleName !== null && matchesGiteaGlob(rule.ruleName, branch),
  );
  if (matched.length === 0) {
    return null;
  }
  const statusCheckContexts: string[] = [];
  const seenContexts = new Set<string>();
  let enableStatusCheck = false;
  let requiredApprovals = 0;
  let blockOnRejectedReviews = false;
  let blockOnOutdatedBranch = false;
  for (const rule of matched) {
    if (rule.enableStatusCheck) {
      enableStatusCheck = true;
      for (const context of rule.statusCheckContexts) {
        if (!seenContexts.has(context)) {
          seenContexts.add(context);
          statusCheckContexts.push(context);
        }
      }
    }
    requiredApprovals = Math.max(requiredApprovals, rule.requiredApprovals);
    blockOnRejectedReviews = blockOnRejectedReviews || rule.blockOnRejectedReviews;
    blockOnOutdatedBranch = blockOnOutdatedBranch || rule.blockOnOutdatedBranch;
  }
  return {
    ruleName: matched[0]!.ruleName,
    enableStatusCheck,
    statusCheckContexts,
    requiredApprovals,
    blockOnRejectedReviews,
    blockOnOutdatedBranch,
  };
}

export function applyGiteaBranchProtectionToChecks(
  checks: ReadonlyArray<PullRequestCheck>,
  protection: GiteaBranchProtectionRow | null,
): ReadonlyArray<PullRequestCheck> {
  if (
    protection === null ||
    !protection.enableStatusCheck ||
    protection.statusCheckContexts.length === 0
  ) {
    return checks;
  }
  const matchedPatterns = new Set<string>();
  const annotated: PullRequestCheck[] = checks.map((check) => {
    let isRequired = false;
    for (const pattern of protection.statusCheckContexts) {
      if (matchesGiteaGlob(pattern, check.name)) {
        isRequired = true;
        matchedPatterns.add(pattern);
      }
    }
    return isRequired ? { ...check, required: true } : check;
  });
  for (const requiredPattern of protection.statusCheckContexts) {
    if (matchedPatterns.has(requiredPattern)) continue;
    annotated.push({
      name: requiredPattern,
      status: "pending",
      description: "Waiting for status to be reported",
      url: null,
      required: true,
      expected: true,
    });
  }
  return annotated;
}

export function deriveGiteaChecksState(
  checks: ReadonlyArray<PullRequestCheck>,
): PullRequestChecksState | undefined {
  if (checks.length === 0) {
    return undefined;
  }
  if (checks.some((check) => check.status === "failure")) {
    return "failure";
  }
  if (checks.some((check) => check.status === "pending")) {
    return "pending";
  }
  return "success";
}

export function decodeGiteaCompareBehindByJson(
  raw: string,
): Result.Result<number | null, DecodeFailure> {
  return Result.map(decodeJsonResult(GiteaCompareSchema)(raw), (compare) =>
    typeof compare.total_commits === "number" &&
    Number.isInteger(compare.total_commits) &&
    compare.total_commits >= 0
      ? compare.total_commits
      : null,
  );
}

function normalizeReviewState(
  rawState: string | null | undefined,
  dismissed: boolean,
): PullRequestReviewState | null {
  if (dismissed) {
    return "dismissed";
  }
  switch (rawState?.trim().toUpperCase()) {
    case "APPROVED":
      return "approved";
    case "REQUEST_CHANGES":
      return "changes-requested";
    case "COMMENT":
      return "commented";
    case "DISMISSED":
      return "dismissed";
    default:
      return null;
  }
}

export function decodeGiteaReviewsJson(
  raw: string,
): Result.Result<ReadonlyArray<GiteaReviewRow>, DecodeFailure> {
  return Result.map(decodeJsonResult(Schema.Array(GiteaReviewSchema))(raw), (reviews) =>
    reviews.map((review) => {
      const rawState = review.state?.trim().toUpperCase() ?? "";
      const dismissed = review.dismissed === true || rawState === "DISMISSED";
      return {
        id: review.id,
        author: normalizeActor(review.user),
        body: review.body ?? "",
        rawState,
        reviewState: normalizeReviewState(rawState, dismissed),
        stale: review.stale === true,
        dismissed,
        commentsCount: normalizeNonNegativeInt(review.comments_count),
        submittedAt: normalizeIsoTimestamp(review.submitted_at),
        url: safeHttpUrl(review.html_url),
      };
    }),
  );
}

export function summarizeGiteaReviews(input: {
  readonly requestedReviewers: GiteaPullRequestRow["requestedReviewers"];
  readonly reviews: ReadonlyArray<GiteaReviewRow>;
}): {
  readonly reviewers: ReadonlyArray<PullRequestReviewer>;
  readonly reviewDecision: PullRequestReviewDecision | undefined;
} {
  const reviewers: PullRequestReviewer[] = [];
  const pendingUserLogins = new Set<string>();
  for (const requested of input.requestedReviewers) {
    reviewers.push({
      id: requested.id,
      kind: requested.kind,
      login: requested.login,
      state: "pending",
      avatarUrl: requested.avatarUrl,
    });
    if (requested.kind === "user") {
      pendingUserLogins.add(requested.login.toLowerCase());
    }
  }

  const latestByUser = new Map<
    string,
    {
      readonly actor: PullRequestActor;
      readonly state: PullRequestReviewState;
      readonly activeDecision: "approved" | "changes-requested" | null;
    }
  >();

  for (const review of input.reviews) {
    if (review.rawState === "PENDING" || review.rawState === "REQUEST_REVIEW") {
      continue;
    }
    if (review.author === null || review.reviewState === null) {
      continue;
    }
    const key = review.author.login.toLowerCase();
    const previous = latestByUser.get(key);
    const isFormalDecision =
      review.reviewState === "approved" || review.reviewState === "changes-requested";
    const isActiveFormal = isFormalDecision && !review.stale && !review.dismissed;
    const nextActiveDecision = isActiveFormal
      ? review.reviewState
      : review.reviewState === "dismissed"
        ? null
        : (previous?.activeDecision ?? null);
    const nextDisplayState: PullRequestReviewState =
      nextActiveDecision ??
      (review.reviewState === "dismissed" ? "dismissed" : (previous?.state ?? review.reviewState));
    latestByUser.set(key, {
      actor: review.author,
      state: nextDisplayState,
      activeDecision: nextActiveDecision,
    });
  }

  let hasApproval = false;
  let hasChangesRequested = false;
  for (const [key, entry] of latestByUser) {
    if (entry.activeDecision === "changes-requested") {
      hasChangesRequested = true;
    } else if (entry.activeDecision === "approved") {
      hasApproval = true;
    }
    if (pendingUserLogins.has(key)) {
      continue;
    }
    reviewers.push({
      id: entry.actor.login,
      kind: "user",
      login: entry.actor.login,
      state: entry.state,
      avatarUrl: entry.actor.avatarUrl,
    });
  }

  const reviewDecision: PullRequestReviewDecision | undefined = hasChangesRequested
    ? "changes-requested"
    : hasApproval
      ? "approved"
      : undefined;

  return { reviewers, reviewDecision };
}

export function decodeGiteaReviewCommentsJson(
  raw: string,
): Result.Result<ReadonlyArray<GiteaReviewCommentRow>, DecodeFailure> {
  return Result.map(decodeJsonResult(Schema.Array(GiteaReviewCommentSchema))(raw), (comments) =>
    comments.flatMap((comment): ReadonlyArray<GiteaReviewCommentRow> => {
      const path = trimOptional(comment.path);
      if (path === null) {
        return [];
      }
      // In Gitea PullReviewComment, `position` is LineNum (new file line) and
      // `original_position` is OldLineNum (old file line).
      const newLine =
        typeof comment.position === "number" &&
        Number.isInteger(comment.position) &&
        comment.position > 0
          ? comment.position
          : null;
      const oldLine =
        typeof comment.original_position === "number" &&
        Number.isInteger(comment.original_position) &&
        comment.original_position > 0
          ? comment.original_position
          : null;
      const side: PullRequestDiffSide =
        newLine !== null ? "right" : oldLine !== null ? "left" : "right";
      const line = newLine ?? oldLine;
      const isOutdated = line === null;
      const createdAt =
        normalizeIsoTimestamp(comment.created_at) ??
        normalizeIsoTimestamp(comment.updated_at) ??
        new Date(0).toISOString();
      return [
        {
          id: comment.id,
          author: normalizeActor(comment.user),
          body: comment.body ?? "",
          path,
          line,
          side,
          isOutdated,
          isResolved: comment.resolver != null,
          createdAt,
          url: safeHttpUrl(comment.html_url),
          diffHunk: comment.diff_hunk ?? "",
          commitId: trimOptional(comment.original_commit_id) ?? trimOptional(comment.commit_id),
        },
      ];
    }),
  );
}

export function buildGiteaReviewThreads(input: {
  readonly comments: ReadonlyArray<GiteaReviewCommentRow>;
  readonly viewer: string | null;
  readonly reactionsByCommentId?: ReadonlyMap<number, ReadonlyArray<PullRequestReaction>>;
}): ReadonlyArray<PullRequestReviewThread> {
  const viewerLower = input.viewer?.trim().toLowerCase() ?? null;
  const sorted = [...input.comments].toSorted((left, right) => {
    const timeDelta = Date.parse(left.createdAt) - Date.parse(right.createdAt);
    return timeDelta !== 0 ? timeDelta : left.id - right.id;
  });

  type ThreadGroup = {
    readonly firstId: number;
    readonly path: string;
    readonly line: number | null;
    readonly side: PullRequestDiffSide;
    readonly isOutdated: boolean;
    readonly commitId: string | null;
    isResolved: boolean;
    readonly comments: PullRequestThreadComment[];
  };
  const allGroups: ThreadGroup[] = [];
  const latestGroupByCoordinates = new Map<string, ThreadGroup>();

  for (const comment of sorted) {
    const coordKey =
      comment.line !== null
        ? `${comment.path}\u0000${comment.side}\u0000${comment.line}`
        : `${comment.path}\u0000outdated\u0000${comment.diffHunk}\u0000${comment.id}`;
    const existing = latestGroupByCoordinates.get(coordKey);
    const threadComment: PullRequestThreadComment = {
      id: String(comment.id),
      author: comment.author,
      body: comment.body,
      createdAt: comment.createdAt,
      url: comment.url,
      reactions: input.reactionsByCommentId?.get(comment.id) ?? [],
      viewerIsAuthor:
        viewerLower !== null &&
        comment.author !== null &&
        comment.author.login.toLowerCase() === viewerLower,
    };
    // Do not merge a new unresolved comment on a later revision into an
    // earlier resolved discussion at the same file coordinates.
    const startsNewThread =
      existing === undefined ||
      (existing.isResolved &&
        !comment.isResolved &&
        comment.commitId !== null &&
        existing.commitId !== null &&
        comment.commitId !== existing.commitId);
    if (!startsNewThread && existing !== undefined) {
      existing.comments.push(threadComment);
      existing.isResolved = comment.isResolved;
    } else {
      const created: ThreadGroup = {
        firstId: comment.id,
        path: comment.path,
        line: comment.line,
        side: comment.side,
        isOutdated: comment.isOutdated,
        commitId: comment.commitId,
        isResolved: comment.isResolved,
        comments: [threadComment],
      };
      allGroups.push(created);
      latestGroupByCoordinates.set(coordKey, created);
    }
  }

  return allGroups.map((group): PullRequestReviewThread => ({
    id: `gitea-thread:${group.firstId}`,
    path: group.path,
    line: group.line,
    side: group.side,
    isResolved: group.isResolved,
    isOutdated: group.isOutdated,
    comments: group.comments,
  }));
}

export function decodeGiteaIssueCommentsJson(
  raw: string,
): Result.Result<ReadonlyArray<GiteaIssueCommentRow>, DecodeFailure> {
  return Result.map(decodeJsonResult(Schema.Array(GiteaIssueCommentSchema))(raw), (comments) =>
    comments.map((comment) => ({
      id: comment.id,
      author: normalizeActor(comment.user),
      body: comment.body ?? "",
      createdAt:
        normalizeIsoTimestamp(comment.created_at) ??
        normalizeIsoTimestamp(comment.updated_at) ??
        new Date(0).toISOString(),
      url: safeHttpUrl(comment.html_url),
      issueUrl: trimOptional(comment.issue_url),
      pullRequestUrl: trimOptional(comment.pull_request_url),
    })),
  );
}

export function decodeGiteaSingleIssueCommentJson(
  raw: string,
): Result.Result<GiteaIssueCommentRow, DecodeFailure> {
  return Result.map(decodeJsonResult(GiteaIssueCommentSchema)(raw), (comment) => ({
    id: comment.id,
    author: normalizeActor(comment.user),
    body: comment.body ?? "",
    createdAt:
      normalizeIsoTimestamp(comment.created_at) ??
      normalizeIsoTimestamp(comment.updated_at) ??
      new Date(0).toISOString(),
    url: safeHttpUrl(comment.html_url),
    issueUrl: trimOptional(comment.issue_url),
    pullRequestUrl: trimOptional(comment.pull_request_url),
  }));
}

/**
 * Confirm that an issue/PR comment fetched by repository-wide numeric ID
 * belongs to the requested repository and pull request number.
 */
export function doesGiteaCommentBelongToPullRequest(
  comment: Pick<GiteaIssueCommentRow, "issueUrl" | "pullRequestUrl" | "url">,
  target: { readonly owner: string; readonly repo: string; readonly number: number },
): boolean {
  const candidates = [comment.pullRequestUrl, comment.issueUrl, comment.url].filter(
    (value): value is string => value !== null && value.length > 0,
  );
  const expectedOwner = target.owner.toLowerCase();
  const expectedRepo = target.repo.toLowerCase();
  for (const candidate of candidates) {
    let parsed: URL;
    try {
      parsed = new URL(candidate);
    } catch {
      continue;
    }
    const segments = parsed.pathname
      .split("/")
      .filter((segment) => segment.length > 0)
      .map((segment) => {
        try {
          return decodeURIComponent(segment);
        } catch {
          return segment;
        }
      });
    // Match both web paths `/{owner}/{repo}/pulls/{n}` or `/{owner}/{repo}/issues/{n}`
    // and API paths `/api/v1/repos/{owner}/{repo}/issues/{n}` or `/pulls/{n}`.
    const last = segments.at(-1);
    const kind = segments.at(-2)?.toLowerCase();
    const repo = segments.at(-3)?.toLowerCase();
    const owner = segments.at(-4)?.toLowerCase();
    if (
      last === String(target.number) &&
      (kind === "pulls" || kind === "issues") &&
      repo === expectedRepo &&
      owner === expectedOwner
    ) {
      return true;
    }
  }
  return false;
}

export function buildGiteaConversationComments(input: {
  readonly issueComments: ReadonlyArray<GiteaIssueCommentRow>;
  readonly reviews: ReadonlyArray<GiteaReviewRow>;
  readonly viewer: string | null;
  readonly reactionsByCommentId?: ReadonlyMap<number, ReadonlyArray<PullRequestReaction>>;
}): ReadonlyArray<PullRequestComment> {
  const viewerLower = input.viewer?.trim().toLowerCase() ?? null;
  const collected: PullRequestComment[] = [];

  for (const comment of input.issueComments) {
    collected.push({
      id: String(comment.id),
      kind: "issue-comment",
      author: comment.author,
      body: comment.body,
      createdAt: comment.createdAt,
      url: comment.url,
      reviewState: null,
      reactions: input.reactionsByCommentId?.get(comment.id) ?? [],
      viewerIsAuthor:
        viewerLower !== null &&
        comment.author !== null &&
        comment.author.login.toLowerCase() === viewerLower,
    });
  }

  for (const review of input.reviews) {
    if (review.rawState === "PENDING" || review.rawState === "REQUEST_REVIEW") {
      continue;
    }
    if (review.reviewState === null) {
      continue;
    }
    // Skip empty plain COMMENT reviews that only carried inline diff comments.
    if (review.reviewState === "commented" && review.body.trim().length === 0) {
      continue;
    }
    if (review.submittedAt === null) {
      continue;
    }
    collected.push({
      // Prefix with `review:` because Gitea review IDs live in a separate
      // table from comment IDs and cannot be targeted by `/issues/comments/{id}`.
      id: `review:${review.id}`,
      kind: "review",
      author: review.author,
      body: review.body,
      createdAt: review.submittedAt,
      url: review.url,
      reviewState: review.reviewState,
      reactions: [],
      viewerIsAuthor:
        viewerLower !== null &&
        review.author !== null &&
        review.author.login.toLowerCase() === viewerLower,
    });
  }

  return collected.toSorted((left, right) => {
    const timeDelta = Date.parse(left.createdAt) - Date.parse(right.createdAt);
    return timeDelta !== 0 ? timeDelta : left.id.localeCompare(right.id);
  });
}

export function decodeGiteaCommitsJson(
  raw: string,
): Result.Result<ReadonlyArray<GiteaCommitRow>, DecodeFailure> {
  return Result.map(decodeJsonResult(Schema.Array(GiteaCommitSchema))(raw), (commits) =>
    commits.map((entry) => {
      const message = entry.commit?.message ?? "";
      const newlineIndex = message.indexOf("\n");
      const headline = (newlineIndex === -1 ? message : message.slice(0, newlineIndex)).trim();
      const body = newlineIndex === -1 ? "" : message.slice(newlineIndex + 1).trim();
      const committedDate =
        normalizeIsoTimestamp(entry.commit?.committer?.date) ??
        normalizeIsoTimestamp(entry.commit?.author?.date) ??
        normalizeIsoTimestamp(entry.created) ??
        new Date(0).toISOString();
      const authorLogin =
        normalizeUserLogin(entry.author) ?? trimOptional(entry.commit?.author?.name);
      return {
        oid: entry.sha,
        message,
        messageHeadline: headline,
        messageBody: body,
        committedDate,
        authorLogin,
      };
    }),
  );
}

export function toPullRequestCommit(commit: GiteaCommitRow): PullRequestCommit {
  return {
    oid: commit.oid,
    messageHeadline: commit.messageHeadline,
    committedDate: commit.committedDate,
    authorLogin: commit.authorLogin,
  };
}

export function decodeGiteaReactionRowsJson(
  raw: string,
): Result.Result<ReadonlyArray<GiteaReactionRow>, DecodeFailure> {
  return Result.map(decodeJsonResult(Schema.Array(GiteaReactionSchema))(raw), (reactions) =>
    reactions.flatMap((reaction): ReadonlyArray<GiteaReactionRow> => {
      const rawContent = trimOptional(reaction.content);
      const mapped = rawContent === null ? undefined : GITEA_TO_REACTION[rawContent];
      return mapped === undefined
        ? []
        : [{ content: mapped, userLogin: normalizeUserLogin(reaction.user) }];
    }),
  );
}

export function aggregateGiteaReactions(
  reactions: ReadonlyArray<GiteaReactionRow>,
  viewer: string | null,
): ReadonlyArray<PullRequestReaction> {
  const viewerLower = viewer?.trim().toLowerCase() ?? null;
  const counts = new Map<PullRequestReactionContent, { count: number; viewerReacted: boolean }>();
  for (const reaction of reactions) {
    const isViewer =
      viewerLower !== null &&
      reaction.userLogin !== null &&
      reaction.userLogin.toLowerCase() === viewerLower;
    const entry = counts.get(reaction.content) ?? { count: 0, viewerReacted: false };
    entry.count += 1;
    if (isViewer) {
      entry.viewerReacted = true;
    }
    counts.set(reaction.content, entry);
  }
  const result: PullRequestReaction[] = [];
  for (const content of REACTION_ORDER) {
    const entry = counts.get(content);
    if (entry !== undefined && entry.count > 0) {
      result.push({
        content,
        count: entry.count,
        viewerReacted: entry.viewerReacted,
      });
    }
  }
  return result;
}

export function decodeGiteaReactionsJson(
  raw: string,
  viewer: string | null,
): Result.Result<ReadonlyArray<PullRequestReaction>, DecodeFailure> {
  return Result.map(decodeGiteaReactionRowsJson(raw), (rows) =>
    aggregateGiteaReactions(rows, viewer),
  );
}

export function parseGiteaTotalCountHeader(raw: string | undefined): number | null {
  if (!raw) {
    return null;
  }
  const parsed = Number.parseInt(raw.trim(), 10);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
}

export function toGiteaReactionContent(content: PullRequestReactionContent): string {
  return REACTION_TO_GITEA[content];
}

export function decodeGiteaReviewerCandidatesJson(
  raw: string,
  input: {
    readonly authorLogin: string | null;
    readonly requestedLogins: ReadonlySet<string>;
  },
): Result.Result<ReadonlyArray<PullRequestReviewerCandidate>, DecodeFailure> {
  return Result.map(decodeJsonResult(Schema.Array(GiteaUserSchema))(raw), (users) => {
    const authorLower = input.authorLogin?.trim().toLowerCase() ?? null;
    const seen = new Set<string>();
    const candidates: PullRequestReviewerCandidate[] = [];
    for (const user of users) {
      const login = normalizeUserLogin(user);
      if (login === null) continue;
      const lower = login.toLowerCase();
      if (seen.has(lower) || (authorLower !== null && lower === authorLower)) {
        continue;
      }
      seen.add(lower);
      candidates.push({
        id: login,
        kind: "user",
        login,
        name: trimOptional(user.full_name),
        avatarUrl: safeHttpUrl(user.avatar_url),
        requested: input.requestedLogins.has(lower),
      });
    }
    return candidates;
  });
}

export function parseGiteaNextLinkHeader(linkHeader: string | undefined): string | null {
  if (!linkHeader) {
    return null;
  }
  for (const part of linkHeader.split(",")) {
    const match = /^\s*<([^>]+)>\s*;\s*rel\s*=\s*"?next"?/iu.exec(part);
    if (match?.[1]) {
      return match[1].trim();
    }
  }
  return null;
}

export function buildGiteaCleanMergeMessage(input: {
  readonly mergeMethod: PullRequestMergeMethod;
  readonly number: number;
  readonly title: string;
  readonly body: string;
  readonly headBranch: string;
  readonly baseBranch: string;
  readonly commits: ReadonlyArray<GiteaCommitRow>;
}): { readonly title: string; readonly message: string } | null {
  if (input.mergeMethod === "rebase") {
    return null;
  }
  if (input.mergeMethod === "merge") {
    const cleaned = stripAiCoAuthorTrailers(input.body);
    if (!cleaned.stripped) {
      return null;
    }
    return {
      title: `Merge pull request '${input.title}' (#${input.number}) from ${input.headBranch} into ${input.baseBranch}`,
      message: cleaned.text,
    };
  }

  // Squash merge: strip AI Co-Authored-By trailers across PR commits (or PR body if no commits).
  const defaultTitle = `${input.title} (#${input.number})`;
  if (input.commits.length === 0) {
    const cleaned = stripAiCoAuthorTrailers(input.body);
    return cleaned.stripped ? { title: defaultTitle, message: cleaned.text } : null;
  }
  if (input.commits.length === 1) {
    const single = input.commits[0]!;
    const cleaned = stripAiCoAuthorTrailers(single.messageBody);
    return cleaned.stripped ? { title: defaultTitle, message: cleaned.text } : null;
  }
  let anyStripped = false;
  const blocks: string[] = [];
  const humanTrailers: string[] = [];
  const seenTrailers = new Set<string>();
  for (const commit of input.commits) {
    const cleaned = stripAiCoAuthorTrailers(commit.messageBody);
    if (cleaned.stripped) {
      anyStripped = true;
    }
    const { body: withoutTrailers, trailers } = extractTrailingCoAuthorTrailers(cleaned.text);
    for (const trailer of trailers) {
      const key = trailer.toLowerCase();
      if (!seenTrailers.has(key)) {
        seenTrailers.add(key);
        humanTrailers.push(trailer);
      }
    }
    const headline = commit.messageHeadline.trim();
    const trimmedBody = withoutTrailers.trim();
    if (headline.length > 0) {
      blocks.push(trimmedBody.length > 0 ? `* ${headline}\n\n${trimmedBody}` : `* ${headline}`);
    } else if (trimmedBody.length > 0) {
      blocks.push(trimmedBody);
    }
  }
  if (!anyStripped) {
    return null;
  }
  const combinedBody = blocks.join("\n\n");
  const message =
    humanTrailers.length > 0
      ? combinedBody.length > 0
        ? `${combinedBody}\n\n${humanTrailers.join("\n")}`
        : humanTrailers.join("\n")
      : combinedBody;
  return { title: defaultTitle, message };
}

export function buildGiteaMergeJson(input: {
  readonly mergeMethod: PullRequestMergeMethod;
  readonly deleteBranch: boolean;
  readonly expectedHeadSha?: string;
  readonly cleanMessage?: { readonly title: string; readonly message: string } | null;
}): string {
  const payload: Record<string, unknown> = {
    Do: input.mergeMethod,
    delete_branch_after_merge: input.deleteBranch,
  };
  if (input.expectedHeadSha && input.expectedHeadSha.trim().length > 0) {
    payload["head_commit_id"] = input.expectedHeadSha.trim();
  }
  if (input.cleanMessage) {
    payload["MergeTitleField"] = input.cleanMessage.title;
    payload["MergeMessageField"] = input.cleanMessage.message;
  }
  return JSON.stringify(payload);
}

function toGiteaReviewEvent(verdict: PullRequestReviewVerdict): string {
  switch (verdict) {
    case "approve":
      return "APPROVED";
    case "request-changes":
      return "REQUEST_CHANGES";
    case "comment":
      return "COMMENT";
  }
}

function toGiteaReviewCommentPosition(position: PullRequestReviewPosition): {
  readonly old_position: number;
  readonly new_position: number;
} {
  switch (position.kind) {
    case "added":
      return { old_position: 0, new_position: position.newLine };
    case "deleted":
      return { old_position: position.oldLine, new_position: 0 };
    case "context":
      return position.side === "left"
        ? { old_position: position.oldLine, new_position: 0 }
        : { old_position: 0, new_position: position.newLine };
  }
}

export function buildGiteaSubmitReviewJson(input: {
  readonly verdict: PullRequestReviewVerdict;
  readonly body: string;
  readonly comments: ReadonlyArray<PullRequestReviewCommentDraft>;
  readonly commitId?: string;
}): string {
  const payload: Record<string, unknown> = {
    event: toGiteaReviewEvent(input.verdict),
    body: input.body,
  };
  if (input.commitId && input.commitId.trim().length > 0) {
    payload["commit_id"] = input.commitId.trim();
  }
  if (input.comments.length > 0) {
    payload["comments"] = input.comments.map((comment) => {
      const pos = toGiteaReviewCommentPosition(comment.position);
      return {
        path: comment.path,
        body: comment.body,
        old_position: pos.old_position,
        new_position: pos.new_position,
      };
    });
  }
  return JSON.stringify(payload);
}
