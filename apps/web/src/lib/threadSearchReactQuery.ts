import type {
  ArchivedThreadSearchMatch,
  EnvironmentId,
  OrchestrationThreadSearchMatch,
  ProjectId,
} from "@threadlines/contracts";
import { parseSearchQuery } from "@threadlines/shared/searchRanking";
import { queryOptions } from "@tanstack/react-query";
import { readEnvironmentApi } from "~/environmentApi";

export interface ThreadSearchTarget {
  readonly environmentId: EnvironmentId;
  readonly projectIds?: ReadonlyArray<ProjectId>;
}

export interface EnvironmentThreadSearchMatch extends OrchestrationThreadSearchMatch {
  readonly environmentId: EnvironmentId;
}

/**
 * How one computer's search went: it answered, it couldn't be asked or
 * failed, or it stopped early. The server stops early both when it found more
 * than the limit and when its candidate scan filled up, so "stoppedEarly"
 * means the list may be incomplete, never that more matches exist.
 */
export type ThreadSearchOutcome = "answered" | "failed" | "stoppedEarly";

export interface EnvironmentThreadSearchOutcome {
  readonly environmentId: EnvironmentId;
  readonly outcome: ThreadSearchOutcome;
}

export interface EnvironmentArchivedThread extends ArchivedThreadSearchMatch {
  readonly environmentId: EnvironmentId;
}

export interface ThreadSearchAcrossEnvironmentsResult {
  readonly archivedThreads: ReadonlyArray<EnvironmentArchivedThread>;
  readonly matches: ReadonlyArray<EnvironmentThreadSearchMatch>;
  /** One per computer searched, in the order asked. */
  readonly outcomes: ReadonlyArray<EnvironmentThreadSearchOutcome>;
}

const THREAD_SEARCH_RESULT_LIMIT_PER_ENVIRONMENT = 50;
const THREAD_SEARCH_STALE_TIME_MS = 10_000;

export function canSearchThreadContent(query: string): boolean {
  return parseSearchQuery(query).clauses.some((clause) => Array.from(clause.value).length >= 3);
}

// Short queries can still match an archived title or branch.
export function canSearchThreads(query: string): boolean {
  return parseSearchQuery(query).clauses.length > 0;
}

export function threadSearchQueryOptions(input: {
  readonly query: string;
  readonly targets: ReadonlyArray<ThreadSearchTarget>;
  readonly enabled?: boolean;
}) {
  const normalizedTargets = input.targets
    .map((target) => ({
      environmentId: target.environmentId,
      ...(target.projectIds ? { projectIds: [...target.projectIds].toSorted() } : {}),
    }))
    .toSorted((left, right) => left.environmentId.localeCompare(right.environmentId));

  return queryOptions({
    queryKey: ["orchestration", "thread-search", normalizedTargets, input.query] as const,
    queryFn: async (): Promise<ThreadSearchAcrossEnvironmentsResult> => {
      const searches = await Promise.allSettled(
        normalizedTargets.map(async (target) => {
          const api = readEnvironmentApi(target.environmentId);
          if (!api) {
            throw new Error(`Environment ${target.environmentId} is unavailable.`);
          }
          const result = await api.orchestration.searchThreads({
            query: input.query.trim(),
            includeArchived: true,
            limit: THREAD_SEARCH_RESULT_LIMIT_PER_ENVIRONMENT,
            ...(target.projectIds ? { projectIds: target.projectIds } : {}),
          });
          return { environmentId: target.environmentId, result };
        }),
      );

      const archivedThreads: EnvironmentArchivedThread[] = [];
      const matches: EnvironmentThreadSearchMatch[] = [];
      const outcomes: EnvironmentThreadSearchOutcome[] = [];

      searches.forEach((search, index) => {
        const target = normalizedTargets[index];
        if (!target) {
          return;
        }
        if (search.status === "rejected") {
          outcomes.push({ environmentId: target.environmentId, outcome: "failed" });
          return;
        }

        outcomes.push({
          environmentId: target.environmentId,
          outcome: search.value.result.truncated ? "stoppedEarly" : "answered",
        });
        for (const thread of search.value.result.archivedThreads ?? []) {
          if (!target.projectIds || target.projectIds.includes(thread.projectId)) {
            archivedThreads.push({ ...thread, environmentId: target.environmentId });
          }
        }
        matches.push(
          ...search.value.result.matches.map((match) => ({
            ...match,
            environmentId: search.value.environmentId,
          })),
        );
      });

      return { matches, archivedThreads, outcomes };
    },
    enabled:
      (input.enabled ?? true) && normalizedTargets.length > 0 && canSearchThreads(input.query),
    staleTime: THREAD_SEARCH_STALE_TIME_MS,
  });
}
