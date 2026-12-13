import * as NodeCrypto from "node:crypto";
import * as NodeFs from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import type {
  IssueActor,
  IssueBodyFormat,
  IssueCandidates,
  IssueCapabilities,
  IssueComment,
  IssueCommentResult,
  IssueCommentsPage,
  IssueCreateResult,
  IssueLabel,
  IssueLinkedPullRequest,
  IssueSetStateResult,
  IssueSort,
  IssueState,
  IssueWriteAccess,
} from "@threadlines/contracts";
import { decodeJsonResult } from "@threadlines/shared/schemaJson";
import { isCommandAvailable } from "@threadlines/shared/shell";
import { canonicalSourceControlHost } from "@threadlines/shared/sourceControl";

import { classifyAzureDevOpsFailure } from "../pullRequest/AzureDevOpsPullRequestProvider.ts";
import { AzureDevOpsCli, type AzureDevOpsCliError } from "../sourceControl/AzureDevOpsCli.ts";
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
  type ProviderIssueRepositoryTarget,
} from "./IssueProvider.ts";

const PROVIDER_KIND = "azure-devops" as const;
const DEFAULT_HOST = "dev.azure.com";
const AZURE_DEVOPS_RESOURCE_ID = "499b84ac-1321-427f-aa17-267ca6975798";
const REST_API_VERSION = "7.1";
const COMMENTS_API_VERSION = "7.1-preview.4";
const ORG_CONCURRENCY = 4;
const WORK_ITEMS_BATCH_LIMIT = 200;
const GIT_REPOSITORIES_NAMESPACE_ID = "2e9eb7ed-3c0a-47d4-87c1-0ffdd275fd87";
const GIT_GENERIC_CONTRIBUTE_BIT = 4;

const CLOSED_STATES = ["Closed", "Done", "Removed", "Resolved"] as const;
const CLOSED_STATES_SET = new Set(CLOSED_STATES.map((s) => s.toLowerCase()));
const AZURE_VISUALSTUDIO_HOST_PATTERN = /^[a-z0-9-]+(?:\.[a-z0-9-]+)*\.visualstudio\.com$/iu;
const AZURE_WIQL_BATCH_TOP = 200;
const AZURE_PERMISSIONS_TOKEN_CHUNK_SIZE = 50;
const AZURE_PROJECTS_PAGE_SIZE = 100;
const AZURE_PROJECTS_MAX_PAGES = 100;

export const AZURE_DEVOPS_ISSUE_CAPABILITIES: IssueCapabilities = {
  comment: true,
  editIssue: true,
  editComment: true,
  closeReopen: true,
  closeReasons: false,
  reactions: false,
  labels: true,
  assignees: true,
  create: true,
  listLabelCandidates: false,
  listAssigneeCandidates: false,
};

function resolveHost(host: string | undefined): string {
  return canonicalSourceControlHost(host) ?? DEFAULT_HOST;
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
  if (lower.includes("404") || lower.includes("does not exist") || lower.includes("not found")) {
    return "not-found";
  }
  return classifyAzureDevOpsFailure(detail);
}

function toProviderError(operation: string, error: AzureDevOpsCliError): IssueProviderError {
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
        detail: "Azure CLI returned invalid JSON.",
      }),
    );
  }
  return Effect.succeed(decoded.success);
}

/**
 * Splits `org/project` (or legacy `org/project/repo`) into Azure DevOps org + project.
 */
export function parseAzureContainer(
  container: string,
): { readonly org: string; readonly project: string } | null {
  const parts = container
    .trim()
    .split("/")
    .map((part) => part.trim())
    .filter((part) => part.length > 0 && part !== "_git");
  if (parts.length < 2) return null;
  return { org: parts[0]!, project: parts[1]! };
}

function orgBaseUrl(host: string, org: string): string {
  const normalizedHost = resolveHost(host);
  return `https://${normalizedHost}/${encodeURIComponent(org)}`;
}

function escapeWiqlString(value: string): string {
  return value.replaceAll("'", "''");
}

function isTrustedAzureHostname(
  hostname: string,
  trustedWorkspaceHosts: ReadonlySet<string>,
): boolean {
  const normalized = hostname.trim().toLowerCase();
  if (
    normalized === DEFAULT_HOST ||
    normalized === "app.vssps.visualstudio.com" ||
    AZURE_VISUALSTUDIO_HOST_PATTERN.test(normalized)
  ) {
    return true;
  }
  return trustedWorkspaceHosts.has(normalized);
}

/**
 * Detects whether an Azure DevOps rich-text field uses Markdown or HTML.
 * Azure DevOps defaults multiline rich-text fields to HTML whenever
 * `multilineFieldsFormat` is absent, and converting HTML to Markdown is
 * irreversible, so only explicit `"Markdown"` is classified as Markdown.
 */
export function detectAzureBodyFormat(
  _text: string,
  explicitFormat?: string | null,
): IssueBodyFormat {
  if (explicitFormat?.trim().toLowerCase() === "markdown") return "markdown";
  return "html";
}

interface RawAzureIdentity {
  readonly displayName?: string | null;
  readonly uniqueName?: string | null;
  readonly imageUrl?: string | null;
}

function normalizeIdentity(raw: RawAzureIdentity | string | null | undefined): IssueActor | null {
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    return trimmed.length > 0 ? { login: trimmed, isBot: false, avatarUrl: null } : null;
  }
  const login = raw?.uniqueName?.trim() || raw?.displayName?.trim() || "";
  if (login.length === 0) return null;
  return {
    login,
    isBot: false,
    avatarUrl: raw?.imageUrl?.trim() || null,
  };
}

function parseAzureTags(raw: string | null | undefined): ReadonlyArray<IssueLabel> {
  if (!raw?.trim()) return [];
  return raw
    .split(";")
    .map((tag) => tag.trim())
    .filter((tag) => tag.length > 0)
    .map((name) => ({ name, color: null }));
}

export interface AzureWorkItemStateInfo {
  readonly name: string;
  readonly category: string;
}

/**
 * Picks the real host workflow state for closing or reopening an Azure DevOps
 * work item using its process template state categories (Basic uses "Done" /
 * "Doing" / "To Do"; Agile uses "Closed" / "Active" / "New").
 */
export function pickAzureStateTransition(
  states: ReadonlyArray<AzureWorkItemStateInfo>,
  target: IssueState,
): string {
  if (target === "closed") {
    return (
      states.find((state) => state.category === "Completed")?.name ??
      states.find((state) => state.category === "Resolved")?.name ??
      "Closed"
    );
  }
  return (
    states.find((state) => state.category === "InProgress")?.name ??
    states.find((state) => state.category === "Proposed")?.name ??
    "Active"
  );
}

