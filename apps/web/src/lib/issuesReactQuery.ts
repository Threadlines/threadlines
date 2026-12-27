import type {
  EnvironmentId,
  IssueCandidatesInput,
  IssueCommentInput,
  IssueCreateInput,
  IssueListInput,
  IssueListResult,
  IssueReactionInput,
  IssueRef,
  IssueSeenSnapshot,
  IssueSetStateInput,
  IssueUpdateCommentInput,
  IssueUpdateInput,
  JiraCredentialsClearInput,
  JiraCredentialsSaveInput,
} from "@threadlines/contracts";
import {
  canonicalSourceControlHost,
  toChangeRequestProviderKind,
} from "@threadlines/shared/sourceControl";
import {
  mutationOptions,
  queryOptions,
  useQueries,
  useQueryClient,
  type Query,
  type QueryClient,
} from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { create } from "zustand";
import { useShallow } from "zustand/react/shallow";

import { resolveEnvironmentOptionLabel } from "~/components/BranchToolbar.logic";
import {
  mergeIssueListResults,
  type IssueEntry,
  type ScopedIssueContainer,
  type ScopedIssueHostStatus,
  type ScopedIssueListError,
} from "~/components/issues/issues.logic";
import { useIssueTabsStore } from "~/components/issues/issueTabsStore";
import { ensureEnvironmentApi } from "~/environmentApi";
import { usePrimaryEnvironmentDescriptor, usePrimaryEnvironmentId } from "~/environments/primary";
import {
  useSavedEnvironmentRegistryStore,
  useSavedEnvironmentRuntimeStore,
} from "~/environments/runtime";
import {
  extractWorkspaceIssueActivity,
  hasUnreadWorkspaceIssueActivity,
  useIssuesUnreadStore,
  type ApplyServerSnapshotResult,
  type WorkspaceContainerActivity,
} from "~/lib/issuesUnreadStore";
import { orderPullRequestEnvironments } from "~/lib/pullRequestsReactQuery";
import { type AppState, selectWorkspaceProjectsAcrossEnvironments, useStore } from "~/store";

const ISSUE_LIST_STALE_TIME_MS = 30_000;
/** Kept long enough that coming back to the page shows its rows at once. */
const ISSUE_LIST_GC_TIME_MS = 30 * 60_000;
const ISSUE_DETAIL_STALE_TIME_MS = 15_000;
const ISSUE_DETAIL_GC_TIME_MS = 15 * 60_000;
const WORKSPACE_ISSUE_ACTIVITY_STALE_TIME_MS = 60_000;

/** Background polling cadence for local workspace issue unread activity (matches PRs). */
export const ISSUE_ACTIVITY_REFETCH_INTERVAL_MS = 300_000;

export const WORKSPACE_ISSUES_ACTIVITY_LIST_INPUT: Omit<IssueListInput, "cursor" | "force"> = {
  scope: "maintained",
  state: "open",
  workspaceOnly: true,
  sort: "updated",
  limit: 20,
};

/**
 * Monotonic revision bumped whenever source control credentials change so any
 * held Load-More continuation pages or in-flight requests from an earlier
 * account are discarded immediately across every mounted client surface.
 */
const useIssueAuthEpochStore = create<{
  readonly global: number;
  readonly byEnvironment: Readonly<Record<string, number>>;
  readonly bump: (environmentId: EnvironmentId | null | undefined) => void;
}>((set) => ({
  global: 0,
  byEnvironment: {},
  bump: (environmentId) =>
    set((state) => {
      if (!environmentId) {
        return { global: state.global + 1, byEnvironment: {} };
      }
      return {
        byEnvironment: {
          ...state.byEnvironment,
          [environmentId]: (state.byEnvironment[environmentId] ?? 0) + 1,
        },
      };
    }),
}));

