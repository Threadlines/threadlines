import * as NodeCrypto from "node:crypto";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import {
  ISSUE_LIST_DEFAULT_LIMIT,
  IssueServiceError,
  type IssueCandidates,
  type IssueCandidatesInput,
  type IssueCommentInput,
  type IssueCommentResult,
  type IssueCommentsInput,
  type IssueCommentsPage,
  type IssueContainerSummary,
  type IssueCreateInput,
  type IssueCreateResult,
  type IssueDetail,
  type IssueDetailInput,
  type IssueHostStatus,
  type IssueListEntry,
  type IssueListError,
  type IssueListInput,
  type IssueListResult,
  type IssueProviderKind,
  type IssueReactionInput,
  type IssueRepositoryTarget,
  type IssueSeenSnapshot,
  type IssueSeenUpdateInput,
  type IssueSetStateInput,
  type IssueSetStateResult,
  type IssueUpdateCommentInput,
  type IssueUpdateInput,
  type JiraAuthStatusResult,
  type JiraCredentialsClearInput,
  type JiraCredentialsSaveInput,
  type OrchestrationProjectShell,
  type ProjectId,
} from "@threadlines/contracts";
import {
  canonicalSourceControlHost,
  changeRequestRepositoryName,
  defaultSourceControlHost,
  repositoryHostOf,
  toChangeRequestProviderKind,
} from "@threadlines/shared/sourceControl";

