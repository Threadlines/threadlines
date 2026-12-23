/**
 * The git query keys and the few git calls the startup code makes: archiving a
 * thread with its worktree, and the diff a thread's route fetches ahead. The
 * rest is gitReactQuery.ts, which loads with the panels that use it; startup
 * code imports from here so it doesn't bring all of that along.
 */
import type { EnvironmentId } from "@threadlines/contracts";
import {
  MutationObserver,
  type MutationObserverOptions,
  mutationOptions,
  queryOptions,
  type QueryClient,
} from "@tanstack/react-query";

import { ensureEnvironmentApi } from "../environmentApi";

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