export function evictIssueQueriesForEnvironment(
  queryClient: QueryClient,
  environmentId: EnvironmentId | null | undefined,
  options?: { readonly skipClearUnread?: boolean },
): void {
  useIssueAuthEpochStore.getState().bump(environmentId);
  useIssueTabsStore.getState().clearForEnvironment(environmentId);
  if (options?.skipClearUnread !== true) {
    useIssuesUnreadStore.getState().clearForEnvironment(environmentId);
  }
  const predicate = (query: Query) => {
    const key = query.queryKey;
    if (!Array.isArray(key) || key[0] !== "issues") return false;
    if (!environmentId) return true;
    return key[2] === environmentId;
  };
  queryClient.removeQueries({ type: "inactive", predicate });
  void queryClient.resetQueries({ type: "active", predicate }, { cancelRefetch: true });
}

function normalizedHostKey(host: string): string {
  return canonicalSourceControlHost(host) ?? host.trim().toLowerCase();
}

function stableListInputKey(input: Omit<IssueListInput, "cursor" | "force">): string {
  return JSON.stringify({
    scope: input.scope,
    state: input.state,
    query: input.query?.trim() ?? "",
    provider: input.provider ?? "",
    host: input.host ? normalizedHostKey(input.host) : "",
    account: input.account?.trim().toLowerCase() ?? "",
    container: input.container?.trim().toLowerCase() ?? "",
    labels: input.labels ? [...input.labels].map((l) => l.toLowerCase()).toSorted() : [],
    assignee: input.assignee?.trim().toLowerCase() ?? "",
    author: input.author?.trim().toLowerCase() ?? "",
    workspaceOnly: input.workspaceOnly === true,
    sort: input.sort ?? "updated",
    limit: input.limit ?? 50,
  });
}

export const issueQueryKeys = {
  all: ["issues"] as const,
  list: (environmentId: EnvironmentId, input: Omit<IssueListInput, "cursor" | "force">) =>
    ["issues", "list", environmentId, stableListInputKey(input)] as const,
  detail: (environmentId: EnvironmentId, ref: IssueRef) =>
    [
      "issues",
      "detail",
      environmentId,
      ref.provider,
      normalizedHostKey(ref.host),
      (ref.account ?? "").trim().toLowerCase(),
      ref.container.trim().toLowerCase(),
      ref.number,
    ] as const,
  candidates: (environmentId: EnvironmentId, input: IssueCandidatesInput) =>
    [
      "issues",
      "candidates",
      environmentId,
      input.provider,
      normalizedHostKey(input.host),
      (input.account ?? "").trim().toLowerCase(),
      input.container.trim().toLowerCase(),
      input.query?.trim().toLowerCase() ?? "",
    ] as const,
  jiraStatus: (environmentId: EnvironmentId) => ["issues", "jiraStatus", environmentId] as const,
};

export interface IssueEnvironment {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly supportsSeenSync?: boolean;
  readonly supportsJira?: boolean;
  readonly supportsGitea?: boolean;
}

