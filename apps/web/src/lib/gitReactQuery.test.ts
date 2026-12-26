import { MutationObserver, type MutationObserverOptions, QueryClient } from "@tanstack/react-query";
import { describe, expect, it, vi } from "vite-plus/test";

vi.mock("../environmentApi", () => ({
  ensureEnvironmentApi: vi.fn(),
}));

vi.mock("../wsRpcClient", () => ({
  getWsRpcClient: vi.fn(),
  getWsRpcClientForEnvironment: vi.fn(),
}));

import type { InfiniteData } from "@tanstack/react-query";
import {
  EnvironmentId,
  type VcsCommitGraphResult,
  type VcsListRefsResult,
} from "@threadlines/contracts";

import {
  checkoutChangingGitMutationFilters,
  gitBranchSearchInfiniteQueryOptions,
  gitCheckoutMutationOptions,
  gitCloneRepositoryMutationOptions,
  gitCreateRefMutationOptions,
  gitRemoveWorktreeMutationOptions,
  runGitMutation,
  gitCommitGraphQueryOptions,
  gitMutationKeys,
  gitWorkingTreeDiffQueryOptions,
  invalidateGitQueries,
  invalidateGitWorkingTreeDiffQueries,
} from "./gitReactQuery";
import { ensureEnvironmentApi } from "../environmentApi";

const BRANCH_QUERY_RESULT: VcsListRefsResult = {
  refs: [],
  isRepo: true,
  hasPrimaryRemote: true,
  nextCursor: null,
  totalCount: 0,
};

const BRANCH_SEARCH_RESULT: InfiniteData<VcsListRefsResult, number> = {
  pages: [BRANCH_QUERY_RESULT],
  pageParams: [0],
};
const COMMIT_GRAPH_RESULT: VcsCommitGraphResult = {
  commits: [],
  truncated: false,
};
const ENVIRONMENT_A = EnvironmentId.make("environment-a");
const ENVIRONMENT_B = EnvironmentId.make("environment-b");

describe("git ref query options", () => {
  it("refreshes the shared snapshot once and does not poll in the background", async () => {
    const listRefs = vi.fn(async () => BRANCH_QUERY_RESULT);
    vi.mocked(ensureEnvironmentApi).mockReturnValue({ vcs: { listRefs } } as never);
    const options = gitBranchSearchInfiniteQueryOptions({
      environmentId: ENVIRONMENT_A,
      cwd: "/repo/a",
      query: "feature",
    });

    await options.queryFn?.({ pageParam: 0 } as never);
    await options.queryFn?.({ pageParam: 100 } as never);

    expect(listRefs).toHaveBeenNthCalledWith(1, {
      cwd: "/repo/a",
      query: "feature",
      cursor: 0,
      limit: 100,
      refresh: true,
    });
    expect(listRefs).toHaveBeenNthCalledWith(2, {
      cwd: "/repo/a",
      query: "feature",
      cursor: 100,
      limit: 100,
      refresh: false,
    });
    expect(options.refetchInterval).toBeUndefined();
  });
});

