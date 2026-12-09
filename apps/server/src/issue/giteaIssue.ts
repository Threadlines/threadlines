import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type {
  IssueActor,
  IssueComment,
  IssueLabel,
  IssueLinkedPullRequest,
  IssueReaction,
  IssueScope,
  IssueState,
  IssueWriteAccess,
  PullRequestState,
} from "@threadlines/contracts";

import { normalizeGiteaAuthority, parseGiteaRepositorySlug } from "../sourceControl/GiteaApi.ts";
import type { ProviderIssueItem, ProviderIssueRepositoryTarget } from "./IssueProvider.ts";

const NullableString = Schema.NullOr(Schema.String);
const OptionalNullableString = Schema.optionalKey(NullableString);
const OptionalNullableNumber = Schema.optionalKey(Schema.NullOr(Schema.Number));
const OptionalNullableBoolean = Schema.optionalKey(Schema.NullOr(Schema.Boolean));

const RawGiteaUserSchema = Schema.Struct({
  login: Schema.optionalKey(NullableString),
  username: Schema.optionalKey(NullableString),
  avatar_url: OptionalNullableString,
});

const RawGiteaLabelSchema = Schema.Struct({
  id: Schema.Number,
  name: Schema.String,
  color: OptionalNullableString,
  description: OptionalNullableString,
});

const RawGiteaPermissionsSchema = Schema.Struct({
  admin: OptionalNullableBoolean,
  push: OptionalNullableBoolean,
  pull: OptionalNullableBoolean,
});

const RawGiteaExternalTrackerSchema = Schema.Struct({
  external_tracker_url: OptionalNullableString,
});

const RawGiteaRepositorySchema = Schema.Struct({
  full_name: OptionalNullableString,
  name: OptionalNullableString,
  owner: Schema.optionalKey(Schema.NullOr(RawGiteaUserSchema)),
  archived: OptionalNullableBoolean,
  has_issues: OptionalNullableBoolean,
  external_tracker: Schema.optionalKey(Schema.NullOr(RawGiteaExternalTrackerSchema)),
  open_issues_count: OptionalNullableNumber,
  clone_url: OptionalNullableString,
  html_url: OptionalNullableString,
  ssh_url: OptionalNullableString,
  permissions: Schema.optionalKey(Schema.NullOr(RawGiteaPermissionsSchema)),
});

const RawGiteaIssueRepoMetaSchema = Schema.Struct({
  full_name: OptionalNullableString,
  name: OptionalNullableString,
  owner: Schema.optionalKey(Schema.NullOr(Schema.Union([Schema.String, RawGiteaUserSchema]))),
});

const RawGiteaPullRequestMetaSchema = Schema.Struct({
  merged: OptionalNullableBoolean,
  merged_at: OptionalNullableString,
});

const RawGiteaIssueSchema = Schema.Struct({
  number: Schema.Number,
  title: Schema.optionalKey(NullableString),
  body: OptionalNullableString,
  html_url: OptionalNullableString,
  url: OptionalNullableString,
  state: OptionalNullableString,
  user: Schema.optionalKey(Schema.NullOr(RawGiteaUserSchema)),
  assignee: Schema.optionalKey(Schema.NullOr(RawGiteaUserSchema)),
  assignees: Schema.optionalKey(Schema.NullOr(Schema.Array(RawGiteaUserSchema))),
  labels: Schema.optionalKey(Schema.NullOr(Schema.Array(RawGiteaLabelSchema))),
  comments: OptionalNullableNumber,
  created_at: OptionalNullableString,
  updated_at: OptionalNullableString,
  closed_at: OptionalNullableString,
  pull_request: Schema.optionalKey(Schema.NullOr(RawGiteaPullRequestMetaSchema)),
  repository: Schema.optionalKey(Schema.NullOr(RawGiteaIssueRepoMetaSchema)),
});

const RawGiteaIssueCommentSchema = Schema.Struct({
  id: Schema.Number,
  body: OptionalNullableString,
  user: Schema.optionalKey(Schema.NullOr(RawGiteaUserSchema)),
  created_at: OptionalNullableString,
  updated_at: OptionalNullableString,
  html_url: OptionalNullableString,
  issue_url: OptionalNullableString,
  pull_request_url: OptionalNullableString,
});