export function useIssueEnvironments(): readonly IssueEnvironment[] {
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const primaryDescriptor = usePrimaryEnvironmentDescriptor();
  const primarySupported = primaryDescriptor?.capabilities.issues === true;
  const primarySeenSync = primaryDescriptor?.capabilities.issuesSeenSync === true;
  const primaryJira = primaryDescriptor?.capabilities.issuesJira === true;
  const primaryGitea = primaryDescriptor?.capabilities.issuesGitea === true;
  const primaryLabel = primaryDescriptor?.label ?? null;
  const savedEnvironmentsById = useSavedEnvironmentRegistryStore((state) => state.byId);
  const savedEnvironmentRuntimeById = useSavedEnvironmentRuntimeStore((state) => state.byId);

  return useMemo(() => {
    const primary: IssueEnvironment | null =
      primaryEnvironmentId && primarySupported
        ? {
            environmentId: primaryEnvironmentId,
            label: resolveEnvironmentOptionLabel({
              isPrimary: true,
              environmentId: primaryEnvironmentId,
              runtimeLabel: primaryLabel,
            }),
            supportsSeenSync: primarySeenSync,
            supportsJira: primaryJira,
            supportsGitea: primaryGitea,
          }
        : null;
    const others: IssueEnvironment[] = [];
    const seen = new Set<EnvironmentId>();
    if (primary) seen.add(primary.environmentId);

    for (const environmentId of Object.keys(savedEnvironmentRuntimeById) as EnvironmentId[]) {
      if (seen.has(environmentId)) continue;
      const runtime = savedEnvironmentRuntimeById[environmentId];
      if (!runtime || runtime.connectionState !== "connected") continue;
      const descriptor = runtime.descriptor;
      if (!descriptor || descriptor.capabilities.issues !== true) continue;
      seen.add(environmentId);
      others.push({
        environmentId,
        label: resolveEnvironmentOptionLabel({
          isPrimary: false,
          environmentId,
          runtimeLabel: descriptor.label,
          savedLabel: savedEnvironmentsById[environmentId]?.label ?? null,
        }),
        supportsSeenSync: descriptor.capabilities.issuesSeenSync === true,
        supportsJira: descriptor.capabilities.issuesJira === true,
        supportsGitea: descriptor.capabilities.issuesGitea === true,
      });
    }

    return orderPullRequestEnvironments({ primary, others });
  }, [
    primaryEnvironmentId,
    primaryGitea,
    primaryJira,
    primaryLabel,
    primarySeenSync,
    primarySupported,
    savedEnvironmentRuntimeById,
    savedEnvironmentsById,
  ]);
}

export interface IssueEnvironmentFailure {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly message: string;
}

export function issueListFirstPageQueryOptions(input: {
  readonly environmentId: EnvironmentId;
  readonly listInput: Omit<IssueListInput, "cursor" | "force">;
  readonly staleTimeMs?: number;
  readonly refetchIntervalMs?: number | false;
  readonly refetchOnWindowFocus?: boolean;
}) {
  return queryOptions({
    queryKey: issueQueryKeys.list(input.environmentId, input.listInput),
    retry: false,
    queryFn: () => ensureEnvironmentApi(input.environmentId).issues.list(input.listInput),
    staleTime: input.staleTimeMs ?? ISSUE_LIST_STALE_TIME_MS,
    gcTime: ISSUE_LIST_GC_TIME_MS,
    refetchOnWindowFocus: input.refetchOnWindowFocus ?? false,
    ...(input.refetchIntervalMs !== undefined
      ? {
          refetchInterval: input.refetchIntervalMs,
          refetchIntervalInBackground: false,
        }
      : {}),
  });
}

function selectIssueEligibleWorkspaceEnvTokens(state: AppState): string[] {
  const tokens: string[] = [];
  const seen = new Set<string>();
  for (const project of selectWorkspaceProjectsAcrossEnvironments(state)) {
    const kind = toChangeRequestProviderKind(project.repositoryIdentity?.provider);
    if (kind !== "github" && kind !== "gitlab" && kind !== "azure-devops" && kind !== "gitea") {
      continue;
    }
    const bucket = kind === "gitea" ? "gitea" : "core";
    const token = `${bucket}|${project.environmentId}`;
    if (seen.has(token)) continue;
    seen.add(token);
    tokens.push(token);
  }
  return tokens;
}

/**
 * Single entry point for applying a server seen-watermark snapshot from either
 * the live `issues.subscribeSeen` stream or an `issues.updateSeen` response.
 * Ensures both paths perform identical stale-epoch rejection and immediate
 * cross-device eviction on `authEpoch` bumps.
 */
export function applySyncedIssueSnapshot(
  queryClient: QueryClient,
  environmentId: EnvironmentId,
  snapshot: IssueSeenSnapshot,
): ApplyServerSnapshotResult {
  const result = useIssuesUnreadStore.getState().applyServerSnapshot(environmentId, snapshot);
  if (result.authEpochChanged) {
    evictIssueQueriesForEnvironment(queryClient, environmentId, {
      skipClearUnread: true,
    });
  }
  return result;
}

