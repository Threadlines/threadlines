import type { CiInsightNumbers, CiInsightSpan } from "@threadlines/contracts";
import { queryOptions } from "@tanstack/react-query";

import type { CiSource } from "~/components/ci/ci.logic";
import { ensureEnvironmentApi } from "~/environmentApi";

import { readFromCiSources } from "./ciReactQuery";

/** The server itself reads new runs no more often than this. */
const FRESH_MS = 5 * 60_000;
const KEEP_MS = 30 * 60_000;
/** Older runs come a part at a time, so the next part is asked for right away. */
const NEXT_PART_MS = 100;

interface InsightsOf {
  readonly repositoryKey: string;
  /** Only computers whose server has the Insights. */
  readonly sources: readonly CiSource[];
  readonly timeZone: string;
}

/** What the computer has kept: there at once, but it may be a few days old. */
export function ciStoredInsightsQueryOptions({ repositoryKey, sources, timeZone }: InsightsOf) {
  return queryOptions({
    queryKey: ["ci", "insights", repositoryKey, timeZone, "stored"],
    queryFn: () =>
      readFromCiSources(sources, (source) =>
        ensureEnvironmentApi(source.environmentId).ci.insights({
          ...source.repository,
          timeZone,
          storedOnly: true,
        }),
      ),
    retry: false,
    staleTime: Number.POSITIVE_INFINITY,
    gcTime: KEEP_MS,
    refetchOnWindowFocus: false,
  });
}

export function ciInsightsQueryOptions({ repositoryKey, sources, timeZone }: InsightsOf) {
  return queryOptions({
    queryKey: ["ci", "insights", repositoryKey, timeZone],
    queryFn: () =>
      readFromCiSources(sources, (source) =>
        ensureEnvironmentApi(source.environmentId).ci.insights({ ...source.repository, timeZone }),
      ),
    retry: false,
    staleTime: FRESH_MS,
    gcTime: KEEP_MS,
    refetchInterval: ({ state }) =>
      state.data?.reading === "more" && !state.error ? NEXT_PART_MS : FRESH_MS,
    refetchIntervalInBackground: false,
  });
}

export function ciInsightJobsQueryOptions(
  input: InsightsOf & {
    readonly line: string;
    readonly span: CiInsightSpan;
    /** The line's numbers: when they change, so may the runs it looks into. */
    readonly numbers: CiInsightNumbers;
  },
) {
  const { repositoryKey, sources, timeZone, line, span, numbers } = input;
  const version = [numbers.runs, numbers.passed, numbers.passedOnRerun, numbers.failed].join(" ");
  return queryOptions({
    queryKey: ["ci", "insight-jobs", repositoryKey, line, span, timeZone, version],
    queryFn: async () => ({
      span,
      jobs: await readFromCiSources(sources, (source) =>
        ensureEnvironmentApi(source.environmentId).ci.insightJobs({
          ...source.repository,
          timeZone,
          line,
          span,
        }),
      ),
    }),
    // The same line's other span, or what it said before new runs, stays up meanwhile.
    placeholderData: (previous, query) =>
      query?.queryKey[2] === repositoryKey && query.queryKey[3] === line ? previous : undefined,
    retry: false,
    staleTime: FRESH_MS,
    gcTime: KEEP_MS,
    refetchOnWindowFocus: false,
  });
}
