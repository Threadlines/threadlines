import {
  type EnvironmentId,
  type GitActionProgressEvent,
  type GitAuthRemediationActionId,
  type GitForceWithLeaseInput,
  type GitStackedAction,
  type ModelSelection,
  type ProjectId,
  type ProviderReviewTarget,
  type RuntimeMode,
  type SourceControlCloneRepositoryInput,
  type SourceControlPublishRepositoryInput,
  type ThreadBootstrapCreateThread,
  type ThreadId,
  type VcsDriverKind,
  type VcsPullHistoryReconciliation,
} from "@threadlines/contracts";
import {
  infiniteQueryOptions,
  type Mutation,
  type MutationFilters,
  MutationObserver,
  type MutationObserverOptions,
  mutationOptions,
  queryOptions,
  type QueryClient,
} from "@tanstack/react-query";
import { areFilesystemPathsEqual } from "@threadlines/shared/path";
import { ensureEnvironmentApi } from "../environmentApi";
import { invalidateBranchLookup, markPullRequestListSettled } from "./pullRequestsReactQuery";
import { requireEnvironmentConnection } from "../environments/runtime";

const GIT_BRANCHES_STALE_TIME_MS = 15_000;
const GIT_BRANCHES_PAGE_SIZE = 100;

export const gitQueryKeys = {
  all: ["git"] as const,
  refs: (environmentId: EnvironmentId | null, cwd: string | null) =>
    ["git", "refs", environmentId ?? null, cwd] as const,
  commitGraphPrefix: (environmentId: EnvironmentId | null, cwd: string | null) =>
    ["git", "commit-graph", environmentId ?? null, cwd] as const,
  commitGraph: (environmentId: EnvironmentId | null, cwd: string | null, limit: number) =>
    ["git", "commit-graph", environmentId ?? null, cwd, limit] as const,
  commitDetails: (environmentId: EnvironmentId | null, cwd: string | null, sha: string | null) =>
    ["git", "commit-details", environmentId ?? null, cwd, sha] as const,
  workingTreeDiffPrefix: (environmentId: EnvironmentId | null, cwd: string | null) =>
    ["git", "working-tree-diff", environmentId ?? null, cwd] as const,
  workingTreeDiff: (
    environmentId: EnvironmentId | null,
    cwd: string | null,
    filePaths: readonly string[] | null,
    ignoreWhitespace: boolean,
  ) =>
    [
      "git",
      "working-tree-diff",
      environmentId ?? null,
      cwd,
      filePaths?.join("\0") ?? null,
      ignoreWhitespace,
    ] as const,
  branchSearch: (environmentId: EnvironmentId | null, cwd: string | null, query: string) =>
    ["git", "refs", environmentId ?? null, cwd, "search", query] as const,
  authRemediationPlan: (environmentId: EnvironmentId | null, cwd: string | null) =>
    ["git", "auth-remediation-plan", environmentId ?? null, cwd] as const,
  stashes: (environmentId: EnvironmentId | null, cwd: string | null) =>
    ["git", "stashes", environmentId ?? null, cwd] as const,
  worktrees: (environmentId: EnvironmentId | null, cwd: string | null) =>
    ["git", "worktrees", environmentId ?? null, cwd] as const,
  worktreeSnapshots: (environmentId: EnvironmentId | null, cwd: string | null) =>
    ["git", "worktree-snapshots", environmentId ?? null, cwd] as const,
  worktreesMadeElsewhere: (
    environmentId: EnvironmentId | null,
    cwd: string | null,
    statuses: boolean,
  ) =>
    [
      "git",
      "worktrees",
      environmentId ?? null,
      cwd,
      "elsewhere",
      statuses ? "statuses" : "names",
    ] as const,
};

export const gitMutationKeys = {
  init: (environmentId: EnvironmentId | null, cwd: string | null) =>
    ["git", "mutation", "init", environmentId ?? null, cwd] as const,
  switchRef: (environmentId: EnvironmentId | null, cwd: string | null) =>
    ["git", "mutation", "switchRef", environmentId ?? null, cwd] as const,
  createRef: (environmentId: EnvironmentId | null, cwd: string | null) =>
    ["git", "mutation", "create-ref", environmentId ?? null, cwd] as const,
  createTag: (environmentId: EnvironmentId | null, cwd: string | null) =>
    ["git", "mutation", "createTag", environmentId ?? null, cwd] as const,
  deleteBranch: (environmentId: EnvironmentId | null, cwd: string | null) =>
    ["git", "mutation", "deleteBranch", environmentId ?? null, cwd] as const,
  mergeRef: (environmentId: EnvironmentId | null, cwd: string | null) =>
    ["git", "mutation", "mergeRef", environmentId ?? null, cwd] as const,
  discardChanges: (environmentId: EnvironmentId | null, cwd: string | null) =>
    ["git", "mutation", "discard-changes", environmentId ?? null, cwd] as const,
  stageChanges: (environmentId: EnvironmentId | null, cwd: string | null) =>
    ["git", "mutation", "stage-changes", environmentId ?? null, cwd] as const,
  unstageChanges: (environmentId: EnvironmentId | null, cwd: string | null) =>
    ["git", "mutation", "unstage-changes", environmentId ?? null, cwd] as const,
  runStackedAction: (environmentId: EnvironmentId | null, cwd: string | null) =>
    ["git", "mutation", "run-stacked-action", environmentId ?? null, cwd] as const,
  inspectForcePush: (environmentId: EnvironmentId | null, cwd: string | null) =>
    ["git", "mutation", "inspect-force-push", environmentId ?? null, cwd] as const,
  generateCommitMessage: (environmentId: EnvironmentId | null, cwd: string | null) =>
    ["git", "mutation", "generate-commit-message", environmentId ?? null, cwd] as const,
  preparePullRequestDraft: (environmentId: EnvironmentId | null, cwd: string | null) =>
    ["git", "mutation", "prepare-pull-request-draft", environmentId ?? null, cwd] as const,
  generatePullRequestDraft: (environmentId: EnvironmentId | null, cwd: string | null) =>
    ["git", "mutation", "generate-pull-request-draft", environmentId ?? null, cwd] as const,
  startProviderReview: (environmentId: EnvironmentId | null, cwd: string | null) =>
    ["git", "mutation", "start-provider-review", environmentId ?? null, cwd] as const,
  pull: (environmentId: EnvironmentId | null, cwd: string | null) =>
    ["git", "mutation", "pull", environmentId ?? null, cwd] as const,
  createStash: (environmentId: EnvironmentId | null, cwd: string | null) =>
    ["git", "mutation", "create-stash", environmentId ?? null, cwd] as const,
  applyStash: (environmentId: EnvironmentId | null, cwd: string | null) =>
    ["git", "mutation", "apply-stash", environmentId ?? null, cwd] as const,
  dropStash: (environmentId: EnvironmentId | null, cwd: string | null) =>
    ["git", "mutation", "drop-stash", environmentId ?? null, cwd] as const,
  preparePullRequestThread: (environmentId: EnvironmentId | null, cwd: string | null) =>
    ["git", "mutation", "prepare-pull-request-thread", environmentId ?? null, cwd] as const,
  publishRepository: (environmentId: EnvironmentId | null, cwd: string | null) =>
    ["git", "mutation", "publish-repository", environmentId ?? null, cwd] as const,
  applyAuthRemediation: (environmentId: EnvironmentId | null, cwd: string | null) =>
    ["git", "mutation", "apply-auth-remediation", environmentId ?? null, cwd] as const,
  /** Keyed to the computer only: the worktree each call adds is in its input's `path`. */
  createWorktree: (environmentId: EnvironmentId | null) =>
    ["git", "mutation", "create-worktree", environmentId ?? null] as const,
  /** Keyed to the computer only: the worktree each call removes is in its input's `path`. */
  removeWorktree: (environmentId: EnvironmentId | null) =>
    ["git", "mutation", "remove-worktree", environmentId ?? null] as const,
  restoreWorktreeSnapshot: (environmentId: EnvironmentId | null) =>
    ["git", "mutation", "restore-worktree-snapshot", environmentId ?? null] as const,
  deleteWorktreeSnapshot: (environmentId: EnvironmentId | null) =>
    ["git", "mutation", "delete-worktree-snapshot", environmentId ?? null] as const,
  handoffCheckout: (environmentId: EnvironmentId | null, cwd: string | null) =>
    ["git", "mutation", "handoff-checkout", environmentId ?? null, cwd] as const,
  /** Keyed to the computer only: each clone's folder is in its input's `destinationPath`. */
  cloneRepository: (environmentId: EnvironmentId | null) =>
    ["git", "mutation", "clone-repository", environmentId ?? null] as const,
};

