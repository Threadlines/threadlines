import {
  CI_LOG_MAX_LINES,
  type CiDispatchInput,
  type CiDispatchResult,
  type CiJob,
  type CiRun,
  type CiRunAction,
  type CiRunDetail,
  type CiRunsFilter,
  type CiRunsResult,
  type CiServiceError,
  type CiWorkflowsResult,
  type EnvironmentId,
} from "@threadlines/contracts";
import {
  keepPreviousData,
  mutationOptions,
  queryOptions,
  useQueries,
  type QueryClient,
} from "@tanstack/react-query";

import {
  isCiLive,
  matchesCiFilter,
  mergeCiRepositories,
  type CiRepositoryEntry,
  type CiSource,
} from "~/components/ci/ci.logic";
import { ciRepositoryKey } from "~/components/ci/ciRoute.logic";
import { ensureEnvironmentApi } from "~/environmentApi";
import { usePrimaryEnvironmentDescriptor, usePrimaryEnvironmentId } from "~/environments/primary";
import {
  useSavedEnvironmentRegistryStore,
  useSavedEnvironmentRuntimeStore,
} from "~/environments/runtime";
import { type CapableEnvironment, capableEnvironmentsOf } from "~/lib/capableEnvironments";
import {
  isRetryableRequestFailure,
  TransportRequestRetriesExhaustedError,
} from "~/rpc/transportError";

const LIVE_INTERVAL_MS = 10_000;
const IDLE_INTERVAL_MS = 60_000;
const DORMANT_INTERVAL_MS = 5 * 60_000;
const DORMANT_AFTER_MS = 24 * 60 * 60_000;
const LIVE_RUN_INTERVAL_MS = 6_000;
/** The host counts requests, so after "too many" nothing asks again for this long. */
const RATE_LIMIT_WAIT_MS = 5 * 60_000;
/** Up to this many repositories are each read at the full pace. */
const FULL_PACE_REPOSITORIES = 4;
const READ_STALE_TIME_MS = 5_000;
/** The workflows' lines come from a second, wider list. The first one keeps them current. */
const OVERVIEW_INTERVAL_MS = 5 * 60_000;
/** Runs that are over seldom change, and new ones arrive with the lists. */
const HISTORY_INTERVAL_MS = 15 * 60_000;
/** A run that goes on may be too old for the lists, when someone started it again. */
const HISTORY_LIVE_INTERVAL_MS = 2 * 60_000;
/** How many lines of a step's log are asked for at once. */
const LOG_LINES = Math.min(200, CI_LOG_MAX_LINES);
/** Kept long enough that coming back to the page shows its rows at once. */
const RUNS_GC_TIME_MS = 30 * 60_000;
/** Short, so a branch pushed just now is there when the list opens. */
const REFS_STALE_TIME_MS = 10_000;

export type CiErrorReason = CiServiceError["reason"];

/** Why the server refused, or null for anything else, such as a lost connection. */
export function ciErrorReason(error: unknown): CiErrorReason | null {
  return typeof error === "object" &&
    error !== null &&
    "_tag" in error &&
    error._tag === "CiServiceError"
    ? (error as CiServiceError).reason
    : null;
}

export function ciErrorText(error: unknown): string {
  if (ciErrorReason(error) !== null) return (error as CiServiceError).detail;
  if (error instanceof TransportRequestRetriesExhaustedError || isRetryableRequestFailure(error)) {
    return "Couldn't reach that computer. Check that it's connected, then try again.";
  }
  return error instanceof Error && error.message.trim().length > 0
    ? error.message
    : "Something went wrong. Try again.";
}

export function isCiSignInError(error: unknown): boolean {
  const reason = ciErrorReason(error);
  return reason === "missing-tool" || reason === "unauthenticated";
}

/** Older answers than this can't come from a server's cache: its clock moved. */
const CLOCK_RESET_MS = 10 * 60_000;
const clockOffsets = new Map<EnvironmentId, number>();

/**
 * Learns a computer's clock from when it says it read an answer. A cached
 * answer was read a while ago, so it only ever makes the clock look late: the
 * furthest ahead one is the closest. Measured from the page's own monotonic
 * time, so the device's clock plays no part.
 */