/**
 * Observes workspace issue activity locally and pushes any unacknowledged
 * watermark advances or server-authoritative prunes to synced servers.
 */
export function syncWorkspaceIssueActivity(
  queryClient: QueryClient,
  activityByKey: ReadonlyMap<string, WorkspaceContainerActivity>,
  options: {
    readonly markAllSeen: boolean;
    readonly authoritativeContainersByEnv?: ReadonlyMap<EnvironmentId, ReadonlySet<string>>;
    readonly syncedEnvironments?: ReadonlySet<EnvironmentId>;
  },
): void {
  const serverUpdates = useIssuesUnreadStore
    .getState()
    .observeWorkspaceActivity(activityByKey, options);
  for (const [environmentId, payload] of serverUpdates) {
    void ensureEnvironmentApi(environmentId)
      .issues.updateSeen({
        authEpoch: payload.authEpoch,
        upserts: [...payload.upserts],
        ...(payload.pruneRemovedWorkspaceRepos ? { pruneRemovedWorkspaceRepos: true } : {}),
      })
      .then((snapshot) => {
        applySyncedIssueSnapshot(queryClient, environmentId, snapshot);
      })
      .catch(() => undefined);
  }
}

/**
 * Polls open issues on local workspace repositories (only for environments that
 * actually have an eligible GitHub, GitLab, Azure DevOps, or supported Gitea /
 * Forgejo workspace repo) and reports whether any workspace repo has newer
 * activity than the user last saw.
 */
export function useWorkspaceIssuesUnread(options: { readonly viewingIssues: boolean }): boolean {
  const queryClient = useQueryClient();
  const environments = useIssueEnvironments();
  const eligibleWorkspaceEnvTokens = useStore(useShallow(selectIssueEligibleWorkspaceEnvTokens));

  const polledEnvironments = useMemo(() => {
    if (eligibleWorkspaceEnvTokens.length === 0) return [];
    const tokenSet = new Set(eligibleWorkspaceEnvTokens);
    return environments.filter(
      (env) =>
        tokenSet.has(`core|${env.environmentId}`) ||
        (env.supportsGitea === true && tokenSet.has(`gitea|${env.environmentId}`)),
    );
  }, [eligibleWorkspaceEnvTokens, environments]);

  const syncedEnvironments = useMemo(() => {
    const set = new Set<EnvironmentId>();
    for (const env of polledEnvironments) {
      if (env.supportsSeenSync) set.add(env.environmentId);
    }
    return set;
  }, [polledEnvironments]);

  const queryResults = useQueries({
    queries: polledEnvironments.map((env) =>
      issueListFirstPageQueryOptions({
        environmentId: env.environmentId,
        listInput: WORKSPACE_ISSUES_ACTIVITY_LIST_INPUT,
        staleTimeMs: WORKSPACE_ISSUE_ACTIVITY_STALE_TIME_MS,
        refetchIntervalMs: ISSUE_ACTIVITY_REFETCH_INTERVAL_MS,
        refetchOnWindowFocus: true,
      }),
    ),
  });

  const { activityByKey, authoritativeContainersByEnv } = useMemo(() => {
    const mergedActivity = new Map<string, WorkspaceContainerActivity>();
    const authoritative = new Map<EnvironmentId, ReadonlySet<string>>();
    polledEnvironments.forEach((env, index) => {
      const data = queryResults[index]?.data;
      if (!data) return;
      const extracted = extractWorkspaceIssueActivity(env.environmentId, data);
      for (const [key, value] of extracted.activityByKey) {
        mergedActivity.set(key, value);
      }
      if (extracted.authoritativeContainerKeys !== null) {
        authoritative.set(env.environmentId, extracted.authoritativeContainerKeys);
      }
    });
    return { activityByKey: mergedActivity, authoritativeContainersByEnv: authoritative };
  }, [polledEnvironments, queryResults]);

  const seenByKey = useIssuesUnreadStore((state) => state.seenByKey);
  const pendingLocalMutationIssues = useIssuesUnreadStore(
    (state) => state.pendingLocalMutationIssues,
  );
  const serverSyncByEnv = useIssuesUnreadStore((state) => state.serverSyncByEnv);

  useEffect(() => {
    if (activityByKey.size === 0 && authoritativeContainersByEnv.size === 0) return;
    const store = useIssuesUnreadStore.getState();
    const hadUnread = hasUnreadWorkspaceIssueActivity(
      activityByKey,
      store.seenByKey,
      store.pendingLocalMutationIssues,
      Date.now(),
      { syncedEnvironments, serverSyncByEnv: store.serverSyncByEnv },
    );
    syncWorkspaceIssueActivity(queryClient, activityByKey, {
      markAllSeen: options.viewingIssues,
      authoritativeContainersByEnv,
      syncedEnvironments,
    });
    if (options.viewingIssues && hadUnread) {
      // Ensure opening Issues via the unread dot shows the latest activity immediately.
      void queryClient.invalidateQueries({ queryKey: ["issues", "list"] });
    }
  }, [
    activityByKey,
    authoritativeContainersByEnv,
    options.viewingIssues,
    queryClient,
    serverSyncByEnv,
    syncedEnvironments,
  ]);

  if (options.viewingIssues) {
    return false;
  }
  return hasUnreadWorkspaceIssueActivity(
    activityByKey,
    seenByKey,
    pendingLocalMutationIssues,
    Date.now(),
    { syncedEnvironments, serverSyncByEnv },
  );
}

