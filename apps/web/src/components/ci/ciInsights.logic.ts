import type {
  CiInsightLine,
  CiInsightNumbers,
  CiInsightSpan,
  CiInsightsResult,
  CiRunKind,
} from "@threadlines/contracts";

import { startOfLocalDayMs } from "../../timestampFormat";
import { ciDuration } from "./ci.logic";

export const CI_STAGE_LABELS: Readonly<Record<CiRunKind, string>> = {
  "pull-request": "Pull requests",
  "merge-queue": "Merge queue",
  main: "Main",
  release: "Releases",
  other: "Other branches",
};

export const insightNumbers = (line: CiInsightLine, span: CiInsightSpan): CiInsightNumbers =>
  span === 7 ? line.week : line.month;

const previousNumbers = (line: CiInsightLine, span: CiInsightSpan) =>
  span === 7 ? line.previousWeek : line.previousMonth;

type Coverage = Pick<CiInsightsResult, "since" | "reading" | "readAt">;

/** Every run of the span is counted. */
export const isInsightCovered = ({ since, readAt }: Coverage, span: CiInsightSpan): boolean =>
  since !== null && Date.parse(since) <= startOfLocalDayMs(Date.parse(readAt), span - 1);

/** Every run of the span is counted, or none that are missing will come now. */
export const isInsightReady = (answer: Coverage, span: CiInsightSpan): boolean =>
  answer.since !== null && (answer.reading !== "more" || isInsightCovered(answer, span));

export const formatInsightDay = (at: Date | string): string =>
  new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" }).format(new Date(at));

/** The time the numbers are about, to end a sentence with. */
export const insightPeriod = (answer: Coverage, span: CiInsightSpan): string =>
  answer.since === null || isInsightCovered(answer, span)
    ? `in the last ${span} days`
    : `since ${formatInsightDay(answer.since)}`;

/** Out of the runs that passed or failed: a cancelled one says nothing. */
export function insightPasses(
  { passed, passedOnRerun, failed }: CiInsightNumbers,
  countsReruns: boolean,
): { readonly count: number; readonly of: number; readonly share: string } {
  const count = countsReruns ? passed - passedOnRerun : passed;
  const of = passed + failed;
  // Rounded down, so only all of them are 100%.
  return { count, of, share: of === 0 ? "-" : `${Math.floor((count * 100) / of)}%` };
}

/** Fewer runs than this and one slow one makes the difference. */
const COMPARE_FROM = 5;
const SAME_WITHIN = 0.05;

/** How the typical time changed, or why that can't be said. */
export function insightChange(
  line: CiInsightLine,
  span: CiInsightSpan,
  { reading, countsReruns }: Pick<CiInsightsResult, "reading" | "countsReruns">,
): string {
  const now = insightNumbers(line, span);
  const before = previousNumbers(line, span);
  if (now.typicalMs === null) {
    return countsReruns ? "No run passed on the first try" : "No run passed";
  }
  if (before === null) {
    return reading === "more" ? "Reading earlier runs" : "Older runs aren't counted";
  }
  const timed = ({ passed, passedOnRerun }: CiInsightNumbers) => passed - passedOnRerun;
  if (before.typicalMs === null || Math.min(timed(now), timed(before)) < COMPARE_FROM) {
    return "Too few runs to compare";
  }
  const change = now.typicalMs - before.typicalMs;
  const than = `the ${span} days before`;
  if (Math.abs(change) < 1_000 || Math.abs(change) <= before.typicalMs * SAME_WITHIN) {
    return `About the same as ${than}`;
  }
  return `${ciDuration(Math.abs(change))} ${change < 0 ? "faster" : "slower"} than ${than}`;
}

export interface CiInsightDay {
  readonly day: string;
  readonly at: Date;
  /** Null without runs. */
  readonly numbers: CiInsightNumbers | null;
  /** Older than the runs that are counted. */
  readonly isLeftOut: boolean;
}

/** The span's days, the days without runs too; the last one is the day it was read. */
export function insightDays(
  line: CiInsightLine,
  span: CiInsightSpan,
  { since, readAt }: Pick<CiInsightsResult, "since" | "readAt">,
): CiInsightDay[] {
  const byDay = new Map(line.days.map((entry) => [entry.day, entry]));
  return Array.from({ length: span }, (_, index) => {
    const at = new Date(startOfLocalDayMs(Date.parse(readAt), span - 1 - index));
    const pad = (part: number) => String(part).padStart(2, "0");
    const day = `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}`;
    const numbers = byDay.get(day) ?? null;
    const isLeftOut = numbers === null && (since === null || at.getTime() < Date.parse(since));
    return { day, at, numbers, isLeftOut };
  });
}

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
/** Round times whose half is round as well. */
const TOPS = [
  ...[10, 20, 30].map((count) => count * SECOND),
  ...[1, 2, 4, 6, 8, 10, 12, 16, 20, 30, 40].map((count) => count * MINUTE),
  ...[1, 2, 4, 6, 8, 12, 24].map((count) => count * HOUR),
];

/** The time at the top of the chart: the first round one that every day fits under. */
export function insightChartTop(days: readonly CiInsightDay[]): number {
  const longest = Math.max(
    0,
    ...days.map(({ numbers }) => Math.max(numbers?.slowMs ?? 0, numbers?.typicalMs ?? 0)),
  );
  return TOPS.find((top) => top >= longest) ?? Math.ceil(longest / (24 * HOUR)) * 24 * HOUR;
}