describe("checkoutChangingGitMutationFilters", () => {
  it("counts a checkout busy while any surface changes it, where the change lands", async () => {
    let settle: () => void = () => {};
    const unsettled = new Promise<never>((_resolve, reject) => {
      settle = () => reject(new Error("settled"));
    });
    vi.mocked(ensureEnvironmentApi).mockReturnValue({
      vcs: {
        switchRef: () => unsettled,
        createRef: () => unsettled,
        removeWorktree: () => unsettled,
      },
      sourceControl: { cloneRepository: () => unsettled },
    } as never);
    const queryClient = new QueryClient();
    function start<TData, TVariables>(
      options: MutationObserverOptions<TData, Error, TVariables>,
      variables: TVariables,
    ) {
      void new MutationObserver(queryClient, options).mutate(variables).catch(() => undefined);
    }
    const busy = (environmentId: EnvironmentId, cwd: string) =>
      queryClient.isMutating(checkoutChangingGitMutationFilters(environmentId, cwd));

    // The composer's picker reads /repo but switches the main checkout.
    start(
      gitCheckoutMutationOptions({ environmentId: ENVIRONMENT_A, cwd: "/repo/wt", queryClient }),
      {
        cwd: "/repo",
        refName: "main",
      },
    );
    start(
      gitCreateRefMutationOptions({ environmentId: ENVIRONMENT_A, cwd: "/repo/b", queryClient }),
      "feature",
    );
    start(
      {
        mutationKey: gitMutationKeys.generateCommitMessage(ENVIRONMENT_A, "/repo/c"),
        mutationFn: () => unsettled,
      },
      undefined,
    );
    start(gitRemoveWorktreeMutationOptions({ environmentId: ENVIRONMENT_A }), {
      cwd: "/repo/d",
      path: "/repo/d-worktree",
    });
    start(gitCloneRepositoryMutationOptions({ environmentId: ENVIRONMENT_A }), {
      remoteUrl: "https://github.com/example/new.git",
      destinationPath: "/code/new",
    });

    await vi.waitFor(() => expect(busy(ENVIRONMENT_A, "/repo")).toBe(1));
    expect(busy(ENVIRONMENT_A, "/repo/wt")).toBe(0);
    expect(busy(ENVIRONMENT_A, "/repo/b")).toBe(1);
    expect(busy(ENVIRONMENT_B, "/repo/b")).toBe(0);
    // Writing a commit message only reads the checkout.
    expect(busy(ENVIRONMENT_A, "/repo/c")).toBe(0);
    // Removing a worktree changes that worktree, however its path is spelled,
    // and not the repository that runs git for it.
    expect(busy(ENVIRONMENT_A, "/repo/d-worktree/")).toBe(1);
    expect(busy(ENVIRONMENT_A, "/repo/d")).toBe(0);
    // A clone makes the folder it names.
    expect(busy(ENVIRONMENT_A, "/code/new")).toBe(1);

    settle();
    await vi.waitFor(() => expect(busy(ENVIRONMENT_A, "/repo")).toBe(0));
  });
});

describe("runGitMutation", () => {
  it("counts the checkout busy while it runs, then lets the cache drop it", async () => {
    let finish: () => void = () => {};
    vi.mocked(ensureEnvironmentApi).mockReturnValue({
      vcs: {
        removeWorktree: () =>
          new Promise<void>((resolve) => {
            finish = resolve;
          }),
      },
    } as never);
    const queryClient = new QueryClient({ defaultOptions: { mutations: { gcTime: 0 } } });
    const run = runGitMutation(
      queryClient,
      gitRemoveWorktreeMutationOptions({ environmentId: ENVIRONMENT_A }),
      { cwd: "/repo", path: "/repo-worktree", force: true },
    );
    const busy = () =>
      queryClient.isMutating(checkoutChangingGitMutationFilters(ENVIRONMENT_A, "/repo-worktree"));

    await vi.waitFor(() => expect(busy()).toBe(1));
    finish();
    await run;
    expect(busy()).toBe(0);
    await vi.waitFor(() => expect(queryClient.getMutationCache().getAll()).toHaveLength(0));
  });
});

