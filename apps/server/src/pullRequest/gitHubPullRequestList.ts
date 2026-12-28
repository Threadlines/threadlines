import * as Cause from "effect/Cause";
import * as Exit from "effect/Exit";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import {
  NonNegativeInt,
  PositiveInt,
  TrimmedNonEmptyString,
  type PullRequestActor,
  type PullRequestCheck,
  type PullRequestCheckStatus,
  type PullRequestChecksState,
  type PullRequestMergeability,
  type PullRequestMergeGate,
  type PullRequestMergeQueueStatus,
  type PullRequestReviewDecision,
  type PullRequestState,
} from "@threadlines/contracts";
import { decodeJsonResult, formatSchemaError } from "@threadlines/shared/schemaJson";

/**
 * The JSON fields the pull requests page asks `gh pr list` for.
 *
 * `statusCheckRollup` is expensive on large repositories, so it is only worth
 * paying for on the open listing, where the page renders a checks state.
 */
export const GITHUB_PULL_REQUEST_LIST_FIELDS = [
  "id",
  "number",
  "title",
  "url",
  "author",
  "headRefName",
  "headRefOid",
  "baseRefName",
  "state",
  "isDraft",
  "additions",
  "deletions",
  "createdAt",
  "updatedAt",
  "mergedAt",
  "closedAt",
  "mergeable",
  "mergeStateStatus",
  "reviewDecision",
  "reviewRequests",
  "labels",
  "autoMergeRequest",
] as const;

export const GITHUB_PULL_REQUEST_LIST_CHECKS_FIELD = "statusCheckRollup";
export const GITHUB_PULL_REQUEST_LIST_MERGE_COMMIT_FIELD = "mergeCommit";

/** One decoded `gh pr list` row. Project and viewer context is added by the caller. */
export interface GitHubPullRequestListRow {
  /** The listing included every row, so a head can be checked for uniqueness. */
  readonly completeList?: boolean;
  readonly viewerCanWrite?: boolean;
  readonly isCrossRepository?: boolean;
  readonly id?: string;
  readonly number: number;
  readonly title: string;
  readonly url: string;
  /** `avatarUrl` is null until the provider resolves it; `gh` reports none. */
  readonly author: PullRequestActor | null;
  /**
   * The author's node id, which is how an account whose picture cannot be
   * derived from its login is looked up. Null where the host named none.
   */
  readonly authorId: string | null;
  readonly headBranch: string;
  readonly headSha?: string;
  readonly baseBranch: string;
  readonly state: PullRequestState;
  readonly isDraft: boolean;
  readonly additions: number;
  readonly deletions: number;
  readonly createdAt: string;
  readonly updatedAt: string;
  /** When the row merged or closed; null while open, or where the host did not say. */
  readonly settledAt: string | null;
  /** Merge commit SHA(s) on the base branch, when reported for a merged PR. */
  readonly mergeCommitShas?: ReadonlyArray<string>;
  /** User logins with a pending review request. */
  readonly reviewRequestedLogins: ReadonlyArray<string>;
  /** Teams with a pending review request, omitted when empty. */
  readonly reviewRequestedTeams?: ReadonlyArray<{
    readonly slug: string;
    readonly name: string | null;
  }>;
  readonly reviewDecision?: PullRequestReviewDecision;
  readonly checksState?: PullRequestChecksState;
  /** Absent where the host said nothing about whether the branch still merges. */
  readonly mergeability?: PullRequestMergeability;
  /** Absent while the host is still deciding after a push, or on an older CLI. */
  readonly mergeGate?: PullRequestMergeGate;
  readonly mergeQueueStatus?: PullRequestMergeQueueStatus;
  /** Kept locally to match required checks without a separate read for each PR. */
  readonly reportedChecks?: ReadonlyArray<PullRequestCheck>;
  /** Auto-merge or queue membership; absent where neither was reported. */
  readonly autoMergeEnabled?: boolean;
  readonly labels: ReadonlyArray<{ readonly name: string; readonly color: string | null }>;
}

