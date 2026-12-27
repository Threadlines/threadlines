import type {
  EnvironmentId,
  NewWorktreeBaseSettings,
  ProjectId,
  VcsStatusResult,
} from "@threadlines/contracts";
import {
  findRefForBranchName,
  predictNewWorktreeBaseBranch,
  resolveNewWorktreeBaseBranch,
} from "@threadlines/shared/git";
import {
  areFilesystemPathsEqual,
  isFilesystemPathWithin,
  normalizeFilesystemPathForComparison,
} from "@threadlines/shared/path";
import { resolveEffectiveSourceControlSettings } from "@threadlines/shared/serverSettings";
import { type QueryClient, useInfiniteQuery } from "@tanstack/react-query";

import { gitBranchSearchInfiniteQueryOptions } from "../lib/gitReactQuery";
import { useComputerConfig, waitForComputerConfig } from "../newThreadDefaults";
import { selectProjectsForEnvironment, useStore } from "../store";

export function resolveProjectIdForCwd(
  projects: ReadonlyArray<{ readonly id: ProjectId; readonly cwd: string; readonly kind?: string }>,
  cwd: string | null,
): ProjectId | null {
  if (cwd === null || cwd.trim().length === 0) {
    return null;
  }
  const candidates = projects.filter((project) => project.kind !== "general-chat");
  const exactMatches = candidates.filter((project) => areFilesystemPathsEqual(project.cwd, cwd));
  if (exactMatches.length === 1) {
    return exactMatches[0]!.id;
  }
  if (exactMatches.length > 1) {
    return null;
  }
  let bestLength = -1;
  let bestId: ProjectId | null = null;
  let ambiguous = false;
  for (const project of candidates) {
    if (!isFilesystemPathWithin(cwd, project.cwd)) {
      continue;
    }
    const normalizedLength = normalizeFilesystemPathForComparison(project.cwd).length;
    if (normalizedLength > bestLength) {
      bestLength = normalizedLength;
      bestId = project.id;
      ambiguous = false;
    } else if (normalizedLength === bestLength) {
      ambiguous = true;
    }
  }
  return ambiguous ? null : bestId;
}

/**
 * The same base as `useNewWorktreeBaseBranch`, for a send that goes before
 * the hook has it: the branch list can take seconds on a busy repository,
 * and the first message of a new worktree thread waits for it rather than
 * failing. Shares the hook's queries, so a lookup already running is joined,
 * not repeated. Null when the computer's settings never come or no branch
 * fits; a failed lookup rejects.
 */
/** How long a send waits for a computer's settings (a remote one can be slow to connect). */
const SEND_SETTINGS_WAIT_MS = 15_000;

export async function fetchNewWorktreeBaseBranch(input: {
  readonly queryClient: QueryClient;
  readonly environmentId: EnvironmentId;
  readonly cwd: string;
  readonly projectId?: ProjectId | null | undefined;
}): Promise<string | null> {
  const settings = (await waitForComputerConfig(input.environmentId, SEND_SETTINGS_WAIT_MS))
    ?.settings;
  const resolvedProjectId =
    input.projectId ??
    resolveProjectIdForCwd(
      selectProjectsForEnvironment(useStore.getState(), input.environmentId),
      input.cwd,
    );
  const base = settings
    ? resolveEffectiveSourceControlSettings(settings, resolvedProjectId).newWorktreeBase
    : undefined;
  if (base === undefined) {
    return null;
  }
  const namedBranch = base.from === "named" ? base.branch : "";
  const lookup = (query: string) =>
    input.queryClient.fetchInfiniteQuery(
      gitBranchSearchInfiniteQueryOptions({
        environmentId: input.environmentId,
        cwd: input.cwd,
        query,
      }),
    );
  const [listed, named] = await Promise.all([
    lookup(""),
    namedBranch.length > 0 ? lookup(namedBranch) : null,
  ]);
  const listedRefs = listed.pages.flatMap((page) => page.refs);
  return resolveNewWorktreeBaseBranch({
    base,
    refs: [...listedRefs, ...(named?.pages.flatMap((page) => page.refs) ?? [])],
    currentBranch: listedRefs.find((candidate) => candidate.current)?.name ?? null,
  });
}

/**
 * Whether the repository at `cwd` has no commits yet, as a project just made
 * with Git does: a new worktree has nothing to start from there, so its
 * threads work in the project's folder until the first commit. A checkout on
 * a branch without commits, in a repository whose other branches have some,
 * doesn't count.
 */