export interface UseIssueListsSnapshot {
  readonly environments: readonly IssueEnvironment[];
  readonly entries: readonly IssueEntry[];
  readonly containers: readonly ScopedIssueContainer[];
  readonly hosts: readonly ScopedIssueHostStatus[];
  readonly errors: readonly ScopedIssueListError[];
  readonly environmentFailures: readonly IssueEnvironmentFailure[];
  readonly isPending: boolean;
  readonly isFetching: boolean;
  readonly isUnavailable: boolean;
  readonly hasMore: boolean;
  readonly isLoadingMore: boolean;
  readonly loadMoreError: string | null;
  readonly loadMore: () => Promise<void>;
  readonly refresh: () => Promise<void>;
}

/**
 * Reads page 1 of the Issues list across all connected issue-capable computers
 * and supports lossless "Load more" continuation pages while guarding against
 * stale data after source control auth changes.
 */
export function useIssueLists(input: {
  readonly listInput: Omit<IssueListInput, "cursor" | "force">;
  readonly queryClient: QueryClient;
}): UseIssueListsSnapshot {
  const environments = useIssueEnvironments();
  const authGlobal = useIssueAuthEpochStore((state) => state.global);
  const authByEnv = useIssueAuthEpochStore((state) => state.byEnvironment);
  const filterSignature = useMemo(() => stableListInputKey(input.listInput), [input.listInput]);
  const authSignature = useMemo(
    () =>
      `${authGlobal}|${environments
        .map((env) => `${env.environmentId}:${authByEnv[env.environmentId] ?? 0}`)
        .join(",")}`,
    [authByEnv, authGlobal, environments],
  );
  const listEpochKey = `${filterSignature}::${authSignature}`;

  const [extraPagesState, setExtraPagesState] = useState<{
    readonly epochKey: string;
    readonly byEnv: Readonly<Record<string, readonly IssueListResult[]>>;
  }>({ epochKey: listEpochKey, byEnv: {} });
  const [isLoadingMore, setIsLoadingMore] = useState(false);
  const [loadMoreError, setLoadMoreError] = useState<string | null>(null);
  const activeEpochRef = useRef(listEpochKey);

  useEffect(() => {
    activeEpochRef.current = listEpochKey;
    setLoadMoreError(null);
    setIsLoadingMore(false);
  }, [listEpochKey]);

  const extraPagesByEnv = extraPagesState.epochKey === listEpochKey ? extraPagesState.byEnv : {};

  const queryResults = useQueries({
    queries: environments.map((env) =>
      issueListFirstPageQueryOptions({
        environmentId: env.environmentId,
        listInput: input.listInput,
      }),
    ),
  });

  const firstPagesRef = useRef<ReadonlyMap<EnvironmentId, IssueListResult>>(new Map());
  const firstPages = new Map<EnvironmentId, IssueListResult>();
  const environmentFailures: IssueEnvironmentFailure[] = [];
  let anySucceeded = false;
  let anyPending = false;
  let anyFetching = false;

  environments.forEach((env, index) => {
    const result = queryResults[index];
    if (!result) return;
    if (result.isPending) anyPending = true;
    if (result.isFetching) anyFetching = true;
    if (result.data) {
      anySucceeded = true;
      firstPages.set(env.environmentId, result.data);
    } else if (result.error) {
      environmentFailures.push({
        environmentId: env.environmentId,
        label: env.label,
        message: result.error instanceof Error ? result.error.message : String(result.error),
      });
    }
  });
  firstPagesRef.current = firstPages;

  const merged = useMemo(
    () =>
      mergeIssueListResults({
        sort: input.listInput.sort ?? "updated",
        results: environments.flatMap((env) => {
          const first = firstPages.get(env.environmentId);
          if (!first) return [];
          const extra = extraPagesByEnv[env.environmentId] ?? [];
          return [
            {
              environmentId: env.environmentId,
              environmentLabel: env.label,
              pages: [first, ...extra],
            },
          ];
        }),
      }),
    [environments, extraPagesByEnv, input.listInput.sort, queryResults],
  );

  const nextCursorByEnv = useMemo(() => {
    const map = new Map<EnvironmentId, string>();
    for (const env of environments) {
      const first = firstPages.get(env.environmentId);
      if (!first) continue;
      const extra = extraPagesByEnv[env.environmentId] ?? [];
      const latest = extra.length > 0 ? extra[extra.length - 1]! : first;
      if (latest.hasMore && latest.nextCursor) {
        map.set(env.environmentId, latest.nextCursor);
      }
    }
    return map;
  }, [environments, extraPagesByEnv, queryResults]);

  const refresh = useCallback(async () => {
    const epochAtStart = activeEpochRef.current;
    setLoadMoreError(null);
    setExtraPagesState({ epochKey: epochAtStart, byEnv: {} });
    await Promise.allSettled(
      environments.map(async (env) => {
        const fresh = await ensureEnvironmentApi(env.environmentId).issues.list({
          ...input.listInput,
          force: true,
        });
        if (activeEpochRef.current !== epochAtStart) return;
        input.queryClient.setQueryData(
          issueQueryKeys.list(env.environmentId, input.listInput),
          fresh,
        );
      }),
    );
  }, [environments, input.listInput, input.queryClient]);

  const loadMore = useCallback(async () => {
    if (isLoadingMore || nextCursorByEnv.size === 0) return;
    const epochAtStart = activeEpochRef.current;
    setIsLoadingMore(true);
    setLoadMoreError(null);
    try {
      const updates: Array<{ readonly envId: EnvironmentId; readonly page: IssueListResult }> = [];
      let expired = false;
      let firstError: string | null = null;
      await Promise.all(
        [...nextCursorByEnv.entries()].map(async ([envId, cursor]) => {
          try {
            const nextPage = await ensureEnvironmentApi(envId).issues.list({
              ...input.listInput,
              cursor,
            });
            updates.push({ envId, page: nextPage });
          } catch (error) {
            const msg = error instanceof Error ? error.message : String(error);
            if (msg.toLowerCase().includes("expired")) {
              expired = true;
            } else {
              firstError ??= msg;
            }
          }
        }),
      );
      if (activeEpochRef.current !== epochAtStart) return;
      if (expired && updates.length === 0) {
        await refresh();
        return;
      }
      if (updates.length > 0) {
        setExtraPagesState((current) => {
          const base = current.epochKey === epochAtStart ? current.byEnv : {};
          const nextByEnv: Record<string, readonly IssueListResult[]> = { ...base };
          for (const update of updates) {
            nextByEnv[update.envId] = [...(nextByEnv[update.envId] ?? []), update.page];
          }
          return { epochKey: epochAtStart, byEnv: nextByEnv };
        });
      }
      if (firstError) {
        setLoadMoreError(firstError);
      }
    } finally {
      if (activeEpochRef.current === epochAtStart) {
        setIsLoadingMore(false);
      }
    }
  }, [input.listInput, isLoadingMore, nextCursorByEnv, refresh]);

  return {
    environments,
    entries: merged.entries,
    containers: merged.containers,
    hosts: merged.hosts,
    errors: merged.errors,
    environmentFailures,
    isPending: environments.length > 0 && !anySucceeded && anyPending,
    isFetching: anyFetching,
    isUnavailable:
      environments.length > 0 &&
      !anyPending &&
      !anySucceeded &&
      environmentFailures.length === environments.length,
    hasMore: nextCursorByEnv.size > 0,
    isLoadingMore,
    loadMoreError,
    loadMore,
    refresh,
  };
}