export function noteCiReadAt(environmentId: EnvironmentId, readAt: string): void {
  const offset = Date.parse(readAt) - performance.now();
  if (Number.isNaN(offset)) return;
  const known = clockOffsets.get(environmentId);
  if (known === undefined || offset > known || known - offset > CLOCK_RESET_MS) {
    clockOffsets.set(environmentId, offset);
  }
}

/** A moment on this device, as that computer's clock has it. */
export function ciServerTime(environmentId: EnvironmentId, deviceMs: number): number {
  const offset = clockOffsets.get(environmentId);
  return offset === undefined ? deviceMs : deviceMs - Date.now() + performance.now() + offset;
}

export const ciQueryKeys = {
  all: ["ci"] as const,
  repositories: (environmentId: EnvironmentId) => ["ci", "repositories", environmentId] as const,
  runs: (repositoryKey: string, filter: CiRunsFilter, pages: number) =>
    ["ci", "runs", repositoryKey, filter, pages] as const,
  repositoryRuns: (repositoryKey: string) => ["ci", "runs", repositoryKey] as const,
  run: (repositoryKey: string, runId: string) => ["ci", "run", repositoryKey, runId] as const,
  /**
   * By when the job ended too: some hosts run a job again under its old id. Older
   * Forgejo servers don't say when that was, so the run's own times stand in.
   */
  log: (
    source: CiSource,
    run: Pick<CiRun, "id" | "startedAt" | "endedAt">,
    job: Pick<CiJob, "id" | "completedAt">,
    stepNumber: number | null,
  ) =>
    [
      "ci",
      "log",
      ciSourceKey(source),
      source.environmentId,
      run.id,
      job.id,
      job.completedAt ?? run.endedAt ?? run.startedAt,
      stepNumber,
    ] as const,
  workflows: (repositoryKey: string) => ["ci", "workflows", repositoryKey] as const,
  refs: (source: CiSource, query: string) =>
    ["ci", "refs", ciSourceKey(source), source.environmentId, query] as const,
  histories: (repositoryKey: string) => ["ci", "history", repositoryKey] as const,
  history: (repositoryKey: string, workflowId: string) =>
    [...ciQueryKeys.histories(repositoryKey), workflowId] as const,
};

/** The connected computers whose servers have the CI page, this one first. */
export function useCiEnvironments(): readonly CapableEnvironment[] {
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const primaryDescriptor = usePrimaryEnvironmentDescriptor();
  const savedById = useSavedEnvironmentRegistryStore((state) => state.byId);
  const runtimeById = useSavedEnvironmentRuntimeStore((state) => state.byId);
  return capableEnvironmentsOf("ci", {
    primaryEnvironmentId,
    primaryDescriptor,
    runtimeById,
    savedLabelOf: (environmentId) => savedById[environmentId]?.label ?? null,
  });
}

export interface CiEnvironmentFailure {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly message: string;
}

export interface CiRepositoriesSnapshot {
  readonly environments: readonly CapableEnvironment[];
  readonly repositories: readonly CiRepositoryEntry[];
  readonly failures: readonly CiEnvironmentFailure[];
  /** No computer has answered yet and one still may. */
  readonly isPending: boolean;
  /** Some computer's first answer is still to come, so there may be more of them. */
  readonly isReading: boolean;
  readonly retry: () => void;
}

/** Every repository on every connected computer, each once. */
export function useCiRepositories(): CiRepositoriesSnapshot {
  const environments = useCiEnvironments();
  const results = useQueries({
    queries: environments.map(({ environmentId }) =>
      queryOptions({
        queryKey: ciQueryKeys.repositories(environmentId),
        queryFn: () => ensureEnvironmentApi(environmentId).ci.repositories(),
        retry: false,
        staleTime: 30_000,
        refetchInterval: (query) => (query.state.status === "error" ? IDLE_INTERVAL_MS : false),
        refetchIntervalInBackground: false,
      }),
    ),
  });
  return {
    environments,
    repositories: mergeCiRepositories(
      environments.map(({ environmentId }, index) => ({
        environmentId,
        repositories: results[index]?.data?.repositories ?? [],
      })),
    ),
    failures: environments.flatMap(({ environmentId, label }, index) => {
      const error = results[index]?.error;
      return error ? [{ environmentId, label, message: ciErrorText(error) }] : [];
    }),
    isPending:
      results.some((result) => result.isPending) &&
      !results.some((result) => (result.data?.repositories.length ?? 0) > 0),
    isReading: results.some((result) => result.isLoading),
    retry: () => {
      for (const result of results) if (result.isError) void result.refetch();
    },
  };
}

