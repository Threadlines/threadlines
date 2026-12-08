import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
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
  IssueSetStateResult,
  IssueSort,
} from "@threadlines/contracts";
import { decodeJsonResult } from "@threadlines/shared/schemaJson";

import { adfToMarkdown, markdownToAdf } from "./jiraAdf.ts";
import { JiraApi, type JiraApiError, normalizeJiraCloudSite } from "./JiraApi.ts";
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

const PROVIDER_KIND = "jira" as const;
const MAX_PROJECTS_PAGES = 4;
const PROJECTS_PAGE_SIZE = 50;
const MAX_JQL_PROJECTS = 100;
const JIRA_KEY_PATTERN = /^([A-Z][A-Z0-9_]*)-(\d+)$/u;
const CONTROL_CHAR_PATTERN = /[\r\n\0]/gu;

export const JIRA_ISSUE_CAPABILITIES: IssueCapabilities = {
  comment: true,
  editIssue: true,
  editComment: true,
  closeReopen: true,
  closeReasons: false,
  reactions: false,
  labels: true,
  assignees: true,
  create: true,
  listLabelCandidates: true,
  listAssigneeCandidates: true,
};

const decodeUnknownJson = decodeJsonResult(Schema.Unknown);

function toProviderError(operation: string, error: JiraApiError): IssueProviderError {
  return new IssueProviderError({
    provider: PROVIDER_KIND,
    operation,
    reason: error.reason ?? "failed",
    detail: error.detail,
  });
}

function parseJson(operation: string, raw: string): Effect.Effect<unknown, IssueProviderError> {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return Effect.succeed(null);
  const decoded = decodeUnknownJson(trimmed);
  if (!Result.isSuccess(decoded)) {
    return Effect.fail(
      new IssueProviderError({
        provider: PROVIDER_KIND,
        operation,
        reason: "failed",
        detail: "Jira returned invalid JSON.",
      }),
    );
  }
  return Effect.succeed(decoded.success);
}

export function parseJiraIssueKey(
  raw: string | null | undefined,
): { readonly container: string; readonly number: number; readonly key: string } | null {
  const trimmed = raw?.trim().toUpperCase() ?? "";
  const match = JIRA_KEY_PATTERN.exec(trimmed);
  if (!match) return null;
  const container = match[1]!;
  const number = Number(match[2]!);
  if (!Number.isSafeInteger(number) || number <= 0) return null;
  return { container, number, key: `${container}-${number}` };
}

function formatJiraIssueKey(container: string, number: number): string {
  return `${container.trim().toUpperCase()}-${number}`;
}