export const GitHubAuthorSchema = Schema.Struct({
  login: Schema.String,
  is_bot: Schema.optional(Schema.NullOr(Schema.Boolean)),
  isBot: Schema.optional(Schema.NullOr(Schema.Boolean)),
  /** The node id `gh` reports beside a login, and GraphQL looks an account up by. */
  id: Schema.optional(Schema.NullOr(Schema.String)),
  /** GraphQL selects it; `gh pr list --json author` never carries one. */
  avatarUrl: Schema.optional(Schema.NullOr(Schema.String)),
});

const GitHubLabelSchema = Schema.Struct({
  name: Schema.String,
  color: Schema.optional(Schema.NullOr(Schema.String)),
});

const GitHubReviewRequestSchema = Schema.Struct({
  __typename: Schema.optional(Schema.NullOr(Schema.String)),
  login: Schema.optional(Schema.NullOr(Schema.String)),
  slug: Schema.optional(Schema.NullOr(Schema.String)),
  name: Schema.optional(Schema.NullOr(Schema.String)),
});

/**
 * One `statusCheckRollup` entry. `gh` reports check runs (`name`, `status`,
 * `conclusion`, `detailsUrl`, `workflowName`) and legacy commit statuses
 * (`context`, `state`, `targetUrl`) side by side in the same array.
 */
export const GitHubStatusCheckSchema = Schema.Struct({
  __typename: Schema.optional(Schema.NullOr(Schema.String)),
  name: Schema.optional(Schema.NullOr(Schema.String)),
  context: Schema.optional(Schema.NullOr(Schema.String)),
  workflowName: Schema.optional(Schema.NullOr(Schema.String)),
  status: Schema.optional(Schema.NullOr(Schema.String)),
  conclusion: Schema.optional(Schema.NullOr(Schema.String)),
  state: Schema.optional(Schema.NullOr(Schema.String)),
  description: Schema.optional(Schema.NullOr(Schema.String)),
  detailsUrl: Schema.optional(Schema.NullOr(Schema.String)),
  targetUrl: Schema.optional(Schema.NullOr(Schema.String)),
  startedAt: Schema.optional(Schema.NullOr(Schema.String)),
  completedAt: Schema.optional(Schema.NullOr(Schema.String)),
});

export const GitHubPullRequestListRowSchema = Schema.Struct({
  id: Schema.optional(Schema.NullOr(Schema.String)),
  number: PositiveInt,
  title: TrimmedNonEmptyString,
  url: TrimmedNonEmptyString,
  author: Schema.optional(Schema.NullOr(GitHubAuthorSchema)),
  headRefName: TrimmedNonEmptyString,
  headRefOid: Schema.optional(Schema.NullOr(Schema.String)),
  baseRefName: TrimmedNonEmptyString,
  state: Schema.optional(Schema.NullOr(Schema.String)),
  mergedAt: Schema.optional(Schema.NullOr(Schema.String)),
  closedAt: Schema.optional(Schema.NullOr(Schema.String)),
  mergeCommit: Schema.optional(
    Schema.NullOr(Schema.Struct({ oid: Schema.optional(Schema.NullOr(Schema.String)) })),
  ),
  isDraft: Schema.optional(Schema.NullOr(Schema.Boolean)),
  additions: Schema.optional(Schema.NullOr(NonNegativeInt)),
  deletions: Schema.optional(Schema.NullOr(NonNegativeInt)),
  createdAt: TrimmedNonEmptyString,
  updatedAt: TrimmedNonEmptyString,
  mergeable: Schema.optional(Schema.NullOr(Schema.String)),
  mergeStateStatus: Schema.optional(Schema.NullOr(Schema.String)),
  reviewDecision: Schema.optional(Schema.NullOr(Schema.String)),
  reviewRequests: Schema.optional(Schema.NullOr(Schema.Array(GitHubReviewRequestSchema))),
  labels: Schema.optional(Schema.NullOr(Schema.Array(GitHubLabelSchema))),
  statusCheckRollup: Schema.optional(Schema.NullOr(Schema.Array(GitHubStatusCheckSchema))),
  /** An object while auto-merge is armed, null once it is not, absent on an older CLI. */
  autoMergeRequest: Schema.optional(Schema.NullOr(Schema.Struct({}))),
  isInMergeQueue: Schema.optional(Schema.NullOr(Schema.Boolean)),
});