export function useHasNoCommits(input: {
  readonly environmentId: EnvironmentId;
  readonly cwd: string | null;
  readonly status: Pick<VcsStatusResult, "isRepo" | "headSha"> | null;
}): boolean {
  const branchHasNoCommits = input.status?.isRepo === true && input.status.headSha === null;
  const listed = useInfiniteQuery(
    gitBranchSearchInfiniteQueryOptions({
      environmentId: input.environmentId,
      cwd: input.cwd,
      query: "",
      enabled: branchHasNoCommits,
    }),
  );
  return branchHasNoCommits && (listed.data?.pages[0]?.totalCount ?? 0) === 0;
}

/**
 * The branch a new worktree starts from until the user picks one: the
 * computer's "New worktrees from" setting (Settings › Threads) applied to
 * `cwd`'s refs.
 *
 * `branch` is undefined until it is `needed` and what it rests on is known
 * (the computer's settings, and those refs unless the setting is the current
 * branch). A lookup that fails makes it null, so the user picks a base
 * rather than getting a fallback the setting didn't ask for. The lookups load
 * while the thread only `canStartWorktree`, so switching to a new worktree
 * finds the base ready instead of showing another branch first.
 *
 * `expected` is what to show meanwhile (predictNewWorktreeBaseBranch), and
 * `from` the setting's kind, for naming the branch while neither is known.
 */
export function useNewWorktreeBaseBranch(input: {
  readonly environmentId: EnvironmentId;
  readonly cwd: string | null;
  readonly projectId?: ProjectId | null | undefined;
  readonly currentGitBranch: string | null;
  /** The checkout is on the repository's default branch. */
  readonly currentIsDefault: boolean;
  readonly canStartWorktree: boolean;
  readonly needed: boolean;
}): {
  readonly branch: string | null | undefined;
  readonly expected: string | null;
  readonly from: NewWorktreeBaseSettings["from"] | undefined;
} {
  const settings = useComputerConfig(input.environmentId)?.settings;
  const resolvedProjectId = useStore((state) =>
    input.projectId != null
      ? input.projectId
      : resolveProjectIdForCwd(selectProjectsForEnvironment(state, input.environmentId), input.cwd),
  );
  const base = settings
    ? resolveEffectiveSourceControlSettings(settings, resolvedProjectId).newWorktreeBase
    : undefined;
  const branch = useResolvedNewWorktreeBaseBranch(input, base);
  return {
    branch,
    // A prediction only while the lookup runs: once it has answered, even
    // with no branch, its answer stands.
    expected:
      branch !== undefined
        ? branch
        : predictNewWorktreeBaseBranch({
            base,
            currentGitBranch: input.currentGitBranch,
            currentIsDefault: input.currentIsDefault,
          }),
    from: base?.from,
  };
}

function useResolvedNewWorktreeBaseBranch(
  input: Parameters<typeof useNewWorktreeBaseBranch>[0],
  base: NewWorktreeBaseSettings | undefined,
): string | null | undefined {
  const namedBranch = base?.from === "named" ? base.branch : "";
  const load = input.canStartWorktree || input.needed;
  // The unfiltered list leads with the current and default branches; a
  // search leads with the branch of exactly that name.
  const listed = useInfiniteQuery(
    gitBranchSearchInfiniteQueryOptions({
      environmentId: input.environmentId,
      cwd: input.cwd,
      query: "",
      enabled: load,
    }),
  );
  const named = useInfiniteQuery(
    gitBranchSearchInfiniteQueryOptions({
      environmentId: input.environmentId,
      cwd: input.cwd,
      query: namedBranch,
      enabled: load && namedBranch.length > 0,
    }),
  );
  if (!input.needed || base === undefined) {
    return undefined;
  }
  if (base.from === "current" && input.currentGitBranch !== null) {
    return input.currentGitBranch;
  }
  // A lookup that failed without a past answer finds no base: the user picks
  // one rather than getting a fallback the setting didn't ask for.
  if (
    (listed.data === undefined && listed.isError) ||
    (namedBranch.length > 0 && named.data === undefined && named.isError)
  ) {
    return null;
  }
  // One still loading says nothing about where the branch is yet.
  if (listed.data === undefined || (namedBranch.length > 0 && named.data === undefined)) {
    return undefined;
  }
  const listedRefs = listed.data.pages.flatMap((page) => page.refs);
  const refs = [...listedRefs, ...(named.data?.pages.flatMap((page) => page.refs) ?? [])];
  // A cached lookup that missed the branch waits for the refetch, which may
  // find one made since.
  if (named.isFetching && findRefForBranchName(refs, namedBranch) === null) {
    return undefined;
  }
  return resolveNewWorktreeBaseBranch({
    base,
    refs,
    currentBranch:
      input.currentGitBranch ?? listedRefs.find((candidate) => candidate.current)?.name ?? null,
  });
}