export function escapeJqlString(value: string): string {
  return value.replace(CONTROL_CHAR_PATTERN, " ").replace(/\\/gu, "\\\\").replace(/"/gu, '\\"');
}

function jqlOrderClause(sort: IssueSort): string {
  switch (sort) {
    case "created":
      return "ORDER BY created DESC";
    case "oldest":
      return "ORDER BY created ASC";
    case "updated":
    default:
      return "ORDER BY updated DESC";
  }
}

export function buildJiraSearchJql(input: ProviderIssueListInput): string {
  const clauses: string[] = [];

  clauses.push(input.state === "closed" ? "statusCategory = Done" : "statusCategory != Done");

  if (input.scope === "authored") {
    clauses.push("reporter = currentUser()");
  } else if (input.scope === "assigned") {
    clauses.push("assignee = currentUser()");
  }

  const projectKeys = (input.maintainedContainers ?? [])
    .map((container) => container.container.trim().toUpperCase())
    .filter((key) => key.length > 0);

  if (input.container?.trim()) {
    clauses.push(`project = "${escapeJqlString(input.container.trim().toUpperCase())}"`);
  } else if (input.scope === "maintained") {
    if (projectKeys.length > 0 && projectKeys.length <= MAX_JQL_PROJECTS) {
      clauses.push(
        `project in (${projectKeys.map((key) => `"${escapeJqlString(key)}"`).join(", ")})`,
      );
    } else {
      // Jira /rest/api/3/search/jql rejects unbounded JQL; bind by a wide 10-year window.
      clauses.push('updated >= "-3650d"');
    }
  }

  const query = input.query?.trim() ?? "";
  if (query.length > 0) {
    const parsedKey = parseJiraIssueKey(query);
    if (parsedKey) {
      clauses.push(`(key = "${parsedKey.key}" OR text ~ "${escapeJqlString(query)}")`);
    } else {
      clauses.push(`text ~ "${escapeJqlString(query)}"`);
    }
  }

  for (const label of input.labels ?? []) {
    const trimmed = label.trim();
    if (trimmed.length > 0) {
      clauses.push(`labels = "${escapeJqlString(trimmed)}"`);
    }
  }

  const assignee = input.assignee?.trim() ?? "";
  if (assignee.length > 0) {
    const lower = assignee.toLowerCase();
    if (lower === "none" || lower === "unassigned") {
      clauses.push("assignee is EMPTY");
    } else {
      clauses.push(`assignee = "${escapeJqlString(assignee)}"`);
    }
  }

  const author = input.author?.trim() ?? "";
  if (author.length > 0) {
    clauses.push(`reporter = "${escapeJqlString(author)}"`);
  }

  return `${clauses.join(" AND ")} ${jqlOrderClause(input.sort)}`;
}

interface RawJiraUser {
  readonly accountId?: string | null;
  readonly displayName?: string | null;
  readonly accountType?: string | null;
  readonly avatarUrls?: Readonly<Record<string, string>> | null;
}

interface RawJiraIssue {
  readonly key?: string | null;
  readonly fields?: {
    readonly summary?: string | null;
    readonly description?: unknown;
    readonly created?: string | null;
    readonly updated?: string | null;
    readonly resolutiondate?: string | null;
    readonly labels?: ReadonlyArray<string> | null;
    readonly reporter?: RawJiraUser | null;
    readonly assignee?: RawJiraUser | null;
    readonly status?: {
      readonly name?: string | null;
      readonly statusCategory?: { readonly key?: string | null } | null;
    } | null;
    readonly issuetype?: { readonly name?: string | null } | null;
    readonly comment?: { readonly total?: number | null } | null;
  } | null;
}

interface RawJiraComment {
  readonly id?: string | null;
  readonly author?: RawJiraUser | null;
  readonly body?: unknown;
  readonly created?: string | null;
  readonly updated?: string | null;
}

function normalizeJiraActor(raw: RawJiraUser | null | undefined): IssueActor | null {
  const accountId = raw?.accountId?.trim() ?? "";
  const displayName = raw?.displayName?.trim() || accountId;
  if (displayName.length === 0) return null;
  const avatarUrl =
    raw?.avatarUrls?.["48x48"] ?? raw?.avatarUrls?.["32x32"] ?? raw?.avatarUrls?.["24x24"] ?? null;
  return {
    login: displayName,
    ...(accountId ? { id: accountId } : {}),
    isBot: raw?.accountType?.toLowerCase() === "app",
    avatarUrl: avatarUrl?.trim() || null,
  };
}

function normalizeIsoTimestamp(raw: string | null | undefined): string {
  const trimmed = raw?.trim() ?? "";
  if (trimmed.length === 0) return new Date(0).toISOString();
  const ms = Date.parse(trimmed);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : new Date(0).toISOString();
}

function normalizeJiraIssue(input: {
  readonly raw: RawJiraIssue;
  readonly host: string;
  readonly account?: string;
  readonly viewerAccountId: string | null;
}): ProviderIssueItem | null {
  const parsedKey = parseJiraIssueKey(input.raw.key);
  const fields = input.raw.fields;
  const summary = fields?.summary?.trim() ?? "";
  if (!parsedKey || summary.length === 0) return null;

  const author = normalizeJiraActor(fields?.reporter);
  const assignee = normalizeJiraActor(fields?.assignee);
  const assignees = assignee ? [assignee] : [];
  const statusCategoryKey = fields?.status?.statusCategory?.key?.trim().toLowerCase() ?? "";
  const isClosed = statusCategoryKey === "done";
  const hostState = fields?.status?.name?.trim() || undefined;
  const workItemType = fields?.issuetype?.name?.trim() || undefined;
  const labels: IssueLabel[] = (fields?.labels ?? [])
    .map((label) => label.trim())
    .filter((label) => label.length > 0)
    .map((name) => ({ name, color: null }));

  const viewerId = input.viewerAccountId?.trim() ?? "";
  const viewerIsAuthor = viewerId.length > 0 && author?.id === viewerId;
  const viewerIsAssigned =
    viewerId.length > 0 && assignees.some((person) => person.id === viewerId);

  return {
    provider: PROVIDER_KIND,
    host: input.host,
    container: parsedKey.container,
    ...(input.account ? { account: input.account } : {}),
    number: parsedKey.number,
    displayKey: parsedKey.key,
    title: summary,
    url: `https://${input.host}/browse/${parsedKey.key}`,
    state: isClosed ? "closed" : "open",
    stateReason: null,
    ...(hostState ? { hostState } : {}),
    ...(workItemType ? { workItemType } : {}),
    author,
    assignees,
    labels,
    commentCount: Math.max(0, fields?.comment?.total ?? 0),
    createdAt: normalizeIsoTimestamp(fields?.created),
    updatedAt: normalizeIsoTimestamp(fields?.updated ?? fields?.created),
    closedAt:
      isClosed && fields?.resolutiondate ? normalizeIsoTimestamp(fields.resolutiondate) : null,
    viewerIsAuthor,
    viewerIsAssigned,
    viewerWriteAccess: "allowed",
    repositories: [],
  };
}

function normalizeJiraComment(input: {
  readonly raw: RawJiraComment;
  readonly host: string;
  readonly issueKey: string;
  readonly viewerAccountId: string | null;
}): IssueComment | null {
  const id = input.raw.id?.trim() ?? "";
  if (id.length === 0) return null;
  const author = normalizeJiraActor(input.raw.author);
  const converted = adfToMarkdown(input.raw.body);
  const viewerId = input.viewerAccountId?.trim() ?? "";
  return {
    id,
    author,
    body: converted.markdown,
    bodyFormat: "markdown",
    bodyEditable: !converted.hasUnsupportedNodes,
    createdAt: normalizeIsoTimestamp(input.raw.created),
    ...(input.raw.updated ? { updatedAt: normalizeIsoTimestamp(input.raw.updated) } : {}),
    url: `https://${input.host}/browse/${input.issueKey}?focusedCommentId=${encodeURIComponent(id)}`,
    reactions: [],
    viewerIsAuthor: viewerId.length > 0 && author?.id === viewerId,
  };
}

const RICH_ADF_EDIT_ERROR =
  "This Jira body contains attachments or rich formatting blocks that cannot be edited as Markdown without losing them. Edit it in Jira instead.";

export const make = Effect.fn("makeJiraIssueProvider")(function* () {
  const jiraApiOption = yield* Effect.serviceOption(JiraApi);
  const viewerAccountIdByHost = new Map<string, string>();

  const requireApi = (operation: string) =>
    Option.isSome(jiraApiOption)
      ? Effect.succeed(jiraApiOption.value)
      : Effect.fail(
          new IssueProviderError({
            provider: PROVIDER_KIND,
            operation,
            reason: "unsupported",
            detail: "Jira Cloud API service is not configured on this server.",
          }),
        );

  const apiJson = (input: {
    readonly operation: string;
    readonly host: string;
    readonly method: "GET" | "POST" | "PUT" | "DELETE";
    readonly path: string;
    readonly body?: unknown;
  }) =>
    Effect.gen(function* () {
      const api = yield* requireApi(input.operation);
      const response = yield* api
        .request({
          operation: input.operation,
          host: input.host,
          method: input.method,
          path: input.path,
          ...(input.body !== undefined ? { body: input.body } : {}),
        })
        .pipe(Effect.mapError((error) => toProviderError(input.operation, error)));
      return yield* parseJson(input.operation, response.body);
    });

  const ensureViewerAccountId = (host: string): Effect.Effect<string | null> =>
    Effect.gen(function* () {
      const normalized = normalizeJiraCloudSite(host);
      if (!normalized) return null;
      const cached = viewerAccountIdByHost.get(normalized);
      if (cached) return cached;
      if (Option.isNone(jiraApiOption)) return null;
      const profile = yield* jiraApiOption.value
        .probeSite(normalized)
        .pipe(Effect.catch(() => Effect.succeed(null)));
      if (profile) {
        viewerAccountIdByHost.set(normalized, profile.accountId);
        return profile.accountId;
      }
      return null;
    });

  const discoverAccounts: IssueProviderApi["discoverAccounts"] = () =>
    Effect.gen(function* () {
      if (Option.isNone(jiraApiOption)) return [];
      const api = jiraApiOption.value;
      const sites = yield* api.listConfiguredSites;
      if (sites.length === 0) return [];

      return yield* Effect.forEach(
        sites,
        (site) =>
          api.probeSite(site.host).pipe(
            Effect.map((profile): DiscoveredIssueAccount => {
              viewerAccountIdByHost.set(site.host, profile.accountId);
              return {
                provider: PROVIDER_KIND,
                host: site.host,
                account: profile.displayName,
                status: "ready",
                detail: null,
              };
            }),
            Effect.catch((error): Effect.Effect<DiscoveredIssueAccount> =>
              Effect.succeed({
                provider: PROVIDER_KIND,
                host: site.host,
                account: null,
                status: error.reason === "unauthenticated" ? "unauthenticated" : "failed",
                detail: error.detail,
              }),
            ),
          ),
        { concurrency: 3 },
      );
    });

  const discoverMaintainedContainers: IssueProviderApi["discoverMaintainedContainers"] = (input) =>
    Effect.gen(function* () {
      const host = normalizeJiraCloudSite(input.host);
      if (!host) return [];
      const containers: DiscoveredIssueContainer[] = [];
      for (let page = 0; page < MAX_PROJECTS_PAGES; page += 1) {
        const startAt = page * PROJECTS_PAGE_SIZE;
        const payload = yield* apiJson({
          operation: "discoverMaintainedContainers",
          host,
          method: "GET",
          path: `/rest/api/3/project/search?maxResults=${PROJECTS_PAGE_SIZE}&startAt=${startAt}`,
        });
        const data = payload as {
          readonly values?: ReadonlyArray<{
            readonly key?: string | null;
            readonly name?: string | null;
          }>;
          readonly isLast?: boolean;
        } | null;
        const values = Array.isArray(data?.values) ? data.values : [];
        for (const project of values) {
          const key = project.key?.trim().toUpperCase() ?? "";
          if (!key) continue;
          const name = project.name?.trim() || key;
          containers.push({
            provider: PROVIDER_KIND,
            host,
            container: key,
            ...(input.account ? { account: input.account } : {}),
            label: name === key ? key : `${key} · ${name}`,
            openIssueCount: null,
            viewerWriteAccess: "allowed",
            repositories: [],
          });
        }
        if (data?.isLast !== false || values.length < PROJECTS_PAGE_SIZE) {
          break;
        }
      }
      return containers;
    });

  const listIssues: IssueProviderApi["listIssues"] = (input) =>
    Effect.gen(function* () {
      const host = normalizeJiraCloudSite(input.host);
      if (!host) {
        return yield* new IssueProviderError({
          provider: PROVIDER_KIND,
          operation: "listIssues",
          reason: "unauthenticated",
          detail: "Invalid Jira Cloud host.",
        });
      }
      const viewerAccountId = yield* ensureViewerAccountId(host);
      const jql = buildJiraSearchJql(input);
      const payload = yield* apiJson({
        operation: "listIssues",
        host,
        method: "POST",
        path: "/rest/api/3/search/jql",
        body: {
          jql,
          maxResults: Math.min(Math.max(1, input.limit), 100),
          fields: [
            "summary",
            "status",
            "issuetype",
            "reporter",
            "assignee",
            "labels",
            "created",
            "updated",
            "resolutiondate",
            "comment",
          ],
          ...(input.cursor ? { nextPageToken: input.cursor } : {}),
        },
      });
      const data = payload as {
        readonly issues?: ReadonlyArray<RawJiraIssue>;
        readonly nextPageToken?: string | null;
        readonly isLast?: boolean;
      } | null;
      const issues = Array.isArray(data?.issues) ? data.issues : [];
      const items = issues
        .map((raw) =>
          normalizeJiraIssue({
            raw,
            host,
            ...(input.account ? { account: input.account } : {}),
            viewerAccountId,
          }),
        )
        .filter((item): item is ProviderIssueItem => item !== null);
      const nextCursor =
        data?.isLast === false && data.nextPageToken?.trim() ? data.nextPageToken.trim() : null;
      return {
        items,
        nextCursor,
      } satisfies ProviderIssuePage;
    });

  const readIssueCommentsPage = (input: {
    readonly host: string;
    readonly issueKey: string;
    readonly startAt: number;
    readonly limit: number;
    readonly viewerAccountId: string | null;
  }): Effect.Effect<IssueCommentsPage, IssueProviderError> =>
    Effect.gen(function* () {
      const maxResults = Math.min(Math.max(1, input.limit), 100);
      const payload = yield* apiJson({
        operation: "listComments",
        host: input.host,
        method: "GET",
        path: `/rest/api/3/issue/${encodeURIComponent(input.issueKey)}/comment?startAt=${input.startAt}&maxResults=${maxResults}&orderBy=created`,
      });
      const data = payload as {
        readonly comments?: ReadonlyArray<RawJiraComment>;
        readonly startAt?: number;
        readonly maxResults?: number;
        readonly total?: number;
      } | null;
      const rawComments = Array.isArray(data?.comments) ? data.comments : [];
      const comments = rawComments
        .map((raw) =>
          normalizeJiraComment({
            raw,
            host: input.host,
            issueKey: input.issueKey,
            viewerAccountId: input.viewerAccountId,
          }),
        )
        .filter((comment): comment is IssueComment => comment !== null);
      const nextStartAt = (data?.startAt ?? input.startAt) + rawComments.length;
      const total = data?.total ?? nextStartAt;
      const hasMore = rawComments.length > 0 && nextStartAt < total;
      return {
        comments,
        hasMore,
        nextCursor: hasMore ? String(nextStartAt) : null,
      } satisfies IssueCommentsPage;
    });

  const getIssue: IssueProviderApi["getIssue"] = (input) =>
    Effect.gen(function* () {
      const host = normalizeJiraCloudSite(input.host);
      if (!host) {
        return yield* new IssueProviderError({
          provider: PROVIDER_KIND,
          operation: "getIssue",
          reason: "unauthenticated",
          detail: "Invalid Jira Cloud host.",
        });
      }
      const issueKey = formatJiraIssueKey(input.container, input.number);
      const viewerAccountId = yield* ensureViewerAccountId(host);

      const [issuePayload, commentsPage, permissionsPayload] = yield* Effect.all(
        [
          apiJson({
            operation: "getIssue",
            host,
            method: "GET",
            path: `/rest/api/3/issue/${encodeURIComponent(issueKey)}?fields=summary,description,status,issuetype,reporter,assignee,labels,created,updated,resolutiondate,comment`,
          }),
          readIssueCommentsPage({
            host,
            issueKey,
            startAt: 0,
            limit: 50,
            viewerAccountId,
          }).pipe(
            Effect.catch(() =>
              Effect.succeed<IssueCommentsPage>({
                comments: [],
                hasMore: false,
                nextCursor: null,
              }),
            ),
          ),
          apiJson({
            operation: "getIssue.permissions",
            host,
            method: "GET",
            path: `/rest/api/3/mypermissions?issueKey=${encodeURIComponent(issueKey)}&permissions=EDIT_ISSUES,ADD_COMMENTS,ASSIGN_ISSUES,TRANSITION_ISSUES`,
          }).pipe(Effect.catch(() => Effect.succeed(null))),
        ],
        { concurrency: 3 },
      );

      const rawIssue = issuePayload as RawJiraIssue | null;
      if (!rawIssue || typeof rawIssue !== "object") {
        return yield* new IssueProviderError({
          provider: PROVIDER_KIND,
          operation: "getIssue",
          reason: "not-found",
          detail: `Jira issue ${issueKey} was not found.`,
        });
      }

      const baseItem = normalizeJiraIssue({
        raw: rawIssue,
        host,
        ...(input.account ? { account: input.account } : {}),
        viewerAccountId,
      });
      if (!baseItem) {
        return yield* new IssueProviderError({
          provider: PROVIDER_KIND,
          operation: "getIssue",
          reason: "failed",
          detail: `Jira returned an incomplete payload for ${issueKey}.`,
        });
      }

      const perms = (
        permissionsPayload as {
          readonly permissions?: Readonly<Record<string, { readonly havePermission?: boolean }>>;
        } | null
      )?.permissions;
      const canEdit = perms?.["EDIT_ISSUES"]?.havePermission ?? true;
      const canComment = perms?.["ADD_COMMENTS"]?.havePermission ?? true;
      const canTransition = perms?.["TRANSITION_ISSUES"]?.havePermission ?? canEdit;
      const canAssign = perms?.["ASSIGN_ISSUES"]?.havePermission ?? canEdit;

      const convertedDescription = adfToMarkdown(rawIssue.fields?.description);

      return {
        ...baseItem,
        viewerWriteAccess: canEdit ? "allowed" : "denied",
        body: convertedDescription.markdown,
        bodyFormat: "markdown",
        bodyEditable: !convertedDescription.hasUnsupportedNodes,
        canWrite: canEdit || canAssign,
        canManage: canEdit || canTransition,
        canComment,
        linkedPullRequests: [],
        reactions: [],
        comments: commentsPage.comments,
        commentsHasMore: commentsPage.hasMore,
        commentsNextCursor: commentsPage.nextCursor,
      } satisfies ProviderIssueDetail;
    });

  const listComments: IssueProviderApi["listComments"] = (input) =>
    Effect.gen(function* () {
      const host = normalizeJiraCloudSite(input.host);
      if (!host) {
        return yield* new IssueProviderError({
          provider: PROVIDER_KIND,
          operation: "listComments",
          reason: "unauthenticated",
          detail: "Invalid Jira Cloud host.",
        });
      }
      const viewerAccountId = yield* ensureViewerAccountId(host);
      const startAt = Math.max(0, Number(input.cursor ?? "0") || 0);
      return yield* readIssueCommentsPage({
        host,
        issueKey: formatJiraIssueKey(input.container, input.number),
        startAt,
        limit: input.limit,
        viewerAccountId,
      });
    });

  const listProjectIssueTypes = (
    host: string,
    projectKey: string,
  ): Effect.Effect<ReadonlyArray<string>> =>
    apiJson({
      operation: "listIssueTypes",
      host,
      method: "GET",
      path: `/rest/api/3/issue/createmeta/${encodeURIComponent(projectKey.trim().toUpperCase())}/issuetypes?maxResults=50`,
    }).pipe(
      Effect.map((payload) => {
        const data = payload as {
          readonly issueTypes?: ReadonlyArray<{
            readonly name?: string | null;
            readonly subtask?: boolean;
          }>;
          readonly values?: ReadonlyArray<{
            readonly name?: string | null;
            readonly subtask?: boolean;
          }>;
        } | null;
        const rows = data?.issueTypes ?? data?.values ?? [];
        return rows
          .filter(
            (item) =>
              item.subtask !== true && typeof item.name === "string" && item.name.trim().length > 0,
          )
          .map((item) => item.name!.trim());
      }),
      Effect.catch(() => Effect.succeed<ReadonlyArray<string>>([])),
    );

  const listCandidates: IssueProviderApi["listCandidates"] = (input) =>
    Effect.gen(function* () {
      const host = normalizeJiraCloudSite(input.host);
      if (!host) return { labels: [], assignees: [] };
      const projectKey = input.container.trim().toUpperCase();
      const q = input.query?.trim() ?? "";

      const [labelsPayload, usersPayload, workItemTypes] = yield* Effect.all(
        [
          apiJson({
            operation: "listCandidates.labels",
            host,
            method: "GET",
            path: "/rest/api/3/label?maxResults=100",
          }).pipe(Effect.catch(() => Effect.succeed(null))),
          apiJson({
            operation: "listCandidates.assignees",
            host,
            method: "GET",
            path: `/rest/api/3/user/assignable/search?project=${encodeURIComponent(projectKey)}&query=${encodeURIComponent(q)}&maxResults=50`,
          }).pipe(Effect.catch(() => Effect.succeed([]))),
          listProjectIssueTypes(host, projectKey),
        ],
        { concurrency: 3 },
      );

      const rawLabels = Array.isArray(
        (labelsPayload as { readonly values?: unknown } | null)?.values,
      )
        ? (labelsPayload as { readonly values: ReadonlyArray<unknown> }).values
        : [];
      const needle = q.toLowerCase();
      const labels: IssueLabel[] = rawLabels
        .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
        .map((item) => item.trim())
        .filter((name) => needle.length === 0 || name.toLowerCase().includes(needle))
        .map((name) => ({ name, color: null }));

      const assignees: IssueActor[] = [];
      if (Array.isArray(usersPayload)) {
        for (const item of usersPayload) {
          const actor = normalizeJiraActor(item as RawJiraUser);
          if (actor) assignees.push(actor);
        }
      }

      return {
        labels,
        assignees,
        ...(workItemTypes.length > 0 ? { workItemTypes } : {}),
      } satisfies IssueCandidates;
    });

  const resolveAssigneeAccountId = (input: {
    readonly host: string;
    readonly container: string;
    readonly rawAssignee: string;
  }): Effect.Effect<string, IssueProviderError> =>
    Effect.gen(function* () {
      const candidate = input.rawAssignee.trim();
      const projectKey = input.container.trim().toUpperCase();

      // First check assignable project users by query (handles display names, emails, and accountIds).
      const searchPayload = yield* apiJson({
        operation: "resolveAssignee",
        host: input.host,
        method: "GET",
        path: `/rest/api/3/user/assignable/search?project=${encodeURIComponent(projectKey)}&query=${encodeURIComponent(candidate)}&maxResults=20`,
      }).pipe(Effect.catch(() => Effect.succeed([])));

      if (Array.isArray(searchPayload)) {
        const users = searchPayload as ReadonlyArray<RawJiraUser>;
        const byAccountId = users.find((u) => u.accountId?.trim() === candidate);
        if (byAccountId?.accountId) return byAccountId.accountId.trim();
        const byDisplayName = users.find(
          (u) => u.displayName?.trim().toLowerCase() === candidate.toLowerCase(),
        );
        if (byDisplayName?.accountId) return byDisplayName.accountId.trim();
        if (users.length === 1 && users[0]?.accountId) return users[0].accountId.trim();
      }

      // If caller passed a direct Jira accountId (e.g. from the candidate picker), verify it directly.
      if (!/\s/u.test(candidate)) {
        const userPayload = yield* apiJson({
          operation: "resolveAssignee.byId",
          host: input.host,
          method: "GET",
          path: `/rest/api/3/user?accountId=${encodeURIComponent(candidate)}`,
        }).pipe(Effect.catch(() => Effect.succeed(null)));
        const user = userPayload as RawJiraUser | null;
        if (user?.accountId?.trim()) return user.accountId.trim();
      }

      return yield* new IssueProviderError({
        provider: PROVIDER_KIND,
        operation: "resolveAssignee",
        reason: "not-found",
        detail: `Could not find an assignable Jira user matching "${candidate}" in project ${projectKey}.`,
      });
    });

  const createIssue: IssueProviderApi["createIssue"] = (input) =>
    Effect.gen(function* () {
      const host = normalizeJiraCloudSite(input.host);
      if (!host) {
        return yield* new IssueProviderError({
          provider: PROVIDER_KIND,
          operation: "createIssue",
          reason: "unauthenticated",
          detail: "Invalid Jira Cloud host.",
        });
      }
      const projectKey = input.container.trim().toUpperCase();
      let issueTypeName = input.workItemType?.trim() ?? "";
      if (!issueTypeName) {
        const available = yield* listProjectIssueTypes(host, projectKey);
        issueTypeName =
          available.find((name) => name.toLowerCase() === "task") ??
          available.find((name) => name.toLowerCase() === "issue") ??
          available[0] ??
          "Task";
      }

      const fields: Record<string, unknown> = {
        project: { key: projectKey },
        summary: input.title,
        issuetype: { name: issueTypeName },
      };
      if (input.body !== undefined && input.body.trim().length > 0) {
        fields["description"] = markdownToAdf(input.body);
      }
      if (input.labels && input.labels.length > 0) {
        fields["labels"] = [...input.labels];
      }
      if (input.assignees && input.assignees.length > 0) {
        const accountId = yield* resolveAssigneeAccountId({
          host,
          container: projectKey,
          rawAssignee: input.assignees[0]!,
        });
        fields["assignee"] = { accountId };
      }

      const payload = yield* apiJson({
        operation: "createIssue",
        host,
        method: "POST",
        path: "/rest/api/3/issue",
        body: { fields },
      });
      const created = payload as { readonly key?: string | null } | null;
      const parsed = parseJiraIssueKey(created?.key);
      if (!parsed) {
        return yield* new IssueProviderError({
          provider: PROVIDER_KIND,
          operation: "createIssue",
          reason: "failed",
          detail: "Jira did not return the created issue key.",
        });
      }

      return {
        provider: PROVIDER_KIND,
        host,
        container: parsed.container,
        ...(input.account ? { account: input.account } : {}),
        number: parsed.number,
        displayKey: parsed.key,
        title: input.title,
        url: `https://${host}/browse/${parsed.key}`,
        state: "open",
      } satisfies IssueCreateResult;
    });

  const comment: IssueProviderApi["comment"] = (input) =>
    Effect.gen(function* () {
      const host = normalizeJiraCloudSite(input.host);
      if (!host) {
        return yield* new IssueProviderError({
          provider: PROVIDER_KIND,
          operation: "comment",
          reason: "unauthenticated",
          detail: "Invalid Jira Cloud host.",
        });
      }
      const issueKey = formatJiraIssueKey(input.container, input.number);
      const payload = yield* apiJson({
        operation: "comment",
        host,
        method: "POST",
        path: `/rest/api/3/issue/${encodeURIComponent(issueKey)}/comment`,
        body: { body: markdownToAdf(input.body) },
      });
      const created = payload as { readonly id?: string | null } | null;
      const id = created?.id?.trim() || null;
      return {
        id,
        url: id
          ? `https://${host}/browse/${issueKey}?focusedCommentId=${encodeURIComponent(id)}`
          : `https://${host}/browse/${issueKey}`,
      } satisfies IssueCommentResult;
    });

  const updateIssue: IssueProviderApi["updateIssue"] = (input) =>
    Effect.gen(function* () {
      const host = normalizeJiraCloudSite(input.host);
      if (!host) {
        return yield* new IssueProviderError({
          provider: PROVIDER_KIND,
          operation: "updateIssue",
          reason: "unauthenticated",
          detail: "Invalid Jira Cloud host.",
        });
      }
      const issueKey = formatJiraIssueKey(input.container, input.number);

      // Server-side guard: verify the live Jira description does not contain attachments
      // or unsupported ADF blocks before allowing a Markdown overwrite.
      if (input.body !== undefined) {
        const live = yield* apiJson({
          operation: "updateIssue.preflight",
          host,
          method: "GET",
          path: `/rest/api/3/issue/${encodeURIComponent(issueKey)}?fields=description`,
        });
        const liveDescription = (live as RawJiraIssue | null)?.fields?.description;
        if (adfToMarkdown(liveDescription).hasUnsupportedNodes) {
          return yield* new IssueProviderError({
            provider: PROVIDER_KIND,
            operation: "updateIssue",
            reason: "unsupported",
            detail: RICH_ADF_EDIT_ERROR,
          });
        }
      }

      const fields: Record<string, unknown> = {};
      if (input.title !== undefined) fields["summary"] = input.title;
      if (input.body !== undefined) fields["description"] = markdownToAdf(input.body);
      if (input.labels !== undefined) fields["labels"] = [...input.labels];
      if (input.assignees !== undefined) {
        if (input.assignees.length === 0) {
          fields["assignee"] = null;
        } else {
          const accountId = yield* resolveAssigneeAccountId({
            host,
            container: input.container,
            rawAssignee: input.assignees[0]!,
          });
          fields["assignee"] = { accountId };
        }
      }

      yield* apiJson({
        operation: "updateIssue",
        host,
        method: "PUT",
        path: `/rest/api/3/issue/${encodeURIComponent(issueKey)}`,
        body: { fields },
      });
    });

  const updateComment: IssueProviderApi["updateComment"] = (input) =>
    Effect.gen(function* () {
      const host = normalizeJiraCloudSite(input.host);
      if (!host) {
        return yield* new IssueProviderError({
          provider: PROVIDER_KIND,
          operation: "updateComment",
          reason: "unauthenticated",
          detail: "Invalid Jira Cloud host.",
        });
      }
      const issueKey = formatJiraIssueKey(input.container, input.number);
      const commentPath = `/rest/api/3/issue/${encodeURIComponent(issueKey)}/comment/${encodeURIComponent(input.commentId)}`;

      // Server-side guard: verify the live Jira comment has no unsupported ADF blocks/attachments.
      const live = yield* apiJson({
        operation: "updateComment.preflight",
        host,
        method: "GET",
        path: commentPath,
      });
      const liveBody = (live as RawJiraComment | null)?.body;
      if (adfToMarkdown(liveBody).hasUnsupportedNodes) {
        return yield* new IssueProviderError({
          provider: PROVIDER_KIND,
          operation: "updateComment",
          reason: "unsupported",
          detail: RICH_ADF_EDIT_ERROR,
        });
      }

      yield* apiJson({
        operation: "updateComment",
        host,
        method: "PUT",
        path: commentPath,
        body: { body: markdownToAdf(input.body) },
      });
    });

  const setState: IssueProviderApi["setState"] = (input) =>
    Effect.gen(function* () {
      const host = normalizeJiraCloudSite(input.host);
      if (!host) {
        return yield* new IssueProviderError({
          provider: PROVIDER_KIND,
          operation: "setState",
          reason: "unauthenticated",
          detail: "Invalid Jira Cloud host.",
        });
      }
      const issueKey = formatJiraIssueKey(input.container, input.number);
      const transitionsPath = `/rest/api/3/issue/${encodeURIComponent(issueKey)}/transitions`;
      const payload = yield* apiJson({
        operation: "setState.transitions",
        host,
        method: "GET",
        path: transitionsPath,
      });
      const transitions =
        (
          payload as {
            readonly transitions?: ReadonlyArray<{
              readonly id?: string | null;
              readonly name?: string | null;
              readonly to?: {
                readonly name?: string | null;
                readonly statusCategory?: { readonly key?: string | null } | null;
              } | null;
            }>;
          } | null
        )?.transitions ?? [];

      const chosen =
        input.state === "closed"
          ? transitions.find(
              (t) => t.id && t.to?.statusCategory?.key?.trim().toLowerCase() === "done",
            )
          : (transitions.find(
              (t) => t.id && t.to?.statusCategory?.key?.trim().toLowerCase() === "indeterminate",
            ) ??
            transitions.find(
              (t) => t.id && t.to?.statusCategory?.key?.trim().toLowerCase() === "new",
            ) ??
            transitions.find(
              (t) => t.id && t.to?.statusCategory?.key?.trim().toLowerCase() !== "done",
            ));

      if (!chosen?.id) {
        return yield* new IssueProviderError({
          provider: PROVIDER_KIND,
          operation: "setState",
          reason: "failed",
          detail: `No Jira workflow transition is available to ${input.state === "closed" ? "close" : "reopen"} ${issueKey}.`,
        });
      }

      yield* apiJson({
        operation: "setState",
        host,
        method: "POST",
        path: transitionsPath,
        body: { transition: { id: chosen.id } },
      });

      const hostState = chosen.to?.name?.trim() || undefined;
      return {
        state: input.state,
        stateReason: null,
        ...(hostState ? { hostState } : {}),
      } satisfies IssueSetStateResult;
    });

  const setReaction: IssueProviderApi["setReaction"] = () =>
    Effect.fail(
      new IssueProviderError({
        provider: PROVIDER_KIND,
        operation: "setReaction",
        reason: "unsupported",
        detail: "Jira Cloud does not support emoji reactions via the REST API.",
      }),
    );

  const invalidateAuthCaches = Effect.sync(() => {
    viewerAccountIdByHost.clear();
  });

  return {
    kind: PROVIDER_KIND,
    capabilities: JIRA_ISSUE_CAPABILITIES,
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