export function issueDetailQueryOptions(input: {
  readonly environmentId: EnvironmentId;
  readonly reference: IssueRef;
}) {
  return queryOptions({
    queryKey: issueQueryKeys.detail(input.environmentId, input.reference),
    queryFn: () => ensureEnvironmentApi(input.environmentId).issues.detail(input.reference),
    staleTime: ISSUE_DETAIL_STALE_TIME_MS,
    gcTime: ISSUE_DETAIL_GC_TIME_MS,
    refetchOnWindowFocus: false,
  });
}

export function issueCandidatesQueryOptions(input: {
  readonly environmentId: EnvironmentId;
  readonly containerInput: IssueCandidatesInput;
}) {
  return queryOptions({
    queryKey: issueQueryKeys.candidates(input.environmentId, input.containerInput),
    queryFn: () =>
      ensureEnvironmentApi(input.environmentId).issues.candidates(input.containerInput),
    staleTime: 60_000,
    refetchOnWindowFocus: false,
  });
}

function invalidateIssueAfterMutation(
  queryClient: QueryClient,
  environmentId: EnvironmentId,
  reference?: IssueRef,
) {
  if (reference) {
    void queryClient.invalidateQueries({
      queryKey: issueQueryKeys.detail(environmentId, reference),
    });
  }
  void queryClient.invalidateQueries({
    queryKey: ["issues", "list", environmentId],
  });
}

