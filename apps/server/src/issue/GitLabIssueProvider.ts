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
  IssueWriteAccess,
} from "@threadlines/contracts";
import { decodeJsonResult } from "@threadlines/shared/schemaJson";
import { isCommandAvailable } from "@threadlines/shared/shell";
import { canonicalSourceControlHost } from "@threadlines/shared/sourceControl";

import { classifyGitLabFailure } from "../pullRequest/GitLabPullRequestProvider.ts";
import {
  buildGitLabNoteBodyJson,
  decodeGitLabOwnAwardIdJson,
  gitLabAwardName,
} from "../pullRequest/gitLabMergeRequest.ts";
import { GitLabCli, type GitLabCliError } from "../sourceControl/GitLabCli.ts";
import { parseGitLabAuthStatusHosts } from "../sourceControl/gitLabAuthStatus.ts";
import { advanceMergedIssueStreams, type MergeStreamSourceState } from "./issuePagination.ts";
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

const PROVIDER_KIND = "gitlab" as const;
const MAX_PAGE_SIZE = 100;
const PROJECT_CONCURRENCY = 4;
const GITLAB_DEVELOPER_ACCESS_LEVEL = 30;
const MAX_AWARD_GRAPHQL_PAGES = 10;
const MAX_REST_AWARD_PAGES = 5;

const GITLAB_ISSUE_AWARDS_GRAPHQL_QUERY = `query($fullPath: ID!, $iid: String!, $after: String) {
  project(fullPath: $fullPath) {
    issue(iid: $iid) {
      awardEmoji(first: 100) {
        pageInfo {
          hasNextPage
        }
        nodes {
          name
          user { username }
        }
      }
      notes(first: 100, after: $after) {
        pageInfo {
          hasNextPage
          endCursor
        }
        nodes {
          id
          awardEmoji(first: 100) {
            pageInfo {
              hasNextPage
            }
            nodes {
              name
              user { username }
            }
          }
        }
      }
    }
  }
}`;

function gitLabNoteIdFromGid(gid: string | null | undefined): string | null {
  const id = gid?.trim().split("/").at(-1);
  return id !== undefined && /^\d+$/u.test(id) ? id : null;
}

export const GITLAB_ISSUE_CAPABILITIES: IssueCapabilities = {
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

function resolveHost(host: string | undefined): string {
  return canonicalSourceControlHost(host) ?? "gitlab.com";
}

function hostArgs(host: string): ReadonlyArray<string> {
  return ["--hostname", host];
}

function encodeProjectPath(container: string): string {
  return encodeURIComponent(container.trim());
}

function queryString(params: ReadonlyArray<readonly [string, string]>): string {
  return params
    .filter(([, value]) => value.length > 0)
    .map(([key, value]) => `${key}=${encodeURIComponent(value)}`)
    .join("&");
}

function lastFailureLine(detail: string): string {
  const lines = detail
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  return lines.length > 1 ? (lines[lines.length - 1] ?? detail.trim()) : detail.trim();
}

function mapFailureReason(detail: string): IssueProviderError["reason"] {
  const lower = detail.toLowerCase();
  if (lower.includes("404") || lower.includes("not found")) {
    return "not-found";
  }
  return classifyGitLabFailure(detail);
}

function toProviderError(operation: string, error: GitLabCliError): IssueProviderError {
  return new IssueProviderError({
    provider: PROVIDER_KIND,
    operation,
    reason: mapFailureReason(error.detail),
    detail: lastFailureLine(error.detail),
  });
}

const decodeUnknownJson = decodeJsonResult(Schema.Unknown);

function parseJson(operation: string, raw: string): Effect.Effect<unknown, IssueProviderError> {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return Effect.succeed(null);
  }
  const decoded = decodeUnknownJson(trimmed);
  if (!Result.isSuccess(decoded)) {
    return Effect.fail(
      new IssueProviderError({
        provider: PROVIDER_KIND,
        operation,
        reason: "failed",
        detail: "GitLab CLI returned invalid JSON.",
      }),
    );
  }
  return Effect.succeed(decoded.success);
}

interface RawGitLabUser {
  readonly id?: number;
  readonly username?: string | null;
  readonly avatar_url?: string | null;
  readonly bot?: boolean | null;
}

function normalizeActor(raw: RawGitLabUser | null | undefined): IssueActor | null {
  const login = raw?.username?.trim() ?? "";
  if (login.length === 0) return null;
  return {
    login,
    isBot: raw?.bot === true,
    avatarUrl: raw?.avatar_url?.trim() || null,
  };
}

function awardNameToReaction(name: string | null | undefined): IssueReactionContent | null {
  switch (name?.trim().toLowerCase()) {
    case "thumbsup":
    case "+1":
      return "thumbs-up";
    case "thumbsdown":
    case "-1":
      return "thumbs-down";
    case "laughing":
    case "smile":
      return "laugh";
    case "tada":
      return "hooray";
    case "confused":
      return "confused";
    case "heart":
      return "heart";
    case "rocket":
      return "rocket";
    case "eyes":
      return "eyes";
    default:
      return null;
  }
}

interface RawGitLabAward {
  readonly name?: string | null;
  readonly user?: RawGitLabUser | null;
}

function aggregateAwards(
  awards: ReadonlyArray<RawGitLabAward>,
  viewerLogin: string | null,
): ReadonlyArray<IssueReaction> {
  const byContent = new Map<IssueReactionContent, { count: number; viewerReacted: boolean }>();
  const viewerLower = viewerLogin?.trim().toLowerCase() ?? "";
  for (const award of awards) {
    const content = awardNameToReaction(award.name);
    if (!content) continue;
    const entry = byContent.get(content) ?? { count: 0, viewerReacted: false };
    entry.count += 1;
    if (viewerLower.length > 0 && award.user?.username?.trim().toLowerCase() === viewerLower) {
      entry.viewerReacted = true;
    }
    byContent.set(content, entry);
  }
  return [...byContent.entries()].map(([content, info]) => ({
    content,
    count: info.count,
    viewerReacted: info.viewerReacted,
  }));
}

interface RawGitLabIssue {
  readonly iid?: number;
  readonly title?: string | null;
  readonly description?: string | null;
  readonly web_url?: string | null;
  readonly state?: string | null;
  readonly created_at?: string | null;
  readonly updated_at?: string | null;
  readonly closed_at?: string | null;
  readonly user_notes_count?: number | null;
  readonly author?: RawGitLabUser | null;
  readonly assignees?: ReadonlyArray<RawGitLabUser | null> | null;
  readonly labels?: ReadonlyArray<
    string | { readonly name?: string; readonly color?: string | null }
  > | null;
  readonly references?: { readonly full?: string | null } | null;
}

