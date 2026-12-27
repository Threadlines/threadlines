import {
  USAGE_CONTRACT_VERSION,
  USAGE_MAX_WINDOW_DAYS,
  UsageDay,
  UsageProviderKind,
  type EnvironmentId,
  type UsageSummary,
  type UsageSummaryInput,
  type UsageWindowDays,
} from "@threadlines/contracts";
import {
  makeTodayUsageWindow,
  makeUsageWindow,
  windowStartDay,
} from "@threadlines/shared/usageFormat";
import {
  filterSummaryWindow,
  mergeUsage,
  type EnvironmentUsage,
  type MergedUsage,
} from "@threadlines/shared/usageMerge";
import { keepPreviousData, queryOptions } from "@tanstack/react-query";
import { useMemo } from "react";

import { readEnvironmentApi } from "~/environmentApi";
import { readPrimaryEnvironmentDescriptor, usePrimaryEnvironmentId } from "~/environments/primary";
import {
  useSavedEnvironmentRegistryStore,
  useSavedEnvironmentRuntimeStore,
} from "~/environments/runtime";
import { resolveEnvironmentOptionLabel } from "~/components/BranchToolbar.logic";

/** An environment the page will ask for usage, connected or not. */
export interface UsageEnvironmentTarget {
  readonly environmentId: EnvironmentId;
  readonly label: string;
}

/**
 * What one environment contributed.
 *
 * A machine that could not be reached keeps its row with `summary: null` rather
 * than disappearing: a total that quietly omits a computer is worse than one
 * that says which computer is missing. One that went away while its older days
 * were being read has both a summary, of the days it got to, and an error.
 */
export interface UsageEnvironmentReport {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly summary: UsageSummary | null;
  readonly error: string | null;
}

export interface UsageAcrossEnvironments {
  readonly window: UsageSummaryInput;
  /** Whether older days are still being read, and will replace this when they are. */
  readonly isReading: boolean;
  /**
   * The first day with figures. Later than the window's own while older days
   * are being read, or when no computer could read them.
   */
  readonly readSinceDay: UsageDay;
  /** The first day every reporting computer has read, so days can be compared from here on. */
  readonly comparableSinceDay: UsageDay;
  /**
   * When the answers arrived, by this client's clock. The last-24-hours view
   * ends on this hour, so a page left open shows the hours it has data for
   * instead of drifting into empty ones before the next refetch.
   */
  readonly readAtMs: number;
  readonly merged: MergedUsage;
  readonly environments: readonly UsageEnvironmentReport[];
}

/** A few minutes: a transcript scan is disk work, and usage is not live data. */
const USAGE_STALE_TIME_MS = 5 * 60_000;
/** Kept long enough that coming back to the page shows its numbers at once. */
const USAGE_GC_TIME_MS = 30 * 60_000;

function normalizeTargets(
  targets: ReadonlyArray<UsageEnvironmentTarget>,
): ReadonlyArray<UsageEnvironmentTarget> {
  return [...targets].sort((left, right) => left.environmentId.localeCompare(right.environmentId));
}

/** Asks one environment. A failure is part of the report, never thrown. */
async function readUsageReport(
  { environmentId, label }: UsageEnvironmentTarget,
  window: UsageSummaryInput,
): Promise<UsageEnvironmentReport> {
  try {
    const api = readEnvironmentApi(environmentId);
    if (!api?.usage) {
      throw new Error(`Environment ${environmentId} is unavailable.`);
    }
    // Names every provider this build can show, so a newer server leaves
    // out the ones it would fail to decode.
    const summary = await api.usage.summary({ ...window, providers: UsageProviderKind.literals });
    return { environmentId, label, summary, error: null };
  } catch (reason) {
    return { environmentId, label, summary: null, error: describeUsageReadFailure(reason) };
  }
}

async function readUsageAcrossEnvironments(
  targets: ReadonlyArray<UsageEnvironmentTarget>,
  window: UsageSummaryInput,
): Promise<UsageAcrossEnvironments> {
  const reports = await Promise.all(targets.map((target) => readUsageReport(target, window)));
  return combineUsageReports(window, reports);
}

/** A few busy days' worth. Most computers answer in full within it once they have read before. */
const FIRST_READ_BUDGET_MS = 2_000;
/** Well under what a request may take, with room for a file that takes long itself. */
const MAX_READ_BUDGET_MS = 30_000;

/**
 * Reads the window from its newest days back, and hands over what there is
 * each time more days are in: the first read of a computer's transcripts can
 * take tens of seconds.
 *
 * Every round reads for twice as long as the one before: each has to add
 * everything up again, which would otherwise come to most of the wait.
 */