const RawGiteaTimelineRefIssueSchema = Schema.Struct({
  number: Schema.optionalKey(Schema.NullOr(Schema.Number)),
  title: OptionalNullableString,
  html_url: OptionalNullableString,
  url: OptionalNullableString,
  state: OptionalNullableString,
  pull_request: Schema.optionalKey(Schema.NullOr(RawGiteaPullRequestMetaSchema)),
  repository: Schema.optionalKey(Schema.NullOr(RawGiteaIssueRepoMetaSchema)),
});

const RawGiteaTimelineEventSchema = Schema.Struct({
  type: OptionalNullableString,
  ref_issue: Schema.optionalKey(Schema.NullOr(RawGiteaTimelineRefIssueSchema)),
});

const decodeRawRepository = Schema.decodeUnknownEffect(
  Schema.fromJsonString(RawGiteaRepositorySchema),
);
const decodeRawRepositoryList = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Array(RawGiteaRepositorySchema)),
);
const decodeRawIssue = Schema.decodeUnknownEffect(Schema.fromJsonString(RawGiteaIssueSchema));
const decodeRawIssueList = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Array(RawGiteaIssueSchema)),
);
const decodeRawIssueComment = Schema.decodeUnknownEffect(
  Schema.fromJsonString(RawGiteaIssueCommentSchema),
);
const decodeRawIssueComments = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Array(RawGiteaIssueCommentSchema)),
);
const decodeRawLabels = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Array(RawGiteaLabelSchema)),
);
const decodeRawUsers = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Array(RawGiteaUserSchema)),
);
const decodeRawTimeline = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Array(RawGiteaTimelineEventSchema)),
);

const BOT_LOGIN_PATTERN = /\[bot\]$|-bot$/iu;
const DRAFT_PREFIX_PATTERN = /^(?:wip|draft)\s*[:\-]\s*/iu;

export interface GiteaRepositoryIssueMeta {
  readonly fullName: string;
  readonly archived: boolean;
  readonly hasInternalIssueTracker: boolean;
  readonly openIssueCount: number | null;
  readonly httpsUrl: string | null;
  readonly sshUrl: string | null;
  readonly writeAccess: IssueWriteAccess;
}

export interface GiteaLabelRecord {
  readonly id: number;
  readonly name: string;
  readonly color: string | null;
  readonly description: string | null;
}

export interface GiteaIssueRecord {
  readonly number: number;
  readonly title: string;
  readonly body: string;
  readonly url: string | null;
  readonly apiUrl: string | null;
  readonly state: IssueState;
  readonly author: IssueActor | null;
  readonly assignees: ReadonlyArray<IssueActor>;
  readonly labels: ReadonlyArray<IssueLabel>;
  readonly commentCount: number;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly closedAt: string | null;
  readonly isPullRequest: boolean;
  readonly repositoryFullName: string | null;
}

export interface GiteaIssueCommentRecord {
  readonly id: string;
  readonly author: IssueActor | null;
  readonly body: string;
  readonly createdAt: string;
  readonly updatedAt: string | null;
  readonly url: string | null;
  readonly issueUrl: string | null;
  readonly pullRequestUrl: string | null;
}

function trimNonEmpty(value: string | null | undefined): string | null {
  const trimmed = value?.trim() ?? "";
  return trimmed.length > 0 ? trimmed : null;
}