function extractProjectPathFromIssue(
  raw: RawGitLabIssue,
  fallbackContainer?: string,
): string | null {
  const refFull = raw.references?.full?.trim();
  if (refFull) {
    const hashIdx = refFull.lastIndexOf("#");
    if (hashIdx > 0) {
      return refFull.slice(0, hashIdx);
    }
  }
  const webUrl = raw.web_url?.trim();
  if (webUrl) {
    try {
      const parsed = new URL(webUrl);
      const marker = "/-/issues/";
      const idx = parsed.pathname.indexOf(marker);
      if (idx > 1) {
        return parsed.pathname.slice(1, idx);
      }
    } catch {
      // fall through
    }
  }
  return fallbackContainer?.trim() || null;
}

function normalizeGitLabLabels(labels: RawGitLabIssue["labels"]): ReadonlyArray<IssueLabel> {
  const result: IssueLabel[] = [];
  for (const item of labels ?? []) {
    if (typeof item === "string") {
      const name = item.trim();
      if (name.length > 0) result.push({ name, color: null });
    } else if (item && typeof item === "object" && typeof item.name === "string") {
      const name = item.name.trim();
      if (name.length > 0) {
        result.push({ name, color: item.color?.trim().replace(/^#/u, "") || null });
      }
    }
  }
  return result;
}

function normalizeGitLabIssue(input: {
  readonly raw: RawGitLabIssue;
  readonly host: string;
  readonly account?: string;
  readonly fallbackContainer?: string;
  readonly httpsUrl?: string | null;
  readonly sshUrl?: string | null;
  readonly viewerWriteAccess: IssueWriteAccess;
}): ProviderIssueItem | null {
  const { raw } = input;
  if (typeof raw.iid !== "number" || !raw.title?.trim() || !raw.web_url?.trim()) {
    return null;
  }
  const container = extractProjectPathFromIssue(raw, input.fallbackContainer);
  if (!container) return null;
  const author = normalizeActor(raw.author);
  const assignees = (raw.assignees ?? [])
    .map((user) => normalizeActor(user))
    .filter((actor): actor is IssueActor => actor !== null);
  const viewerLower = input.account?.trim().toLowerCase() ?? "";
  const viewerIsAuthor = viewerLower.length > 0 && author?.login.toLowerCase() === viewerLower;
  const viewerIsAssigned =
    viewerLower.length > 0 &&
    assignees.some((assignee) => assignee.login.toLowerCase() === viewerLower);
  const httpsUrl = input.httpsUrl?.trim() || `https://${input.host}/${container}.git`;
  const sshUrl = input.sshUrl?.trim() || `git@${input.host}:${container}.git`;

  return {
    provider: PROVIDER_KIND,
    host: input.host,
    container,
    ...(input.account ? { account: input.account } : {}),
    number: raw.iid,
    title: raw.title.trim(),
    url: raw.web_url.trim(),
    state: raw.state?.toLowerCase() === "closed" ? "closed" : "open",
    stateReason: null,
    author,
    assignees,
    labels: normalizeGitLabLabels(raw.labels),
    commentCount: raw.user_notes_count ?? 0,
    createdAt: raw.created_at ?? new Date(0).toISOString(),
    updatedAt: raw.updated_at ?? raw.created_at ?? new Date(0).toISOString(),
    closedAt: raw.closed_at ?? null,
    viewerIsAuthor,
    viewerIsAssigned,
    viewerWriteAccess: input.viewerWriteAccess,
    repositories: [{ repository: container, httpsUrl, sshUrl }],
  };
}

function sortParams(sort: IssueSort): ReadonlyArray<readonly [string, string]> {
  switch (sort) {
    case "created":
      return [
        ["order_by", "created_at"],
        ["sort", "desc"],
      ];
    case "oldest":
      return [
        ["order_by", "created_at"],
        ["sort", "asc"],
      ];
    case "updated":
    default:
      return [
        ["order_by", "updated_at"],
        ["sort", "desc"],
      ];
  }
}

interface GitLabMultiCursorState {
  readonly mode: "multi";
  readonly sources: ReadonlyArray<MergeStreamSourceState<ProviderIssueItem>>;
  readonly seenKeys: ReadonlyArray<string>;
}

interface GitLabPageCursorState {
  readonly mode: "page";
  readonly page: number;
}

type GitLabListCursorState = GitLabMultiCursorState | GitLabPageCursorState;

function parseGitLabCursor(raw: string | null | undefined): GitLabListCursorState | null {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as GitLabListCursorState;
  } catch {
    return null;
  }
}

function accessLevelFromProject(project: {
  readonly permissions?: {
    readonly project_access?: { readonly access_level?: number | null } | null;
    readonly group_access?: { readonly access_level?: number | null } | null;
  } | null;
}): IssueWriteAccess {
  const projectLevel = project.permissions?.project_access?.access_level ?? 0;
  const groupLevel = project.permissions?.group_access?.access_level ?? 0;
  const maxLevel = Math.max(projectLevel, groupLevel);
  if (maxLevel >= GITLAB_DEVELOPER_ACCESS_LEVEL) return "allowed";
  if (project.permissions !== undefined) return "denied";
  return "unknown";
}

export interface GitLabIssueProviderOptions {
  readonly commandAvailable?: (command: string) => boolean;
}

export const make = Effect.fn("makeGitLabIssueProvider")(function* (
  options?: GitLabIssueProviderOptions,
) {
  const gitlab = yield* GitLabCli;
  const commandAvailable =
    options?.commandAvailable ??
    ((command: string) => isCommandAvailable(command, { bypassCache: true }));
  let cachedMissingToolDetail: string | null = null;

  const invalidateAuthCaches = Effect.sync(() => {
    cachedMissingToolDetail = null;
  });

  const api = (input: {
    readonly operation: string;
    readonly cwd: string;
    readonly host: string;
    readonly path: string;
    readonly method?: "POST" | "PUT" | "DELETE";
    readonly body?: unknown;
  }) => {
    const stdin = input.body !== undefined ? JSON.stringify(input.body) : undefined;
    return gitlab
      .execute({
        cwd: input.cwd,
        args: [
          "api",
          ...hostArgs(input.host),
          input.path,
          ...(input.method ? ["--method", input.method] : []),
          ...(stdin !== undefined
            ? ["--input", "-", "--header", "Content-Type: application/json"]
            : []),
        ],
        ...(stdin !== undefined ? { stdin } : {}),
      })
      .pipe(
        Effect.mapError((error) => toProviderError(input.operation, error)),
        Effect.flatMap((output) => parseJson(input.operation, output.stdout)),
      );
  };

  const discoverAccounts: IssueProviderApi["discoverAccounts"] = (input) =>
    Effect.gen(function* () {
      if (cachedMissingToolDetail !== null) {
        if (!commandAvailable("glab")) {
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

      // Always pass --all so every authenticated self-managed GitLab host is discovered
      // even when the user has zero local checkouts pointing at that host.
      const result = yield* gitlab
        .execute({
          cwd: input.cwd,
          args: ["auth", "status", "--all"],
          allowNonZeroExit: true,
        })
        .pipe(Effect.result);

      if (result._tag === "Failure") {
        const mapped = toProviderError("discoverAccounts", result.failure);
        if (mapped.reason === "missing-tool" && !commandAvailable("glab")) {
          cachedMissingToolDetail = mapped.detail;
        }
        if (input.workspaceHosts.length === 0 && mapped.reason === "missing-tool") {
          return [];
        }
        const hosts = input.workspaceHosts.length > 0 ? input.workspaceHosts : ["gitlab.com"];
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

      const combined = [result.success.stdout, result.success.stderr]
        .filter((part) => part.trim().length > 0)
        .join("\n");
      const parsedHosts = parseGitLabAuthStatusHosts(combined);
      const discovered: DiscoveredIssueAccount[] = [];
      const seenHosts = new Set<string>();

      for (const entry of parsedHosts) {
        const host = resolveHost(entry.host);
        if (seenHosts.has(host)) continue;
        seenHosts.add(host);
        discovered.push({
          provider: PROVIDER_KIND,
          host,
          account: entry.account,
          status:
            entry.account !== null ? "ready" : entry.unreachable ? "failed" : "unauthenticated",
          detail:
            entry.account !== null
              ? null
              : (entry.error ?? `Sign in to ${host} with GitLab CLI (\`glab auth login\`).`),
        });
      }

      for (const workspaceHost of input.workspaceHosts) {
        const host = resolveHost(workspaceHost);
        if (!seenHosts.has(host)) {
          seenHosts.add(host);
          discovered.push({
            provider: PROVIDER_KIND,
            host,
            account: null,
            status: "unauthenticated",
            detail: `Sign in to ${host} with GitLab CLI (\`glab auth login --hostname ${host}\`).`,
          });
        }
      }

      return discovered;
    });

  const discoverMaintainedContainers: IssueProviderApi["discoverMaintainedContainers"] = (input) =>
    Effect.gen(function* () {
      const host = resolveHost(input.host);
      const byPath = new Map<string, DiscoveredIssueContainer>();
      let page = 1;

      // Exhaustively paginate every Developer+ (access_level >= 30) project with issues enabled.
      while (true) {
        const qs = queryString([
          ["membership", "true"],
          ["min_access_level", String(GITLAB_DEVELOPER_ACCESS_LEVEL)],
          ["archived", "false"],
          ["with_issues_enabled", "true"],
          ["order_by", "last_activity_at"],
          ["sort", "desc"],
          ["per_page", String(MAX_PAGE_SIZE)],
          ["page", String(page)],
        ]);
        const payload = yield* api({
          operation: "discoverMaintainedContainers",
          cwd: input.cwd,
          host,
          path: `projects?${qs}`,
        });
        if (!Array.isArray(payload) || payload.length === 0) {
          break;
        }
        for (const item of payload) {
          const proj = item as {
            readonly path_with_namespace?: string | null;
            readonly http_url_to_repo?: string | null;
            readonly ssh_url_to_repo?: string | null;
            readonly open_issues_count?: number | null;
            readonly issues_enabled?: boolean | null;
            readonly archived?: boolean | null;
          };
          if (
            !proj.path_with_namespace?.trim() ||
            proj.archived === true ||
            proj.issues_enabled === false
          ) {
            continue;
          }
          const path = proj.path_with_namespace.trim();
          const key = path.toLowerCase();
          if (byPath.has(key)) continue;
          byPath.set(key, {
            provider: PROVIDER_KIND,
            host,
            container: path,
            ...(input.account ? { account: input.account } : {}),
            label: path,
            openIssueCount:
              typeof proj.open_issues_count === "number" ? proj.open_issues_count : null,
            viewerWriteAccess: "allowed",
            repositories: [
              {
                repository: path,
                httpsUrl: proj.http_url_to_repo?.trim() || `https://${host}/${path}.git`,
                sshUrl: proj.ssh_url_to_repo?.trim() || `git@${host}:${path}.git`,
              },
            ],
          });
        }
        if (payload.length < MAX_PAGE_SIZE) {
          break;
        }
        page += 1;
      }

      // Check any workspace GitLab projects on this host that weren't in the membership listing.
      const missingWorkspace = input.workspaceContainers
        .map((c) => c.trim())
        .filter((c) => c.length > 0 && !byPath.has(c.toLowerCase()));

      yield* Effect.forEach(
        missingWorkspace,
        (container) =>
          api({
            operation: "discoverWorkspaceContainer",
            cwd: input.cwd,
            host,
            path: `projects/${encodeProjectPath(container)}`,
          }).pipe(
            Effect.map((payload) => {
              if (!payload || typeof payload !== "object") return;
              const proj = payload as {
                readonly path_with_namespace?: string | null;
                readonly http_url_to_repo?: string | null;
                readonly ssh_url_to_repo?: string | null;
                readonly open_issues_count?: number | null;
                readonly issues_enabled?: boolean | null;
                readonly archived?: boolean | null;
                readonly permissions?: {
                  readonly project_access?: { readonly access_level?: number | null } | null;
                  readonly group_access?: { readonly access_level?: number | null } | null;
                } | null;
              };
              if (proj.archived === true || proj.issues_enabled === false) return;
              const access = accessLevelFromProject(proj);
              if (access !== "allowed") return;
              const path = proj.path_with_namespace?.trim() || container;
              byPath.set(path.toLowerCase(), {
                provider: PROVIDER_KIND,
                host,
                container: path,
                ...(input.account ? { account: input.account } : {}),
                label: path,
                openIssueCount:
                  typeof proj.open_issues_count === "number" ? proj.open_issues_count : null,
                viewerWriteAccess: "allowed",
                repositories: [
                  {
                    repository: path,
                    httpsUrl: proj.http_url_to_repo?.trim() || `https://${host}/${path}.git`,
                    sshUrl: proj.ssh_url_to_repo?.trim() || `git@${host}:${path}.git`,
                  },
                ],
              });
            }),
            Effect.catch(() => Effect.void),
          ),
        { concurrency: PROJECT_CONCURRENCY, discard: true },
      );

      return [...byPath.values()];
    });

  const buildFilterQueryParams = (
    input: Pick<
      ProviderIssueListInput,
      "state" | "query" | "labels" | "assignee" | "author" | "sort"
    >,
    page: number,
    perPage: number,
  ): ReadonlyArray<readonly [string, string]> => {
    const params: Array<readonly [string, string]> = [
      ["state", input.state === "closed" ? "closed" : "opened"],
      ["with_labels_details", "true"],
      ...sortParams(input.sort),
      ["per_page", String(Math.min(perPage, MAX_PAGE_SIZE))],
      ["page", String(page)],
    ];
    if (input.query?.trim()) {
      params.push(["search", input.query.trim()]);
    }
    if (input.labels && input.labels.length > 0) {
      params.push(["labels", input.labels.join(",")]);
    }
    if (input.assignee?.trim()) {
      const assignee = input.assignee.trim();
      if (assignee.toLowerCase() === "unassigned" || assignee.toLowerCase() === "none") {
        params.push(["assignee_id", "None"]);
      } else {
        params.push(["assignee_username", assignee]);
      }
    }
    if (input.author?.trim()) {
      params.push(["author_username", input.author.trim()]);
    }
    return params;
  };

  const listIssues: IssueProviderApi["listIssues"] = (input: ProviderIssueListInput) =>
    Effect.gen(function* () {
      const host = resolveHost(input.host);
      const parsedCursor = parseGitLabCursor(input.cursor);
      const maintainedMap = new Map(
        (input.maintainedContainers ?? []).map((container) => [
          container.container.toLowerCase(),
          container,
        ]),
      );

      // Authored & Assigned use GitLab's native global scoped /issues endpoint (works on GitLab.com!).
      if (input.scope === "authored" || input.scope === "assigned") {
        const pageNumber = parsedCursor?.mode === "page" ? parsedCursor.page : 1;
        const perPage = Math.min(input.limit, MAX_PAGE_SIZE);
        const basePath = input.container
          ? `projects/${encodeProjectPath(input.container)}/issues`
          : "issues";
        const qs = queryString([
          ["scope", input.scope === "authored" ? "created_by_me" : "assigned_to_me"],
          ...buildFilterQueryParams(input, pageNumber, perPage),
        ]);
        const payload = yield* api({
          operation: "listIssues.scoped",
          cwd: input.cwd,
          host,
          path: `${basePath}?${qs}`,
        });
        const rows = Array.isArray(payload) ? (payload as ReadonlyArray<RawGitLabIssue>) : [];
        const items = rows
          .map((raw) => {
            const containerPath = extractProjectPathFromIssue(raw, input.container);
            const matched = containerPath
              ? maintainedMap.get(containerPath.toLowerCase())
              : undefined;
            const repoTarget = matched?.repositories[0];
            return normalizeGitLabIssue({
              raw,
              host,
              ...(input.account ? { account: input.account } : {}),
              ...(input.container ? { fallbackContainer: input.container } : {}),
              httpsUrl: repoTarget?.httpsUrl ?? null,
              sshUrl: repoTarget?.sshUrl ?? null,
              viewerWriteAccess: matched ? "allowed" : "unknown",
            });
          })
          .filter((item): item is ProviderIssueItem => item !== null);
        const hasMore = rows.length >= perPage;
        return {
          items,
          nextCursor: hasMore
            ? JSON.stringify({ mode: "page", page: pageNumber + 1 } satisfies GitLabPageCursorState)
            : null,
        } satisfies ProviderIssuePage;
      }

      // Scope === "maintained": query each discovered writable project directly (never /issues?scope=all,
      // which GitLab.com rejects with HTTP 400) and merge losslessly across projects.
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
        parsedCursor?.mode === "multi"
          ? parsedCursor.sources
          : targetContainers.map((container) => ({
              id: container.container.toLowerCase(),
              cursor: "1",
              exhausted: false,
              buffer: [],
            }));
      const perProjectLimit =
        targetContainers.length === 1
          ? Math.min(input.limit, MAX_PAGE_SIZE)
          : Math.min(Math.max(20, Math.ceil(input.limit / 2)), 50);

      const step = yield* advanceMergedIssueStreams({
        sources: initialSources,
        seenKeys: new Set(parsedCursor?.mode === "multi" ? parsedCursor.seenKeys : []),
        sort: input.sort,
        limit: input.limit,
        concurrency: PROJECT_CONCURRENCY,
        fetchNext: (sourceId, rawPage) => {
          const container = containerByKey.get(sourceId);
          if (!container) {
            return Effect.succeed({ items: [], nextCursor: null });
          }
          const pageNum = Math.max(1, Number(rawPage ?? "1") || 1);
          const qs = queryString(buildFilterQueryParams(input, pageNum, perProjectLimit));
          return api({
            operation: "listIssues.project",
            cwd: input.cwd,
            host,
            path: `projects/${encodeProjectPath(container.container)}/issues?${qs}`,
          }).pipe(
            Effect.map((payload) => {
              const rows = Array.isArray(payload) ? (payload as ReadonlyArray<RawGitLabIssue>) : [];
              const repoTarget = container.repositories[0];
              const items = rows
                .map((raw) =>
                  normalizeGitLabIssue({
                    raw,
                    host,
                    ...(input.account ? { account: input.account } : {}),
                    fallbackContainer: container.container,
                    httpsUrl: repoTarget?.httpsUrl ?? null,
                    sshUrl: repoTarget?.sshUrl ?? null,
                    viewerWriteAccess: container.viewerWriteAccess,
                  }),
                )
                .filter((item): item is ProviderIssueItem => item !== null);
              return {
                items,
                nextCursor: rows.length >= perProjectLimit ? String(pageNum + 1) : null,
              };
            }),
          );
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
            } satisfies GitLabMultiCursorState)
          : null,
        ...(pageErrors.length > 0 ? { errors: pageErrors } : {}),
      } satisfies ProviderIssuePage;
    });

  const readRestAwardEmoji = (input: {
    readonly operation: string;
    readonly cwd: string;
    readonly host: string;
    readonly basePath: string;
    readonly viewerLogin: string | null;
  }): Effect.Effect<ReadonlyArray<IssueReaction>> =>
    Effect.gen(function* () {
      const allAwards: RawGitLabAward[] = [];
      for (let page = 1; page <= MAX_REST_AWARD_PAGES; page += 1) {
        const payload = yield* api({
          operation: input.operation,
          cwd: input.cwd,
          host: input.host,
          path: `${input.basePath}?per_page=100&page=${page}`,
        }).pipe(Effect.catch(() => Effect.succeed([])));
        const rows = Array.isArray(payload) ? (payload as ReadonlyArray<RawGitLabAward>) : [];
        allAwards.push(...rows);
        if (rows.length < 100) break;
      }
      return aggregateAwards(allAwards, input.viewerLogin);
    });

  const readIssueAwardsGraphQl = (input: {
    readonly cwd: string;
    readonly host: string;
    readonly container: string;
    readonly number: number;
    readonly viewerLogin: string | null;
    readonly targetNoteIds: ReadonlySet<string>;
  }): Effect.Effect<
    {
      readonly issueReactions: ReadonlyArray<IssueReaction> | null;
      readonly reactionsByNoteId: ReadonlyMap<string, ReadonlyArray<IssueReaction>>;
      readonly seenNoteIds: ReadonlySet<string>;
      readonly truncatedNoteIds: ReadonlySet<string>;
    },
    IssueProviderError
  > =>
    Effect.gen(function* () {
      let issueReactions: ReadonlyArray<IssueReaction> | null = [];
      const reactionsByNoteId = new Map<string, ReadonlyArray<IssueReaction>>();
      const seenNoteIds = new Set<string>();
      const truncatedNoteIds = new Set<string>();
      let after: string | null = null;

      for (let pageIndex = 0; pageIndex < MAX_AWARD_GRAPHQL_PAGES; pageIndex += 1) {
        const payload = yield* api({
          operation: "getIssue.awardsGraphQl",
          cwd: input.cwd,
          host: input.host,
          method: "POST",
          path: "graphql",
          body: {
            query: GITLAB_ISSUE_AWARDS_GRAPHQL_QUERY,
            variables: {
              fullPath: input.container,
              iid: String(input.number),
              ...(after ? { after } : {}),
            },
          },
        });

        const envelope = payload as {
          readonly data?: {
            readonly project?: {
              readonly issue?: {
                readonly awardEmoji?: {
                  readonly pageInfo?: { readonly hasNextPage?: boolean } | null;
                  readonly nodes?: ReadonlyArray<RawGitLabAward | null> | null;
                } | null;
                readonly notes?: {
                  readonly pageInfo?: {
                    readonly hasNextPage?: boolean;
                    readonly endCursor?: string | null;
                  } | null;
                  readonly nodes?: ReadonlyArray<{
                    readonly id?: string | null;
                    readonly awardEmoji?: {
                      readonly pageInfo?: { readonly hasNextPage?: boolean } | null;
                      readonly nodes?: ReadonlyArray<RawGitLabAward | null> | null;
                    } | null;
                  } | null> | null;
                } | null;
              } | null;
            } | null;
          } | null;
          readonly errors?: ReadonlyArray<{ readonly message?: string }>;
        } | null;

        // Treat any GraphQL error (including partial field errors on `awardEmoji`) as
        // a failure so callers fall back cleanly to REST instead of hiding reactions.
        if (Array.isArray(envelope?.errors) && envelope.errors.length > 0) {
          return yield* new IssueProviderError({
            provider: PROVIDER_KIND,
            operation: "getIssue.awardsGraphQl",
            reason: "failed",
            detail: envelope.errors[0]?.message ?? "GitLab GraphQL returned an error.",
          });
        }

        const issue = envelope?.data?.project?.issue;
        if (!issue) {
          return yield* new IssueProviderError({
            provider: PROVIDER_KIND,
            operation: "getIssue.awardsGraphQl",
            reason: "failed",
            detail: "GitLab GraphQL did not return issue award data.",
          });
        }

        if (pageIndex === 0) {
          if (issue.awardEmoji?.pageInfo?.hasNextPage === true) {
            // More than 100 awards on the issue itself; let getIssue paginate via REST.
            issueReactions = null;
          } else {
            const rawIssueAwards = (issue.awardEmoji?.nodes ?? []).filter(
              (award): award is RawGitLabAward => award !== null,
            );
            issueReactions = aggregateAwards(rawIssueAwards, input.viewerLogin);
          }
        }

        for (const note of issue.notes?.nodes ?? []) {
          const noteId = gitLabNoteIdFromGid(note?.id);
          if (noteId === null) continue;
          seenNoteIds.add(noteId);
          if (note?.awardEmoji?.pageInfo?.hasNextPage === true) {
            truncatedNoteIds.add(noteId);
            continue;
          }
          const rawNoteAwards = (note?.awardEmoji?.nodes ?? []).filter(
            (award): award is RawGitLabAward => award !== null,
          );
          if (rawNoteAwards.length > 0) {
            reactionsByNoteId.set(noteId, aggregateAwards(rawNoteAwards, input.viewerLogin));
          }
        }

        const allTargetsCovered =
          input.targetNoteIds.size === 0 ||
          [...input.targetNoteIds].every((id) => seenNoteIds.has(id));
        const pageInfo = issue.notes?.pageInfo;
        if (allTargetsCovered || !pageInfo?.hasNextPage || !pageInfo.endCursor) {
          break;
        }
        after = pageInfo.endCursor;
      }

      return { issueReactions, reactionsByNoteId, seenNoteIds, truncatedNoteIds };
    });

  const readIssueNotes = (input: {
    readonly cwd: string;
    readonly host: string;
    readonly container: string;
    readonly number: number;
    readonly viewerLogin: string | null;
    readonly page: number;
    readonly limit: number;
  }) =>
    Effect.gen(function* () {
      const qs = queryString([
        ["sort", "asc"],
        ["order_by", "created_at"],
        ["per_page", String(Math.min(input.limit, MAX_PAGE_SIZE))],
        ["page", String(input.page)],
      ]);
      const payload = yield* api({
        operation: "listComments",
        cwd: input.cwd,
        host: input.host,
        path: `projects/${encodeProjectPath(input.container)}/issues/${input.number}/notes?${qs}`,
      });
      const rows = Array.isArray(payload) ? payload : [];
      const viewerLower = input.viewerLogin?.trim().toLowerCase() ?? "";
      const comments: IssueComment[] = [];
      const targetNoteIds = new Set<string>();
      for (const item of rows) {
        const note = item as {
          readonly id?: number;
          readonly body?: string | null;
          readonly created_at?: string | null;
          readonly updated_at?: string | null;
          readonly system?: boolean;
          readonly author?: RawGitLabUser | null;
        };
        if (note.system === true || typeof note.id !== "number" || !note.created_at) continue;
        const id = String(note.id);
        targetNoteIds.add(id);
        const author = normalizeActor(note.author);
        comments.push({
          id,
          author,
          body: note.body ?? "",
          bodyFormat: "markdown",
          createdAt: note.created_at,
          ...(note.updated_at ? { updatedAt: note.updated_at } : {}),
          url: `https://${input.host}/${input.container}/-/issues/${input.number}#note_${note.id}`,
          reactions: [],
          viewerIsAuthor: viewerLower.length > 0 && author?.login.toLowerCase() === viewerLower,
        });
      }

      const awards = yield* readIssueAwardsGraphQl({
        cwd: input.cwd,
        host: input.host,
        container: input.container,
        number: input.number,
        viewerLogin: input.viewerLogin,
        targetNoteIds,
      }).pipe(Effect.catch(() => Effect.succeed(null)));

      const reactionsByNoteId = new Map<string, ReadonlyArray<IssueReaction>>(
        awards?.reactionsByNoteId ?? [],
      );

      // Fall back to paginated REST note awards ONLY for notes on this page that
      // GraphQL did not cover (GraphQL disabled/errored, >1000 notes, or >100 awards on a note).
      const notesNeedingRestFallback = [...targetNoteIds].filter(
        (id) => awards === null || !awards.seenNoteIds.has(id) || awards.truncatedNoteIds.has(id),
      );
      if (notesNeedingRestFallback.length > 0) {
        const noteBasePrefix = `projects/${encodeProjectPath(input.container)}/issues/${input.number}/notes`;
        yield* Effect.forEach(
          notesNeedingRestFallback,
          (noteId) =>
            readRestAwardEmoji({
              operation: "listComments.noteAwardsFallback",
              cwd: input.cwd,
              host: input.host,
              basePath: `${noteBasePrefix}/${encodeURIComponent(noteId)}/award_emoji`,
              viewerLogin: input.viewerLogin,
            }).pipe(
              Effect.tap((noteReactions) =>
                Effect.sync(() => {
                  reactionsByNoteId.set(noteId, noteReactions);
                }),
              ),
              Effect.asVoid,
            ),
          { concurrency: PROJECT_CONCURRENCY, discard: true },
        );
      }

      const enrichedComments = comments.map((comment) => ({
        ...comment,
        reactions: reactionsByNoteId.get(comment.id) ?? [],
      }));

      const hasMore = rows.length >= Math.min(input.limit, MAX_PAGE_SIZE);
      return {
        comments: enrichedComments,
        hasMore,
        nextCursor: hasMore ? String(input.page + 1) : null,
        issueReactions: awards?.issueReactions ?? null,
      };
    });

  const getIssue: IssueProviderApi["getIssue"] = (input) =>
    Effect.gen(function* () {
      const host = resolveHost(input.host);
      const base = `projects/${encodeProjectPath(input.container)}/issues/${input.number}`;
      const [issuePayload, projectPayload, notesPage, relatedMrsPayload] = yield* Effect.all(
        [
          api({
            operation: "getIssue",
            cwd: input.cwd,
            host,
            path: `${base}?with_labels_details=true`,
          }),
          api({
            operation: "getIssue.project",
            cwd: input.cwd,
            host,
            path: `projects/${encodeProjectPath(input.container)}`,
          }).pipe(Effect.catch(() => Effect.succeed(null))),
          readIssueNotes({
            cwd: input.cwd,
            host,
            container: input.container,
            number: input.number,
            viewerLogin: input.account ?? null,
            page: 1,
            limit: 50,
          }).pipe(
            Effect.catch(() =>
              Effect.succeed({
                comments: [] as ReadonlyArray<IssueComment>,
                hasMore: false,
                nextCursor: null,
                issueReactions: null as ReadonlyArray<IssueReaction> | null,
              }),
            ),
          ),
          api({
            operation: "getIssue.relatedMrs",
            cwd: input.cwd,
            host,
            path: `${base}/related_merge_requests?per_page=20`,
          }).pipe(Effect.catch(() => Effect.succeed([]))),
        ],
        { concurrency: 4 },
      );

      // Fall back to paginated REST issue-level awards if GraphQL failed or truncated >100 awards.
      const issueReactions =
        notesPage.issueReactions !== null
          ? notesPage.issueReactions
          : yield* readRestAwardEmoji({
              operation: "getIssue.awards",
              cwd: input.cwd,
              host,
              basePath: `${base}/award_emoji`,
              viewerLogin: input.account ?? null,
            });

      if (!issuePayload || typeof issuePayload !== "object") {
        return yield* new IssueProviderError({
          provider: PROVIDER_KIND,
          operation: "getIssue",
          reason: "not-found",
          detail: `Issue #${input.number} was not found in ${input.container}.`,
        });
      }
      const rawIssue = issuePayload as RawGitLabIssue;
      const proj = projectPayload as {
        readonly http_url_to_repo?: string | null;
        readonly ssh_url_to_repo?: string | null;
        readonly permissions?: {
          readonly project_access?: { readonly access_level?: number | null } | null;
          readonly group_access?: { readonly access_level?: number | null } | null;
        } | null;
      } | null;
      const writeAccess = proj ? accessLevelFromProject(proj) : "unknown";
      const baseItem = normalizeGitLabIssue({
        raw: rawIssue,
        host,
        ...(input.account ? { account: input.account } : {}),
        fallbackContainer: input.container,
        httpsUrl: proj?.http_url_to_repo ?? null,
        sshUrl: proj?.ssh_url_to_repo ?? null,
        viewerWriteAccess: writeAccess,
      });
      if (!baseItem) {
        return yield* new IssueProviderError({
          provider: PROVIDER_KIND,
          operation: "getIssue",
          reason: "failed",
          detail: "GitLab returned an incomplete issue payload.",
        });
      }

      const linkedPullRequests: IssueLinkedPullRequest[] = [];
      if (Array.isArray(relatedMrsPayload)) {
        for (const item of relatedMrsPayload) {
          const mr = item as {
            readonly iid?: number;
            readonly title?: string | null;
            readonly web_url?: string | null;
            readonly state?: string | null;
            readonly draft?: boolean;
            readonly references?: { readonly full?: string | null } | null;
          };
          if (typeof mr.iid !== "number" || !mr.title?.trim() || !mr.web_url?.trim()) continue;
          const fullRef = mr.references?.full?.trim();
          const repo =
            fullRef && fullRef.includes("!")
              ? fullRef.slice(0, fullRef.lastIndexOf("!"))
              : input.container;
          linkedPullRequests.push({
            number: mr.iid,
            title: mr.title.trim(),
            url: mr.web_url.trim(),
            state: mr.state === "merged" ? "merged" : mr.state === "closed" ? "closed" : "open",
            isDraft: mr.draft === true,
            repository: repo,
            host,
          });
        }
      }

      return {
        ...baseItem,
        body: rawIssue.description ?? "",
        bodyFormat: "markdown",
        canWrite: writeAccess === "allowed",
        canManage: writeAccess === "allowed" || baseItem.viewerIsAuthor,
        canComment: true,
        linkedPullRequests,
        reactions: issueReactions,
        comments: notesPage.comments,
        commentsHasMore: notesPage.hasMore,
        commentsNextCursor: notesPage.nextCursor,
      } satisfies ProviderIssueDetail;
    });

  const listComments: IssueProviderApi["listComments"] = (input) =>
    readIssueNotes({
      cwd: input.cwd,
      host: resolveHost(input.host),
      container: input.container,
      number: input.number,
      viewerLogin: input.account ?? null,
      page: Math.max(1, Number(input.cursor ?? "1") || 1),
      limit: input.limit,
    }).pipe(
      Effect.map(({ comments, hasMore, nextCursor }): IssueCommentsPage => ({
        comments,
        hasMore,
        nextCursor,
      })),
    );

  const listCandidates: IssueProviderApi["listCandidates"] = (input) =>
    Effect.gen(function* () {
      const host = resolveHost(input.host);
      const q = input.query?.trim() ?? "";
      const [labelsPayload, usersPayload] = yield* Effect.all(
        [
          api({
            operation: "listCandidates.labels",
            cwd: input.cwd,
            host,
            path: `projects/${encodeProjectPath(input.container)}/labels?${queryString([
              ["per_page", "100"],
              ...(q ? ([["search", q]] as const) : []),
            ])}`,
          }).pipe(Effect.catch(() => Effect.succeed([]))),
          api({
            operation: "listCandidates.users",
            cwd: input.cwd,
            host,
            path: `projects/${encodeProjectPath(input.container)}/users?${queryString([
              ["per_page", "100"],
              ...(q ? ([["search", q]] as const) : []),
            ])}`,
          }).pipe(Effect.catch(() => Effect.succeed([]))),
        ],
        { concurrency: 2 },
      );

      const labels: IssueLabel[] = [];
      if (Array.isArray(labelsPayload)) {
        for (const item of labelsPayload) {
          const raw = item as { readonly name?: string | null; readonly color?: string | null };
          const name = raw.name?.trim() ?? "";
          if (name.length > 0) {
            labels.push({ name, color: raw.color?.trim().replace(/^#/u, "") || null });
          }
        }
      }
      const assignees: IssueActor[] = [];
      if (Array.isArray(usersPayload)) {
        for (const item of usersPayload) {
          const actor = normalizeActor(item as RawGitLabUser);
          if (actor) assignees.push(actor);
        }
      }
      return { labels, assignees } satisfies IssueCandidates;
    });

  const resolveUserIdsByLogin = (input: {
    readonly cwd: string;
    readonly host: string;
    readonly container: string;
    readonly logins: ReadonlyArray<string>;
  }): Effect.Effect<ReadonlyArray<number>, IssueProviderError> =>
    Effect.gen(function* () {
      const normalizedLogins = [
        ...new Set(input.logins.map((login) => login.trim()).filter((login) => login.length > 0)),
      ];
      if (normalizedLogins.length === 0) return [];

      const idByLogin = new Map<string, number>();
      const recordUsers = (payload: unknown) => {
        if (!Array.isArray(payload)) return;
        for (const item of payload) {
          const user = item as RawGitLabUser;
          if (typeof user.id === "number" && user.username?.trim()) {
            idByLogin.set(user.username.trim().toLowerCase(), user.id);
          }
        }
      };

      const pageOnePayload = yield* api({
        operation: "resolveAssignees",
        cwd: input.cwd,
        host: input.host,
        path: `projects/${encodeProjectPath(input.container)}/users?per_page=100`,
      });
      recordUsers(pageOnePayload);

      // For projects with >100 members, resolve any remaining logins via project search
      // first, then fall back to exact global username lookup (`GET users?username=...`).
      const missingAfterPageOne = normalizedLogins.filter(
        (login) => !idByLogin.has(login.toLowerCase()),
      );
      if (missingAfterPageOne.length > 0) {
        yield* Effect.forEach(
          missingAfterPageOne,
          (login) =>
            Effect.gen(function* () {
              const projectSearch = yield* api({
                operation: "resolveAssignees.search",
                cwd: input.cwd,
                host: input.host,
                path: `projects/${encodeProjectPath(input.container)}/users?${queryString([
                  ["search", login],
                  ["per_page", "20"],
                ])}`,
              }).pipe(Effect.catch(() => Effect.succeed([])));
              recordUsers(projectSearch);
              if (idByLogin.has(login.toLowerCase())) return;

              const exactUser = yield* api({
                operation: "resolveAssignees.username",
                cwd: input.cwd,
                host: input.host,
                path: `users?${queryString([["username", login]])}`,
              }).pipe(Effect.catch(() => Effect.succeed([])));
              recordUsers(exactUser);
            }),
          { concurrency: PROJECT_CONCURRENCY, discard: true },
        );
      }

      const unresolved = normalizedLogins.filter((login) => !idByLogin.has(login.toLowerCase()));
      if (unresolved.length > 0) {
        return yield* new IssueProviderError({
          provider: PROVIDER_KIND,
          operation: "resolveAssignees",
          reason: "not-found",
          detail: `Could not find GitLab user${unresolved.length > 1 ? "s" : ""}: ${unresolved.join(", ")}.`,
        });
      }

      return normalizedLogins
        .map((login) => idByLogin.get(login.toLowerCase()))
        .filter((id): id is number => id !== undefined);
    });

  const createIssue: IssueProviderApi["createIssue"] = (input) =>
    Effect.gen(function* () {
      const host = resolveHost(input.host);
      const assigneeIds =
        input.assignees && input.assignees.length > 0
          ? yield* resolveUserIdsByLogin({
              cwd: input.cwd,
              host,
              container: input.container,
              logins: input.assignees,
            })
          : [];
      const payload = yield* api({
        operation: "createIssue",
        cwd: input.cwd,
        host,
        method: "POST",
        path: `projects/${encodeProjectPath(input.container)}/issues`,
        body: {
          title: input.title,
          ...(input.body !== undefined ? { description: input.body } : {}),
          ...(input.labels && input.labels.length > 0 ? { labels: input.labels.join(",") } : {}),
          ...(assigneeIds.length > 0 ? { assignee_ids: assigneeIds } : {}),
        },
      });
      const created = payload as {
        readonly iid?: number;
        readonly title?: string | null;
        readonly web_url?: string | null;
        readonly state?: string | null;
      } | null;
      if (!created || typeof created.iid !== "number" || !created.web_url?.trim()) {
        return yield* new IssueProviderError({
          provider: PROVIDER_KIND,
          operation: "createIssue",
          reason: "failed",
          detail: "GitLab did not return the created issue number.",
        });
      }
      return {
        provider: PROVIDER_KIND,
        host,
        container: input.container,
        ...(input.account ? { account: input.account } : {}),
        number: created.iid,
        title: created.title?.trim() || input.title,
        url: created.web_url.trim(),
        state: created.state === "closed" ? "closed" : "open",
      } satisfies IssueCreateResult;
    });

  const comment: IssueProviderApi["comment"] = (input) =>
    Effect.gen(function* () {
      const host = resolveHost(input.host);
      const output = yield* gitlab
        .execute({
          cwd: input.cwd,
          args: [
            "api",
            ...hostArgs(host),
            `projects/${encodeProjectPath(input.container)}/issues/${input.number}/notes`,
            "--method",
            "POST",
            "--input",
            "-",
            "--header",
            "Content-Type: application/json",
          ],
          stdin: buildGitLabNoteBodyJson(input.body),
        })
        .pipe(Effect.mapError((error) => toProviderError("comment", error)));
      const parsed = yield* parseJson("comment", output.stdout).pipe(
        Effect.catch(() => Effect.succeed(null)),
      );
      const note = parsed as { readonly id?: number } | null;
      const id = typeof note?.id === "number" ? String(note.id) : null;
      return {
        id,
        url: id ? `https://${host}/${input.container}/-/issues/${input.number}#note_${id}` : null,
      } satisfies IssueCommentResult;
    });

  const updateIssue: IssueProviderApi["updateIssue"] = (input) =>
    Effect.gen(function* () {
      const host = resolveHost(input.host);
      const body: Record<string, unknown> = {};
      if (input.title !== undefined) body.title = input.title;
      if (input.body !== undefined) body.description = input.body;
      if (input.labels !== undefined) body.labels = input.labels.join(",");
      if (input.assignees !== undefined) {
        body.assignee_ids =
          input.assignees.length === 0
            ? [0]
            : yield* resolveUserIdsByLogin({
                cwd: input.cwd,
                host,
                container: input.container,
                logins: input.assignees,
              });
      }
      yield* api({
        operation: "updateIssue",
        cwd: input.cwd,
        host,
        method: "PUT",
        path: `projects/${encodeProjectPath(input.container)}/issues/${input.number}`,
        body,
      });
    });

  const updateComment: IssueProviderApi["updateComment"] = (input) =>
    api({
      operation: "updateComment",
      cwd: input.cwd,
      host: resolveHost(input.host),
      method: "PUT",
      path: `projects/${encodeProjectPath(input.container)}/issues/${input.number}/notes/${encodeURIComponent(input.commentId)}`,
      body: { body: input.body },
    }).pipe(Effect.asVoid);

  const setState: IssueProviderApi["setState"] = (input) =>
    api({
      operation: "setState",
      cwd: input.cwd,
      host: resolveHost(input.host),
      method: "PUT",
      path: `projects/${encodeProjectPath(input.container)}/issues/${input.number}`,
      body: { state_event: input.state === "closed" ? "close" : "reopen" },
    }).pipe(
      Effect.as({
        state: input.state,
        stateReason: null,
      } satisfies IssueSetStateResult),
    );

  const setReaction: IssueProviderApi["setReaction"] = (input) =>
    Effect.gen(function* () {
      const host = resolveHost(input.host);
      const awardName = gitLabAwardName(input.content);
      const base = input.subjectId
        ? `projects/${encodeProjectPath(input.container)}/issues/${input.number}/notes/${encodeURIComponent(input.subjectId)}/award_emoji`
        : `projects/${encodeProjectPath(input.container)}/issues/${input.number}/award_emoji`;

      if (input.reacted) {
        yield* api({
          operation: "setReaction.add",
          cwd: input.cwd,
          host,
          method: "POST",
          path: base,
          body: { name: awardName },
        });
        return;
      }

      const listOutput = yield* gitlab
        .execute({
          cwd: input.cwd,
          args: ["api", ...hostArgs(host), `${base}?per_page=100`],
        })
        .pipe(Effect.mapError((error) => toProviderError("setReaction.list", error)));
      const viewerLogin = input.account ?? "";
      const decoded = decodeGitLabOwnAwardIdJson(listOutput.stdout, {
        content: input.content,
        viewer: viewerLogin,
      });
      if (Result.isSuccess(decoded) && decoded.success !== null) {
        yield* api({
          operation: "setReaction.remove",
          cwd: input.cwd,
          host,
          method: "DELETE",
          path: `${base}/${decoded.success}`,
        });
      }
    });

  return {
    kind: PROVIDER_KIND,
    capabilities: GITLAB_ISSUE_CAPABILITIES,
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