/**
 * Git mutations whose checkout is named in their input rather than their
 * key, and the field that names it. A worktree's `cwd` is only the
 * repository running git; a clone makes the folder it names.
 */
const CHECKOUT_INPUT_FIELDS: ReadonlyMap<string, "path" | "destinationPath"> = new Map([
  ["create-worktree", "path"],
  ["remove-worktree", "path"],
  ["restore-worktree-snapshot", "path"],
  ["clone-repository", "destinationPath"],
]);

/** Git mutations that only read a checkout; they never hold up a change to it. */
const CHECKOUT_READING_GIT_MUTATIONS: ReadonlySet<string> = new Set([
  "generate-commit-message",
  "start-provider-review",
]);

/** A string field of a mutation's input, when it has one. */
function inputPath(
  variables: unknown,
  field: "cwd" | "projectCwd" | "path" | "destinationPath",
): string | null {
  if (typeof variables !== "object" || variables === null || !(field in variables)) {
    return null;
  }
  const value: unknown = Reflect.get(variables, field);
  return typeof value === "string" ? value : null;
}

/**
 * The checkouts a git mutation changes. Adding or removing a worktree changes
 * the worktree at its input's `path`, a clone the folder at its
 * `destinationPath` (`CHECKOUT_INPUT_FIELDS`), and a checkout handoff touches
 * both the source `cwd` and the project root `projectCwd`. Any other mutation
 * keyed to a checkout (`["git", "mutation", kind, environmentId, cwd]`) changes
 * the checkout its input names in `cwd`, when it names one (a branch switch can
 * land in another checkout than the picker's), else the one in its key.
 */
function changedCheckoutsOf(
  mutation: Mutation<unknown, Error, unknown, unknown>,
): ReadonlyArray<string> {
  const key = mutation.options.mutationKey;
  const variables = mutation.state.variables;
  const kind = typeof key?.[2] === "string" ? key[2] : undefined;
  if (kind === "handoff-checkout") {
    const keyCwd = key && key.length >= 5 && typeof key[4] === "string" ? key[4] : null;
    const sourceCwd = inputPath(variables, "cwd") ?? keyCwd;
    const projectCwd = inputPath(variables, "projectCwd");
    return [sourceCwd, projectCwd].filter((value): value is string => value !== null);
  }
  const inputField = kind !== undefined ? CHECKOUT_INPUT_FIELDS.get(kind) : undefined;
  if (inputField !== undefined) {
    const target = inputPath(variables, inputField);
    return target !== null ? [target] : [];
  }
  if (key === undefined || key.length < 5) {
    return [];
  }
  const keyCwd = key[4];
  const resolved = inputPath(variables, "cwd") ?? (typeof keyCwd === "string" ? keyCwd : null);
  return resolved !== null ? [resolved] : [];
}

/**
 * Matches every git action that changes the checkout at `cwd`, from any
 * surface: the Source tab, the chat header's pull, the composer's branch
 * picker, a worktree being restored or removed, a repository being cloned.
 * Pass it to `useIsMutating` to hold a new action back while one is under
 * way. A git action only counts when it runs as a mutation keyed under
 * `["git", "mutation", kind, environmentId, ...]`, so call the API through the
 * mutation helpers here (or `runGitMutation`) rather than directly.
 */
export function checkoutChangingGitMutationFilters(
  environmentId: EnvironmentId | null,
  cwd: string | null,
): MutationFilters {
  return {
    predicate: (mutation) => {
      const key = mutation.options.mutationKey;
      return (
        cwd !== null &&
        key !== undefined &&
        key[0] === "git" &&
        key[1] === "mutation" &&
        typeof key[2] === "string" &&
        !CHECKOUT_READING_GIT_MUTATIONS.has(key[2]) &&
        key[3] === (environmentId ?? null) &&
        changedCheckoutsOf(mutation).some((changed) => isSameCheckout(changed, cwd))
      );
    },
  };
}

const isSameCheckout = (changed: string | null, cwd: string) =>
  changed !== null && areFilesystemPathsEqual(changed, cwd);

/**
 * Runs a git mutation from a callback whose computer is only known at the
 * call, registered in the mutation cache the way `useMutation` does it, so
 * `checkoutChangingGitMutationFilters` sees it while it runs. The observer
 * lets go once it settles; otherwise the cache would keep every run forever.
 */