/** Builds a WIQL query for an Azure DevOps organization or project. */
export function buildAzureWiqlQuery(input: {
  readonly scope: "maintained" | "authored" | "assigned";
  readonly state: IssueState;
  readonly projects?: ReadonlyArray<string>;
  readonly query?: string;
  readonly labels?: ReadonlyArray<string>;
  readonly assignee?: string;
  readonly author?: string;
  readonly sort: IssueSort;
  readonly windowBound?: string | null;
}): string {
  const clauses: string[] = [];
  const stateList = CLOSED_STATES.map((s) => `'${s}'`).join(", ");
  clauses.push(
    input.state === "closed"
      ? `[System.State] IN (${stateList})`
      : `[System.State] NOT IN (${stateList})`,
  );

  if (input.projects && input.projects.length > 0) {
    const projectList = input.projects.map((p) => `'${escapeWiqlString(p)}'`).join(", ");
    clauses.push(`[System.TeamProject] IN (${projectList})`);
  }
  if (input.scope === "authored") {
    clauses.push("[System.CreatedBy] = @Me");
  } else if (input.scope === "assigned") {
    clauses.push("[System.AssignedTo] = @Me");
  }
  if (input.author?.trim()) {
    clauses.push(`[System.CreatedBy] CONTAINS '${escapeWiqlString(input.author.trim())}'`);
  }
  if (input.assignee?.trim()) {
    const assignee = input.assignee.trim();
    if (assignee.toLowerCase() === "unassigned" || assignee.toLowerCase() === "none") {
      clauses.push("[System.AssignedTo] = ''");
    } else {
      clauses.push(`[System.AssignedTo] CONTAINS '${escapeWiqlString(assignee)}'`);
    }
  }
  for (const label of input.labels ?? []) {
    if (label.trim().length > 0) {
      clauses.push(`[System.Tags] CONTAINS '${escapeWiqlString(label.trim())}'`);
    }
  }
  if (input.query?.trim()) {
    const escaped = escapeWiqlString(input.query.trim());
    clauses.push(
      `([System.Title] CONTAINS '${escaped}' OR [System.Description] CONTAINS '${escaped}')`,
    );
  }
  if (input.windowBound?.trim()) {
    const bound = escapeWiqlString(input.windowBound.trim());
    if (input.sort === "oldest") {
      clauses.push(`[System.CreatedDate] >= '${bound}'`);
    } else if (input.sort === "created") {
      clauses.push(`[System.CreatedDate] <= '${bound}'`);
    } else {
      clauses.push(`[System.ChangedDate] <= '${bound}'`);
    }
  }

  const orderBy =
    input.sort === "oldest"
      ? "[System.CreatedDate] ASC"
      : input.sort === "created"
        ? "[System.CreatedDate] DESC"
        : "[System.ChangedDate] DESC";

  return `SELECT [System.Id] FROM WorkItems WHERE ${clauses.join(" AND ")} ORDER BY ${orderBy}`;
}

interface RawAzureWorkItem {
  readonly id?: number;
  readonly url?: string | null;
  readonly fields?: Record<string, unknown>;
  readonly multilineFieldsFormat?: Record<string, string>;
  readonly relations?: ReadonlyArray<{
    readonly rel?: string;
    readonly url?: string;
    readonly attributes?: Record<string, unknown>;
  }> | null;
  readonly _links?: { readonly html?: { readonly href?: string } };
}

interface AzureRepoRecord extends ProviderIssueRepositoryTarget {
  readonly id: string;
}

function classifyAzureWorkItemClosed(
  hostState: string,
  knownStates?: ReadonlyArray<AzureWorkItemStateInfo>,
): boolean {
  const lower = hostState.trim().toLowerCase();
  if (knownStates && knownStates.length > 0) {
    const matched = knownStates.find((state) => state.name.trim().toLowerCase() === lower);
    if (matched) {
      const category = matched.category.trim().toLowerCase();
      return category === "completed" || category === "removed" || category === "resolved";
    }
  }
  return CLOSED_STATES_SET.has(lower);
}

function normalizeWorkItem(input: {
  readonly raw: RawAzureWorkItem;
  readonly host: string;
  readonly org: string;
  readonly account?: string;
  readonly repositoriesByContainer: ReadonlyMap<
    string,
    ReadonlyArray<ProviderIssueRepositoryTarget>
  >;
  readonly writeAccessByContainer: ReadonlyMap<string, IssueWriteAccess>;
  readonly stateCategoryLookup?: (
    project: string,
    workItemType: string,
  ) => ReadonlyArray<AzureWorkItemStateInfo> | undefined;
}): ProviderIssueItem | null {
  const { raw } = input;
  const fields = raw.fields ?? {};
  if (typeof raw.id !== "number") return null;
  const title = typeof fields["System.Title"] === "string" ? fields["System.Title"].trim() : "";
  if (title.length === 0) return null;
  const projectName =
    typeof fields["System.TeamProject"] === "string" ? fields["System.TeamProject"].trim() : "";
  if (projectName.length === 0) return null;

  const container = `${input.org}/${projectName}`;
  const hostState =
    typeof fields["System.State"] === "string" ? fields["System.State"].trim() : "Active";
  const workItemType =
    typeof fields["System.WorkItemType"] === "string"
      ? fields["System.WorkItemType"].trim()
      : undefined;
  const knownStates =
    workItemType && input.stateCategoryLookup
      ? input.stateCategoryLookup(projectName, workItemType)
      : undefined;
  const isClosed = classifyAzureWorkItemClosed(hostState, knownStates);
  const author = normalizeIdentity(
    fields["System.CreatedBy"] as RawAzureIdentity | string | undefined,
  );
  const assignee = normalizeIdentity(
    fields["System.AssignedTo"] as RawAzureIdentity | string | undefined,
  );
  const assignees = assignee ? [assignee] : [];
  const viewerLower = input.account?.trim().toLowerCase() ?? "";
  const viewerIsAuthor = viewerLower.length > 0 && author?.login.toLowerCase() === viewerLower;
  const viewerIsAssigned =
    viewerLower.length > 0 && assignees.some((a) => a.login.toLowerCase() === viewerLower);

  const createdAt =
    typeof fields["System.CreatedDate"] === "string"
      ? fields["System.CreatedDate"]
      : new Date(0).toISOString();
  const updatedAt =
    typeof fields["System.ChangedDate"] === "string" ? fields["System.ChangedDate"] : createdAt;
  const closedAt =
    typeof fields["Microsoft.VSTS.Common.ClosedDate"] === "string"
      ? fields["Microsoft.VSTS.Common.ClosedDate"]
      : isClosed
        ? updatedAt
        : null;
  const commentCount =
    typeof fields["System.CommentCount"] === "number" ? fields["System.CommentCount"] : 0;
  const webUrl =
    raw._links?.html?.href?.trim() ||
    `${orgBaseUrl(input.host, input.org)}/${encodeURIComponent(projectName)}/_workitems/edit/${raw.id}`;

  const containerKey = container.toLowerCase();
  const repositories = input.repositoriesByContainer.get(containerKey) ?? [];
  const viewerWriteAccess = input.writeAccessByContainer.get(containerKey) ?? "unknown";

  return {
    provider: PROVIDER_KIND,
    host: input.host,
    container,
    ...(input.account ? { account: input.account } : {}),
    number: raw.id,
    title,
    url: webUrl,
    state: isClosed ? "closed" : "open",
    stateReason: null,
    hostState,
    ...(workItemType ? { workItemType } : {}),
    author,
    assignees,
    labels: parseAzureTags(
      typeof fields["System.Tags"] === "string" ? fields["System.Tags"] : undefined,
    ),
    commentCount,
    createdAt,
    updatedAt,
    closedAt,
    viewerIsAuthor,
    viewerIsAssigned,
    viewerWriteAccess,
    repositories,
  };
}

interface AzureOrgCursorState {
  readonly ids: ReadonlyArray<number>;
  readonly offset: number;
  readonly hitBatchLimit: boolean;
  readonly lastTimestamp: string | null;
  readonly windowBound: string | null;
}

interface AzureMultiCursorState {
  readonly sources: ReadonlyArray<MergeStreamSourceState<ProviderIssueItem>>;
  readonly seenKeys: ReadonlyArray<string>;
}