/** An answer, and the computer it came from: what the user does next goes to the same one. */
export type CiAnswer<Result> = Result & { readonly source: CiSource };

/** Asks the computers in turn, moving on only from one that lacks the host's tool or is signed out of it. */
export async function readFromCiSources<Result>(
  sources: readonly CiSource[],
  read: (source: CiSource) => Promise<Result>,
): Promise<CiAnswer<Result>> {
  let refusal: unknown = null;
  for (const source of sources) {
    try {
      return { ...(await read(source)), source };
    } catch (error) {
      if (!isCiSignInError(error)) throw error;
      refusal ??= error;
    }
  }
  throw refusal ?? new Error("No connected computer has this repository.");
}

/** How long until a repository's runs are read again. */
export function ciRunsRefetchInterval(input: {
  readonly data: Pick<CiRunsResult, "runs" | "readAt"> | undefined;
  readonly error: unknown;
  readonly repositoryCount: number;
  readonly pages: number;
}): number {
  if (ciErrorReason(input.error) === "rate-limited") return RATE_LIMIT_WAIT_MS;
  // Every older page on show is read again too.
  const stretch = Math.max(1, input.repositoryCount / FULL_PACE_REPOSITORIES) * input.pages;
  const runs: readonly CiRun[] = input.data?.runs ?? [];
  if (runs.some((run) => isCiLive(run.status))) return LIVE_INTERVAL_MS * stretch;
  const readAt = Date.parse(input.data?.readAt ?? "");
  const isDormant =
    input.data !== undefined &&
    !runs.some((run) => readAt - Date.parse(run.updatedAt) < DORMANT_AFTER_MS);
  return isDormant
    ? Math.max(DORMANT_INTERVAL_MS, IDLE_INTERVAL_MS * stretch)
    : IDLE_INTERVAL_MS * stretch;
}

function mayAskAgain({
  state,
}: {
  readonly state: { readonly error: unknown; readonly errorUpdatedAt: number };
}): boolean {
  return (
    ciErrorReason(state.error) !== "rate-limited" ||
    Date.now() - state.errorUpdatedAt >= RATE_LIMIT_WAIT_MS
  );
}

export type CiRunsAnswer = CiAnswer<CiRunsResult>;

/** Reads the first pages together, so a run that moves from one to the next is never lost. */
async function readRunPages(
  source: CiSource,
  filter: CiRunsFilter,
  pages: number,
): Promise<CiRunsResult> {
  const api = ensureEnvironmentApi(source.environmentId).ci;
  const first = await api.runs({ ...source.repository, filter });
  noteCiReadAt(source.environmentId, first.readAt);
  const runs = new Map(first.runs.map((run) => [run.id, run]));
  let hasMore = first.hasMore;
  for (let page = 2; page <= pages && hasMore; page += 1) {
    const next = await api.runs({ ...source.repository, filter, page });
    for (const run of next.runs) if (!runs.has(run.id)) runs.set(run.id, run);
    hasMore = next.hasMore;
  }
  return { ...first, runs: [...runs.values()], hasMore };
}