export function issueCreateMutationOptions(input: {
  readonly environmentId: EnvironmentId;
  readonly queryClient: QueryClient;
}) {
  return mutationOptions({
    mutationFn: (payload: IssueCreateInput) =>
      ensureEnvironmentApi(input.environmentId).issues.create(payload),
    onSuccess: (created) => {
      useIssuesUnreadStore.getState().noteLocalMutation(input.environmentId, {
        provider: created.provider,
        host: created.host,
        container: created.container,
        number: created.number,
      });
      invalidateIssueAfterMutation(input.queryClient, input.environmentId);
    },
  });
}

export function issueCommentMutationOptions(input: {
  readonly environmentId: EnvironmentId;
  readonly reference: IssueRef;
  readonly queryClient: QueryClient;
}) {
  return mutationOptions({
    mutationFn: (body: string) =>
      ensureEnvironmentApi(input.environmentId).issues.comment({
        ...input.reference,
        body,
      } satisfies IssueCommentInput),
    onSuccess: () => {
      useIssuesUnreadStore.getState().noteLocalMutation(input.environmentId, input.reference);
      invalidateIssueAfterMutation(input.queryClient, input.environmentId, input.reference);
    },
  });
}

export function issueUpdateMutationOptions(input: {
  readonly environmentId: EnvironmentId;
  readonly reference: IssueRef;
  readonly queryClient: QueryClient;
}) {
  return mutationOptions({
    mutationFn: (patch: Omit<IssueUpdateInput, keyof IssueRef>) =>
      ensureEnvironmentApi(input.environmentId).issues.update({
        ...input.reference,
        ...patch,
      }),
    onSuccess: () => {
      useIssuesUnreadStore.getState().noteLocalMutation(input.environmentId, input.reference);
      invalidateIssueAfterMutation(input.queryClient, input.environmentId, input.reference);
    },
  });
}