function parseAzureMultiCursor(raw: string | null | undefined): AzureMultiCursorState | null {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as AzureMultiCursorState;
  } catch {
    return null;
  }
}

export interface AzureDevOpsIssueProviderOptions {
  readonly commandAvailable?: (command: string) => boolean;
}

export const make = Effect.fn("makeAzureDevOpsIssueProvider")(function* (
  options?: AzureDevOpsIssueProviderOptions,
) {
  const azure = yield* AzureDevOpsCli;
  const fs = yield* FileSystem.FileSystem;
  const commandAvailable =
    options?.commandAvailable ??
    ((command: string) => isCommandAvailable(command, { bypassCache: true }));
  let cachedMissingToolDetail: string | null = null;

  // Cache work-item-type workflow states per `(host, org, project, type)`.
  const stateCategoryCache = new Map<string, ReadonlyArray<AzureWorkItemStateInfo>>();
  // Cache org list discovered for the signed-in account.
  let cachedOrgs: ReadonlyArray<string> | null = null;
  // Cache project Git repos per `(host, org, project)` including repo GUIDs for
  // repo-level permission checks and exact linked-PR resolution.
  const projectReposCache = new Map<string, ReadonlyArray<AzureRepoRecord>>();
  // Workspace-configured Azure DevOps Server hosts explicitly trusted by local remotes.
  const trustedWorkspaceHosts = new Set<string>();
  let authGeneration = 0;

  const invalidateAuthCaches = Effect.sync(() => {
    authGeneration += 1;
    cachedMissingToolDetail = null;
    stateCategoryCache.clear();
    cachedOrgs = null;
    projectReposCache.clear();
  });

  /**
   * Executes `az rest` authenticated for Azure DevOps using `--resource`
   * (never exposing tokens on argv) and writes JSON request bodies to a temp
   * file cleaned up via `Effect.ensuring` so untrusted text never touches argv.
   *
   * Strictly validates the target URL hostname against trusted Azure DevOps
   * endpoints before invoking the CLI so an RPC-supplied host can never receive
   * the user's Entra bearer token.
   */
  const azRest = (input: {
    readonly operation: string;
    readonly cwd: string;
    readonly method: "get" | "post" | "patch";
    readonly url: string;
    readonly body?: unknown;
    readonly contentType?: string;
  }): Effect.Effect<unknown, IssueProviderError> =>
    Effect.gen(function* () {
      let parsedUrl: URL;
      try {
        parsedUrl = new URL(input.url);
      } catch {
        return yield* new IssueProviderError({
          provider: PROVIDER_KIND,
          operation: input.operation,
          reason: "failed",
          detail: "Invalid Azure DevOps endpoint URL.",
        });
      }
      if (
        parsedUrl.protocol !== "https:" ||
        !isTrustedAzureHostname(parsedUrl.hostname, trustedWorkspaceHosts)
      ) {
        return yield* new IssueProviderError({
          provider: PROVIDER_KIND,
          operation: input.operation,
          reason: "failed",
          detail: `Refused to send Azure DevOps credentials to untrusted host "${parsedUrl.hostname}".`,
        });
      }

      const baseArgs = [
        "rest",
        "--method",
        input.method,
        "--url",
        input.url,
        "--resource",
        AZURE_DEVOPS_RESOURCE_ID,
        "--only-show-errors",
        "--output",
        "json",
        ...(input.contentType ? ["--headers", `Content-Type=${input.contentType}`] : []),
      ];

      if (input.body === undefined) {
        const output = yield* azure
          .execute({ cwd: input.cwd, args: baseArgs })
          .pipe(Effect.mapError((error) => toProviderError(input.operation, error)));
        return yield* parseJson(input.operation, output.stdout);
      }

      // Acquire a private 0700 temp directory with acquireUseRelease so
      // interruption during creation still cleans it up, and write a 0600 file
      // so private work item payloads are never readable by other local users.
      const bodyPayload = JSON.stringify(input.body);
      return yield* Effect.acquireUseRelease(
        Effect.tryPromise({
          try: () => NodeFs.mkdtemp(NodePath.join(NodeOS.tmpdir(), "threadlines-ado-")),
          catch: (err) =>
            new IssueProviderError({
              provider: PROVIDER_KIND,
              operation: input.operation,
              reason: "failed",
              detail: `Could not create temporary directory for request body: ${err instanceof Error ? err.message : String(err)}`,
            }),
        }),
        (tempDir) =>
          Effect.gen(function* () {
            const tempBodyFile = NodePath.join(tempDir, `${NodeCrypto.randomUUID()}.json`);
            yield* Effect.tryPromise({
              try: () =>
                NodeFs.writeFile(tempBodyFile, bodyPayload, {
                  encoding: "utf8",
                  mode: 0o600,
                }),
              catch: (err) =>
                new IssueProviderError({
                  provider: PROVIDER_KIND,
                  operation: input.operation,
                  reason: "failed",
                  detail: `Could not stage request body: ${err instanceof Error ? err.message : String(err)}`,
                }),
            });
            const output = yield* azure
              .execute({ cwd: input.cwd, args: [...baseArgs, "--body", `@${tempBodyFile}`] })
              .pipe(Effect.mapError((error) => toProviderError(input.operation, error)));
            return yield* parseJson(input.operation, output.stdout);
          }),
        (tempDir) => fs.remove(tempDir, { recursive: true, force: true }).pipe(Effect.ignore),
      );
    });

  const discoverAccounts: IssueProviderApi["discoverAccounts"] = (input) =>
    Effect.gen(function* () {
      const gen = authGeneration;
      for (const workspaceHost of input.workspaceHosts) {
        const resolved = resolveHost(workspaceHost);
        if (resolved) {
          trustedWorkspaceHosts.add(resolved.toLowerCase());
        }
      }

      if (cachedMissingToolDetail !== null) {
        if (!commandAvailable("az")) {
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

      const profileResult = yield* azRest({
        operation: "discoverAccounts.profile",
        cwd: input.cwd,
        method: "get",
        url: `https://app.vssps.visualstudio.com/_apis/profile/profiles/me?api-version=${REST_API_VERSION}`,
      }).pipe(Effect.result);

      if (profileResult._tag === "Failure") {
        const err = profileResult.failure;
        if (err.reason === "missing-tool" && !commandAvailable("az")) {
          cachedMissingToolDetail = err.detail;
        }
        if (
          input.workspaceHosts.length === 0 &&
          (err.reason === "missing-tool" || err.reason === "unauthenticated")
        ) {
          return [];
        }
        const hosts = input.workspaceHosts.length > 0 ? input.workspaceHosts : [DEFAULT_HOST];
        return hosts.map((host): DiscoveredIssueAccount => ({
          provider: PROVIDER_KIND,
          host: resolveHost(host),
          account: null,
          status:
            err.reason === "missing-tool"
              ? "missing-tool"
              : err.reason === "unauthenticated"
                ? "unauthenticated"
                : "failed",
          detail:
            err.reason === "unauthenticated"
              ? "Sign in with `az login` so Threadlines can read Azure DevOps Boards."
              : err.detail,
        }));
      }

      cachedMissingToolDetail = null;

      const profile = profileResult.success as {
        readonly id?: string;
        readonly emailAddress?: string;
        readonly displayName?: string;
      } | null;
      const account = profile?.emailAddress?.trim() || profile?.displayName?.trim() || null;

      // Discover all organizations the signed-in user belongs to.
      if (profile?.id) {
        const accountsPayload = yield* azRest({
          operation: "discoverAccounts.orgs",
          cwd: input.cwd,
          method: "get",
          url: `https://app.vssps.visualstudio.com/_apis/accounts?memberId=${encodeURIComponent(profile.id)}&api-version=${REST_API_VERSION}`,
        }).pipe(Effect.catch(() => Effect.succeed(null)));
        const values = (
          accountsPayload as {
            readonly value?: ReadonlyArray<{ readonly accountName?: string }>;
          } | null
        )?.value;
        if (Array.isArray(values) && authGeneration === gen) {
          cachedOrgs = values
            .map((entry) => entry.accountName?.trim())
            .filter((name): name is string => Boolean(name));
        }
      }

      const hosts = new Set<string>([DEFAULT_HOST, ...input.workspaceHosts.map(resolveHost)]);
      return [...hosts].map((host): DiscoveredIssueAccount => ({
        provider: PROVIDER_KIND,
        host,
        account,
        status: "ready",
        detail: null,
      }));
    });

  const loadOrgRepositories = (input: {
    readonly cwd: string;
    readonly host: string;
    readonly org: string;
  }): Effect.Effect<ReadonlyMap<string, ReadonlyArray<AzureRepoRecord>>> => {
    const gen = authGeneration;
    return azRest({
      operation: "discoverMaintainedContainers.repos",
      cwd: input.cwd,
      method: "get",
      url: `${orgBaseUrl(input.host, input.org)}/_apis/git/repositories?api-version=${REST_API_VERSION}`,
    }).pipe(
      Effect.map((payload) => {
        const map = new Map<string, AzureRepoRecord[]>();
        const values = (
          payload as {
            readonly value?: ReadonlyArray<{
              readonly id?: string;
              readonly name?: string;
              readonly remoteUrl?: string;
              readonly sshUrl?: string;
              readonly project?: { readonly name?: string };
            }>;
          } | null
        )?.value;
        for (const repo of values ?? []) {
          const projectName = repo.project?.name?.trim();
          const repoName = repo.name?.trim();
          if (!projectName || !repoName) continue;
          const containerKey = `${input.org}/${projectName}`.toLowerCase();
          const list = map.get(containerKey) ?? [];
          list.push({
            id: repo.id?.trim() ?? "",
            repository: `${input.org}/${projectName}/${repoName}`,
            httpsUrl: repo.remoteUrl?.trim() || null,
            sshUrl: repo.sshUrl?.trim() || null,
          });
          map.set(containerKey, list);
        }
        if (authGeneration === gen) {
          for (const [containerKey, list] of map) {
            projectReposCache.set(`${input.host.toLowerCase()}|${containerKey}`, list);
          }
        }
        return map;
      }),
      Effect.catch(() => Effect.succeed(new Map<string, ReadonlyArray<AzureRepoRecord>>())),
    );
  };

  const checkProjectWriteAccess = (input: {
    readonly cwd: string;
    readonly host: string;
    readonly org: string;
    readonly projectId: string;
    readonly repoIds: ReadonlyArray<string>;
  }): Effect.Effect<IssueWriteAccess> =>
    Effect.gen(function* () {
      // Evaluate both project-level and per-repository Git GenericContribute
      // tokens so users granted Contribute on an individual repo are included.
      const tokens = [
        `repoV2/${input.projectId}`,
        ...input.repoIds
          .filter((id) => id.trim().length > 0)
          .map((repoId) => `repoV2/${input.projectId}/${repoId}`),
      ];
      let sawBoolean = false;
      for (let i = 0; i < tokens.length; i += AZURE_PERMISSIONS_TOKEN_CHUNK_SIZE) {
        const chunk = tokens.slice(i, i + AZURE_PERMISSIONS_TOKEN_CHUNK_SIZE);
        const result = yield* azRest({
          operation: "discoverMaintainedContainers.permissions",
          cwd: input.cwd,
          method: "get",
          url: `${orgBaseUrl(input.host, input.org)}/_apis/permissions/${GIT_REPOSITORIES_NAMESPACE_ID}/${GIT_GENERIC_CONTRIBUTE_BIT}?tokens=${encodeURIComponent(chunk.join(","))}&api-version=${REST_API_VERSION}`,
        }).pipe(
          Effect.map((payload) => {
            const values = (payload as { readonly value?: ReadonlyArray<boolean> } | null)?.value;
            return Array.isArray(values) ? values : null;
          }),
          Effect.catch(() => Effect.succeed<ReadonlyArray<boolean> | null>(null)),
        );
        if (result === null) {
          return "unknown" as const;
        }
        for (const allowed of result) {
          if (typeof allowed === "boolean") {
            sawBoolean = true;
            if (allowed) return "allowed" as const;
          }
        }
      }
      return sawBoolean ? ("denied" as const) : ("unknown" as const);
    });

  const discoverMaintainedContainers: IssueProviderApi["discoverMaintainedContainers"] = (input) =>
    Effect.gen(function* () {
      const host = resolveHost(input.host);
      const orgs = new Set<string>(cachedOrgs ?? []);
      for (const wsContainer of input.workspaceContainers) {
        const parsed = parseAzureContainer(wsContainer);
        if (parsed) orgs.add(parsed.org);
      }
      if (orgs.size === 0) {
        return [];
      }

      const orgResults = yield* Effect.forEach(
        [...orgs],
        (org) =>
          Effect.gen(function* () {
            const [projects, reposByContainer] = yield* Effect.all(
              [
                Effect.gen(function* () {
                  const collected: Array<{ readonly id: string; readonly name: string }> = [];
                  const seenIds = new Set<string>();
                  let skip = 0;
                  for (let page = 0; page < AZURE_PROJECTS_MAX_PAGES; page += 1) {
                    const payload = yield* azRest({
                      operation: "discoverMaintainedContainers.projects",
                      cwd: input.cwd,
                      method: "get",
                      url: `${orgBaseUrl(host, org)}/_apis/projects?$top=${AZURE_PROJECTS_PAGE_SIZE}&$skip=${skip}&api-version=${REST_API_VERSION}`,
                    });
                    const body = payload as {
                      readonly value?: ReadonlyArray<{
                        readonly id?: string;
                        readonly name?: string;
                      }>;
                    } | null;
                    const rows = body?.value ?? [];
                    let addedOnPage = 0;
                    for (const row of rows) {
                      if (row.id && row.name?.trim() && !seenIds.has(row.id)) {
                        seenIds.add(row.id);
                        collected.push({ id: row.id, name: row.name.trim() });
                        addedOnPage += 1;
                      }
                    }
                    if (rows.length < AZURE_PROJECTS_PAGE_SIZE || addedOnPage === 0) {
                      break;
                    }
                    skip += rows.length;
                  }
                  return collected;
                }),
                loadOrgRepositories({ cwd: input.cwd, host, org }),
              ],
              { concurrency: 2 },
            );

            const containers: DiscoveredIssueContainer[] = [];
            yield* Effect.forEach(
              projects,
              (project) => {
                const container = `${org}/${project.name}`;
                const projectRepos = reposByContainer.get(container.toLowerCase()) ?? [];
                return checkProjectWriteAccess({
                  cwd: input.cwd,
                  host,
                  org,
                  projectId: project.id,
                  repoIds: projectRepos.map((repo) => repo.id),
                }).pipe(
                  Effect.map((access) => {
                    if (access === "denied") return;
                    containers.push({
                      provider: PROVIDER_KIND,
                      host,
                      container,
                      ...(input.account ? { account: input.account } : {}),
                      label: container,
                      openIssueCount: null,
                      viewerWriteAccess: access,
                      repositories: projectRepos.map(({ repository, httpsUrl, sshUrl }) => ({
                        repository,
                        httpsUrl,
                        sshUrl,
                      })),
                    });
                  }),
                );
              },
              { concurrency: ORG_CONCURRENCY, discard: true },
            );
            return { ok: true as const, containers };
          }).pipe(Effect.catch((error) => Effect.succeed({ ok: false as const, error }))),
        { concurrency: ORG_CONCURRENCY },
      );

      const successes = orgResults.filter((r) => r.ok);
      const failures = orgResults.filter((r) => !r.ok);
      if (successes.length === 0 && failures.length > 0) {
        return yield* failures[0]!.error;
      }

      return successes.flatMap((result) => result.containers);
    });

  const hydrateWorkItems = (input: {
    readonly cwd: string;
    readonly host: string;
    readonly org: string;
    readonly ids: ReadonlyArray<number>;
    readonly account?: string;
    readonly repositoriesByContainer: ReadonlyMap<
      string,
      ReadonlyArray<ProviderIssueRepositoryTarget>
    >;
    readonly writeAccessByContainer: ReadonlyMap<string, IssueWriteAccess>;
  }): Effect.Effect<ReadonlyArray<ProviderIssueItem>, IssueProviderError> =>
    Effect.gen(function* () {
      if (input.ids.length === 0) return [];
      const payload = yield* azRest({
        operation: "listIssues.batch",
        cwd: input.cwd,
        method: "post",
        url: `${orgBaseUrl(input.host, input.org)}/_apis/wit/workitemsbatch?api-version=${REST_API_VERSION}`,
        body: {
          ids: input.ids.slice(0, WORK_ITEMS_BATCH_LIMIT),
          fields: [
            "System.Id",
            "System.Title",
            "System.State",
            "System.TeamProject",
            "System.WorkItemType",
            "System.CreatedBy",
            "System.AssignedTo",
            "System.Tags",
            "System.CommentCount",
            "System.CreatedDate",
            "System.ChangedDate",
            "Microsoft.VSTS.Common.ClosedDate",
          ],
        },
        contentType: "application/json",
      });
      const items =
        (payload as { readonly value?: ReadonlyArray<RawAzureWorkItem> } | null)?.value ?? [];
      return items
        .map((raw) =>
          normalizeWorkItem({
            raw,
            host: input.host,
            org: input.org,
            ...(input.account ? { account: input.account } : {}),
            repositoriesByContainer: input.repositoriesByContainer,
            writeAccessByContainer: input.writeAccessByContainer,
            stateCategoryLookup: (project, workItemType) =>
              stateCategoryCache.get(
                `${input.host.toLowerCase()}|${input.org.toLowerCase()}|${project.toLowerCase()}|${workItemType.toLowerCase()}`,
              ),
          }),
        )
        .filter((item): item is ProviderIssueItem => item !== null);
    });

  const listIssues: IssueProviderApi["listIssues"] = (input: ProviderIssueListInput) =>
    Effect.gen(function* () {
      const host = resolveHost(input.host);
      const maintained = input.maintainedContainers ?? [];
      const reposByContainer = new Map<string, ReadonlyArray<ProviderIssueRepositoryTarget>>();
      const accessByContainer = new Map<string, IssueWriteAccess>();
      const orgProjects = new Map<string, string[]>();

      for (const container of maintained) {
        const key = container.container.toLowerCase();
        reposByContainer.set(key, container.repositories);
        accessByContainer.set(key, container.viewerWriteAccess);
        const parsed = parseAzureContainer(container.container);
        if (parsed) {
          const list = orgProjects.get(parsed.org) ?? [];
          list.push(parsed.project);
          orgProjects.set(parsed.org, list);
        }
      }

      // If caller filtered to one container, narrow strictly to that org + project.
      if (input.container) {
        const parsed = parseAzureContainer(input.container);
        if (!parsed) {
          return { items: [], nextCursor: null } satisfies ProviderIssuePage;
        }
        orgProjects.clear();
        orgProjects.set(parsed.org, [parsed.project]);
      } else if (input.scope === "maintained") {
        // Maintained strictly queries discovered writable projects only.
        if (orgProjects.size === 0) {
          return { items: [], nextCursor: null } satisfies ProviderIssuePage;
        }
      } else {
        // Authored & Assigned must span EVERY org the signed-in user belongs to,
        // even organizations where they maintain zero projects.
        for (const org of cachedOrgs ?? []) {
          if (!orgProjects.has(org)) {
            orgProjects.set(org, []);
          }
        }
      }

      const orgNames = [...orgProjects.keys()];
      if (orgNames.length === 0) {
        return { items: [], nextCursor: null } satisfies ProviderIssuePage;
      }

      const parsedCursor = parseAzureMultiCursor(input.cursor);
      const initialSources: ReadonlyArray<MergeStreamSourceState<ProviderIssueItem>> =
        parsedCursor !== null
          ? parsedCursor.sources
          : orgNames.map((org) => ({
              id: org,
              cursor: null,
              exhausted: false,
              buffer: [],
            }));

      const step = yield* advanceMergedIssueStreams({
        sources: initialSources,
        seenKeys: new Set(parsedCursor?.seenKeys ?? []),
        sort: input.sort,
        limit: input.limit,
        concurrency: ORG_CONCURRENCY,
        fetchNext: (org, rawOrgCursor) =>
          Effect.gen(function* () {
            let orgCursor: AzureOrgCursorState | null = null;
            if (rawOrgCursor) {
              try {
                orgCursor = JSON.parse(rawOrgCursor) as AzureOrgCursorState;
              } catch {
                orgCursor = null;
              }
            }
            if (orgCursor === null || orgCursor.ids.length === 0) {
              const projects = orgProjects.get(org) ?? [];
              const windowBound = orgCursor?.windowBound ?? null;
              const wiql = buildAzureWiqlQuery({
                scope: input.scope,
                state: input.state,
                ...(input.scope === "maintained" || input.container ? { projects } : {}),
                ...(input.query ? { query: input.query } : {}),
                ...(input.labels ? { labels: input.labels } : {}),
                ...(input.assignee ? { assignee: input.assignee } : {}),
                ...(input.author ? { author: input.author } : {}),
                sort: input.sort,
                ...(windowBound ? { windowBound } : {}),
              });
              const targetUrl =
                projects.length === 1 && (input.scope === "maintained" || input.container)
                  ? `${orgBaseUrl(host, org)}/${encodeURIComponent(projects[0]!)}/_apis/wit/wiql?$top=${AZURE_WIQL_BATCH_TOP}&api-version=${REST_API_VERSION}`
                  : `${orgBaseUrl(host, org)}/_apis/wit/wiql?$top=${AZURE_WIQL_BATCH_TOP}&api-version=${REST_API_VERSION}`;
              const wiqlResult = yield* azRest({
                operation: "listIssues.wiql",
                cwd: input.cwd,
                method: "post",
                url: targetUrl,
                body: { query: wiql },
                contentType: "application/json",
              });
              const workItems =
                (
                  wiqlResult as {
                    readonly workItems?: ReadonlyArray<{ readonly id?: number }>;
                  } | null
                )?.workItems ?? [];
              const ids = workItems
                .map((row) => row.id)
                .filter((id): id is number => typeof id === "number");
              orgCursor = {
                ids,
                offset: 0,
                hitBatchLimit: ids.length >= AZURE_WIQL_BATCH_TOP,
                lastTimestamp: orgCursor?.lastTimestamp ?? null,
                windowBound,
              };
            }

            const slice = orgCursor.ids.slice(orgCursor.offset, orgCursor.offset + input.limit);
            if (slice.length === 0) {
              return { items: [], nextCursor: null };
            }
            const items = yield* hydrateWorkItems({
              cwd: input.cwd,
              host,
              org,
              ids: slice,
              ...(input.account ? { account: input.account } : {}),
              repositoriesByContainer: reposByContainer,
              writeAccessByContainer: accessByContainer,
            });
            const lastItem = items.at(-1);
            const lastTimestamp =
              lastItem !== undefined
                ? input.sort === "updated"
                  ? lastItem.updatedAt
                  : lastItem.createdAt
                : orgCursor.lastTimestamp;
            const nextOffset = orgCursor.offset + slice.length;
            let nextCursor: string | null = null;
            if (nextOffset < orgCursor.ids.length) {
              nextCursor = JSON.stringify({
                ...orgCursor,
                offset: nextOffset,
                lastTimestamp,
              } satisfies AzureOrgCursorState);
            } else if (
              orgCursor.hitBatchLimit &&
              lastTimestamp !== null &&
              lastTimestamp !== orgCursor.windowBound
            ) {
              nextCursor = JSON.stringify({
                ids: [],
                offset: 0,
                hitBatchLimit: false,
                lastTimestamp,
                windowBound: lastTimestamp,
              } satisfies AzureOrgCursorState);
            }
            return { items, nextCursor };
          }),
      });

      if (
        step.items.length === 0 &&
        step.errors.length > 0 &&
        step.errors.length === initialSources.length
      ) {
        return yield* step.errors[0]!.error;
      }

      const pageErrors = step.errors.map(({ sourceId, error }) => ({
        container: sourceId,
        reason: error.reason,
        detail: error.detail,
      }));

      return {
        items: step.items,
        nextCursor: step.hasMore
          ? JSON.stringify({
              sources: step.sources,
              seenKeys: [...step.seenKeys],
            } satisfies AzureMultiCursorState)
          : null,
        ...(pageErrors.length > 0 ? { errors: pageErrors } : {}),
      } satisfies ProviderIssuePage;
    });

  const getWorkItemStates = (input: {
    readonly cwd: string;
    readonly host: string;
    readonly org: string;
    readonly project: string;
    readonly workItemType: string;
  }): Effect.Effect<ReadonlyArray<AzureWorkItemStateInfo>> => {
    const gen = authGeneration;
    const cacheKey = `${input.host.toLowerCase()}|${input.org.toLowerCase()}|${input.project.toLowerCase()}|${input.workItemType.toLowerCase()}`;
    const cached = stateCategoryCache.get(cacheKey);
    if (cached) return Effect.succeed(cached);
    return azRest({
      operation: "getWorkItemStates",
      cwd: input.cwd,
      method: "get",
      url: `${orgBaseUrl(input.host, input.org)}/${encodeURIComponent(input.project)}/_apis/wit/workitemtypes/${encodeURIComponent(input.workItemType)}/states?api-version=${REST_API_VERSION}`,
    }).pipe(
      Effect.map((payload) => {
        const values =
          (
            payload as {
              readonly value?: ReadonlyArray<{
                readonly name?: string;
                readonly category?: string;
              }>;
            } | null
          )?.value ?? [];
        const states = values
          .filter((s): s is { readonly name: string; readonly category: string } =>
            Boolean(s.name && s.category),
          )
          .map((s) => ({ name: s.name, category: s.category }));
        if (authGeneration === gen) {
          stateCategoryCache.set(cacheKey, states);
        }
        return states;
      }),
      Effect.catch(() => Effect.succeed<ReadonlyArray<AzureWorkItemStateInfo>>([])),
    );
  };

  const readCommentsPage = (input: {
    readonly cwd: string;
    readonly host: string;
    readonly org: string;
    readonly project: string;
    readonly number: number;
    readonly viewerAccount?: string;
    readonly cursor?: string;
    readonly limit: number;
  }): Effect.Effect<IssueCommentsPage, IssueProviderError> =>
    Effect.gen(function* () {
      const tokenParam = input.cursor
        ? `&continuationToken=${encodeURIComponent(input.cursor)}`
        : "";
      const payload = yield* azRest({
        operation: "listComments",
        cwd: input.cwd,
        method: "get",
        url: `${orgBaseUrl(input.host, input.org)}/${encodeURIComponent(input.project)}/_apis/wit/workItems/${input.number}/comments?$top=${Math.min(input.limit, 100)}&order=asc${tokenParam}&api-version=${COMMENTS_API_VERSION}`,
      });
      const body = payload as {
        readonly comments?: ReadonlyArray<{
          readonly id?: number;
          readonly commentId?: number;
          readonly text?: string;
          readonly format?: string;
          readonly createdDate?: string;
          readonly modifiedDate?: string;
          readonly url?: string;
          readonly createdBy?: RawAzureIdentity;
        }>;
        readonly continuationToken?: string | null;
      } | null;
      const viewerLower = input.viewerAccount?.trim().toLowerCase() ?? "";
      const comments: IssueComment[] = [];
      for (const item of body?.comments ?? []) {
        const commentId =
          typeof item.id === "number"
            ? item.id
            : typeof item.commentId === "number"
              ? item.commentId
              : null;
        if (commentId === null || !item.createdDate) continue;
        const author = normalizeIdentity(item.createdBy);
        const text = item.text ?? "";
        comments.push({
          id: String(commentId),
          author,
          body: text,
          bodyFormat: detectAzureBodyFormat(text, item.format),
          createdAt: item.createdDate,
          ...(item.modifiedDate ? { updatedAt: item.modifiedDate } : {}),
          url: null,
          reactions: [],
          viewerIsAuthor: viewerLower.length > 0 && author?.login.toLowerCase() === viewerLower,
        });
      }
      const nextCursor = body?.continuationToken?.trim() || null;
      return {
        comments,
        hasMore: nextCursor !== null,
        nextCursor,
      } satisfies IssueCommentsPage;
    });

  const getIssue: IssueProviderApi["getIssue"] = (input) =>
    Effect.gen(function* () {
      const host = resolveHost(input.host);
      const parsed = parseAzureContainer(input.container);
      if (!parsed) {
        return yield* new IssueProviderError({
          provider: PROVIDER_KIND,
          operation: "getIssue",
          reason: "failed",
          detail: `Invalid Azure DevOps project container "${input.container}". Expected org/project.`,
        });
      }
      const containerKey = `${parsed.org}/${parsed.project}`.toLowerCase();
      const cachedRepos = projectReposCache.get(`${host.toLowerCase()}|${containerKey}`);
      const [itemPayload, commentsPage, reposMap] = yield* Effect.all(
        [
          azRest({
            operation: "getIssue",
            cwd: input.cwd,
            method: "get",
            url: `${orgBaseUrl(host, parsed.org)}/${encodeURIComponent(parsed.project)}/_apis/wit/workitems/${input.number}?$expand=relations&api-version=${REST_API_VERSION}`,
          }),
          readCommentsPage({
            cwd: input.cwd,
            host,
            org: parsed.org,
            project: parsed.project,
            number: input.number,
            ...(input.account ? { viewerAccount: input.account } : {}),
            limit: 50,
          }).pipe(
            Effect.catch(() =>
              Effect.succeed<IssueCommentsPage>({ comments: [], hasMore: false, nextCursor: null }),
            ),
          ),
          cachedRepos
            ? Effect.succeed(new Map([[containerKey, cachedRepos]]))
            : loadOrgRepositories({ cwd: input.cwd, host, org: parsed.org }),
        ],
        { concurrency: 3 },
      );

      if (!itemPayload || typeof itemPayload !== "object") {
        return yield* new IssueProviderError({
          provider: PROVIDER_KIND,
          operation: "getIssue",
          reason: "not-found",
          detail: `Work item #${input.number} was not found in ${input.container}.`,
        });
      }
      const raw = itemPayload as RawAzureWorkItem;
      const workItemType =
        typeof raw.fields?.["System.WorkItemType"] === "string"
          ? raw.fields["System.WorkItemType"].trim()
          : undefined;
      const knownStates = workItemType
        ? yield* getWorkItemStates({
            cwd: input.cwd,
            host,
            org: parsed.org,
            project: parsed.project,
            workItemType,
          })
        : undefined;

      const publicReposByContainer = new Map<
        string,
        ReadonlyArray<ProviderIssueRepositoryTarget>
      >();
      const reposById = new Map<string, AzureRepoRecord>();
      for (const [key, records] of reposMap) {
        publicReposByContainer.set(
          key,
          records.map(({ repository, httpsUrl, sshUrl }) => ({ repository, httpsUrl, sshUrl })),
        );
        for (const rec of records) {
          if (rec.id) reposById.set(rec.id.toLowerCase(), rec);
        }
      }

      const baseItem = normalizeWorkItem({
        raw,
        host,
        org: parsed.org,
        ...(input.account ? { account: input.account } : {}),
        repositoriesByContainer: publicReposByContainer,
        writeAccessByContainer: new Map(),
        stateCategoryLookup: () => knownStates,
      });
      if (!baseItem) {
        return yield* new IssueProviderError({
          provider: PROVIDER_KIND,
          operation: "getIssue",
          reason: "failed",
          detail: "Azure DevOps returned an incomplete work item payload.",
        });
      }
      const description =
        typeof raw.fields?.["System.Description"] === "string"
          ? raw.fields["System.Description"]
          : "";
      const bodyFormat = detectAzureBodyFormat(
        description,
        raw.multilineFieldsFormat?.["System.Description"],
      );

      const linkedPullRequests: IssueLinkedPullRequest[] = [];
      for (const rel of raw.relations ?? []) {
        if (rel.rel !== "ArtifactLink" || !rel.url) continue;
        const match = /PullRequestId\/[^/]+%2F([^/%]+)%2F(\d+)/iu.exec(rel.url);
        if (!match) continue;
        const repoId = decodeURIComponent(match[1] ?? "").toLowerCase();
        const prNumber = Number(match[2]);
        if (!Number.isSafeInteger(prNumber) || prNumber <= 0) continue;
        const matchedRepo = reposById.get(repoId);
        const repoFullName = matchedRepo?.repository ?? `${parsed.org}/${parsed.project}`;
        const repoSegment = matchedRepo ? (matchedRepo.repository.split("/").at(-1) ?? "") : repoId;
        linkedPullRequests.push({
          number: prNumber,
          title: `Pull request #${prNumber}`,
          url: `${orgBaseUrl(host, parsed.org)}/${encodeURIComponent(parsed.project)}/_git/${encodeURIComponent(repoSegment)}/pullrequest/${prNumber}`,
          state: "open",
          isDraft: false,
          repository: repoFullName,
          host,
        });
      }

      return {
        ...baseItem,
        body: description,
        bodyFormat,
        canWrite: baseItem.viewerWriteAccess === "allowed",
        // Azure enforces area-path permissions on write; keep interactive controls
        // available when access is allowed or unknown.
        canManage: baseItem.viewerWriteAccess !== "denied",
        canComment: true,
        linkedPullRequests,
        reactions: [],
        comments: commentsPage.comments,
        commentsHasMore: commentsPage.hasMore,
        commentsNextCursor: commentsPage.nextCursor,
      } satisfies ProviderIssueDetail;
    });

  const listComments: IssueProviderApi["listComments"] = (input) => {
    const parsed = parseAzureContainer(input.container);
    if (!parsed) {
      return Effect.fail(
        new IssueProviderError({
          provider: PROVIDER_KIND,
          operation: "listComments",
          reason: "failed",
          detail: `Invalid Azure DevOps container "${input.container}".`,
        }),
      );
    }
    return readCommentsPage({
      cwd: input.cwd,
      host: resolveHost(input.host),
      org: parsed.org,
      project: parsed.project,
      number: input.number,
      ...(input.account ? { viewerAccount: input.account } : {}),
      ...(input.cursor ? { cursor: input.cursor } : {}),
      limit: input.limit,
    });
  };

  const listCandidates: IssueProviderApi["listCandidates"] = () =>
    Effect.succeed({ labels: [], assignees: [] } satisfies IssueCandidates);

  const createIssue: IssueProviderApi["createIssue"] = (input) =>
    Effect.gen(function* () {
      const host = resolveHost(input.host);
      const parsed = parseAzureContainer(input.container);
      if (!parsed) {
        return yield* new IssueProviderError({
          provider: PROVIDER_KIND,
          operation: "createIssue",
          reason: "failed",
          detail: `Invalid Azure DevOps container "${input.container}".`,
        });
      }
      let workItemType = input.workItemType?.trim();
      if (!workItemType) {
        const typesPayload = yield* azRest({
          operation: "createIssue.types",
          cwd: input.cwd,
          method: "get",
          url: `${orgBaseUrl(host, parsed.org)}/${encodeURIComponent(parsed.project)}/_apis/wit/workitemtypes?api-version=${REST_API_VERSION}`,
        }).pipe(Effect.catch(() => Effect.succeed(null)));
        const available = new Set(
          (
            (typesPayload as { readonly value?: ReadonlyArray<{ readonly name?: string }> } | null)
              ?.value ?? []
          )
            .map((t) => t.name?.trim())
            .filter((name): name is string => Boolean(name)),
        );
        workItemType =
          ["Issue", "Bug", "Task", "User Story", "Product Backlog Item"].find((candidate) =>
            available.has(candidate),
          ) ?? "Issue";
      }

      const patchOps: Array<{
        readonly op: "add";
        readonly path: string;
        readonly value: unknown;
      }> = [{ op: "add", path: "/fields/System.Title", value: input.title }];
      if (input.body !== undefined) {
        patchOps.push({ op: "add", path: "/fields/System.Description", value: input.body });
        patchOps.push({
          op: "add",
          path: "/multilineFieldsFormat/System.Description",
          value: "Markdown",
        });
      }
      if (input.labels && input.labels.length > 0) {
        patchOps.push({ op: "add", path: "/fields/System.Tags", value: input.labels.join("; ") });
      }
      if (input.assignees && input.assignees.length > 1) {
        return yield* new IssueProviderError({
          provider: PROVIDER_KIND,
          operation: "createIssue",
          reason: "failed",
          detail: "Azure DevOps work items support only one assignee.",
        });
      }
      if (input.assignees && input.assignees.length === 1) {
        patchOps.push({ op: "add", path: "/fields/System.AssignedTo", value: input.assignees[0] });
      }

      const payload = yield* azRest({
        operation: "createIssue",
        cwd: input.cwd,
        method: "post",
        url: `${orgBaseUrl(host, parsed.org)}/${encodeURIComponent(parsed.project)}/_apis/wit/workitems/$${encodeURIComponent(workItemType)}?api-version=${REST_API_VERSION}`,
        body: patchOps,
        contentType: "application/json-patch+json",
      });
      const created = payload as RawAzureWorkItem | null;
      if (!created || typeof created.id !== "number") {
        return yield* new IssueProviderError({
          provider: PROVIDER_KIND,
          operation: "createIssue",
          reason: "failed",
          detail: "Azure DevOps did not return the created work item id.",
        });
      }
      return {
        provider: PROVIDER_KIND,
        host,
        container: `${parsed.org}/${parsed.project}`,
        ...(input.account ? { account: input.account } : {}),
        number: created.id,
        title: input.title,
        url:
          created._links?.html?.href?.trim() ||
          `${orgBaseUrl(host, parsed.org)}/${encodeURIComponent(parsed.project)}/_workitems/edit/${created.id}`,
        state: "open",
      } satisfies IssueCreateResult;
    });

  const comment: IssueProviderApi["comment"] = (input) =>
    Effect.gen(function* () {
      const host = resolveHost(input.host);
      const parsed = parseAzureContainer(input.container);
      if (!parsed) {
        return yield* new IssueProviderError({
          provider: PROVIDER_KIND,
          operation: "comment",
          reason: "failed",
          detail: `Invalid Azure DevOps container "${input.container}".`,
        });
      }
      const payload = yield* azRest({
        operation: "comment",
        cwd: input.cwd,
        method: "post",
        url: `${orgBaseUrl(host, parsed.org)}/${encodeURIComponent(parsed.project)}/_apis/wit/workItems/${input.number}/comments?format=markdown&api-version=${COMMENTS_API_VERSION}`,
        body: { text: input.body },
        contentType: "application/json",
      });
      const created = payload as { readonly id?: number } | null;
      return {
        id: typeof created?.id === "number" ? String(created.id) : null,
        url: null,
      } satisfies IssueCommentResult;
    });

  const updateIssue: IssueProviderApi["updateIssue"] = (input) =>
    Effect.gen(function* () {
      const host = resolveHost(input.host);
      const parsed = parseAzureContainer(input.container);
      if (!parsed) {
        return yield* new IssueProviderError({
          provider: PROVIDER_KIND,
          operation: "updateIssue",
          reason: "failed",
          detail: `Invalid Azure DevOps container "${input.container}".`,
        });
      }
      const patchOps: Array<{
        readonly op: "replace" | "add";
        readonly path: string;
        readonly value: unknown;
      }> = [];
      if (input.title !== undefined) {
        patchOps.push({ op: "replace", path: "/fields/System.Title", value: input.title });
      }
      if (input.body !== undefined) {
        patchOps.push({ op: "replace", path: "/fields/System.Description", value: input.body });
        // Only write Markdown when explicitly requested; legacy Azure DevOps
        // fields default to HTML and converting them to Markdown is irreversible.
        const format = input.bodyFormat ?? "html";
        patchOps.push({
          op: "add",
          path: "/multilineFieldsFormat/System.Description",
          value: format === "markdown" ? "Markdown" : "Html",
        });
      }
      if (input.labels !== undefined) {
        patchOps.push({
          op: "replace",
          path: "/fields/System.Tags",
          value: input.labels.join("; "),
        });
      }
      if (input.assignees !== undefined) {
        if (input.assignees.length > 1) {
          return yield* new IssueProviderError({
            provider: PROVIDER_KIND,
            operation: "updateIssue",
            reason: "failed",
            detail: "Azure DevOps work items support only one assignee.",
          });
        }
        patchOps.push({
          op: "replace",
          path: "/fields/System.AssignedTo",
          value: input.assignees[0] ?? "",
        });
      }
      if (patchOps.length === 0) return;

      yield* azRest({
        operation: "updateIssue",
        cwd: input.cwd,
        method: "patch",
        url: `${orgBaseUrl(host, parsed.org)}/${encodeURIComponent(parsed.project)}/_apis/wit/workitems/${input.number}?api-version=${REST_API_VERSION}`,
        body: patchOps,
        contentType: "application/json-patch+json",
      });
    });

  const updateComment: IssueProviderApi["updateComment"] = (input) =>
    Effect.gen(function* () {
      const host = resolveHost(input.host);
      const parsed = parseAzureContainer(input.container);
      if (!parsed) {
        return yield* new IssueProviderError({
          provider: PROVIDER_KIND,
          operation: "updateComment",
          reason: "failed",
          detail: `Invalid Azure DevOps container "${input.container}".`,
        });
      }
      const format = input.bodyFormat ?? detectAzureBodyFormat(input.body);
      yield* azRest({
        operation: "updateComment",
        cwd: input.cwd,
        method: "patch",
        url: `${orgBaseUrl(host, parsed.org)}/${encodeURIComponent(parsed.project)}/_apis/wit/workItems/${input.number}/comments/${encodeURIComponent(input.commentId)}?format=${format}&api-version=${COMMENTS_API_VERSION}`,
        body: { text: input.body },
        contentType: "application/json",
      });
    });

  const setState: IssueProviderApi["setState"] = (input) =>
    Effect.gen(function* () {
      const host = resolveHost(input.host);
      const parsed = parseAzureContainer(input.container);
      if (!parsed) {
        return yield* new IssueProviderError({
          provider: PROVIDER_KIND,
          operation: "setState",
          reason: "failed",
          detail: `Invalid Azure DevOps container "${input.container}".`,
        });
      }
      // Look up this work item's actual type and its project's workflow state categories
      // so Basic closes to "Done" while Agile closes to "Closed".
      const current = yield* azRest({
        operation: "setState.readType",
        cwd: input.cwd,
        method: "get",
        url: `${orgBaseUrl(host, parsed.org)}/${encodeURIComponent(parsed.project)}/_apis/wit/workitems/${input.number}?fields=System.WorkItemType&api-version=${REST_API_VERSION}`,
      });
      const workItemType =
        typeof (current as RawAzureWorkItem | null)?.fields?.["System.WorkItemType"] === "string"
          ? ((current as RawAzureWorkItem).fields!["System.WorkItemType"] as string)
          : "Issue";
      const states = yield* getWorkItemStates({
        cwd: input.cwd,
        host,
        org: parsed.org,
        project: parsed.project,
        workItemType,
      });
      const nextHostState = pickAzureStateTransition(states, input.state);

      yield* azRest({
        operation: "setState",
        cwd: input.cwd,
        method: "patch",
        url: `${orgBaseUrl(host, parsed.org)}/${encodeURIComponent(parsed.project)}/_apis/wit/workitems/${input.number}?api-version=${REST_API_VERSION}`,
        body: [{ op: "replace", path: "/fields/System.State", value: nextHostState }],
        contentType: "application/json-patch+json",
      });
      return {
        state: input.state,
        stateReason: null,
        hostState: nextHostState,
      } satisfies IssueSetStateResult;
    });

  const setReaction: IssueProviderApi["setReaction"] = () =>
    Effect.fail(
      new IssueProviderError({
        provider: PROVIDER_KIND,
        operation: "setReaction",
        reason: "unsupported",
        detail: "Azure DevOps work items do not support emoji reactions.",
      }),
    );

  return {
    kind: PROVIDER_KIND,
    capabilities: AZURE_DEVOPS_ISSUE_CAPABILITIES,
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