describe("invalidateGitQueries", () => {
  it("can invalidate a single cwd without blasting other git query scopes", async () => {
    const queryClient = new QueryClient();

    queryClient.setQueryData(
      gitBranchSearchInfiniteQueryOptions({
        environmentId: ENVIRONMENT_A,
        cwd: "/repo/a",
        query: "feature",
      }).queryKey,
      BRANCH_SEARCH_RESULT,
    );
    queryClient.setQueryData(
      gitBranchSearchInfiniteQueryOptions({
        environmentId: ENVIRONMENT_B,
        cwd: "/repo/b",
        query: "feature",
      }).queryKey,
      BRANCH_SEARCH_RESULT,
    );
    queryClient.setQueryData(
      gitCommitGraphQueryOptions({
        environmentId: ENVIRONMENT_A,
        cwd: "/repo/a",
      }).queryKey,
      COMMIT_GRAPH_RESULT,
    );
    queryClient.setQueryData(
      gitCommitGraphQueryOptions({
        environmentId: ENVIRONMENT_B,
        cwd: "/repo/b",
      }).queryKey,
      COMMIT_GRAPH_RESULT,
    );

    await invalidateGitQueries(queryClient, { environmentId: ENVIRONMENT_A, cwd: "/repo/a" });

    expect(
      queryClient.getQueryState(
        gitBranchSearchInfiniteQueryOptions({
          environmentId: ENVIRONMENT_A,
          cwd: "/repo/a",
          query: "feature",
        }).queryKey,
      )?.isInvalidated,
    ).toBe(true);
    expect(
      queryClient.getQueryState(
        gitBranchSearchInfiniteQueryOptions({
          environmentId: ENVIRONMENT_B,
          cwd: "/repo/b",
          query: "feature",
        }).queryKey,
      )?.isInvalidated,
    ).toBe(false);
    expect(
      queryClient.getQueryState(
        gitCommitGraphQueryOptions({
          environmentId: ENVIRONMENT_A,
          cwd: "/repo/a",
        }).queryKey,
      )?.isInvalidated,
    ).toBe(true);
    expect(
      queryClient.getQueryState(
        gitCommitGraphQueryOptions({
          environmentId: ENVIRONMENT_B,
          cwd: "/repo/b",
        }).queryKey,
      )?.isInvalidated,
    ).toBe(false);
  });

  it("reuses commit graph data across page sizes but never across repositories", () => {
    const options = gitCommitGraphQueryOptions({
      environmentId: ENVIRONMENT_A,
      cwd: "/repo/a",
      limit: 48,
    });
    const placeholderData = options.placeholderData as (
      previousData: VcsCommitGraphResult | undefined,
      previousQuery: { queryKey: readonly unknown[] } | undefined,
    ) => VcsCommitGraphResult | undefined;
    const previousKeyFor = (environmentId: EnvironmentId, cwd: string) => ({
      queryKey: gitCommitGraphQueryOptions({ environmentId, cwd, limit: 24 }).queryKey,
    });

    expect(placeholderData(COMMIT_GRAPH_RESULT, previousKeyFor(ENVIRONMENT_A, "/repo/a"))).toEqual(
      COMMIT_GRAPH_RESULT,
    );
    expect(
      placeholderData(COMMIT_GRAPH_RESULT, previousKeyFor(ENVIRONMENT_A, "/repo/b")),
    ).toBeUndefined();
    expect(
      placeholderData(COMMIT_GRAPH_RESULT, previousKeyFor(ENVIRONMENT_B, "/repo/a")),
    ).toBeUndefined();
    expect(placeholderData(COMMIT_GRAPH_RESULT, undefined)).toBeUndefined();
  });
});

describe("invalidateGitWorkingTreeDiffQueries", () => {
  it("invalidates every diff variant for one checkout only", async () => {
    const queryClient = new QueryClient();
    const targetDiffKeys = [false, true].map(
      (ignoreWhitespace) =>
        gitWorkingTreeDiffQueryOptions({
          environmentId: ENVIRONMENT_A,
          cwd: "/repo/a",
          filePaths: null,
          ignoreWhitespace,
        }).queryKey,
    );
    const otherDiffKey = gitWorkingTreeDiffQueryOptions({
      environmentId: ENVIRONMENT_B,
      cwd: "/repo/b",
      filePaths: null,
      ignoreWhitespace: false,
    }).queryKey;

    for (const queryKey of [...targetDiffKeys, otherDiffKey]) {
      queryClient.setQueryData(queryKey, { diff: "cached" });
    }

    await invalidateGitWorkingTreeDiffQueries(queryClient, {
      environmentId: ENVIRONMENT_A,
      cwd: "/repo/a",
    });

    for (const queryKey of targetDiffKeys) {
      expect(queryClient.getQueryState(queryKey)?.isInvalidated).toBe(true);
    }
    expect(queryClient.getQueryState(otherDiffKey)?.isInvalidated).toBe(false);
  });
});