async function readUsageNewestFirst(
  targets: ReadonlyArray<UsageEnvironmentTarget>,
  window: UsageSummaryInput,
  onMoreDays: (usage: UsageAcrossEnvironments) => void,
): Promise<UsageAcrossEnvironments> {
  let readBudgetMs = FIRST_READ_BUDGET_MS;
  let reports = await Promise.all(
    targets.map((target) => readUsageReport(target, { ...window, readBudgetMs })),
  );
  while (reports.some((report) => isStillReading(report, window))) {
    onMoreDays(combineUsageReports(window, reports));
    readBudgetMs = Math.min(readBudgetMs * 2, MAX_READ_BUDGET_MS);
    const round = { ...window, readBudgetMs };
    reports = await Promise.all(
      reports.map(async (report) => {
        if (!isStillReading(report, window)) return report;
        const next = await readUsageReport(report, round);
        return next.summary === null ? { ...report, error: next.error } : next;
      }),
    );
  }
  return combineUsageReports(window, reports);
}

/** The merge leaves out a server on another contract, so its days don't matter either. */
function isCounted({ summary }: UsageEnvironmentReport): boolean {
  return summary?.contractVersion === USAGE_CONTRACT_VERSION;
}

/** Whether asking this computer again gets more of the window. */
function isStillReading(report: UsageEnvironmentReport, window: UsageSummaryInput): boolean {
  const { error, summary } = report;
  return (
    isCounted(report) && error === null && summary !== null && summary.sinceDay > window.sinceDay
  );
}

/** The first day each of these computers has read, earliest first. */
function firstDaysRead(reports: readonly UsageEnvironmentReport[]): readonly UsageDay[] {
  return reports.flatMap(({ summary }) => (summary ? [summary.sinceDay] : [])).toSorted();
}

function combineUsageReports(
  window: UsageSummaryInput,
  reports: readonly UsageEnvironmentReport[],
): UsageAcrossEnvironments {
  const counted = firstDaysRead(reports.filter(isCounted));
  const comparableSinceDay = counted.at(-1) ?? window.sinceDay;
  // While more is coming, a day counts once every computer still reading has
  // it: one that showed some of them would look like a quieter day than it was.
  const stillReading = firstDaysRead(reports.filter((report) => isStillReading(report, window)));
  const isReading = stillReading.length > 0;
  const readSinceDay = stillReading.at(-1) ?? counted[0] ?? window.sinceDay;
  const environments = reports.map((report) =>
    // Also when it starts on that very day: in a zone offset by half an hour, its
    // first hour starts the day before, and that hour isn't all there.
    report.summary && readSinceDay > window.sinceDay
      ? { ...report, summary: filterSummaryWindow(report.summary, readSinceDay, window.untilDay) }
      : report,
  );

  const contributions: EnvironmentUsage[] = environments.flatMap((environment) =>
    environment.summary
      ? [
          {
            environmentId: environment.environmentId,
            label: environment.label,
            summary: environment.summary,
          },
        ]
      : [],
  );

  return {
    window,
    isReading,
    readSinceDay,
    comparableSinceDay,
    readAtMs: Date.now(),
    merged: mergeUsage(contributions, USAGE_CONTRACT_VERSION),
    environments,
  };
}

function describeUsageReadFailure(reason: unknown): string {
  if (reason instanceof Error && reason.message.trim().length > 0) {
    return reason.message;
  }
  return "Unavailable";
}

/**
 * The page's query. Every environment is asked in parallel and the failures are
 * kept alongside the successes, so the merge can be honest about coverage.
 *
 * Always the longest window the page offers, whatever the selector says. A scan
 * is disk work measured in seconds, and every shorter selection is a subset of
 * this one, so the 7- and 30-day views are derived rather than fetched.
 *
 * With nothing to show yet, the newest days arrive first and the rest replace
 * them as they are read. Once there are numbers, a refresh replaces them whole.
 */