export async function runGitMutation<TData, TVariables>(
  queryClient: QueryClient,
  options: MutationObserverOptions<TData, Error, TVariables>,
  variables: TVariables,
): Promise<TData> {
  const observer = new MutationObserver(queryClient, options);
  try {
    return await observer.mutate(variables);
  } finally {
    observer.reset();
  }
}

export function invalidateGitQueries(
  queryClient: QueryClient,
  input?: { environmentId?: EnvironmentId | null; cwd?: string | null },
) {
  const environmentId = input?.environmentId ?? null;
  const cwd = input?.cwd ?? null;
  if (cwd !== null) {
    return Promise.all([
      queryClient.invalidateQueries({ queryKey: gitQueryKeys.refs(environmentId, cwd) }),
      queryClient.invalidateQueries({
        queryKey: gitQueryKeys.commitGraphPrefix(environmentId, cwd),
      }),
    ]).then(() => undefined);
  }

  return queryClient.invalidateQueries({ queryKey: gitQueryKeys.all });
}

/**
 * Invalidates every cached working-tree patch for one checkout. The source
 * control panel preloads this query, so opening a file must refresh that
 * snapshot before using it as a single-file filter.
 */
export function invalidateGitWorkingTreeDiffQueries(
  queryClient: QueryClient,
  input: { environmentId: EnvironmentId | null; cwd: string | null },
) {
  if (input.cwd === null) {
    return Promise.resolve();
  }
  return queryClient.invalidateQueries({
    queryKey: gitQueryKeys.workingTreeDiffPrefix(input.environmentId, input.cwd),
  });
}

function invalidateGitBranchQueries(
  queryClient: QueryClient,
  environmentId: EnvironmentId | null,
  cwd: string | null,
) {
  if (cwd === null) {
    return Promise.resolve();
  }

  return Promise.all([
    queryClient.invalidateQueries({ queryKey: gitQueryKeys.refs(environmentId, cwd) }),
    queryClient.invalidateQueries({
      queryKey: gitQueryKeys.commitGraphPrefix(environmentId, cwd),
    }),
  ]).then(() => undefined);
}

/**
 * The first page of one checkout's branches, for a picker that gathers
 * several checkouts (Settings › Threads › New worktrees from): one query per
 * checkout, so a slow repository holds up only its own branches. A search
 * narrows the page and leads it with the branch of exactly that name.
 */
export function gitBranchPageQueryOptions(input: {
  environmentId: EnvironmentId | null;
  cwd: string;
  query: string;
  enabled?: boolean;
}) {
  const normalizedQuery = input.query.trim();
  return queryOptions({
    queryKey: [
      "git",
      "refs-page",
      input.environmentId ?? null,
      input.cwd,
      normalizedQuery,
    ] as const,
    queryFn: async () => {
      if (!input.environmentId) throw new Error("Git refs are unavailable.");
      const page = await ensureEnvironmentApi(input.environmentId).vcs.listRefs({
        cwd: input.cwd,
        ...(normalizedQuery.length > 0 ? { query: normalizedQuery } : {}),
        limit: GIT_BRANCHES_PAGE_SIZE,
      });
      return { refs: page.refs, hasMore: page.nextCursor !== null };
    },
    enabled: input.environmentId !== null && (input.enabled ?? true),
    staleTime: GIT_BRANCHES_STALE_TIME_MS,
  });
}

/**
 * @deprecated Use a VCS-named query helper once the UI naming migration lands.
 */
export function gitBranchSearchInfiniteQueryOptions(input: {
  environmentId: EnvironmentId | null;
  cwd: string | null;
  query: string;
  enabled?: boolean;
}) {
  const normalizedQuery = input.query.trim();

  return infiniteQueryOptions({
    queryKey: gitQueryKeys.branchSearch(input.environmentId, input.cwd, normalizedQuery),
    initialPageParam: 0,
    queryFn: async ({ pageParam }) => {
      if (!input.cwd) throw new Error("Git refs are unavailable.");
      if (!input.environmentId) throw new Error("Git refs are unavailable.");
      const api = ensureEnvironmentApi(input.environmentId);
      return api.vcs.listRefs({
        cwd: input.cwd,
        ...(normalizedQuery.length > 0 ? { query: normalizedQuery } : {}),
        cursor: pageParam,
        limit: GIT_BRANCHES_PAGE_SIZE,
        // The first page refreshes the server's shared snapshot. Subsequent
        // pages read that same snapshot so pagination stays consistent.
        refresh: pageParam === 0,
      });
    },
    getNextPageParam: (lastPage) => lastPage.nextCursor ?? undefined,
    enabled: input.cwd !== null && (input.enabled ?? true),
    staleTime: GIT_BRANCHES_STALE_TIME_MS,
    refetchOnWindowFocus: true,
    refetchOnReconnect: true,
  });
}