export function ciRunsQueryOptions(input: {
  readonly repository: CiRepositoryEntry;
  readonly filter: CiRunsFilter;
  readonly pages: number;
  readonly repositoryCount: number;
  readonly enabled: boolean;
  /** Read for the workflows' lines, beside a list that is read at the full pace. */
  readonly isOverview?: boolean;
  readonly queryClient: QueryClient;
}) {
  const { repository, filter, pages, isOverview = false } = input;
  const cached = (of: CiRunsFilter, pageCount: number) =>
    input.queryClient.getQueryData<CiRunsAnswer>(ciQueryKeys.runs(repository.key, of, pageCount));
  return queryOptions({
    queryKey: ciQueryKeys.runs(repository.key, filter, pages),
    queryFn: () =>
      readFromCiSources(repository.sources, (source) => readRunPages(source, filter, pages)),
    enabled: input.enabled,
    retry: false,
    staleTime: isOverview ? OVERVIEW_INTERVAL_MS : READ_STALE_TIME_MS,
    gcTime: RUNS_GC_TIME_MS,
    // What is known already stays up: the shorter list while an older page
    // loads, and the All tab's own rows on the way to another tab.
    placeholderData: () => {
      if (pages > 1) return cached(filter, pages - 1);
      const all = filter === "all" ? undefined : cached("all", 1);
      const runs = all?.runs.filter((run) => matchesCiFilter(run, filter)) ?? [];
      return all && runs.length > 0 ? { ...all, runs, hasMore: false } : undefined;
    },
    refetchOnWindowFocus: mayAskAgain,
    refetchInterval: (query) =>
      Math.max(
        isOverview ? OVERVIEW_INTERVAL_MS : 0,
        ciRunsRefetchInterval({
          data: query.state.data,
          error: query.state.error,
          repositoryCount: input.repositoryCount,
          pages,
        }),
      ),
    refetchIntervalInBackground: false,
  });
}

/** One workflow's latest runs on main and in releases, further back than the lists go. */
export function ciWorkflowHistoryQueryOptions(input: {
  readonly repository: CiRepositoryEntry;
  readonly workflowId: string;
}) {
  const { repository, workflowId } = input;
  return queryOptions({
    queryKey: ciQueryKeys.history(repository.key, workflowId),
    queryFn: () =>
      readFromCiSources(repository.sources, async (source) => {
        const answer = await ensureEnvironmentApi(source.environmentId).ci.runs({
          ...source.repository,
          filter: "main",
          workflowId,
        });
        // An older server answers with every workflow's runs.
        return { ...answer, runs: answer.runs.filter((run) => run.workflowId === workflowId) };
      }),
    retry: false,
    staleTime: HISTORY_INTERVAL_MS,
    // Kept as long as it is good, also while another tab is open.
    gcTime: HISTORY_INTERVAL_MS,
    refetchOnWindowFocus: false,
    refetchInterval: ({ state }) =>
      !state.error && state.data?.runs.some((run) => isCiLive(run.status))
        ? HISTORY_LIVE_INTERVAL_MS
        : HISTORY_INTERVAL_MS,
    refetchIntervalInBackground: false,
  });
}

/** The key reads about one repository share, from whichever screen they come. */
export function ciSourceKey({ repository }: CiSource): string {
  return repository.host
    ? ciRepositoryKey({ host: repository.host, repository: repository.repository })
    : `${repository.projectId}/${repository.repository}`.toLowerCase();
}

export type CiRunAnswer = CiAnswer<CiRunDetail>;

export function ciRunQueryOptions(input: {
  readonly repositoryKey: string;
  readonly sources: readonly CiSource[];
  readonly runId: string;
  /** Started a moment ago: the host may not know the run yet. */
  readonly justStarted?: boolean;
  /** A cancel or re-run was asked for and doesn't show yet. */
  readonly awaitsChange?: boolean;
}) {
  return queryOptions({
    // An answer, and what it lets the user do, belongs to the computer it came
    // from. When one comes or goes the run is read again.
    queryKey: [
      ...ciQueryKeys.run(input.repositoryKey, input.runId),
      ...input.sources.map(({ environmentId }) => environmentId),
    ],
    placeholderData: keepPreviousData,
    queryFn: () =>
      readFromCiSources(input.sources, async (source) => {
        const detail = await ensureEnvironmentApi(source.environmentId).ci.run({
          ...source.repository,
          runId: input.runId,
        });
        noteCiReadAt(source.environmentId, detail.readAt);
        return detail;
      }),
    enabled: input.sources.length > 0,
    retry: (failures, error) =>
      input.justStarted === true && ciErrorReason(error) === "not-found" && failures < 10,
    retryDelay: 2_000,
    staleTime: READ_STALE_TIME_MS,
    refetchOnWindowFocus: mayAskAgain,
    refetchInterval: (query) => {
      const reason = ciErrorReason(query.state.error);
      if (reason === "rate-limited") return RATE_LIMIT_WAIT_MS;
      if (reason === "not-found") return false;
      const run = query.state.data?.run;
      if (run === undefined) return query.state.error ? IDLE_INTERVAL_MS : false;
      return isCiLive(run.status) || input.awaitsChange === true ? LIVE_RUN_INTERVAL_MS : false;
    },
    refetchIntervalInBackground: false,
  });
}