function normalizeLabelColor(raw: string | null | undefined): string | null {
  const cleaned = raw?.trim().replace(/^#/u, "") ?? "";
  return /^[0-9a-f]{6}$/iu.test(cleaned) ? cleaned.toLowerCase() : null;
}

function safeDecodeSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

/**
 * Normalizes a Gitea/Forgejo user to `IssueActor`.
 *
 * Deliberately omits `id` so Web UI assignee pickers always submit the Gitea
 * `login` username rather than a numeric user ID (Gitea's `assignees` API
 * expects logins).
 */
export function toGiteaIssueActor(
  raw: Schema.Schema.Type<typeof RawGiteaUserSchema> | null | undefined,
): IssueActor | null {
  const login = trimNonEmpty(raw?.login) ?? trimNonEmpty(raw?.username);
  if (login === null) {
    return null;
  }
  return {
    login,
    avatarUrl: trimNonEmpty(raw?.avatar_url),
    isBot: BOT_LOGIN_PATTERN.test(login),
  };
}

function extractRepoFullNameFromMeta(
  meta: Schema.Schema.Type<typeof RawGiteaIssueRepoMetaSchema> | null | undefined,
): string | null {
  const fullName = trimNonEmpty(meta?.full_name);
  if (fullName !== null && parseGiteaRepositorySlug(fullName) !== null) {
    return fullName;
  }
  const owner =
    typeof meta?.owner === "string"
      ? trimNonEmpty(meta.owner)
      : (trimNonEmpty(meta?.owner?.login) ?? trimNonEmpty(meta?.owner?.username));
  const name = trimNonEmpty(meta?.name);
  if (owner !== null && name !== null) {
    const combined = `${owner}/${name}`;
    return parseGiteaRepositorySlug(combined) !== null ? combined : null;
  }
  return null;
}

export function extractGiteaContainerFromIssueUrls(
  htmlUrl: string | null | undefined,
  apiUrl: string | null | undefined,
): string | null {
  for (const candidate of [htmlUrl, apiUrl]) {
    const trimmed = trimNonEmpty(candidate);
    if (trimmed === null) continue;
    try {
      const parsed = new URL(trimmed);
      const segments = parsed.pathname
        .split("/")
        .filter((segment) => segment.length > 0)
        .map((segment) => safeDecodeSegment(segment));
      // API form: /api/v1/repos/{owner}/{repo}/issues/{number}
      const reposIdx = segments.findIndex((segment) => segment.toLowerCase() === "repos");
      if (
        reposIdx >= 0 &&
        segments[reposIdx + 1] &&
        segments[reposIdx + 2] &&
        segments[reposIdx + 3]?.toLowerCase() === "issues"
      ) {
        const slug = `${segments[reposIdx + 1]}/${segments[reposIdx + 2]}`;
        if (parseGiteaRepositorySlug(slug) !== null) {
          return slug;
        }
      }
      // Web form: /{owner}/{repo}/issues/{number} or /subpath/{owner}/{repo}/issues/{number}
      const issuesIdx = segments.lastIndexOf("issues");
      if (issuesIdx >= 2 && segments[issuesIdx - 2] && segments[issuesIdx - 1]) {
        const slug = `${segments[issuesIdx - 2]}/${segments[issuesIdx - 1]}`;
        if (parseGiteaRepositorySlug(slug) !== null) {
          return slug;
        }
      }
      // Pull-request web form fallback (used for linked PRs in timeline): /{owner}/{repo}/pulls/{number}
      const pullsIdx = segments.lastIndexOf("pulls");
      if (pullsIdx >= 2 && segments[pullsIdx - 2] && segments[pullsIdx - 1]) {
        const slug = `${segments[pullsIdx - 2]}/${segments[pullsIdx - 1]}`;
        if (parseGiteaRepositorySlug(slug) !== null) {
          return slug;
        }
      }
    } catch {
      continue;
    }
  }
  return null;
}

function toRepositoryIssueMeta(
  raw: Schema.Schema.Type<typeof RawGiteaRepositorySchema>,
): GiteaRepositoryIssueMeta | null {
  const explicitFull = trimNonEmpty(raw.full_name);
  const ownerLogin = trimNonEmpty(raw.owner?.login) ?? trimNonEmpty(raw.owner?.username);
  const repoName = trimNonEmpty(raw.name);
  const fullName =
    explicitFull && parseGiteaRepositorySlug(explicitFull) !== null
      ? explicitFull
      : ownerLogin && repoName && parseGiteaRepositorySlug(`${ownerLogin}/${repoName}`) !== null
        ? `${ownerLogin}/${repoName}`
        : null;
  if (fullName === null) {
    return null;
  }
  const archived = raw.archived === true;
  const hasExternalTracker = trimNonEmpty(raw.external_tracker?.external_tracker_url) !== null;
  const hasInternalIssueTracker = !archived && raw.has_issues !== false && !hasExternalTracker;
  const writeAccess: IssueWriteAccess =
    raw.permissions?.admin === true || raw.permissions?.push === true
      ? "allowed"
      : raw.permissions
        ? "denied"
        : "unknown";
  const htmlUrl = trimNonEmpty(raw.html_url);
  const httpsUrl =
    trimNonEmpty(raw.clone_url) ?? (htmlUrl ? `${htmlUrl.replace(/\/+$/u, "")}.git` : null);
  const sshUrl = trimNonEmpty(raw.ssh_url);
  const openIssueCount =
    typeof raw.open_issues_count === "number" &&
    Number.isFinite(raw.open_issues_count) &&
    raw.open_issues_count >= 0
      ? Math.trunc(raw.open_issues_count)
      : null;

  return {
    fullName,
    archived,
    hasInternalIssueTracker,
    openIssueCount,
    httpsUrl,
    sshUrl,
    writeAccess,
  };
}

export function decodeGiteaRepositoryIssueMetaJson(raw: string) {
  return decodeRawRepository(raw).pipe(Effect.map((parsed) => toRepositoryIssueMeta(parsed)));
}

export function decodeGiteaRepositoryListJson(raw: string) {
  return decodeRawRepositoryList(raw).pipe(
    Effect.map((rows) =>
      rows
        .map((row) => toRepositoryIssueMeta(row))
        .filter((row): row is GiteaRepositoryIssueMeta => row !== null),
    ),
  );
}

function toIssueRecord(raw: Schema.Schema.Type<typeof RawGiteaIssueSchema>): GiteaIssueRecord {
  const assignees: IssueActor[] = [];
  const seenAssignees = new Set<string>();
  const rawAssignees =
    raw.assignees && raw.assignees.length > 0 ? raw.assignees : raw.assignee ? [raw.assignee] : [];
  for (const entry of rawAssignees) {
    const actor = toGiteaIssueActor(entry);
    if (!actor) continue;
    const key = actor.login.toLowerCase();
    if (seenAssignees.has(key)) continue;
    seenAssignees.add(key);
    assignees.push(actor);
  }

  const labels: IssueLabel[] = [];
  const seenLabels = new Set<string>();
  for (const entry of raw.labels ?? []) {
    const name = entry.name.trim();
    if (!name) continue;
    const key = name.toLowerCase();
    if (seenLabels.has(key)) continue;
    seenLabels.add(key);
    labels.push({
      name,
      color: normalizeLabelColor(entry.color),
      ...(trimNonEmpty(entry.description) ? { description: trimNonEmpty(entry.description)! } : {}),
    });
  }

  const createdAt = trimNonEmpty(raw.created_at) ?? new Date(0).toISOString();
  const updatedAt = trimNonEmpty(raw.updated_at) ?? createdAt;
  const state: IssueState = raw.state?.trim().toLowerCase() === "closed" ? "closed" : "open";
  const url = trimNonEmpty(raw.html_url);
  const apiUrl = trimNonEmpty(raw.url);
  const repositoryFullName =
    extractRepoFullNameFromMeta(raw.repository) ?? extractGiteaContainerFromIssueUrls(url, apiUrl);

  return {
    number: Math.trunc(raw.number),
    title: trimNonEmpty(raw.title) ?? `Issue #${Math.trunc(raw.number)}`,
    body: raw.body ?? "",
    url,
    apiUrl,
    state,
    author: toGiteaIssueActor(raw.user),
    assignees,
    labels,
    commentCount:
      typeof raw.comments === "number" && Number.isFinite(raw.comments) && raw.comments >= 0
        ? Math.trunc(raw.comments)
        : 0,
    createdAt,
    updatedAt,
    closedAt: state === "closed" ? trimNonEmpty(raw.closed_at) : null,
    isPullRequest: raw.pull_request !== undefined && raw.pull_request !== null,
    repositoryFullName,
  };
}

export function decodeGiteaIssueJson(raw: string) {
  return decodeRawIssue(raw).pipe(Effect.map((parsed) => toIssueRecord(parsed)));
}

export function decodeGiteaIssueListJson(raw: string) {
  return decodeRawIssueList(raw).pipe(Effect.map((rows) => rows.map((row) => toIssueRecord(row))));
}

export function normalizeGiteaIssueItem(input: {
  readonly record: GiteaIssueRecord;
  readonly host: string;
  readonly fallbackContainer?: string;
  readonly viewerLogin: string | null;
  readonly viewerWriteAccess: IssueWriteAccess;
  readonly repositories?: ReadonlyArray<ProviderIssueRepositoryTarget>;
}): ProviderIssueItem | null {
  if (
    input.record.isPullRequest ||
    !Number.isSafeInteger(input.record.number) ||
    input.record.number <= 0
  ) {
    return null;
  }
  const container = input.record.repositoryFullName ?? trimNonEmpty(input.fallbackContainer);
  if (container === null || parseGiteaRepositorySlug(container) === null) {
    return null;
  }
  const viewerLower = input.viewerLogin?.trim().toLowerCase() ?? "";
  const viewerIsAuthor =
    viewerLower.length > 0 && input.record.author?.login.toLowerCase() === viewerLower;
  const viewerIsAssigned =
    viewerLower.length > 0 &&
    input.record.assignees.some((assignee) => assignee.login.toLowerCase() === viewerLower);

  const fallbackHttps = `https://${input.host}/${container}.git`;
  const repositories: ReadonlyArray<ProviderIssueRepositoryTarget> =
    input.repositories && input.repositories.length > 0
      ? input.repositories
      : [
          {
            repository: container,
            httpsUrl: fallbackHttps,
            sshUrl: null,
          },
        ];

  return {
    provider: "gitea",
    host: input.host,
    container,
    number: input.record.number,
    title: input.record.title,
    url: input.record.url ?? `https://${input.host}/${container}/issues/${input.record.number}`,
    state: input.record.state,
    stateReason: null,
    author: input.record.author,
    assignees: input.record.assignees,
    labels: input.record.labels,
    commentCount: input.record.commentCount,
    createdAt: input.record.createdAt,
    updatedAt: input.record.updatedAt,
    closedAt: input.record.closedAt,
    viewerIsAuthor,
    viewerIsAssigned,
    viewerWriteAccess: input.viewerWriteAccess,
    repositories,
  };
}

/**
 * Post-filters decoded Gitea/Forgejo issues to enforce exact Threadlines filter
 * semantics across Gitea and Forgejo versions:
 * - true AND label matching (unknown labels never pass through)
 * - case-insensitive author / assignee / unassigned matching
 * - container isolation when a container filter is active
 */
export function matchesGiteaIssueFilters(
  item: ProviderIssueItem,
  input: {
    readonly scope: IssueScope;
    readonly state: IssueState;
    readonly container?: string;
    readonly labels?: ReadonlyArray<string>;
    readonly assignee?: string;
    readonly author?: string;
    readonly viewerLogin?: string | null;
  },
): boolean {
  if (item.state !== input.state) {
    return false;
  }
  if (input.container) {
    if (item.container.toLowerCase() !== input.container.trim().toLowerCase()) {
      return false;
    }
  }
  if (input.labels && input.labels.length > 0) {
    const present = new Set(item.labels.map((label) => label.name.toLowerCase()));
    for (const required of input.labels) {
      const normalized = required.trim().toLowerCase();
      if (normalized.length > 0 && !present.has(normalized)) {
        return false;
      }
    }
  }
  const viewerLower = input.viewerLogin?.trim().toLowerCase() ?? "";
  if (input.scope === "authored" && viewerLower.length > 0) {
    if (item.author?.login.toLowerCase() !== viewerLower) {
      return false;
    }
  }
  if (input.scope === "assigned" && viewerLower.length > 0) {
    if (!item.assignees.some((assignee) => assignee.login.toLowerCase() === viewerLower)) {
      return false;
    }
  }
  if (input.author?.trim()) {
    const expectedAuthor = input.author.trim().toLowerCase();
    if (item.author?.login.toLowerCase() !== expectedAuthor) {
      return false;
    }
  }
  if (input.assignee?.trim()) {
    const expectedAssignee = input.assignee.trim().toLowerCase();
    if (expectedAssignee === "unassigned" || expectedAssignee === "none") {
      if (item.assignees.length > 0) {
        return false;
      }
    } else if (
      !item.assignees.some((assignee) => assignee.login.toLowerCase() === expectedAssignee)
    ) {
      return false;
    }
  }
  return true;
}

function toIssueCommentRecord(
  raw: Schema.Schema.Type<typeof RawGiteaIssueCommentSchema>,
): GiteaIssueCommentRecord {
  const createdAt = trimNonEmpty(raw.created_at) ?? new Date(0).toISOString();
  const updatedAt = trimNonEmpty(raw.updated_at);
  return {
    id: String(Math.trunc(raw.id)),
    author: toGiteaIssueActor(raw.user),
    body: raw.body ?? "",
    createdAt,
    updatedAt,
    url: trimNonEmpty(raw.html_url),
    issueUrl: trimNonEmpty(raw.issue_url),
    pullRequestUrl: trimNonEmpty(raw.pull_request_url),
  };
}

export function decodeGiteaIssueCommentRecordJson(raw: string) {
  return decodeRawIssueComment(raw).pipe(Effect.map((parsed) => toIssueCommentRecord(parsed)));
}

export function decodeGiteaIssueCommentRecordsJson(raw: string) {
  return decodeRawIssueComments(raw).pipe(
    Effect.map((rows) => rows.map((row) => toIssueCommentRecord(row))),
  );
}

export function toIssueComment(input: {
  readonly record: GiteaIssueCommentRecord;
  readonly viewerLogin: string | null;
  readonly reactions: ReadonlyArray<IssueReaction>;
}): IssueComment {
  const viewerLower = input.viewerLogin?.trim().toLowerCase() ?? "";
  return {
    id: input.record.id,
    author: input.record.author,
    body: input.record.body,
    bodyFormat: "markdown",
    createdAt: input.record.createdAt,
    ...(input.record.updatedAt && input.record.updatedAt !== input.record.createdAt
      ? { updatedAt: input.record.updatedAt }
      : {}),
    url: input.record.url,
    reactions: [...input.reactions],
    viewerIsAuthor:
      viewerLower.length > 0 && input.record.author?.login.toLowerCase() === viewerLower,
  };
}

/**
 * Verifies that a comment fetched via `GET /repos/{owner}/{repo}/issues/comments/{id}`
 * belongs to the requested issue (and NOT a pull request or a different issue in
 * the same repository).
 */
export function doesGiteaCommentBelongToIssue(
  comment: Pick<GiteaIssueCommentRecord, "url" | "issueUrl" | "pullRequestUrl">,
  owner: string,
  repo: string,
  issueNumber: number,
): boolean {
  if (comment.pullRequestUrl !== null) {
    return false;
  }
  const expectedOwner = owner.trim().toLowerCase();
  const expectedRepo = repo.trim().toLowerCase();
  const expectedNumber = String(issueNumber);

  const candidates = [comment.issueUrl, comment.url].filter(
    (candidate): candidate is string => candidate !== null && candidate.trim().length > 0,
  );
  if (candidates.length === 0) {
    return false;
  }

  for (const candidate of candidates) {
    try {
      const parsed = new URL(candidate);
      const segments = parsed.pathname
        .split("/")
        .filter((segment) => segment.length > 0)
        .map((segment) => safeDecodeSegment(segment));
      // Match `.../{owner}/{repo}/issues/{number}` (both web and `/api/v1/repos/...` URLs).
      const issuesIdx = segments.lastIndexOf("issues");
      if (
        issuesIdx >= 2 &&
        segments[issuesIdx - 2]?.toLowerCase() === expectedOwner &&
        segments[issuesIdx - 1]?.toLowerCase() === expectedRepo &&
        segments[issuesIdx + 1] === expectedNumber
      ) {
        return true;
      }
    } catch {
      continue;
    }
  }
  return false;
}

export function decodeGiteaLabelsJson(raw: string) {
  return decodeRawLabels(raw).pipe(
    Effect.map((rows): ReadonlyArray<GiteaLabelRecord> =>
      rows
        .map((row) => ({
          id: Math.trunc(row.id),
          name: row.name.trim(),
          color: normalizeLabelColor(row.color),
          description: trimNonEmpty(row.description),
        }))
        .filter((row) => Number.isSafeInteger(row.id) && row.id > 0 && row.name.length > 0),
    ),
  );
}

/**
 * Merges repository and organization labels, deduplicating case-insensitively
 * by name and preferring repository labels over organization labels on conflict.
 */
export function mergeGiteaLabels(
  repoLabels: ReadonlyArray<GiteaLabelRecord>,
  orgLabels: ReadonlyArray<GiteaLabelRecord>,
): ReadonlyArray<GiteaLabelRecord> {
  const byName = new Map<string, GiteaLabelRecord>();
  for (const label of repoLabels) {
    const key = label.name.toLowerCase();
    if (!byName.has(key)) {
      byName.set(key, label);
    }
  }
  for (const label of orgLabels) {
    const key = label.name.toLowerCase();
    if (!byName.has(key)) {
      byName.set(key, label);
    }
  }
  return [...byName.values()].toSorted((left, right) => left.name.localeCompare(right.name));
}

export function resolveGiteaLabelIds(
  requestedNames: ReadonlyArray<string>,
  availableLabels: ReadonlyArray<GiteaLabelRecord>,
):
  | { readonly ok: true; readonly ids: ReadonlyArray<number> }
  | { readonly ok: false; readonly missingNames: ReadonlyArray<string> } {
  const byLowerName = new Map<string, number>();
  for (const label of availableLabels) {
    byLowerName.set(label.name.toLowerCase(), label.id);
  }
  const ids: number[] = [];
  const seenIds = new Set<number>();
  const missingNames: string[] = [];
  for (const rawName of requestedNames) {
    const name = rawName.trim();
    if (name.length === 0) continue;
    const id = byLowerName.get(name.toLowerCase());
    if (id === undefined) {
      missingNames.push(name);
      continue;
    }
    if (!seenIds.has(id)) {
      seenIds.add(id);
      ids.push(id);
    }
  }
  if (missingNames.length > 0) {
    return { ok: false, missingNames };
  }
  return { ok: true, ids };
}

export function decodeGiteaAssigneeCandidatesJson(raw: string) {
  return decodeRawUsers(raw).pipe(
    Effect.map((rows): ReadonlyArray<IssueActor> => {
      const seen = new Set<string>();
      const actors: IssueActor[] = [];
      for (const row of rows) {
        const actor = toGiteaIssueActor(row);
        if (!actor) continue;
        const key = actor.login.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        actors.push(actor);
      }
      return actors.toSorted((left, right) => left.login.localeCompare(right.login));
    }),
  );
}

export function decodeGiteaTimelineLinkedPullRequestsJson(
  raw: string,
  host: string,
  fallbackContainer: string,
) {
  return decodeRawTimeline(raw).pipe(
    Effect.map((events): ReadonlyArray<IssueLinkedPullRequest> => {
      const linked: IssueLinkedPullRequest[] = [];
      const seen = new Set<string>();
      for (const event of events) {
        const ref = event.ref_issue;
        if (!ref || ref.pull_request === undefined || ref.pull_request === null) {
          continue;
        }
        const number =
          typeof ref.number === "number" && Number.isSafeInteger(ref.number) && ref.number > 0
            ? Math.trunc(ref.number)
            : null;
        if (number === null) continue;
        const url = trimNonEmpty(ref.html_url);
        const repository =
          extractRepoFullNameFromMeta(ref.repository) ??
          extractGiteaContainerFromIssueUrls(url, trimNonEmpty(ref.url)) ??
          fallbackContainer;
        let refHost = host;
        if (url !== null) {
          try {
            const parsedHost = normalizeGiteaAuthority(new URL(url).host);
            if (parsedHost !== null) {
              refHost = parsedHost;
            }
          } catch {
            // Keep current host.
          }
        }
        const key = `${refHost.toLowerCase()}|${repository.toLowerCase()}|${number}`;
        if (seen.has(key)) continue;
        seen.add(key);

        const merged =
          ref.pull_request.merged === true || trimNonEmpty(ref.pull_request.merged_at) !== null;
        const state: PullRequestState = merged
          ? "merged"
          : ref.state?.trim().toLowerCase() === "closed"
            ? "closed"
            : "open";
        const title = trimNonEmpty(ref.title) ?? `Pull request #${number}`;
        linked.push({
          number,
          title,
          url: url ?? `https://${refHost}/${repository}/pulls/${number}`,
          state,
          isDraft: DRAFT_PREFIX_PATTERN.test(title),
          repository,
          host: refHost,
        });
      }
      return linked;
    }),
  );
}