export function issueUpdateCommentMutationOptions(input: {
  readonly environmentId: EnvironmentId;
  readonly reference: IssueRef;
  readonly queryClient: QueryClient;
}) {
  return mutationOptions({
    mutationFn: (patch: Omit<IssueUpdateCommentInput, keyof IssueRef>) =>
      ensureEnvironmentApi(input.environmentId).issues.updateComment({
        ...input.reference,
        ...patch,
      }),
    onSuccess: () => {
      useIssuesUnreadStore.getState().noteLocalMutation(input.environmentId, input.reference);
      invalidateIssueAfterMutation(input.queryClient, input.environmentId, input.reference);
    },
  });
}

export function issueSetStateMutationOptions(input: {
  readonly environmentId: EnvironmentId;
  readonly reference: IssueRef;
  readonly queryClient: QueryClient;
}) {
  return mutationOptions({
    mutationFn: (patch: Omit<IssueSetStateInput, keyof IssueRef>) =>
      ensureEnvironmentApi(input.environmentId).issues.setState({
        ...input.reference,
        ...patch,
      }),
    onSuccess: () => {
      useIssuesUnreadStore.getState().noteLocalMutation(input.environmentId, input.reference);
      invalidateIssueAfterMutation(input.queryClient, input.environmentId, input.reference);
    },
  });
}

export function issueSetReactionMutationOptions(input: {
  readonly environmentId: EnvironmentId;
  readonly reference: IssueRef;
  readonly queryClient: QueryClient;
}) {
  return mutationOptions({
    mutationFn: (patch: Omit<IssueReactionInput, keyof IssueRef>) =>
      ensureEnvironmentApi(input.environmentId).issues.setReaction({
        ...input.reference,
        ...patch,
      }),
    onSuccess: () => {
      useIssuesUnreadStore.getState().noteLocalMutation(input.environmentId, input.reference);
      invalidateIssueAfterMutation(input.queryClient, input.environmentId, input.reference);
    },
  });
}

export function jiraAuthStatusQueryOptions(input: { readonly environmentId: EnvironmentId }) {
  return queryOptions({
    queryKey: issueQueryKeys.jiraStatus(input.environmentId),
    queryFn: () => ensureEnvironmentApi(input.environmentId).issues.jiraStatus(),
    staleTime: 30_000,
    refetchOnWindowFocus: false,
  });
}

export function jiraSaveCredentialsMutationOptions(input: {
  readonly environmentId: EnvironmentId;
  readonly queryClient: QueryClient;
}) {
  return mutationOptions({
    mutationFn: (payload: JiraCredentialsSaveInput) =>
      ensureEnvironmentApi(input.environmentId).issues.jiraSaveCredentials(payload),
    onSuccess: (status) => {
      input.queryClient.setQueryData(issueQueryKeys.jiraStatus(input.environmentId), status);
      evictIssueQueriesForEnvironment(input.queryClient, input.environmentId);
    },
  });
}

export function jiraClearCredentialsMutationOptions(input: {
  readonly environmentId: EnvironmentId;
  readonly queryClient: QueryClient;
}) {
  return mutationOptions({
    mutationFn: (payload: JiraCredentialsClearInput) =>
      ensureEnvironmentApi(input.environmentId).issues.jiraClearCredentials(payload),
    onSuccess: (status) => {
      input.queryClient.setQueryData(issueQueryKeys.jiraStatus(input.environmentId), status);
      evictIssueQueriesForEnvironment(input.queryClient, input.environmentId);
    },
  });
}