const FAILING_CHECK_CONCLUSIONS = new Set([
  "FAILURE",
  "ERROR",
  "TIMED_OUT",
  "CANCELLED",
  "ACTION_REQUIRED",
  "STARTUP_FAILURE",
]);
const PASSING_CHECK_CONCLUSIONS = new Set(["SUCCESS", "SKIPPED", "NEUTRAL"]);
const NOT_RUN_CHECK_CONCLUSIONS = new Set(["SKIPPED", "NEUTRAL"]);

/** Trims a host string and reports "the host left this out" as null. */
export function nonEmptyText(value: string | null | undefined): string | null {
  const trimmed = value?.trim() ?? "";
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * The `PullRequestActor` behind a `gh` author object, or null when unnamed.
 * `avatarUrl` is whatever the payload carried: GraphQL selects one, while
 * `gh pr view --json` reports none and leaves the picture to be resolved.
 */
export function normalizeActor(
  raw: Schema.Schema.Type<typeof GitHubAuthorSchema> | null | undefined,
): PullRequestActor | null {
  const login = nonEmptyText(raw?.login);
  return login === null
    ? null
    : {
        login,
        isBot: raw?.is_bot === true || raw?.isBot === true,
        avatarUrl: nonEmptyText(raw?.avatarUrl),
      };
}

/** The node id beside a `gh` author, which is what an avatar lookup addresses. */
export function actorNodeId(
  raw: Schema.Schema.Type<typeof GitHubAuthorSchema> | null | undefined,
): string | null {
  return nonEmptyText(raw?.id);
}

/** How GitHub says a branch stands against its base, in the contract's words. */
export function normalizeMergeability(
  value: string | null | undefined,
): PullRequestMergeability | undefined {
  switch (value?.trim().toUpperCase()) {
    case "MERGEABLE":
      return "mergeable";
    case "CONFLICTING":
      return "conflicting";
    case "UNKNOWN":
      return "unknown";
    default:
      return undefined;
  }
}

/**
 * GitHub's `mergeStateStatus` as the gate the client renders. `BLOCKED` and
 * `BEHIND` are the two `gh pr merge` refuses on without `--admin`; `DIRTY` is a
 * conflict and already told through `mergeability`, and `UNKNOWN` is a host
 * that has not finished deciding, so both say nothing here.
 */
export function normalizeMergeGate(
  value: string | null | undefined,
): PullRequestMergeGate | undefined {
  switch (value?.trim().toUpperCase()) {
    case "BLOCKED":
      return "blocked";
    case "BEHIND":
      return "behind";
    case "CLEAN":
    case "HAS_HOOKS":
    case "UNSTABLE":
      return "clear";
    default:
      return undefined;
  }
}

function normalizeState(raw: {
  readonly state?: string | null | undefined;
  readonly mergedAt?: string | null | undefined;
}): PullRequestState {
  const state = raw.state?.trim().toUpperCase();
  if (nonEmptyText(raw.mergedAt) !== null || state === "MERGED") {
    return "merged";
  }
  return state === "CLOSED" ? "closed" : "open";
}

/** The moment a settled row landed: the merge for a merged one, the close otherwise. */
function normalizeSettledAt(raw: {
  readonly state?: string | null | undefined;
  readonly mergedAt?: string | null | undefined;
  readonly closedAt?: string | null | undefined;
}): string | null {
  if (normalizeState(raw) === "open") {
    return null;
  }
  return nonEmptyText(raw.mergedAt) ?? nonEmptyText(raw.closedAt);
}

function normalizeReviewDecision(
  value: string | null | undefined,
): PullRequestReviewDecision | undefined {
  switch (value?.trim().toUpperCase()) {
    case "APPROVED":
      return "approved";
    case "CHANGES_REQUESTED":
      return "changes-requested";
    case "REVIEW_REQUIRED":
      return "review-required";
    default:
      return undefined;
  }
}

/**
 * One check's own verdict. Check runs report `status` plus `conclusion`, legacy
 * commit statuses only a `state`, so a run with no status is judged by whether
 * its conclusion is a terminal one.
 */
export function normalizeCheckStatus(
  check: Schema.Schema.Type<typeof GitHubStatusCheckSchema>,
): PullRequestCheckStatus {
  const conclusion = (
    nonEmptyText(check.conclusion) ??
    nonEmptyText(check.state) ??
    ""
  ).toUpperCase();
  if (FAILING_CHECK_CONCLUSIONS.has(conclusion)) {
    return "failure";
  }

  const status = (nonEmptyText(check.status) ?? "").toUpperCase();
  const completed =
    status.length > 0 ? status === "COMPLETED" : PASSING_CHECK_CONCLUSIONS.has(conclusion);
  // A completed check can be STALE or have no conclusion. Neither is a pass.
  if (!completed || !PASSING_CHECK_CONCLUSIONS.has(conclusion)) {
    return "pending";
  }

  return NOT_RUN_CHECK_CONCLUSIONS.has(conclusion) ? "skipped" : "success";
}

const GITHUB_ACTIONS_RUN_URL_PATTERN = /\/actions\/runs\/([1-9]\d*)(?:\/|$|\?|#)/iu;

/** Extracts the workflow run ID from a GitHub Actions job or run URL, or null for non-Actions checks. */
export function parseGitHubActionsRunId(url: string | null | undefined): string | null {
  const trimmed = nonEmptyText(url);
  if (trimmed === null) {
    return null;
  }
  const match = GITHUB_ACTIONS_RUN_URL_PATTERN.exec(trimmed);
  return match?.[1] ?? null;
}

function checkTimestampMs(
  check: Schema.Schema.Type<typeof GitHubStatusCheckSchema>,
): number | null {
  const raw = nonEmptyText(check.completedAt) ?? nonEmptyText(check.startedAt);
  if (raw === null) {
    return null;
  }
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? parsed : null;
}

function checkKindOf(check: Schema.Schema.Type<typeof GitHubStatusCheckSchema>): string {
  const explicit = nonEmptyText(check.__typename);
  if (explicit !== null) {
    return explicit;
  }
  return nonEmptyText(check.context) !== null && nonEmptyText(check.name) === null
    ? "StatusContext"
    : "CheckRun";
}

interface NormalizedCheckEntry {
  readonly kind: string;
  readonly workflowName: string | null;
  readonly name: string;
  readonly status: PullRequestCheckStatus;
  readonly description: string | null;
  readonly url: string | null;
  readonly timestampMs: number | null;
}

/**
 * One row per distinct check identity (`__typename`, `workflowName`, `name`).
 * Re-runs of the same check replace the earlier attempt (preferring the newer
 * timestamp when both are present), while checks that share a name across
 * different workflows or check types stay separate instead of overwriting one
 * another.
 */
export function normalizeChecks(
  checks: ReadonlyArray<Schema.Schema.Type<typeof GitHubStatusCheckSchema>> | null | undefined,
): ReadonlyArray<PullRequestCheck> {
  const byIdentity = new Map<string, NormalizedCheckEntry>();
  for (const check of checks ?? []) {
    const name = nonEmptyText(check.name) ?? nonEmptyText(check.context);
    if (name === null) {
      continue;
    }
    const kind = checkKindOf(check);
    const workflowName = nonEmptyText(check.workflowName);
    const key = `${kind}\0${workflowName ?? ""}\0${name}`;
    const timestampMs = checkTimestampMs(check);
    const previous = byIdentity.get(key);
    if (
      previous !== undefined &&
      previous.timestampMs !== null &&
      timestampMs !== null &&
      timestampMs < previous.timestampMs
    ) {
      continue;
    }
    byIdentity.set(key, {
      kind,
      workflowName,
      name,
      status: normalizeCheckStatus(check),
      description: nonEmptyText(check.description),
      url: nonEmptyText(check.detailsUrl) ?? nonEmptyText(check.targetUrl),
      timestampMs,
    });
  }

  const entries = [...byIdentity.values()];
  const nameCounts = new Map<string, number>();
  for (const entry of entries) {
    nameCounts.set(entry.name, (nameCounts.get(entry.name) ?? 0) + 1);
  }

  return entries.map((entry): PullRequestCheck => {
    const collides = (nameCounts.get(entry.name) ?? 0) > 1;
    const description =
      collides && entry.workflowName !== null
        ? entry.description === null
          ? entry.workflowName
          : entry.description.includes(entry.workflowName)
            ? entry.description
            : `${entry.workflowName} · ${entry.description}`
        : entry.description;
    const rerunnable =
      entry.kind !== "StatusContext" && parseGitHubActionsRunId(entry.url) !== null;
    return {
      ...(collides ? { id: `${entry.kind}:${entry.workflowName ?? ""}:${entry.name}` } : {}),
      name: entry.name,
      status: entry.status,
      description,
      url: entry.url,
      ...(rerunnable ? { rerunnable: true } : {}),
    };
  });
}

/**
 * Collapses already-normalized checks into the rollup word: any failure
 * outranks pending/expected, which outranks success.
 */
export function summarizeChecksState(
  checks: ReadonlyArray<Pick<PullRequestCheck, "status">>,
): PullRequestChecksState | undefined {
  if (checks.length === 0) {
    return undefined;
  }
  let pending = false;
  for (const check of checks) {
    if (check.status === "failure") {
      return "failure";
    }
    if (check.status === "pending") {
      pending = true;
    }
  }
  return pending ? "pending" : "success";
}

/**
 * Collapses `gh`'s per-check rollup into the one word the row renders. Named
 * entries deduplicate by `(kind, workflowName, name)` so a re-run that passed
 * supersedes an earlier failure, while unnamed entries (such as the authored
 * search's single rollup state) still contribute directly.
 */
function normalizeChecksState(
  checks: ReadonlyArray<Schema.Schema.Type<typeof GitHubStatusCheckSchema>> | null | undefined,
): PullRequestChecksState | undefined {
  if (!checks || checks.length === 0) {
    return undefined;
  }

  const statusesByKey = new Map<
    string,
    { readonly status: PullRequestCheckStatus; readonly timestampMs: number | null }
  >();
  checks.forEach((check, index) => {
    const name = nonEmptyText(check.name) ?? nonEmptyText(check.context);
    const key =
      name === null
        ? `unnamed\0${index}`
        : `${checkKindOf(check)}\0${nonEmptyText(check.workflowName) ?? ""}\0${name}`;
    const timestampMs = checkTimestampMs(check);
    const previous = statusesByKey.get(key);
    if (
      previous !== undefined &&
      previous.timestampMs !== null &&
      timestampMs !== null &&
      timestampMs < previous.timestampMs
    ) {
      return;
    }
    statusesByKey.set(key, { status: normalizeCheckStatus(check), timestampMs });
  });

  return summarizeChecksState([...statusesByKey.values()]);
}

export function normalizeGitHubPullRequestListRow(
  raw: Schema.Schema.Type<typeof GitHubPullRequestListRowSchema>,
): GitHubPullRequestListRow {
  const headSha = nonEmptyText(raw.headRefOid);
  const mergeCommitSha = nonEmptyText(raw.mergeCommit?.oid);
  const reviewDecision = normalizeReviewDecision(raw.reviewDecision);
  const checksState = normalizeChecksState(raw.statusCheckRollup);
  const mergeability = normalizeMergeability(raw.mergeable);
  const mergeGate = normalizeMergeGate(raw.mergeStateStatus);
  const reviewRequestedTeams = (raw.reviewRequests ?? []).flatMap((request) => {
    const typename = nonEmptyText(request.__typename);
    const login = nonEmptyText(request.login);
    const slug = nonEmptyText(request.slug);
    if (typename === "Team" || (typename === null && login === null && slug !== null)) {
      const teamSlug = slug ?? nonEmptyText(request.name);
      return teamSlug === null ? [] : [{ slug: teamSlug, name: nonEmptyText(request.name) }];
    }
    return [];
  });

  return {
    ...(raw.id ? { id: raw.id } : {}),
    number: raw.number,
    title: raw.title,
    url: raw.url,
    author: normalizeActor(raw.author),
    authorId: actorNodeId(raw.author),
    headBranch: raw.headRefName,
    ...(headSha === null ? {} : { headSha }),
    baseBranch: raw.baseRefName,
    state: normalizeState(raw),
    isDraft: raw.isDraft === true,
    additions: raw.additions ?? 0,
    deletions: raw.deletions ?? 0,
    createdAt: raw.createdAt,
    updatedAt: raw.updatedAt,
    settledAt: normalizeSettledAt(raw),
    ...(mergeCommitSha === null ? {} : { mergeCommitShas: [mergeCommitSha] }),
    reviewRequestedLogins: (raw.reviewRequests ?? []).flatMap((request) => {
      const typename = nonEmptyText(request.__typename);
      if (typename !== null && typename !== "User") {
        return [];
      }
      const login = nonEmptyText(request.login);
      return login === null ? [] : [login];
    }),
    ...(reviewRequestedTeams.length > 0 ? { reviewRequestedTeams } : {}),
    ...(reviewDecision === undefined ? {} : { reviewDecision }),
    ...(checksState === undefined ? {} : { checksState }),
    ...(mergeability === undefined ? {} : { mergeability }),
    ...(mergeGate === undefined ? {} : { mergeGate }),
    ...(mergeGate !== "clear" && raw.statusCheckRollup != null
      ? { reportedChecks: normalizeChecks(raw.statusCheckRollup) }
      : {}),
    // A CLI too old for the field leaves it absent, which is "the host did not
    // say" rather than "auto-merge is off".
    ...(raw.isInMergeQueue === true
      ? { autoMergeEnabled: true }
      : raw.autoMergeRequest === undefined
        ? {}
        : { autoMergeEnabled: raw.autoMergeRequest !== null }),
    labels: (raw.labels ?? []).flatMap((label) => {
      const name = nonEmptyText(label.name);
      return name === null ? [] : [{ name, color: nonEmptyText(label.color) }];
    }),
  };
}

const decodePayload = decodeJsonResult(Schema.Array(Schema.Unknown));
const decodeRow = Schema.decodeUnknownExit(GitHubPullRequestListRowSchema);

export const formatGitHubPullRequestListDecodeError = formatSchemaError;

/**
 * One row in the shape `gh pr list --json` reports, or null when it is not in a
 * shape we can use. The authored search reads through here too: its GraphQL
 * nodes are reshaped into this and then decoded, so both listings normalise a
 * state, a review decision and a check rollup exactly the same way.
 */
export function decodeGitHubPullRequestListRow(entry: unknown): GitHubPullRequestListRow | null {
  const decoded = decodeRow(entry);
  return Exit.isFailure(decoded) ? null : normalizeGitHubPullRequestListRow(decoded.value);
}

/**
 * Decodes `gh pr list --json` output. A row `gh` reports in a shape we cannot
 * use is dropped so one odd pull request never hides the rest; only a payload
 * that is not a JSON array fails.
 */
export function decodeGitHubPullRequestListJson(
  raw: string,
): Result.Result<ReadonlyArray<GitHubPullRequestListRow>, Cause.Cause<Schema.SchemaError>> {
  return Result.map(decodeGitHubPullRequestPageJson(raw), (page) => page.rows);
}

/** The same rows, with how many the host sent before any were dropped. */
export function decodeGitHubPullRequestPageJson(
  raw: string,
): Result.Result<
  { readonly rows: ReadonlyArray<GitHubPullRequestListRow>; readonly rawCount: number },
  Cause.Cause<Schema.SchemaError>
> {
  const payload = decodePayload(raw);
  if (!Result.isSuccess(payload)) {
    return Result.fail(payload.failure);
  }

  const rows: GitHubPullRequestListRow[] = [];
  for (const entry of payload.success) {
    const row = decodeGitHubPullRequestListRow(entry);
    if (row !== null) {
      rows.push(row);
    }
  }
  return Result.succeed({ rows, rawCount: payload.success.length });
}