export function ciJobLogQueryOptions(input: {
  readonly source: CiSource;
  readonly run: Pick<CiRun, "id" | "startedAt" | "endedAt">;
  readonly job: Pick<CiJob, "id" | "completedAt">;
  /** Null reads the whole job. */
  readonly stepNumber: number | null;
}) {
  const { source, run, job, stepNumber } = input;
  return queryOptions({
    queryKey: ciQueryKeys.log(source, run, job, stepNumber),
    queryFn: () =>
      ensureEnvironmentApi(source.environmentId).ci.jobLog({
        ...source.repository,
        runId: run.id,
        jobId: job.id,
        ...(stepNumber === null ? {} : { stepNumber }),
        lines: LOG_LINES,
      }),
    // The host needs a moment to put a finished job's log together. After that it never changes.
    retry: (failures, error) => ciErrorReason(error) === "log-not-ready" && failures < 5,
    retryDelay: 4_000,
    staleTime: Number.POSITIVE_INFINITY,
    refetchOnWindowFocus: false,
  });
}

export type CiWorkflowsAnswer = CiAnswer<CiWorkflowsResult>;

export function ciWorkflowsQueryOptions(repository: CiRepositoryEntry) {
  return queryOptions({
    queryKey: ciQueryKeys.workflows(repository.key),
    queryFn: () =>
      readFromCiSources(repository.sources, (source) =>
        ensureEnvironmentApi(source.environmentId).ci.workflows(source.repository),
      ),
    retry: false,
    staleTime: 60_000,
    refetchOnWindowFocus: false,
  });
}

/** Branches and tags with `query` in their name; an empty one lists the first of each. */
export function ciRefsQueryOptions(source: CiSource, query: string) {
  return queryOptions({
    queryKey: ciQueryKeys.refs(source, query),
    queryFn: () =>
      ensureEnvironmentApi(source.environmentId).ci.refs({
        ...source.repository,
        ...(query === "" ? {} : { query }),
      }),
    retry: false,
    staleTime: REFS_STALE_TIME_MS,
    refetchOnWindowFocus: false,
  });
}

export function ciDispatchMutationOptions(queryClient: QueryClient) {
  return mutationOptions({
    mutationFn: (input: {
      readonly source: CiSource;
      readonly dispatch: Pick<CiDispatchInput, "workflowId" | "ref" | "inputs">;
    }): Promise<CiDispatchResult> =>
      ensureEnvironmentApi(input.source.environmentId).ci.dispatch({
        ...input.source.repository,
        ...input.dispatch,
      }),
    // Never again by itself: the first one may have started.
    retry: false,
    onSettled: (_result, _error, { source }) => {
      void queryClient.invalidateQueries({
        queryKey: ciQueryKeys.repositoryRuns(ciSourceKey(source)),
      });
    },
  });
}

export function ciRunActionMutationOptions(input: {
  readonly repositoryKey: string;
  readonly runId: string;
  readonly queryClient: QueryClient;
}) {
  return mutationOptions({
    mutationFn: ({ source, action }: { readonly source: CiSource; readonly action: CiRunAction }) =>
      ensureEnvironmentApi(source.environmentId).ci.runAction({
        ...source.repository,
        runId: input.runId,
        action,
      }),
    retry: false,
    onSettled: () => {
      void input.queryClient.invalidateQueries({
        queryKey: ciQueryKeys.run(input.repositoryKey, input.runId),
      });
      void input.queryClient.invalidateQueries({
        queryKey: ciQueryKeys.repositoryRuns(input.repositoryKey),
      });
      void input.queryClient.invalidateQueries({
        queryKey: ciQueryKeys.histories(input.repositoryKey),
      });
    },
  });
}