export function gitResolvePullRequestQueryOptions(input: {
  environmentId: EnvironmentId | null;
  cwd: string | null;
  reference: string | null;
}) {
  return queryOptions({
    queryKey: [
      "git",
      "pull-request",
      input.environmentId ?? null,
      input.cwd,
      input.reference,
    ] as const,
    queryFn: async () => {
      if (!input.cwd || !input.reference || !input.environmentId) {
        throw new Error("Pull request lookup is unavailable.");
      }
      const api = ensureEnvironmentApi(input.environmentId);
      return api.git.resolvePullRequest({ cwd: input.cwd, reference: input.reference });
    },
    enabled: input.environmentId !== null && input.cwd !== null && input.reference !== null,
    staleTime: 30_000,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
}

/**
 * Commit graph keys are `["git", "commit-graph", environmentId, cwd, limit]`.
 * Previous data may only be reused when everything but the limit matches:
 * keeping it across a project switch renders the previous repository's commits
 * under the new project's heading.
 */
export function isSameCommitGraphTarget(
  previousQueryKey: readonly unknown[] | undefined,
  nextQueryKey: readonly unknown[],
): boolean {
  if (previousQueryKey === undefined) {
    return false;
  }
  return (
    previousQueryKey[0] === nextQueryKey[0] &&
    previousQueryKey[1] === nextQueryKey[1] &&
    previousQueryKey[2] === nextQueryKey[2] &&
    previousQueryKey[3] === nextQueryKey[3]
  );
}

export function gitCommitGraphQueryOptions(input: {
  environmentId: EnvironmentId | null;
  cwd: string | null;
  limit?: number;
  enabled?: boolean;
}) {
  const limit = input.limit ?? 24;
  const queryKey = gitQueryKeys.commitGraph(input.environmentId, input.cwd, limit);
  return queryOptions({
    queryKey,
    queryFn: async () => {
      if (!input.cwd || !input.environmentId) {
        throw new Error("Git graph is unavailable.");
      }
      const api = ensureEnvironmentApi(input.environmentId);
      return api.vcs.commitGraph({ cwd: input.cwd, limit });
    },
    enabled: input.environmentId !== null && input.cwd !== null && (input.enabled ?? true),
    placeholderData: (previousData, previousQuery) =>
      isSameCommitGraphTarget(previousQuery?.queryKey, queryKey) ? previousData : undefined,
    staleTime: 10_000,
    refetchOnWindowFocus: true,
    refetchOnReconnect: true,
  });
}

export function gitCommitDetailsQueryOptions(input: {
  environmentId: EnvironmentId | null;
  cwd: string | null;
  sha: string | null;
  enabled?: boolean;
}) {
  return queryOptions({
    queryKey: gitQueryKeys.commitDetails(input.environmentId, input.cwd, input.sha),
    queryFn: async () => {
      if (!input.cwd || !input.environmentId || !input.sha) {
        throw new Error("Commit details are unavailable.");
      }
      const api = ensureEnvironmentApi(input.environmentId);
      return api.vcs.commitDetails({ cwd: input.cwd, sha: input.sha });
    },
    enabled:
      input.environmentId !== null &&
      input.cwd !== null &&
      input.sha !== null &&
      (input.enabled ?? true),
    staleTime: 60_000,
    refetchOnWindowFocus: false,
    refetchOnReconnect: true,
  });
}

export function gitWorkingTreeDiffQueryOptions(input: {
  environmentId: EnvironmentId | null;
  cwd: string | null;
  filePaths?: readonly string[] | null;
  ignoreWhitespace: boolean;
  enabled?: boolean;
}) {
  const filePaths =
    input.filePaths && input.filePaths.length > 0 ? [...input.filePaths].toSorted() : null;
  return queryOptions({
    queryKey: gitQueryKeys.workingTreeDiff(
      input.environmentId,
      input.cwd,
      filePaths,
      input.ignoreWhitespace,
    ),
    queryFn: async () => {
      if (!input.cwd || !input.environmentId) {
        throw new Error("Working tree diff is unavailable.");
      }
      const api = ensureEnvironmentApi(input.environmentId);
      return api.vcs.workingTreeDiff({
        cwd: input.cwd,
        ignoreWhitespace: input.ignoreWhitespace,
        ...(filePaths ? { filePaths } : {}),
      });
    },
    enabled: input.environmentId !== null && input.cwd !== null && (input.enabled ?? true),
    staleTime: 2_000,
    refetchOnWindowFocus: true,
    refetchOnReconnect: true,
  });
}

/**
 * @deprecated Use a VCS-named mutation helper once the UI naming migration lands.
 */
export function gitInitMutationOptions(input: {
  environmentId: EnvironmentId | null;
  cwd: string | null;
  queryClient: QueryClient;
}) {
  return mutationOptions({
    mutationKey: gitMutationKeys.init(input.environmentId, input.cwd),
    mutationFn: async (kind?: VcsDriverKind) => {
      if (!input.cwd || !input.environmentId) throw new Error("VCS init is unavailable.");
      const api = ensureEnvironmentApi(input.environmentId);
      return api.vcs.init({
        cwd: input.cwd,
        ...(kind !== undefined ? { kind } : {}),
      });
    },
    onSettled: async () => {
      await invalidateGitBranchQueries(input.queryClient, input.environmentId, input.cwd);
    },
  });
}

/**
 * @deprecated Use a VCS-named mutation helper once the UI naming migration lands.
 */
export function gitCheckoutMutationOptions(input: {
  environmentId: EnvironmentId | null;
  cwd: string | null;
  queryClient: QueryClient;
}) {
  type CheckoutMutationInput =
    | string
    | {
        readonly cwd?: string | null;
        readonly refName: string;
      };
  const resolveCheckoutInput = (args: CheckoutMutationInput) =>
    typeof args === "string"
      ? { cwd: input.cwd, refName: args }
      : { cwd: args.cwd ?? input.cwd, refName: args.refName };

  return mutationOptions({
    mutationKey: gitMutationKeys.switchRef(input.environmentId, input.cwd),
    mutationFn: async (args: CheckoutMutationInput) => {
      const checkout = resolveCheckoutInput(args);
      if (!checkout.cwd || !input.environmentId) throw new Error("Git switchRef is unavailable.");
      const api = ensureEnvironmentApi(input.environmentId);
      return api.vcs.switchRef({ cwd: checkout.cwd, refName: checkout.refName });
    },
    onSettled: async (_data, _error, args) => {
      const checkout = resolveCheckoutInput(args);
      await invalidateGitBranchQueries(input.queryClient, input.environmentId, checkout.cwd);
    },
  });
}

/** Creates a branch at HEAD and switches the checkout to it. */
export function gitCreateRefMutationOptions(input: {
  environmentId: EnvironmentId | null;
  cwd: string | null;
  queryClient: QueryClient;
}) {
  return mutationOptions({
    mutationKey: gitMutationKeys.createRef(input.environmentId, input.cwd),
    mutationFn: async (refName: string) => {
      if (!input.cwd || !input.environmentId) {
        throw new Error("Git branch creation is unavailable.");
      }
      const api = ensureEnvironmentApi(input.environmentId);
      return api.vcs.createRef({ cwd: input.cwd, refName, switchRef: true });
    },
    onSettled: async () => {
      await invalidateGitBranchQueries(input.queryClient, input.environmentId, input.cwd);
    },
  });
}

/**
 * @deprecated Use a VCS-named mutation helper once the UI naming migration lands.
 */
export function gitMergeRefMutationOptions(input: {
  environmentId: EnvironmentId | null;
  cwd: string | null;
  queryClient: QueryClient;
}) {
  return mutationOptions({
    mutationKey: gitMutationKeys.mergeRef(input.environmentId, input.cwd),
    mutationFn: async (refName: string) => {
      if (!input.cwd || !input.environmentId) throw new Error("Git merge is unavailable.");
      const api = ensureEnvironmentApi(input.environmentId);
      return api.vcs.mergeRef({ cwd: input.cwd, refName });
    },
    onSuccess: async () => {
      await invalidateGitBranchQueries(input.queryClient, input.environmentId, input.cwd);
    },
  });
}

export function gitCreateTagMutationOptions(input: {
  environmentId: EnvironmentId | null;
  cwd: string | null;
  queryClient: QueryClient;
}) {
  return mutationOptions({
    mutationKey: gitMutationKeys.createTag(input.environmentId, input.cwd),
    mutationFn: async (args: { tagName: string; targetSha: string }) => {
      if (!input.cwd || !input.environmentId) throw new Error("Git tag creation is unavailable.");
      const api = ensureEnvironmentApi(input.environmentId);
      return api.vcs.createTag({
        cwd: input.cwd,
        tagName: args.tagName,
        targetSha: args.targetSha,
      });
    },
    onSettled: async () => {
      await input.queryClient.invalidateQueries({ queryKey: gitQueryKeys.all });
    },
  });
}

export function gitDeleteBranchMutationOptions(input: {
  environmentId: EnvironmentId | null;
  cwd: string | null;
  queryClient: QueryClient;
}) {
  return mutationOptions({
    mutationKey: gitMutationKeys.deleteBranch(input.environmentId, input.cwd),
    mutationFn: async (branchName: string) => {
      if (!input.cwd || !input.environmentId) throw new Error("Branch deletion is unavailable.");
      const api = ensureEnvironmentApi(input.environmentId);
      return api.vcs.deleteBranch({
        cwd: input.cwd,
        branchName,
      });
    },
    onSettled: async () => {
      await input.queryClient.invalidateQueries({ queryKey: gitQueryKeys.all });
    },
  });
}

export function gitDiscardChangesMutationOptions(input: {
  environmentId: EnvironmentId | null;
  cwd: string | null;
  queryClient: QueryClient;
}) {
  return mutationOptions({
    mutationKey: gitMutationKeys.discardChanges(input.environmentId, input.cwd),
    mutationFn: async (args: { filePaths: string[]; scope?: "all" | "unstaged" }) => {
      if (!input.cwd || !input.environmentId) throw new Error("Discard changes is unavailable.");
      const api = ensureEnvironmentApi(input.environmentId);
      return api.vcs.discardChanges({
        cwd: input.cwd,
        filePaths: args.filePaths,
        ...(args.scope ? { scope: args.scope } : {}),
      });
    },
    onSettled: async () => {
      await input.queryClient.invalidateQueries({ queryKey: gitQueryKeys.all });
    },
  });
}

export function gitStageChangesMutationOptions(input: {
  environmentId: EnvironmentId | null;
  cwd: string | null;
  queryClient: QueryClient;
}) {
  return mutationOptions({
    mutationKey: gitMutationKeys.stageChanges(input.environmentId, input.cwd),
    mutationFn: async (args: { filePaths: string[] }) => {
      if (!input.cwd || !input.environmentId) throw new Error("Stage changes is unavailable.");
      const api = ensureEnvironmentApi(input.environmentId);
      return api.vcs.stageChanges({ cwd: input.cwd, filePaths: args.filePaths });
    },
    onSettled: async () => {
      await input.queryClient.invalidateQueries({ queryKey: gitQueryKeys.all });
    },
  });
}

export function gitUnstageChangesMutationOptions(input: {
  environmentId: EnvironmentId | null;
  cwd: string | null;
  queryClient: QueryClient;
}) {
  return mutationOptions({
    mutationKey: gitMutationKeys.unstageChanges(input.environmentId, input.cwd),
    mutationFn: async (args: { filePaths: string[] }) => {
      if (!input.cwd || !input.environmentId) throw new Error("Unstage changes is unavailable.");
      const api = ensureEnvironmentApi(input.environmentId);
      return api.vcs.unstageChanges({ cwd: input.cwd, filePaths: args.filePaths });
    },
    onSettled: async () => {
      await input.queryClient.invalidateQueries({ queryKey: gitQueryKeys.all });
    },
  });
}

export function gitRunStackedActionMutationOptions(input: {
  environmentId: EnvironmentId | null;
  cwd: string | null;
  projectId?: ProjectId | null | undefined;
  queryClient: QueryClient;
}) {
  return mutationOptions({
    mutationKey: gitMutationKeys.runStackedAction(input.environmentId, input.cwd),
    mutationFn: async ({
      actionId,
      action,
      commitMessage,
      featureBranch,
      filePaths,
      prTitle,
      prBody,
      prDraft,
      prBaseBranch,
      expectedBranch,
      expectedHeadSha,
      noVerify,
      expectedTreeSha,
      forceWithLease,
      onProgress,
    }: {
      actionId: string;
      action: GitStackedAction;
      commitMessage?: string;
      featureBranch?: boolean;
      filePaths?: string[];
      prTitle?: string;
      prBody?: string;
      prDraft?: boolean;
      prBaseBranch?: string;
      expectedBranch?: string | null;
      expectedHeadSha?: string | null;
      noVerify?: boolean;
      expectedTreeSha?: string;
      forceWithLease?: GitForceWithLeaseInput;
      onProgress?: (event: GitActionProgressEvent) => void;
    }) => {
      if (!input.cwd || !input.environmentId) throw new Error("Git action is unavailable.");
      return requireEnvironmentConnection(input.environmentId).client.git.runStackedAction(
        {
          action,
          actionId,
          cwd: input.cwd,
          ...(input.projectId ? { projectId: input.projectId } : {}),
          ...(commitMessage ? { commitMessage } : {}),
          ...(featureBranch ? { featureBranch: true } : {}),
          ...(filePaths && filePaths.length > 0 ? { filePaths } : {}),
          ...(prTitle !== undefined ? { prTitle } : {}),
          ...(prBody !== undefined ? { prBody } : {}),
          ...(prDraft !== undefined ? { prDraft } : {}),
          ...(prBaseBranch !== undefined ? { prBaseBranch } : {}),
          ...(expectedBranch !== undefined ? { expectedBranch } : {}),
          ...(expectedHeadSha !== undefined ? { expectedHeadSha } : {}),
          ...(noVerify ? { noVerify: true } : {}),
          ...(expectedTreeSha !== undefined ? { expectedTreeSha } : {}),
          ...(forceWithLease !== undefined ? { forceWithLease } : {}),
        },
        ...(onProgress ? [{ onProgress }] : []),
      );
    },
    onSuccess: ({ pr, push }) => {
      if (!input.environmentId) return;
      const branch = pr.headBranch ?? (push.status === "pushed" ? push.branch : undefined);
      if (branch)
        invalidateBranchLookup(input.queryClient, input.environmentId, {
          projectId: input.projectId,
          branch,
        });
      if (pr.status === "skipped_not_requested") return;
      markPullRequestListSettled(input.queryClient, {
        environmentId: input.environmentId,
        state: "open",
      });
    },
    onSettled: async () => {
      await invalidateGitBranchQueries(input.queryClient, input.environmentId, input.cwd);
    },
  });
}

export function gitInspectForcePushMutationOptions(input: {
  environmentId: EnvironmentId | null;
  cwd: string | null;
}) {
  return mutationOptions({
    mutationKey: gitMutationKeys.inspectForcePush(input.environmentId, input.cwd),
    mutationFn: async () => {
      if (!input.cwd || !input.environmentId) {
        throw new Error("Force-push inspection is unavailable.");
      }
      return ensureEnvironmentApi(input.environmentId).git.inspectForcePush({
        cwd: input.cwd,
      });
    },
  });
}

export function gitGenerateCommitMessageMutationOptions(input: {
  environmentId: EnvironmentId | null;
  cwd: string | null;
  projectId?: ProjectId | null | undefined;
}) {
  return mutationOptions({
    mutationKey: gitMutationKeys.generateCommitMessage(input.environmentId, input.cwd),
    mutationFn: async (args?: { filePaths?: string[] }) => {
      if (!input.cwd || !input.environmentId) {
        throw new Error("Commit message generation is unavailable.");
      }
      return requireEnvironmentConnection(input.environmentId).client.git.generateCommitMessage({
        cwd: input.cwd,
        ...(input.projectId ? { projectId: input.projectId } : {}),
        ...(args?.filePaths && args.filePaths.length > 0 ? { filePaths: args.filePaths } : {}),
      });
    },
  });
}

export function gitPreparePullRequestDraftMutationOptions(input: {
  environmentId: EnvironmentId | null;
  cwd: string | null;
  projectId?: ProjectId | null | undefined;
}) {
  return mutationOptions({
    mutationKey: gitMutationKeys.preparePullRequestDraft(input.environmentId, input.cwd),
    mutationFn: async (args?: { featureBranch?: boolean }) => {
      if (!input.cwd || !input.environmentId) {
        throw new Error("Pull request draft preparation is unavailable.");
      }
      return ensureEnvironmentApi(input.environmentId).git.preparePullRequestDraft({
        cwd: input.cwd,
        ...(input.projectId ? { projectId: input.projectId } : {}),
        ...(args?.featureBranch ? { featureBranch: true } : {}),
      });
    },
  });
}

export function gitGeneratePullRequestDraftMutationOptions(input: {
  environmentId: EnvironmentId | null;
  cwd: string | null;
  projectId?: ProjectId | null | undefined;
}) {
  return mutationOptions({
    mutationKey: gitMutationKeys.generatePullRequestDraft(input.environmentId, input.cwd),
    mutationFn: async (args?: {
      featureBranch?: boolean;
      templatePath?: string | null;
      expectedBranch?: string;
      expectedHeadSha?: string;
    }) => {
      if (!input.cwd || !input.environmentId) {
        throw new Error("Pull request draft generation is unavailable.");
      }
      return ensureEnvironmentApi(input.environmentId).git.generatePullRequestDraft({
        cwd: input.cwd,
        ...(input.projectId ? { projectId: input.projectId } : {}),
        ...(args?.featureBranch ? { featureBranch: true } : {}),
        ...(args?.templatePath !== undefined ? { templatePath: args.templatePath } : {}),
        ...(args?.expectedBranch !== undefined ? { expectedBranch: args.expectedBranch } : {}),
        ...(args?.expectedHeadSha !== undefined ? { expectedHeadSha: args.expectedHeadSha } : {}),
      });
    },
  });
}

export function gitStartProviderReviewMutationOptions() {
  return mutationOptions({
    mutationKey: gitMutationKeys.startProviderReview(null, null),
    mutationFn: async (args: {
      environmentId: EnvironmentId;
      cwd: string;
      threadId: ThreadId;
      target: ProviderReviewTarget;
      modelSelection: ModelSelection;
      runtimeMode: RuntimeMode;
      bootstrap: ThreadBootstrapCreateThread;
      allowPromptFallback?: boolean;
    }) => {
      return requireEnvironmentConnection(args.environmentId).client.server.startProviderReview({
        threadId: args.threadId,
        cwd: args.cwd,
        modelSelection: args.modelSelection,
        runtimeMode: args.runtimeMode,
        bootstrap: args.bootstrap,
        target: args.target,
        delivery: "inline",
        ...(args.allowPromptFallback ? { allowPromptFallback: true } : {}),
      });
    },
  });
}

/**
 * @deprecated Use a VCS-named mutation helper once the UI naming migration lands.
 */
export function gitPullMutationOptions(input: {
  environmentId: EnvironmentId | null;
  cwd: string | null;
  queryClient: QueryClient;
}) {
  return mutationOptions({
    mutationKey: gitMutationKeys.pull(input.environmentId, input.cwd),
    mutationFn: async (options?: {
      historyReconciliation?: VcsPullHistoryReconciliation;
      stashLocalChanges?: boolean;
    }) => {
      if (!input.cwd || !input.environmentId) throw new Error("Git pull is unavailable.");
      const api = ensureEnvironmentApi(input.environmentId);
      return api.vcs.pull({
        cwd: input.cwd,
        ...(options?.historyReconciliation === undefined
          ? {}
          : { historyReconciliation: options.historyReconciliation }),
        ...(options?.stashLocalChanges === undefined
          ? {}
          : { stashLocalChanges: options.stashLocalChanges }),
      });
    },
    onSettled: async () => {
      await invalidateGitBranchQueries(input.queryClient, input.environmentId, input.cwd);
    },
  });
}

export function gitStashesQueryOptions(input: {
  environmentId: EnvironmentId | null;
  cwd: string | null;
  enabled?: boolean;
}) {
  return queryOptions({
    queryKey: gitQueryKeys.stashes(input.environmentId, input.cwd),
    queryFn: async () => {
      if (!input.cwd || !input.environmentId) {
        throw new Error("Git stashes are unavailable.");
      }
      return ensureEnvironmentApi(input.environmentId).vcs.listStashes({ cwd: input.cwd });
    },
    enabled: input.environmentId !== null && input.cwd !== null && (input.enabled ?? true),
    staleTime: 5_000,
    retry: false,
  });
}

export function gitCreateStashMutationOptions(input: {
  environmentId: EnvironmentId | null;
  cwd: string | null;
  queryClient: QueryClient;
}) {
  return mutationOptions({
    mutationKey: gitMutationKeys.createStash(input.environmentId, input.cwd),
    mutationFn: async (args: { message?: string; includeUntracked: boolean }) => {
      if (!input.cwd || !input.environmentId) {
        throw new Error("Creating a stash is unavailable.");
      }
      return ensureEnvironmentApi(input.environmentId).vcs.createStash({
        cwd: input.cwd,
        includeUntracked: args.includeUntracked,
        ...(args.message ? { message: args.message } : {}),
      });
    },
    onSettled: async () => {
      await input.queryClient.invalidateQueries({ queryKey: gitQueryKeys.all });
    },
  });
}

export function gitApplyStashMutationOptions(input: {
  environmentId: EnvironmentId | null;
  cwd: string | null;
  queryClient: QueryClient;
}) {
  return mutationOptions({
    mutationKey: gitMutationKeys.applyStash(input.environmentId, input.cwd),
    mutationFn: async (args: {
      selector: string;
      expectedStashId: string;
      dropAfterApply: boolean;
    }) => {
      if (!input.cwd || !input.environmentId) {
        throw new Error("Applying a stash is unavailable.");
      }
      return ensureEnvironmentApi(input.environmentId).vcs.applyStash({
        cwd: input.cwd,
        selector: args.selector,
        expectedStashId: args.expectedStashId,
        dropAfterApply: args.dropAfterApply,
      });
    },
    onSettled: async () => {
      await input.queryClient.invalidateQueries({ queryKey: gitQueryKeys.all });
    },
  });
}

export function gitDropStashMutationOptions(input: {
  environmentId: EnvironmentId | null;
  cwd: string | null;
  queryClient: QueryClient;
}) {
  return mutationOptions({
    mutationKey: gitMutationKeys.dropStash(input.environmentId, input.cwd),
    mutationFn: async (args: { selector: string; expectedStashId: string }) => {
      if (!input.cwd || !input.environmentId) {
        throw new Error("Dropping a stash is unavailable.");
      }
      return ensureEnvironmentApi(input.environmentId).vcs.dropStash({
        cwd: input.cwd,
        selector: args.selector,
        expectedStashId: args.expectedStashId,
      });
    },
    onSettled: async () => {
      await input.queryClient.invalidateQueries({ queryKey: gitQueryKeys.all });
    },
  });
}

/**
 * Probes which auth fixes apply to the repository's remote (gh login state,
 * SSH access). Server-side probes can take several seconds, so this only
 * runs while the remediation dialog is open.
 */
export function gitAuthRemediationPlanQueryOptions(input: {
  environmentId: EnvironmentId | null;
  cwd: string | null;
  enabled?: boolean;
}) {
  return queryOptions({
    queryKey: gitQueryKeys.authRemediationPlan(input.environmentId, input.cwd),
    queryFn: async () => {
      if (!input.cwd || !input.environmentId) {
        throw new Error("Authentication remediation is unavailable.");
      }
      const api = ensureEnvironmentApi(input.environmentId);
      return api.git.authRemediationPlan({ cwd: input.cwd });
    },
    enabled: input.environmentId !== null && input.cwd !== null && (input.enabled ?? true),
    staleTime: 15_000,
    retry: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
}

export function gitApplyAuthRemediationMutationOptions(input: {
  environmentId: EnvironmentId | null;
  cwd: string | null;
  queryClient: QueryClient;
}) {
  return mutationOptions({
    mutationKey: gitMutationKeys.applyAuthRemediation(input.environmentId, input.cwd),
    mutationFn: async (args: { actionId: GitAuthRemediationActionId }) => {
      if (!input.cwd || !input.environmentId) {
        throw new Error("Authentication remediation is unavailable.");
      }
      const api = ensureEnvironmentApi(input.environmentId);
      return api.git.applyAuthRemediation({ cwd: input.cwd, actionId: args.actionId });
    },
    onSuccess: async () => {
      await Promise.all([
        input.queryClient.invalidateQueries({
          queryKey: gitQueryKeys.authRemediationPlan(input.environmentId, input.cwd),
        }),
        invalidateGitBranchQueries(input.queryClient, input.environmentId, input.cwd),
      ]);
    },
  });
}

export function sourceControlPublishRepositoryMutationOptions(input: {
  environmentId: EnvironmentId | null;
  cwd: string | null;
  queryClient: QueryClient;
}) {
  return mutationOptions({
    mutationKey: gitMutationKeys.publishRepository(input.environmentId, input.cwd),
    mutationFn: async (args: Omit<SourceControlPublishRepositoryInput, "cwd">) => {
      if (!input.cwd || !input.environmentId) {
        throw new Error("Repository publishing is unavailable.");
      }
      const api = ensureEnvironmentApi(input.environmentId);
      return api.sourceControl.publishRepository({ cwd: input.cwd, ...args });
    },
    onSuccess: async () => {
      await invalidateGitBranchQueries(input.queryClient, input.environmentId, input.cwd);
    },
  });
}

/** Clones a repository into a new folder, which the caller then adds as a project. */
export function gitCloneRepositoryMutationOptions(input: { environmentId: EnvironmentId | null }) {
  return mutationOptions({
    mutationKey: gitMutationKeys.cloneRepository(input.environmentId),
    mutationFn: (args: SourceControlCloneRepositoryInput) => {
      if (!input.environmentId) {
        throw new Error("Cloning is unavailable.");
      }
      return ensureEnvironmentApi(input.environmentId).sourceControl.cloneRepository(args);
    },
  });
}

/**
 * Adds a worktree. The caller refreshes git views when it's done, since one
 * action can add or remove several worktrees.
 *
 * @deprecated Use a VCS-named mutation helper once the UI naming migration lands.
 */
export function gitCreateWorktreeMutationOptions(input: { environmentId: EnvironmentId | null }) {
  return mutationOptions({
    mutationKey: gitMutationKeys.createWorktree(input.environmentId),
    mutationFn: (
      args: Parameters<ReturnType<typeof ensureEnvironmentApi>["vcs"]["createWorktree"]>[0],
    ) => {
      if (!input.environmentId) {
        throw new Error("Worktree creation is unavailable.");
      }
      return ensureEnvironmentApi(input.environmentId).vcs.createWorktree(args);
    },
  });
}

/**
 * The repository's checkouts with their cleanup state. Fetched on demand (the
 * branch menu opens it) and never polled: the list only moves when the user
 * creates or removes a worktree, and both paths invalidate it.
 */
export function vcsListWorktreesQueryOptions(input: {
  environmentId: EnvironmentId | null;
  cwd: string | null;
  enabled?: boolean;
}) {
  return queryOptions({
    queryKey: gitQueryKeys.worktrees(input.environmentId, input.cwd),
    queryFn: async () => {
      if (!input.cwd || !input.environmentId) {
        throw new Error("Worktrees are unavailable.");
      }
      return ensureEnvironmentApi(input.environmentId).vcs.listWorktrees({ cwd: input.cwd });
    },
    enabled: input.environmentId !== null && input.cwd !== null && (input.enabled ?? true),
    staleTime: 5_000,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
}

/**
 * The repository's worktrees that Threadlines did not make, for picking up
 * (docs/design/worktree-pickup.md). Without `statuses` they are only named,
 * which is one git call: the new-thread screen asks that for every project
 * it shows, and keeps the answer for minutes. With `statuses` each is read
 * (what changed, how far ahead), which takes seconds on a repository with
 * dozens: only a list that is laid out asks for it.
 */
export function vcsWorktreesMadeElsewhereQueryOptions(input: {
  environmentId: EnvironmentId | null;
  cwd: string | null;
  statuses: boolean;
  enabled?: boolean;
}) {
  return queryOptions({
    queryKey: gitQueryKeys.worktreesMadeElsewhere(input.environmentId, input.cwd, input.statuses),
    queryFn: async () => {
      if (!input.cwd || !input.environmentId) {
        throw new Error("Worktrees are unavailable.");
      }
      return ensureEnvironmentApi(input.environmentId).vcs.listWorktrees({
        cwd: input.cwd,
        scope: "elsewhere",
        statuses: input.statuses,
      });
    },
    enabled: input.environmentId !== null && input.cwd !== null && (input.enabled ?? true),
    staleTime: input.statuses ? 30_000 : 5 * 60_000,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
}

/**
 * Removes a worktree. The caller refreshes git views when it's done: a
 * cleanup removes many in a row and refreshes once at the end.
 *
 * @deprecated Use a VCS-named mutation helper once the UI naming migration lands.
 */
export function gitRemoveWorktreeMutationOptions(input: { environmentId: EnvironmentId | null }) {
  return mutationOptions({
    mutationKey: gitMutationKeys.removeWorktree(input.environmentId),
    mutationFn: (
      args: Parameters<ReturnType<typeof ensureEnvironmentApi>["vcs"]["removeWorktree"]>[0],
    ) => {
      if (!input.environmentId) {
        throw new Error("Worktree removal is unavailable.");
      }
      return ensureEnvironmentApi(input.environmentId).vcs.removeWorktree(args);
    },
  });
}

export function vcsListWorktreeSnapshotsQueryOptions(input: {
  environmentId: EnvironmentId | null;
  cwd: string | null;
  enabled?: boolean;
}) {
  return queryOptions({
    queryKey: gitQueryKeys.worktreeSnapshots(input.environmentId, input.cwd),
    queryFn: async () => {
      if (!input.cwd || !input.environmentId) {
        throw new Error("Worktree recovery snapshots are unavailable.");
      }
      return ensureEnvironmentApi(input.environmentId).vcs.listWorktreeSnapshots({
        cwd: input.cwd,
      });
    },
    enabled: input.environmentId !== null && input.cwd !== null && (input.enabled ?? true),
    staleTime: 5_000,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
}

export function vcsRestoreWorktreeSnapshotMutationOptions(input: {
  environmentId: EnvironmentId | null;
}) {
  return mutationOptions({
    mutationKey: gitMutationKeys.restoreWorktreeSnapshot(input.environmentId),
    mutationFn: (
      args: Parameters<
        ReturnType<typeof ensureEnvironmentApi>["vcs"]["restoreWorktreeSnapshot"]
      >[0],
    ) => {
      if (!input.environmentId) {
        throw new Error("Worktree recovery is unavailable.");
      }
      return ensureEnvironmentApi(input.environmentId).vcs.restoreWorktreeSnapshot(args);
    },
  });
}

export function vcsDeleteWorktreeSnapshotMutationOptions(input: {
  environmentId: EnvironmentId | null;
}) {
  return mutationOptions({
    mutationKey: gitMutationKeys.deleteWorktreeSnapshot(input.environmentId),
    mutationFn: (
      args: Parameters<ReturnType<typeof ensureEnvironmentApi>["vcs"]["deleteWorktreeSnapshot"]>[0],
    ) => {
      if (!input.environmentId) {
        throw new Error("Worktree recovery is unavailable.");
      }
      return ensureEnvironmentApi(input.environmentId).vcs.deleteWorktreeSnapshot(args);
    },
  });
}

export function vcsHandoffCheckoutMutationOptions(input: {
  environmentId: EnvironmentId | null;
  cwd: string | null;
}) {
  return mutationOptions({
    mutationKey: gitMutationKeys.handoffCheckout(input.environmentId, input.cwd),
    mutationFn: (
      args: Parameters<ReturnType<typeof ensureEnvironmentApi>["vcs"]["handoffCheckout"]>[0],
    ) => {
      if (!input.environmentId) {
        throw new Error("Checkout handoff is unavailable.");
      }
      return ensureEnvironmentApi(input.environmentId).vcs.handoffCheckout(args);
    },
  });
}

export function gitPreparePullRequestThreadMutationOptions(input: {
  environmentId: EnvironmentId | null;
  cwd: string | null;
  projectId?: ProjectId | null | undefined;
  queryClient: QueryClient;
}) {
  return mutationOptions({
    mutationKey: gitMutationKeys.preparePullRequestThread(input.environmentId, input.cwd),
    mutationFn: async (args: {
      reference: string;
      mode: "local" | "worktree";
      threadId?: ThreadId;
    }) => {
      if (!input.cwd || !input.environmentId) {
        throw new Error("Pull request thread preparation is unavailable.");
      }
      const api = ensureEnvironmentApi(input.environmentId);
      return api.git.preparePullRequestThread({
        cwd: input.cwd,
        ...(input.projectId ? { projectId: input.projectId } : {}),
        reference: args.reference,
        mode: args.mode,
        ...(args.threadId ? { threadId: args.threadId } : {}),
      });
    },
    onSuccess: async () => {
      await invalidateGitBranchQueries(input.queryClient, input.environmentId, input.cwd);
    },
  });
}