export function usageSummaryQueryOptions(input: {
  readonly targets: ReadonlyArray<UsageEnvironmentTarget>;
}) {
  const targets = normalizeTargets(input.targets);
  return queryOptions({
    queryKey: [
      "usage",
      "summary",
      USAGE_MAX_WINDOW_DAYS,
      targets.map((target) => target.environmentId),
    ] as const,
    // The window is built inside the fetch rather than in the key so a session
    // left open past midnight rolls onto the new day at the next refetch.
    queryFn: ({ client, queryKey }) => {
      const window = { ...makeUsageWindow(USAGE_MAX_WINDOW_DAYS), includeProjects: true };
      // Another set of computers counts: its numbers stay up while this one is read.
      const isShown = client
        .getQueriesData<UsageAcrossEnvironments>({ queryKey: queryKey.slice(0, 3) })
        .some(([, usage]) => usage?.environments.some(({ summary }) => summary !== null));
      if (isShown) return readUsageAcrossEnvironments(targets, window);
      return readUsageNewestFirst(targets, window, (usage) => {
        // A read that was called off must not leave a page that waits for more.
        if (client.isFetching({ queryKey, exact: true }) === 0) return;
        // Undefined leaves what is there alone: it never replaces complete numbers.
        client.setQueryData<UsageAcrossEnvironments>(queryKey, (shown) =>
          shown === undefined || shown.isReading ? usage : undefined,
        );
      });
    },
    enabled: targets.length > 0,
    staleTime: USAGE_STALE_TIME_MS,
    gcTime: USAGE_GC_TIME_MS,
    // The page says "to now" and "this hour so far", so it rescans while it is
    // open and visible rather than letting those labels describe an old scan.
    // Warm scans only reparse transcripts that changed.
    refetchInterval: USAGE_STALE_TIME_MS,
    // A refresh keeps the page on screen: the numbers move, the layout does not.
    placeholderData: keepPreviousData,
  });
}

/**
 * Narrows a scanned result to the selected window, client-side.
 *
 * Anchored on the scan's own last day rather than on "now", so the derived
 * window always lines up with the days the scan actually covered.
 */
export function deriveUsageWindow(
  scan: UsageAcrossEnvironments,
  windowDays: UsageWindowDays,
): UsageAcrossEnvironments {
  const untilDay = scan.window.untilDay;
  const sinceDay = UsageDay.make(windowStartDay(untilDay, windowDays));
  if (sinceDay <= scan.window.sinceDay) return scan;

  const environments: UsageEnvironmentReport[] = scan.environments.map((environment) =>
    environment.summary
      ? { ...environment, summary: filterSummaryWindow(environment.summary, sinceDay, untilDay) }
      : environment,
  );
  const contributions: EnvironmentUsage[] = environments.flatMap((environment) =>
    environment.summary
      ? [
          {
            environmentId: environment.environmentId,
            label: environment.label,
            summary: environment.summary,
          },
        ]
      : [],
  );

  return {
    ...scan,
    window: { ...scan.window, sinceDay },
    merged: mergeUsage(contributions, USAGE_CONTRACT_VERSION),
    environments,
  };
}

/**
 * Today alone, for the sidebar meter. Same key family as the page so the two
 * never collide, and a different window so neither refetches for the other.
 */
export function usageTodayQueryOptions(input: {
  readonly targets: ReadonlyArray<UsageEnvironmentTarget>;
}) {
  const targets = normalizeTargets(input.targets);
  return queryOptions({
    queryKey: ["usage", "summary", "today", targets.map((target) => target.environmentId)] as const,
    queryFn: () => readUsageAcrossEnvironments(targets, makeTodayUsageWindow()),
    enabled: targets.length > 0,
    staleTime: USAGE_STALE_TIME_MS,
  });
}

/**
 * Every environment the app knows about: this device plus each saved backend,
 * whether or not it is currently connected.
 */
export function useUsageEnvironmentTargets(): ReadonlyArray<UsageEnvironmentTarget> {
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const primaryLabel = readPrimaryEnvironmentDescriptor()?.label ?? null;
  const savedEnvironmentsById = useSavedEnvironmentRegistryStore((state) => state.byId);
  const savedEnvironmentRuntimeById = useSavedEnvironmentRuntimeStore((state) => state.byId);

  return useMemo(() => {
    const targets: UsageEnvironmentTarget[] = [];
    const seen = new Set<EnvironmentId>();

    if (primaryEnvironmentId) {
      seen.add(primaryEnvironmentId);
      targets.push({
        environmentId: primaryEnvironmentId,
        label: resolveEnvironmentOptionLabel({
          isPrimary: true,
          environmentId: primaryEnvironmentId,
          runtimeLabel: primaryLabel,
        }),
      });
    }

    for (const record of Object.values(savedEnvironmentsById)) {
      if (seen.has(record.environmentId)) continue;
      seen.add(record.environmentId);
      targets.push({
        environmentId: record.environmentId,
        label: resolveEnvironmentOptionLabel({
          isPrimary: false,
          environmentId: record.environmentId,
          runtimeLabel:
            savedEnvironmentRuntimeById[record.environmentId]?.descriptor?.label ?? null,
          savedLabel: record.label,
        }),
      });
    }

    return normalizeTargets(targets);
  }, [primaryEnvironmentId, primaryLabel, savedEnvironmentRuntimeById, savedEnvironmentsById]);
}