import { ServerConfig } from "../config.ts";
import { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import { BitbucketApi } from "../sourceControl/BitbucketApi.ts";
import { parseAzureContainer } from "./AzureDevOpsIssueProvider.ts";
import { advanceMergedIssueStreams, type MergeStreamSourceState } from "./issuePagination.ts";
import {
  IssuesSeenStore,
  issuesSeenContainerKey,
  makeMemoryIssuesSeenStore,
} from "./IssuesSeenStore.ts";
import { JiraApi } from "./JiraApi.ts";
import {
  IssueProviderRegistry,
  type DiscoveredIssueAccount,
  type DiscoveredIssueContainer,
  type IssueProviderError,
  type ProviderIssueItem,
  type ProviderIssueRepositoryTarget,
} from "./IssueProvider.ts";

const DISCOVERY_CACHE_TTL_MS = 5 * 60_000;
const DETAIL_CACHE_TTL_MS = 15_000;
const DETAIL_CACHE_CAPACITY = 64;
const PAGER_SESSION_TTL_MS = 10 * 60_000;
const PAGER_SESSION_CAPACITY = 64;
const SOURCE_CONCURRENCY = 4;

const BITBUCKET_UNSUPPORTED_DETAIL =
  "Bitbucket Cloud removed its built-in issue tracker in August 2026.";

export interface IssueServiceShape {
  readonly list: (input: IssueListInput) => Effect.Effect<IssueListResult, IssueServiceError>;
  readonly detail: (input: IssueDetailInput) => Effect.Effect<IssueDetail, IssueServiceError>;
  readonly comments: (
    input: IssueCommentsInput,
  ) => Effect.Effect<IssueCommentsPage, IssueServiceError>;
  readonly candidates: (
    input: IssueCandidatesInput,
  ) => Effect.Effect<IssueCandidates, IssueServiceError>;
  readonly create: (input: IssueCreateInput) => Effect.Effect<IssueCreateResult, IssueServiceError>;
  readonly comment: (
    input: IssueCommentInput,
  ) => Effect.Effect<IssueCommentResult, IssueServiceError>;
  readonly update: (input: IssueUpdateInput) => Effect.Effect<void, IssueServiceError>;
  readonly updateComment: (
    input: IssueUpdateCommentInput,
  ) => Effect.Effect<void, IssueServiceError>;
  readonly setState: (
    input: IssueSetStateInput,
  ) => Effect.Effect<IssueSetStateResult, IssueServiceError>;
  readonly setReaction: (input: IssueReactionInput) => Effect.Effect<void, IssueServiceError>;
  readonly subscribeSeen: Stream.Stream<IssueSeenSnapshot, IssueServiceError>;
  readonly updateSeen: (
    input: IssueSeenUpdateInput,
  ) => Effect.Effect<IssueSeenSnapshot, IssueServiceError>;
  readonly jiraStatus: Effect.Effect<JiraAuthStatusResult, IssueServiceError>;
  readonly jiraSaveCredentials: (
    input: JiraCredentialsSaveInput,
  ) => Effect.Effect<JiraAuthStatusResult, IssueServiceError>;
  readonly jiraClearCredentials: (
    input: JiraCredentialsClearInput,
  ) => Effect.Effect<JiraAuthStatusResult, IssueServiceError>;
  /**
   * Drop all cached discovery, container, detail, and pager session state and
   * bump the auth generation so in-flight reads from an earlier account cannot
   * repopulate caches after a sign-in, switch, or sign-out.
   */
  readonly invalidateAuthCaches: Effect.Effect<void>;
}

export class IssueService extends Context.Service<IssueService, IssueServiceShape>()(
  "threadlines/issue/IssueService",
) {}

interface WorkspaceRepoRecord {
  readonly projectId: ProjectId;
  readonly projectTitle: string;
  readonly provider: IssueProviderKind;
  readonly host: string;
  readonly repository: string;
  readonly container: string;
}

interface WorkspaceIndex {
  readonly byRepoKey: ReadonlyMap<string, WorkspaceRepoRecord>;
  readonly hostsByProvider: ReadonlyMap<IssueProviderKind, ReadonlyArray<string>>;
  readonly containersByProviderHost: ReadonlyMap<string, ReadonlyArray<string>>;
  readonly hasBitbucket: boolean;
}

function defaultIssueHost(provider: IssueProviderKind): string {
  if (provider === "jira") return "jira";
  return defaultSourceControlHost(provider) ?? provider;
}

function repoScopeKey(provider: IssueProviderKind, host: string, repository: string): string {
  return `${provider}|${host.toLowerCase()}|${repository.trim().toLowerCase()}`;
}

function accountScopeKey(
  provider: IssueProviderKind,
  host: string,
  account: string | null | undefined,
): string {
  return `${provider}|${host.toLowerCase()}|${(account ?? "").trim().toLowerCase()}`;
}

function detailCacheKey(input: {
  readonly provider: IssueProviderKind;
  readonly host: string;
  readonly container: string;
  readonly number: number;
  readonly account?: string;
}): string {
  return `${input.provider}|${input.host.toLowerCase()}|${(input.account ?? "").toLowerCase()}|${input.container.toLowerCase()}|${input.number}`;
}

function buildWorkspaceIndex(projects: ReadonlyArray<OrchestrationProjectShell>): WorkspaceIndex {
  const byRepoKey = new Map<string, WorkspaceRepoRecord>();
  const hostsByProvider = new Map<IssueProviderKind, Set<string>>();
  const containersByProviderHost = new Map<string, Set<string>>();
  let hasBitbucket = false;

  for (const project of projects) {
    if (project.kind === "general-chat") continue;
    const identity = project.repositoryIdentity;
    const provider = toChangeRequestProviderKind(identity?.provider);
    if (provider === null || provider === "gitea") continue;
    if (provider === "bitbucket") {
      hasBitbucket = true;
    }
    const repository = changeRequestRepositoryName(identity);
    if (repository === null) continue;
    const host =
      canonicalSourceControlHost(repositoryHostOf(identity)) ??
      defaultSourceControlHost(provider) ??
      provider;

    const container =
      provider === "azure-devops"
        ? (() => {
            const parsed = parseAzureContainer(repository);
            return parsed ? `${parsed.org}/${parsed.project}` : repository;
          })()
        : repository;

    const key = repoScopeKey(provider, host, repository);
    if (!byRepoKey.has(key)) {
      byRepoKey.set(key, {
        projectId: project.id,
        projectTitle: project.title,
        provider,
        host,
        repository,
        container,
      });
    }

    const hostSet = hostsByProvider.get(provider) ?? new Set<string>();
    hostSet.add(host);
    hostsByProvider.set(provider, hostSet);

    const phKey = `${provider}|${host.toLowerCase()}`;
    const containerSet = containersByProviderHost.get(phKey) ?? new Set<string>();
    containerSet.add(container);
    containersByProviderHost.set(phKey, containerSet);
  }

  return {
    byRepoKey,
    hostsByProvider: new Map([...hostsByProvider.entries()].map(([k, v]) => [k, [...v]])),
    containersByProviderHost: new Map(
      [...containersByProviderHost.entries()].map(([k, v]) => [k, [...v]]),
    ),
    hasBitbucket,
  };
}

function enrichRepositories(
  provider: IssueProviderKind,
  host: string,
  targets: ReadonlyArray<ProviderIssueRepositoryTarget>,
  workspace: WorkspaceIndex,
): { readonly repositories: ReadonlyArray<IssueRepositoryTarget>; readonly inWorkspace: boolean } {
  let inWorkspace = false;
  const repositories = targets.map((target): IssueRepositoryTarget => {
    const matched = workspace.byRepoKey.get(repoScopeKey(provider, host, target.repository));
    if (matched) {
      inWorkspace = true;
      return {
        repository: target.repository,
        httpsUrl: target.httpsUrl,
        sshUrl: target.sshUrl,
        projectId: matched.projectId,
        projectTitle: matched.projectTitle,
      };
    }
    return {
      repository: target.repository,
      httpsUrl: target.httpsUrl,
      sshUrl: target.sshUrl,
    };
  });
  return { repositories, inWorkspace };
}

function enrichContainer(
  container: DiscoveredIssueContainer,
  workspace: WorkspaceIndex,
): IssueContainerSummary {
  const { repositories, inWorkspace } = enrichRepositories(
    container.provider,
    container.host,
    container.repositories,
    workspace,
  );
  return {
    provider: container.provider,
    host: container.host,
    container: container.container,
    ...(container.account ? { account: container.account } : {}),
    label: container.label,
    openIssueCount: container.openIssueCount,
    viewerWriteAccess: container.viewerWriteAccess,
    repositories,
    inWorkspace,
  };
}

function enrichEntry(item: ProviderIssueItem, workspace: WorkspaceIndex): IssueListEntry {
  const { repositories, inWorkspace } = enrichRepositories(
    item.provider,
    item.host,
    item.repositories,
    workspace,
  );
  return {
    provider: item.provider,
    host: item.host,
    container: item.container,
    ...(item.account ? { account: item.account } : {}),
    number: item.number,
    ...(item.displayKey ? { displayKey: item.displayKey } : {}),
    title: item.title,
    url: item.url,
    state: item.state,
    stateReason: item.stateReason,
    ...(item.hostState ? { hostState: item.hostState } : {}),
    ...(item.workItemType ? { workItemType: item.workItemType } : {}),
    author: item.author,
    assignees: item.assignees,
    labels: item.labels,
    commentCount: item.commentCount,
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
    closedAt: item.closedAt,
    viewerIsAuthor: item.viewerIsAuthor,
    viewerIsAssigned: item.viewerIsAssigned,
    viewerWriteAccess: item.viewerWriteAccess,
    repositories,
    inWorkspace,
  };
}

function asServiceError(operation: string) {
  return (error: IssueProviderError) =>
    new IssueServiceError({
      operation,
      detail: error.detail,
      reason: error.reason,
    });
}

function mapListErrorReason(reason: IssueProviderError["reason"]): IssueListError["reason"] {
  switch (reason) {
    case "missing-tool":
    case "unauthenticated":
    case "rate-limited":
      return reason;
    default:
      return "failed";
  }
}

interface AccountSourceDescriptor {
  readonly id: string;
  readonly provider: IssueProviderKind;
  readonly host: string;
  readonly account?: string;
  readonly maintainedContainers: ReadonlyArray<DiscoveredIssueContainer>;
}

interface PagerSession {
  readonly authGeneration: number;
  readonly createdAtMs: number;
  readonly input: Omit<IssueListInput, "cursor" | "force">;
  readonly descriptors: ReadonlyArray<AccountSourceDescriptor>;
  readonly sources: ReadonlyArray<MergeStreamSourceState<ProviderIssueItem>>;
  readonly seenKeys: ReadonlySet<string>;
  readonly hosts: ReadonlyArray<IssueHostStatus>;
  readonly containers: ReadonlyArray<IssueContainerSummary>;
}

export const make = Effect.fn("makeIssueService")(function* () {
  const config = yield* ServerConfig;
  const registry = yield* IssueProviderRegistry;
  const projections = yield* ProjectionSnapshotQuery;
  const bitbucketApiOption = yield* Effect.serviceOption(BitbucketApi);
  const jiraApiOption = yield* Effect.serviceOption(JiraApi);
  const seenStoreOption = yield* Effect.serviceOption(IssuesSeenStore);
  const seenStore = Option.isSome(seenStoreOption)
    ? seenStoreOption.value
    : yield* makeMemoryIssuesSeenStore();

  let authGeneration = 0;

  // Bounded TTL caches cleared atomically on auth changes.
  let accountsCache: {
    readonly generation: number;
    readonly fetchedAtMs: number;
    readonly accounts: ReadonlyArray<DiscoveredIssueAccount>;
  } | null = null;

  const containersCache = new Map<
    string,
    {
      readonly generation: number;
      readonly fetchedAtMs: number;
      readonly containers: ReadonlyArray<DiscoveredIssueContainer>;
    }
  >();

  const detailCache = new Map<
    string,
    {
      readonly generation: number;
      readonly fetchedAtMs: number;
      readonly detail: IssueDetail;
    }
  >();

  const pagerSessions = new Map<string, PagerSession>();

  const storeDetailCache = (key: string, generation: number, detail: IssueDetail) => {
    if (generation !== authGeneration) return;
    detailCache.delete(key);
    detailCache.set(key, { generation, fetchedAtMs: Date.now(), detail });
    if (detailCache.size > DETAIL_CACHE_CAPACITY) {
      const oldest = detailCache.keys().next().value;
      if (oldest !== undefined) detailCache.delete(oldest);
    }
  };

  const invalidateDetailKey = (input: {
    readonly provider: IssueProviderKind;
    readonly host: string;
    readonly container: string;
    readonly number: number;
    readonly account?: string;
  }) => {
    const targetPrefix = `${input.provider}|${input.host.toLowerCase()}|`;
    const targetSuffix = `|${input.container.toLowerCase()}|${input.number}`;
    for (const key of detailCache.keys()) {
      if (key.startsWith(targetPrefix) && key.endsWith(targetSuffix)) {
        detailCache.delete(key);
      }
    }
    // Also expire active pager sessions so subsequent refreshes reflect mutations.
    pagerSessions.clear();
  };

  const storePagerSession = (session: PagerSession): string => {
    const token = NodeCrypto.randomUUID();
    pagerSessions.set(token, session);
    if (pagerSessions.size > PAGER_SESSION_CAPACITY) {
      const oldest = pagerSessions.keys().next().value;
      if (oldest !== undefined) pagerSessions.delete(oldest);
    }
    return token;
  };

  const invalidateAuthCaches = Effect.gen(function* () {
    authGeneration += 1;
    accountsCache = null;
    containersCache.clear();
    detailCache.clear();
    pagerSessions.clear();
    yield* registry.invalidateAuthCaches;
    yield* seenStore.clearAllAndBumpAuthEpoch.pipe(
      Effect.catch((error) =>
        Effect.logWarning("Failed to persist issue seen watermark reset on auth change", {
          error: error.detail,
        }),
      ),
    );
  });

  const readWorkspaceIndex = (operation: string) =>
    projections.getShellSnapshot().pipe(
      Effect.map((snapshot) => buildWorkspaceIndex(snapshot.projects)),
      Effect.mapError(
        (error) =>
          new IssueServiceError({
            operation,
            detail: error.message,
            reason: "failed",
          }),
      ),
    );

  const discoverAllAccounts = (workspace: WorkspaceIndex, force: boolean) =>
    Effect.gen(function* () {
      const gen = authGeneration;
      const now = Date.now();
      if (
        !force &&
        accountsCache !== null &&
        accountsCache.generation === gen &&
        now - accountsCache.fetchedAtMs < DISCOVERY_CACHE_TTL_MS
      ) {
        return accountsCache.accounts;
      }

      const perProvider = yield* Effect.forEach(
        registry.all,
        (provider) =>
          provider
            .discoverAccounts({
              cwd: config.cwd,
              workspaceHosts: workspace.hostsByProvider.get(provider.kind) ?? [],
            })
            .pipe(
              Effect.catch((error) =>
                Effect.succeed<ReadonlyArray<DiscoveredIssueAccount>>([
                  {
                    provider: provider.kind,
                    host: defaultIssueHost(provider.kind),
                    account: null,
                    status:
                      error.reason === "missing-tool"
                        ? "missing-tool"
                        : error.reason === "unauthenticated"
                          ? "unauthenticated"
                          : "failed",
                    detail: error.detail,
                  },
                ]),
              ),
            ),
        { concurrency: SOURCE_CONCURRENCY },
      );

      const accounts: DiscoveredIssueAccount[] = perProvider.flat();

      // Surface Bitbucket cleanly as unsupported when the user has a Bitbucket
      // project in the workspace or Bitbucket credentials configured.
      let bitbucketAccount: string | null = null;
      let bitbucketConfigured = workspace.hasBitbucket;
      if (Option.isSome(bitbucketApiOption)) {
        const bbAuth = yield* bitbucketApiOption.value.probeAuth.pipe(
          Effect.catch(() => Effect.succeed(null)),
        );
        if (bbAuth && bbAuth.status === "authenticated") {
          bitbucketConfigured = true;
          bitbucketAccount = Option.getOrNull(bbAuth.account);
        }
      }
      if (bitbucketConfigured) {
        accounts.push({
          provider: "bitbucket",
          host: "bitbucket.org",
          account: bitbucketAccount,
          status: "unsupported",
          detail: BITBUCKET_UNSUPPORTED_DETAIL,
        });
      }

      if (gen === authGeneration) {
        accountsCache = { generation: gen, fetchedAtMs: Date.now(), accounts };
      }
      return accounts;
    });

  const discoverContainersForAccount = (input: {
    readonly account: DiscoveredIssueAccount;
    readonly workspace: WorkspaceIndex;
    readonly force: boolean;
  }): Effect.Effect<{
    readonly containers: ReadonlyArray<DiscoveredIssueContainer>;
    readonly error: IssueListError | null;
  }> =>
    Effect.gen(function* () {
      const provider = registry.get(input.account.provider);
      if (!provider || input.account.status !== "ready") {
        return { containers: [], error: null };
      }
      const gen = authGeneration;
      const cacheKey = accountScopeKey(
        input.account.provider,
        input.account.host,
        input.account.account,
      );
      const cached = containersCache.get(cacheKey);
      if (
        !input.force &&
        cached &&
        cached.generation === gen &&
        Date.now() - cached.fetchedAtMs < DISCOVERY_CACHE_TTL_MS
      ) {
        return { containers: cached.containers, error: null };
      }

      const workspaceContainers =
        input.workspace.containersByProviderHost.get(
          `${input.account.provider}|${input.account.host.toLowerCase()}`,
        ) ?? [];

      const result = yield* provider
        .discoverMaintainedContainers({
          cwd: config.cwd,
          host: input.account.host,
          ...(input.account.account ? { account: input.account.account } : {}),
          workspaceContainers,
        })
        .pipe(Effect.result);

      if (result._tag === "Failure") {
        return {
          containers: [],
          error: {
            provider: input.account.provider,
            host: input.account.host,
            container: null,
            ...(input.account.account ? { account: input.account.account } : {}),
            reason: mapListErrorReason(result.failure.reason),
            detail: result.failure.detail,
          },
        };
      }

      if (gen === authGeneration) {
        containersCache.set(cacheKey, {
          generation: gen,
          fetchedAtMs: Date.now(),
          containers: result.success,
        });
      }
      return { containers: result.success, error: null };
    });

  const requireProvider = (operation: string, providerKind: IssueProviderKind) => {
    if (providerKind === "bitbucket") {
      return Effect.fail(
        new IssueServiceError({
          operation,
          reason: "unsupported",
          detail: BITBUCKET_UNSUPPORTED_DETAIL,
        }),
      );
    }
    if (providerKind === "gitea") {
      return Effect.fail(
        new IssueServiceError({
          operation,
          reason: "unsupported",
          detail: "Gitea and Forgejo issues are not supported yet.",
        }),
      );
    }
    const provider = registry.get(providerKind);
    if (provider === null) {
      return Effect.fail(
        new IssueServiceError({
          operation,
          reason: "unsupported",
          detail: `Issues are not supported for provider "${providerKind}".`,
        }),
      );
    }
    return Effect.succeed(provider);
  };

  const requireCapability = (
    operation: string,
    allowed: boolean,
    detail: string,
  ): Effect.Effect<void, IssueServiceError> =>
    allowed
      ? Effect.void
      : Effect.fail(new IssueServiceError({ operation, reason: "unsupported", detail }));

  const list: IssueServiceShape["list"] = Effect.fn("IssueService.list")(function* (input) {
    const workspace = yield* readWorkspaceIndex("list");
    const limit = input.limit ?? ISSUE_LIST_DEFAULT_LIMIT;
    const sort = input.sort ?? "updated";
    const force = input.force === true;

    // Continuation page from a stored lossless merge session.
    if (input.cursor && !force) {
      const session = pagerSessions.get(input.cursor);
      if (
        !session ||
        session.authGeneration !== authGeneration ||
        Date.now() - session.createdAtMs > PAGER_SESSION_TTL_MS
      ) {
        return yield* new IssueServiceError({
          operation: "list",
          reason: "expired-cursor",
          detail: "This issue page expired. Refresh the list to continue.",
        });
      }
      const descriptorById = new Map(session.descriptors.map((d) => [d.id, d]));
      const partialErrors: IssueListError[] = [];
      const step = yield* advanceMergedIssueStreams({
        sources: session.sources,
        seenKeys: session.seenKeys,
        sort: session.input.sort ?? "updated",
        limit,
        concurrency: SOURCE_CONCURRENCY,
        fetchNext: (sourceId, providerCursor) => {
          const desc = descriptorById.get(sourceId);
          const provider = desc ? registry.get(desc.provider) : null;
          if (!desc || !provider) {
            return Effect.succeed({ items: [], nextCursor: null });
          }
          const workspaceContainers = desc.maintainedContainers
            .filter((container) => enrichContainer(container, workspace).inWorkspace)
            .map((container) => container.container);
          return provider
            .listIssues({
              cwd: config.cwd,
              host: desc.host,
              ...(desc.account ? { account: desc.account } : {}),
              scope: session.input.scope,
              state: session.input.state,
              maintainedContainers: desc.maintainedContainers,
              ...(workspaceContainers.length > 0
                ? { alwaysIncludeContainers: workspaceContainers }
                : {}),
              ...(session.input.container ? { container: session.input.container } : {}),
              ...(session.input.query ? { query: session.input.query } : {}),
              ...(session.input.labels ? { labels: session.input.labels } : {}),
              ...(session.input.assignee ? { assignee: session.input.assignee } : {}),
              ...(session.input.author ? { author: session.input.author } : {}),
              sort: session.input.sort ?? "updated",
              limit,
              cursor: providerCursor,
            })
            .pipe(
              Effect.map((page) => {
                for (const err of page.errors ?? []) {
                  partialErrors.push({
                    provider: desc.provider,
                    host: desc.host,
                    container: err.container ?? session.input.container ?? null,
                    ...(desc.account ? { account: desc.account } : {}),
                    reason: mapListErrorReason(err.reason),
                    detail: err.detail,
                  });
                }
                return session.input.workspaceOnly === true
                  ? {
                      ...page,
                      items: page.items.filter((item) => enrichEntry(item, workspace).inWorkspace),
                    }
                  : page;
              }),
            );
        },
      });

      const entries = step.items.map((item) => enrichEntry(item, workspace));
      const errors: IssueListError[] = [
        ...partialErrors,
        ...step.errors.flatMap(({ sourceId, error }) => {
          const desc = descriptorById.get(sourceId);
          return desc
            ? [
                {
                  provider: desc.provider,
                  host: desc.host,
                  container: session.input.container ?? null,
                  ...(desc.account ? { account: desc.account } : {}),
                  reason: mapListErrorReason(error.reason),
                  detail: error.detail,
                },
              ]
            : [];
        }),
      ];

      const nextCursor = step.hasMore
        ? storePagerSession({
            ...session,
            createdAtMs: Date.now(),
            sources: step.sources,
            seenKeys: step.seenKeys,
          })
        : null;

      return {
        entries,
        containers: session.containers,
        hosts: session.hosts,
        nextCursor,
        hasMore: step.hasMore,
        errors,
      } satisfies IssueListResult;
    }

    // First page: discover all accounts and writable containers across all providers.
    const accounts = yield* discoverAllAccounts(workspace, force);
    const hosts: ReadonlyArray<IssueHostStatus> = accounts.map((acc) => ({
      provider: acc.provider,
      host: acc.host,
      account: acc.account,
      status: acc.status,
      detail: acc.detail,
    }));

    const readyAccounts = accounts.filter((acc) => acc.status === "ready");
    const discoveryErrors: IssueListError[] = [];

    // Discover maintained containers for every ready account (so the repository filter
    // and Create Issue dialog always have the complete writable set).
    const containerReads = yield* Effect.forEach(
      readyAccounts,
      (account) =>
        discoverContainersForAccount({ account, workspace, force }).pipe(
          Effect.map((result) => ({ account, ...result })),
        ),
      { concurrency: SOURCE_CONCURRENCY },
    );

    const allEnrichedContainers: IssueContainerSummary[] = [];
    const descriptors: AccountSourceDescriptor[] = [];

    for (const read of containerReads) {
      if (read.error) {
        discoveryErrors.push(read.error);
      }
      for (const container of read.containers) {
        allEnrichedContainers.push(enrichContainer(container, workspace));
      }

      // Narrow active query sources by caller filters (provider, host, account).
      if (input.provider && read.account.provider !== input.provider) continue;
      if (
        input.host &&
        read.account.host.toLowerCase() !==
          (canonicalSourceControlHost(input.host) ?? input.host.trim().toLowerCase())
      ) {
        continue;
      }
      if (
        input.account &&
        (read.account.account ?? "").toLowerCase() !== input.account.trim().toLowerCase()
      ) {
        continue;
      }

      const filteredMaintained =
        input.workspaceOnly === true
          ? read.containers.filter((container) => enrichContainer(container, workspace).inWorkspace)
          : read.containers;

      descriptors.push({
        id: accountScopeKey(read.account.provider, read.account.host, read.account.account),
        provider: read.account.provider,
        host: read.account.host,
        ...(read.account.account ? { account: read.account.account } : {}),
        maintainedContainers: filteredMaintained,
      });
    }

    // Sort containers alphabetically for stable filter/create menus.
    const sortedContainers = allEnrichedContainers.toSorted(
      (a, b) =>
        Number(b.inWorkspace) - Number(a.inWorkspace) ||
        a.label.localeCompare(b.label) ||
        a.host.localeCompare(b.host),
    );

    if (descriptors.length === 0) {
      return {
        entries: [],
        containers: sortedContainers,
        hosts,
        nextCursor: null,
        hasMore: false,
        errors: discoveryErrors,
      } satisfies IssueListResult;
    }

    const descriptorById = new Map(descriptors.map((d) => [d.id, d]));
    const initialSources: ReadonlyArray<MergeStreamSourceState<ProviderIssueItem>> =
      descriptors.map((desc) => ({
        id: desc.id,
        cursor: null,
        exhausted: false,
        buffer: [],
      }));

    const partialErrors: IssueListError[] = [];
    const step = yield* advanceMergedIssueStreams({
      sources: initialSources,
      seenKeys: new Set(),
      sort,
      limit,
      concurrency: SOURCE_CONCURRENCY,
      fetchNext: (sourceId, providerCursor) => {
        const desc = descriptorById.get(sourceId);
        const provider = desc ? registry.get(desc.provider) : null;
        if (!desc || !provider) {
          return Effect.succeed({ items: [], nextCursor: null });
        }
        const workspaceContainers = desc.maintainedContainers
          .filter((container) => enrichContainer(container, workspace).inWorkspace)
          .map((container) => container.container);
        return provider
          .listIssues({
            cwd: config.cwd,
            host: desc.host,
            ...(desc.account ? { account: desc.account } : {}),
            scope: input.scope,
            state: input.state,
            maintainedContainers: desc.maintainedContainers,
            ...(workspaceContainers.length > 0
              ? { alwaysIncludeContainers: workspaceContainers }
              : {}),
            ...(input.container ? { container: input.container } : {}),
            ...(input.query ? { query: input.query } : {}),
            ...(input.labels ? { labels: input.labels } : {}),
            ...(input.assignee ? { assignee: input.assignee } : {}),
            ...(input.author ? { author: input.author } : {}),
            sort,
            limit,
            cursor: providerCursor,
          })
          .pipe(
            Effect.map((page) => {
              for (const err of page.errors ?? []) {
                partialErrors.push({
                  provider: desc.provider,
                  host: desc.host,
                  container: err.container ?? input.container ?? null,
                  ...(desc.account ? { account: desc.account } : {}),
                  reason: mapListErrorReason(err.reason),
                  detail: err.detail,
                });
              }
              return input.workspaceOnly === true
                ? {
                    ...page,
                    items: page.items.filter((item) => enrichEntry(item, workspace).inWorkspace),
                  }
                : page;
            }),
          );
      },
    });

    const entries = step.items.map((item) => enrichEntry(item, workspace));

    const listErrors: IssueListError[] = [
      ...discoveryErrors,
      ...partialErrors,
      ...step.errors.flatMap(({ sourceId, error }) => {
        const desc = descriptorById.get(sourceId);
        return desc
          ? [
              {
                provider: desc.provider,
                host: desc.host,
                container: input.container ?? null,
                ...(desc.account ? { account: desc.account } : {}),
                reason: mapListErrorReason(error.reason),
                detail: error.detail,
              },
            ]
          : [];
      }),
    ];

    const { cursor: _cursor, force: _force, ...restInput } = input;
    const nextCursor = step.hasMore
      ? storePagerSession({
          authGeneration,
          createdAtMs: Date.now(),
          input: restInput,
          descriptors,
          sources: step.sources,
          seenKeys: step.seenKeys,
          hosts,
          containers: sortedContainers,
        })
      : null;

    return {
      entries,
      containers: sortedContainers,
      hosts,
      nextCursor,
      hasMore: step.hasMore,
      errors: listErrors,
    } satisfies IssueListResult;
  });

  const detail: IssueServiceShape["detail"] = Effect.fn("IssueService.detail")(function* (input) {
    const provider = yield* requireProvider("detail", input.provider);
    const host = canonicalSourceControlHost(input.host) ?? input.host.trim().toLowerCase();
    const key = detailCacheKey({
      provider: input.provider,
      host,
      container: input.container,
      number: input.number,
      ...(input.account ? { account: input.account } : {}),
    });
    const gen = authGeneration;
    const cached = detailCache.get(key);
    if (
      input.force !== true &&
      cached &&
      cached.generation === gen &&
      Date.now() - cached.fetchedAtMs < DETAIL_CACHE_TTL_MS
    ) {
      return cached.detail;
    }

    const [workspace, rawDetail] = yield* Effect.all(
      [
        readWorkspaceIndex("detail"),
        provider
          .getIssue({
            cwd: config.cwd,
            host,
            ...(input.account ? { account: input.account } : {}),
            container: input.container,
            number: input.number,
          })
          .pipe(Effect.mapError(asServiceError("detail"))),
      ],
      { concurrency: 2 },
    );

    const enrichedBase = enrichEntry(rawDetail, workspace);
    const result: IssueDetail = {
      ...enrichedBase,
      body: rawDetail.body,
      bodyFormat: rawDetail.bodyFormat,
      ...(rawDetail.bodyEditable !== undefined ? { bodyEditable: rawDetail.bodyEditable } : {}),
      viewer: {
        canWrite: rawDetail.canWrite,
        writeAccess: rawDetail.viewerWriteAccess,
        canManage: rawDetail.canManage,
        canComment: rawDetail.canComment,
      },
      capabilities: provider.capabilities,
      linkedPullRequests: rawDetail.linkedPullRequests,
      reactions: rawDetail.reactions,
      comments: rawDetail.comments,
      commentsHasMore: rawDetail.commentsHasMore,
      commentsNextCursor: rawDetail.commentsNextCursor,
    };

    storeDetailCache(key, gen, result);
    return result;
  });

  const comments: IssueServiceShape["comments"] = Effect.fn("IssueService.comments")(
    function* (input) {
      const provider = yield* requireProvider("comments", input.provider);
      const host = canonicalSourceControlHost(input.host) ?? input.host.trim().toLowerCase();
      return yield* provider
        .listComments({
          cwd: config.cwd,
          host,
          ...(input.account ? { account: input.account } : {}),
          container: input.container,
          number: input.number,
          ...(input.cursor ? { cursor: input.cursor } : {}),
          limit: input.limit ?? 50,
        })
        .pipe(Effect.mapError(asServiceError("comments")));
    },
  );

  const candidates: IssueServiceShape["candidates"] = Effect.fn("IssueService.candidates")(
    function* (input) {
      const provider = yield* requireProvider("candidates", input.provider);
      const host = canonicalSourceControlHost(input.host) ?? input.host.trim().toLowerCase();
      return yield* provider
        .listCandidates({
          cwd: config.cwd,
          host,
          ...(input.account ? { account: input.account } : {}),
          container: input.container,
          ...(input.query ? { query: input.query } : {}),
        })
        .pipe(Effect.mapError(asServiceError("candidates")));
    },
  );

  const create: IssueServiceShape["create"] = Effect.fn("IssueService.create")(function* (input) {
    const provider = yield* requireProvider("create", input.provider);
    yield* requireCapability(
      "create",
      provider.capabilities.create,
      "This host does not support creating issues from Threadlines.",
    );
    const host = canonicalSourceControlHost(input.host) ?? input.host.trim().toLowerCase();
    const created = yield* provider
      .createIssue({
        cwd: config.cwd,
        host,
        ...(input.account ? { account: input.account } : {}),
        container: input.container,
        title: input.title,
        ...(input.body !== undefined ? { body: input.body } : {}),
        ...(input.labels ? { labels: input.labels } : {}),
        ...(input.assignees ? { assignees: input.assignees } : {}),
        ...(input.workItemType ? { workItemType: input.workItemType } : {}),
      })
      .pipe(Effect.mapError(asServiceError("create")));
    pagerSessions.clear();
    containersCache.clear();
    return created;
  });

  const comment: IssueServiceShape["comment"] = Effect.fn("IssueService.comment")(
    function* (input) {
      const provider = yield* requireProvider("comment", input.provider);
      yield* requireCapability(
        "comment",
        provider.capabilities.comment,
        "This host does not support commenting on issues.",
      );
      const host = canonicalSourceControlHost(input.host) ?? input.host.trim().toLowerCase();
      const result = yield* provider
        .comment({
          cwd: config.cwd,
          host,
          ...(input.account ? { account: input.account } : {}),
          container: input.container,
          number: input.number,
          body: input.body,
        })
        .pipe(Effect.mapError(asServiceError("comment")));
      invalidateDetailKey({ ...input, host });
      return result;
    },
  );

  const update: IssueServiceShape["update"] = Effect.fn("IssueService.update")(function* (input) {
    const provider = yield* requireProvider("update", input.provider);
    if (input.title !== undefined || input.body !== undefined) {
      yield* requireCapability(
        "update",
        provider.capabilities.editIssue,
        "This host does not support editing issues.",
      );
    }
    if (input.labels !== undefined) {
      yield* requireCapability(
        "update",
        provider.capabilities.labels,
        "This host does not support editing issue labels.",
      );
    }
    if (input.assignees !== undefined) {
      yield* requireCapability(
        "update",
        provider.capabilities.assignees,
        "This host does not support editing issue assignees.",
      );
    }
    const host = canonicalSourceControlHost(input.host) ?? input.host.trim().toLowerCase();
    yield* provider
      .updateIssue({
        cwd: config.cwd,
        host,
        ...(input.account ? { account: input.account } : {}),
        container: input.container,
        number: input.number,
        ...(input.title !== undefined ? { title: input.title } : {}),
        ...(input.body !== undefined ? { body: input.body } : {}),
        ...(input.bodyFormat !== undefined ? { bodyFormat: input.bodyFormat } : {}),
        ...(input.labels !== undefined ? { labels: input.labels } : {}),
        ...(input.assignees !== undefined ? { assignees: input.assignees } : {}),
      })
      .pipe(Effect.mapError(asServiceError("update")));
    invalidateDetailKey({ ...input, host });
  });

  const updateComment: IssueServiceShape["updateComment"] = Effect.fn("IssueService.updateComment")(
    function* (input) {
      const provider = yield* requireProvider("updateComment", input.provider);
      yield* requireCapability(
        "updateComment",
        provider.capabilities.editComment,
        "This host does not support editing issue comments.",
      );
      const host = canonicalSourceControlHost(input.host) ?? input.host.trim().toLowerCase();
      yield* provider
        .updateComment({
          cwd: config.cwd,
          host,
          ...(input.account ? { account: input.account } : {}),
          container: input.container,
          number: input.number,
          commentId: input.commentId,
          body: input.body,
          ...(input.bodyFormat !== undefined ? { bodyFormat: input.bodyFormat } : {}),
        })
        .pipe(Effect.mapError(asServiceError("updateComment")));
      invalidateDetailKey({ ...input, host });
    },
  );

  const setState: IssueServiceShape["setState"] = Effect.fn("IssueService.setState")(
    function* (input) {
      const provider = yield* requireProvider("setState", input.provider);
      yield* requireCapability(
        "setState",
        provider.capabilities.closeReopen,
        "This host does not support closing or reopening issues.",
      );
      const host = canonicalSourceControlHost(input.host) ?? input.host.trim().toLowerCase();
      const result = yield* provider
        .setState({
          cwd: config.cwd,
          host,
          ...(input.account ? { account: input.account } : {}),
          container: input.container,
          number: input.number,
          state: input.state,
          ...(input.stateReason !== undefined ? { stateReason: input.stateReason } : {}),
        })
        .pipe(Effect.mapError(asServiceError("setState")));
      invalidateDetailKey({ ...input, host });
      containersCache.clear();
      return result;
    },
  );

  const setReaction: IssueServiceShape["setReaction"] = Effect.fn("IssueService.setReaction")(
    function* (input) {
      const provider = yield* requireProvider("setReaction", input.provider);
      yield* requireCapability(
        "setReaction",
        provider.capabilities.reactions,
        "This host does not support reactions on issues.",
      );
      const host = canonicalSourceControlHost(input.host) ?? input.host.trim().toLowerCase();
      yield* provider
        .setReaction({
          cwd: config.cwd,
          host,
          ...(input.account ? { account: input.account } : {}),
          container: input.container,
          number: input.number,
          ...(input.subjectId !== undefined ? { subjectId: input.subjectId } : {}),
          content: input.content,
          reacted: input.reacted,
        })
        .pipe(Effect.mapError(asServiceError("setReaction")));
      invalidateDetailKey({ ...input, host });
    },
  );

  const updateSeen: IssueServiceShape["updateSeen"] = Effect.fn("IssueService.updateSeen")(
    function* (input) {
      let authoritativeContainerKeys: ReadonlySet<string> | null = null;
      if (input.pruneRemovedWorkspaceRepos === true) {
        const workspace = yield* readWorkspaceIndex("updateSeen");
        const keys = new Set<string>();
        for (const repo of workspace.byRepoKey.values()) {
          if (
            repo.provider === "bitbucket" ||
            repo.provider === "gitea" ||
            repo.provider === "unknown"
          )
            continue;
          keys.add(
            issuesSeenContainerKey({
              provider: repo.provider,
              host: repo.host,
              container: repo.container,
            }),
          );
        }
        authoritativeContainerKeys = keys;
      }
      return yield* seenStore
        .update({
          authEpoch: input.authEpoch,
          upserts: input.upserts,
          authoritativeContainerKeys,
        })
        .pipe(
          Effect.mapError(
            (error) =>
              new IssueServiceError({
                operation: "updateSeen",
                reason: "failed",
                detail: error.detail,
              }),
          ),
        );
    },
  );

  const requireJiraApi = (operation: string) =>
    Option.isSome(jiraApiOption)
      ? Effect.succeed(jiraApiOption.value)
      : Effect.fail(
          new IssueServiceError({
            operation,
            reason: "unsupported",
            detail: "Jira Cloud is not enabled on this server.",
          }),
        );

  const jiraStatus: IssueServiceShape["jiraStatus"] = Effect.gen(function* () {
    if (Option.isNone(jiraApiOption)) {
      return { sites: [] } satisfies JiraAuthStatusResult;
    }
    return yield* jiraApiOption.value.getStatus;
  });

  const jiraSaveCredentials: IssueServiceShape["jiraSaveCredentials"] = Effect.fn(
    "IssueService.jiraSaveCredentials",
  )(function* (input) {
    const jiraApi = yield* requireJiraApi("jiraSaveCredentials");
    const status = yield* jiraApi.saveCredentials(input);
    yield* invalidateAuthCaches;
    return status;
  });

  const jiraClearCredentials: IssueServiceShape["jiraClearCredentials"] = Effect.fn(
    "IssueService.jiraClearCredentials",
  )(function* (input) {
    const jiraApi = yield* requireJiraApi("jiraClearCredentials");
    const status = yield* jiraApi.clearCredentials(input);
    yield* invalidateAuthCaches;
    return status;
  });

  return {
    list,
    detail,
    comments,
    candidates,
    create,
    comment,
    update,
    updateComment,
    setState,
    setReaction,
    subscribeSeen: seenStore.changes,
    updateSeen,
    jiraStatus,
    jiraSaveCredentials,
    jiraClearCredentials,
    invalidateAuthCaches,
  } satisfies IssueServiceShape;
});

export const layer = Layer.effect(IssueService, make());
