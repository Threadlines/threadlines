/**
 * What the CI page's Insights say about a repository's runs, and which days have
 * to be read for that. Pure: kept runs in, numbers out (docs/design/ci-page.md,
 * "Insights").
 */
import {
  CiId,
  CiRunKind,
  CiStatus,
  type CiInsightJobsResult,
  type CiInsightLine,
  type CiInsightNumbers,
  type CiInsightSpan,
  type CiJob,
  type CiRun,
} from "@threadlines/contracts";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { isFinished, isFailure, steadyTitle } from "./ciShared.ts";

const MINUTE_MS = 60_000;
export const DAY_MS = 24 * 60 * MINUTE_MS;

/** A finished or live run, as far as it is kept. Times are epoch milliseconds. */
export interface HistoryRun {
  readonly id: string;
  readonly workflowId: string;
  readonly workflowName: string;
  readonly kind: CiRunKind;
  readonly event: string;
  /** Only of a run that no commit started: the others are titled after one. */
  readonly title: string | null;
  readonly status: CiStatus;
  readonly attempt: number;
  readonly createdAt: number;
  readonly startedAt: number;
  readonly endedAt: number;
}

const TITLED_EVENTS: ReadonlySet<string> = new Set([
  "schedule",
  "workflow_dispatch",
  "repository_dispatch",
]);

export const toHistoryRun = (run: CiRun): HistoryRun => ({
  id: run.id,
  workflowId: run.workflowId,
  workflowName: run.workflowName,
  kind: run.kind,
  event: run.event,
  title: TITLED_EVENTS.has(run.event) ? run.title : null,
  // One that stopped at a step for someone to start by hand has passed.
  status: run.passedSoFar === true ? "success" : run.status,
  attempt: run.attempt,
  createdAt: Date.parse(run.createdAt),
  startedAt: Date.parse(run.startedAt),
  endedAt: Date.parse(run.endedAt ?? run.updatedAt),
});

// ----- which days to read ---------------------------------------------------------

/** Two months to compare and a day more, because a viewer's day can start before the UTC one. */
export const KEEP_DAYS = 62;
/** Enough runs to tell. Older days of a repository with more than this are left alone. */
export const MAX_RUNS = 10_000;
/** A run can be started again long after, but seldom is once this many days have passed. */
const SETTLED_AFTER_DAYS = 3;
const LIVE_FRESH_MS = 5 * MINUTE_MS;
const BUSY_DAY_RUNS = 500;

/** Whole days since 1970, by UTC. */
export const utcDay = (ms: number): number => Math.floor(ms / DAY_MS);

export interface HistoryDay {
  readonly day: number;
  readonly readAt: number;
  /** How many of its runs had not ended when it was read. */
  readonly unfinished: number;
  readonly runs: number;
}

/** Whether what is kept of a day may have changed on the host since. */
function isStale({ day, readAt, unfinished, runs }: HistoryDay, now: number): boolean {
  const end = (day + 1) * DAY_MS;
  // A run can wait weeks for someone to approve it.
  if (readAt >= end + SETTLED_AFTER_DAYS * DAY_MS) return unfinished > 0 && now - readAt >= DAY_MS;
  const isLive = unfinished > 0 || now < end + DAY_MS;
  // A day with more runs takes more requests, and changes less with each.
  return now - readAt >= (isLive ? LIVE_FRESH_MS * Math.max(1, runs / BUSY_DAY_RUNS) : DAY_MS);
}

export interface HistoryPlan {
  /** The days to read, newest first. */
  readonly toRead: ReadonlyArray<number>;
  /** From the newest day that is kept, how far back they go without a gap. */
  readonly keptSince: number | null;
}

export function planHistory(days: ReadonlyArray<HistoryDay>, now: number): HistoryPlan {
  const known = new Map(days.map((entry) => [entry.day, entry]));
  const today = utcDay(now);
  const toRead: number[] = [];
  let keptSince: number | null = null;
  let hasGap = false;
  let runs = 0;
  for (let day = today; day > today - KEEP_DAYS && runs < MAX_RUNS; day -= 1) {
    const entry = known.get(day);
    if (entry === undefined || isStale(entry, now)) toRead.push(day);
    if (entry === undefined) hasGap = keptSince !== null;
    else if (!hasGap) keptSince = day;
    runs += entry?.runs ?? 0;
  }
  return { toRead, keptSince };
}

/** Days read together, both ends included. */
export interface HistoryStretch {
  readonly from: number;
  readonly to: number;
}

/** The longest span the page shows, and a day more for a viewer whose day starts before the UTC one. */
const SHOWN_DAYS = 31;
/** Room for days busier than expected, under the 1,000 runs a host lists for one question. */
const STRETCH_RUNS = 600;
/** Before anything is known: the last days one by one, and those before them eight at a time. */
const LAST_DAYS = 7;
const EARLIER_DAY_RUNS = STRETCH_RUNS / 8;

/**
 * The next days to read, newest first, in at most `atMost` stretches of about as
 * many runs as can be listed at once. The time on show comes before the time it
 * is compared with.
 */
export function nextStretches(
  days: ReadonlyArray<HistoryDay>,
  toRead: ReadonlyArray<number>,
  now: number,
  atMost: number,
): ReadonlyArray<HistoryStretch> {
  const today = utcDay(now);
  const known = new Map(days.map(({ day, runs }) => [day, runs]));
  const average =
    days.length === 0 ? null : days.reduce((sum, { runs }) => sum + runs, 0) / days.length;
  const expected = (day: number) =>
    known.get(day) ?? average ?? (day > today - LAST_DAYS ? STRETCH_RUNS : EARLIER_DAY_RUNS);
  const shown = toRead.filter((day) => day > today - SHOWN_DAYS);
  const stretches: HistoryStretch[] = [];
  let runs = 0;
  for (const day of shown.length > 0 ? shown : toRead) {
    const last = stretches.at(-1);
    if (last !== undefined && last.from === day + 1 && runs + expected(day) <= STRETCH_RUNS) {
      stretches[stretches.length - 1] = { from: day, to: last.to };
      runs += expected(day);
    } else {
      if (stretches.length === atMost) break;
      stretches.push({ from: day, to: day });
      runs = expected(day);
    }
  }
  return stretches;
}

// ----- the numbers ----------------------------------------------------------------

/** With fewer runs than this the slowest tenth is one run. */
const SLOW_FROM = 10;

const share = (sorted: ReadonlyArray<number>, part: number): number =>
  sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * part))]!;
const ascending = (values: ReadonlyArray<number>) => values.toSorted((left, right) => left - right);
/** The middle one, or halfway between the middle two. */
function typical(values: ReadonlyArray<number>): number | null {
  if (values.length === 0) return null;
  const sorted = ascending(values);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? sorted[middle]!
    : Math.round((sorted[middle - 1]! + sorted[middle]!) / 2);
}

const tookMs = (run: HistoryRun) => Math.max(0, run.endedAt - run.startedAt);
const passedFirst = (run: HistoryRun) => run.status === "success" && run.attempt === 1;
const passedLater = (run: HistoryRun) => run.status === "success" && run.attempt > 1;

function numbersOf(all: ReadonlyArray<HistoryRun>): CiInsightNumbers {
  const runs = all.filter((run) => isFinished(run.status) && run.status !== "skipped");
  // A re-run repeats only some of the jobs, so its time says little.
  const took = ascending(runs.filter(passedFirst).map(tookMs));
  return {
    runs: runs.length,
    passed: runs.filter((run) => run.status === "success").length,
    passedOnRerun: runs.filter(passedLater).length,
    failed: runs.filter((run) => isFailure(run.status)).length,
    typicalMs: typical(took),
    slowMs: took.length < SLOW_FROM ? null : share(took, 0.9),
  };
}

function groupBy<Item>(items: Iterable<Item>, keyOf: (item: Item) => string): Map<string, Item[]> {
  const groups = new Map<string, Item[]>();
  for (const item of items) {
    const key = keyOf(item);
    const group = groups.get(key);
    if (group) group.push(item);
    else groups.set(key, [item]);
  }
  return groups;
}

interface RunLine {
  readonly id: string;
  readonly name: string;
  readonly kind: CiRunKind;
  /** Newest first. */
  readonly runs: ReadonlyArray<HistoryRun>;
}

/** More titles than this and they are not kinds of run, so the workflow is one line. */
const MAX_TITLES = 3;
const MAX_LINES = 20;
const STAGES: ReadonlyArray<CiRunKind> = [
  "pull-request",
  "merge-queue",
  "main",
  "release",
  "other",
];
/** What starts a run that checks or ships code. The rest mind labels, sizes and schedules. */
const CODE_EVENTS: ReadonlySet<string> = new Set([
  "push",
  "pull_request",
  "merge_group",
  "release",
  "workflow_dispatch",
]);

/** A job that only looks whether there is something to do. */
const isErrand = (runs: ReadonlyArray<HistoryRun>) =>
  typical(runs.map(tookMs))! < MINUTE_MS &&
  runs.every((run) => !CODE_EVENTS.has(run.event) && !isFailure(run.status));

/** About how long all of them took, as if each had passed: a failed one can end hours late. */
const timeSpent = (runs: ReadonlyArray<HistoryRun>) =>
  runs.length * (typical(runs.filter(passedFirst).map(tookMs)) ?? 0);

/** The runs of the whole time, one line for each workflow at each stage. */
function runLines(runs: Iterable<HistoryRun>): RunLine[] {
  const lines: RunLine[] = [];
  for (const [place, of] of groupBy(runs, (run) => `${run.workflowId}/${run.kind}`)) {
    const kinds = groupBy(of, (run) => (run.title === null ? "" : steadyTitle(run.title)));
    const isSplit = kinds.size > 1 && kinds.size <= MAX_TITLES;
    for (const [title, own] of isSplit ? kinds : new Map([["", of]])) {
      if (isErrand(own)) continue;
      const newest = own.toSorted((left, right) => right.createdAt - left.createdAt);
      const [latest] = newest;
      lines.push({
        id: title === "" ? place : `${place}/${title}`,
        name: (isSplit ? latest!.title : null) ?? latest!.workflowName,
        kind: latest!.kind,
        runs: newest,
      });
    }
  }
  return lines.toSorted(
    (left, right) =>
      timeSpent(right.runs) - timeSpent(left.runs) ||
      right.runs.length - left.runs.length ||
      STAGES.indexOf(left.kind) - STAGES.indexOf(right.kind) ||
      left.name.localeCompare(right.name),
  );
}

/** The starts of the viewer's last days, oldest first; the last one is today's. */
function dayStarts(now: number, timeZone: string, count: number) {
  const zoned = DateTime.setZone(
    DateTime.makeUnsafe(now),
    Option.getOrElse(DateTime.zoneMakeNamed(timeZone), () => DateTime.zoneMakeOffset(0)),
  );
  const today = DateTime.startOf(zoned, "day");
  return Array.from({ length: count }, (_, index) => {
    // Its own start, because today may have begun at 01:00, when a clock change skipped midnight.
    const day = DateTime.startOf(DateTime.subtract(today, { days: count - 1 - index }), "day");
    return { day: DateTime.formatIsoDate(day), start: DateTime.toEpochMillis(day) };
  });
}

const MONTH = 30;
const WEEK = 7;

/** `since`: from when on every run is in `runs`. */
export function insightLines(input: {
  readonly runs: ReadonlyArray<HistoryRun>;
  readonly since: number;
  readonly now: number;
  readonly timeZone: string;
}): CiInsightLine[] {
  const { since } = input;
  const days = dayStarts(input.now, input.timeZone, 2 * MONTH);
  const startOf = (daysAgo: number) => days[days.length - daysAgo]!.start;
  return runLines(input.runs)
    .flatMap((line): ReadonlyArray<CiInsightLine> => {
      const between = (from: number, to: number) =>
        line.runs.filter((run) => run.createdAt >= from && run.createdAt < to);
      const span = (length: CiInsightSpan) => numbersOf(between(startOf(length), Infinity));
      const before = (length: CiInsightSpan) =>
        since > startOf(2 * length)
          ? null
          : numbersOf(between(startOf(2 * length), startOf(length)));
      const month = span(MONTH);
      if (month.runs === 0) return [];
      return [
        {
          id: line.id,
          name: line.name,
          kind: line.kind,
          week: span(WEEK),
          month,
          previousWeek: before(WEEK),
          previousMonth: before(MONTH),
          days: days.slice(-MONTH).flatMap(({ day, start }, index, shown) => {
            const numbers = numbersOf(between(start, shown[index + 1]?.start ?? Infinity));
            return numbers.runs === 0 ? [] : [{ day, ...numbers }];
          }),
        },
      ];
    })
    .slice(0, MAX_LINES);
}

// ----- the jobs -------------------------------------------------------------------

/** What is kept of a job. */
export const HistoryJob = Schema.Struct({
  name: Schema.String,
  status: CiStatus,
  queuedAt: Schema.NullOr(Schema.Number),
  startedAt: Schema.NullOr(Schema.Number),
  endedAt: Schema.NullOr(Schema.Number),
  /** The first step that failed. */
  step: Schema.NullOr(Schema.String),
});
export type HistoryJob = typeof HistoryJob.Type;

const atMs = (at: string | null | undefined): number | null => {
  const ms = Date.parse(at ?? "");
  return Number.isNaN(ms) ? null : ms;
};

export const toHistoryJob = (job: CiJob): HistoryJob => ({
  name: job.name,
  status: job.status,
  queuedAt: atMs(job.queuedAt),
  startedAt: atMs(job.startedAt),
  endedAt: atMs(job.completedAt),
  step: job.steps.find((step) => isFailure(step.status))?.name ?? null,
});

/** Each is a request, so a few of the newest runs stand for the rest. */
const SAMPLED_PASSES = 8;
const SAMPLED_FAILURES = 20;
const MAX_JOBS = 8;
const MAX_FAILING = 6;

export interface SampledRun {
  readonly run: HistoryRun;
  /** The attempt whose jobs say what is asked. */
  readonly attempt: number;
}

/** Which runs of a line to look into: some that passed, and what failed. */
export function sampleRuns(input: {
  readonly runs: ReadonlyArray<HistoryRun>;
  readonly line: string;
  readonly span: CiInsightSpan;
  readonly now: number;
  readonly timeZone: string;
  /** The jobs of an attempt before the last one can be read. */
  readonly readsEarlierAttempts: boolean;
}): { readonly passed: ReadonlyArray<SampledRun>; readonly failed: ReadonlyArray<SampledRun> } {
  const [first] = dayStarts(input.now, input.timeZone, input.span);
  const runs = (runLines(input.runs).find(({ id }) => id === input.line)?.runs ?? []).filter(
    (run) => run.createdAt >= first!.start,
  );
  return {
    passed: runs
      .filter(passedFirst)
      .slice(0, SAMPLED_PASSES)
      .map((run) => ({ run, attempt: run.attempt })),
    failed: runs
      .flatMap((run): ReadonlyArray<SampledRun> => {
        if (isFailure(run.status)) return [{ run, attempt: run.attempt }];
        return input.readsEarlierAttempts && passedLater(run)
          ? [{ run, attempt: run.attempt - 1 }]
          : [];
      })
      .slice(0, SAMPLED_FAILURES),
  };
}

/** One part of a split job: "Unit tests (3/8)", "Browser tests (3, 8)", "e2e [3 of 8]". */
const PART = /\s*[([]\s*(\d+)\s*(?:\/|,|of)\s*(\d+)\s*[)\]]$/u;

function jobName(name: string): string {
  const part = PART.exec(name);
  if (part === null || Number(part[1]) > Number(part[2])) return name;
  return name.slice(0, part.index).trim() || name;
}

/** A job that only reports that another one failed says nothing by itself. */
const GATE_MAX_MS = 30_000;

function isGate(job: HistoryJob, failed: ReadonlyArray<HistoryJob>): boolean {
  const { startedAt, endedAt } = job;
  if (startedAt === null || endedAt === null || endedAt - startedAt >= GATE_MAX_MS) return false;
  const readyAt = job.queuedAt ?? startedAt;
  return failed.some(
    (other) => other.endedAt !== null && other !== job && other.endedAt <= readyAt,
  );
}

/** The value there is most of; of two that tie, the one that came first. */
function commonest(values: ReadonlyArray<string>): string | null {
  const groups = [...groupBy(values, (value) => value).values()];
  return groups.toSorted((left, right) => right.length - left.length)[0]?.[0] ?? null;
}

type RunJobs = ReadonlyArray<HistoryJob>;

export function insightJobs(input: {
  readonly passed: ReadonlyArray<RunJobs>;
  /** Newest first. */
  readonly failed: ReadonlyArray<{ readonly runId: CiId; readonly jobs: RunJobs }>;
}): Omit<CiInsightJobsResult, "countsReruns"> {
  const waits: number[] = [];
  /** Per name, for each run: its longest part, and how many there were. */
  const times = new Map<string, { ms: number; parts: number }[]>();
  for (const jobs of input.passed) {
    const ran = jobs.flatMap(({ name, status, queuedAt, startedAt, endedAt }) => {
      if (status !== "success" || startedAt === null || endedAt === null) return [];
      if (queuedAt !== null) waits.push(Math.max(0, startedAt - queuedAt));
      return [{ name: jobName(name), ms: Math.max(0, endedAt - startedAt) }];
    });
    for (const [name, parts] of groupBy(ran, (job) => job.name)) {
      const longest = { ms: Math.max(...parts.map(({ ms }) => ms)), parts: parts.length };
      times.set(name, [...(times.get(name) ?? []), longest]);
    }
  }
  const failures = input.failed.flatMap(({ runId, jobs }) => {
    const failed = jobs.filter((job) => isFailure(job.status));
    const causes = failed.filter((job) => !isGate(job, failed));
    return [...groupBy(causes, (job) => jobName(job.name))].map(([job, parts]) => ({
      job,
      runId,
      step: commonest(parts.flatMap(({ step }) => step ?? [])),
    }));
  });
  return {
    passedRuns: input.passed.length,
    waitMs: typical(waits),
    jobs: [...times]
      .map(([name, runs]) => ({
        name,
        parts: Math.max(...runs.map(({ parts }) => parts)),
        typicalMs: typical(runs.map(({ ms }) => ms))!,
      }))
      .toSorted((left, right) => right.typicalMs - left.typicalMs)
      .slice(0, MAX_JOBS),
    failedRuns: input.failed.length,
    neverStarted: input.failed.filter(({ jobs }) => jobs.length === 0).length,
    failing: [...groupBy(failures, ({ job }) => job)]
      .map(([job, of]) => ({
        job,
        step: commonest(of.flatMap(({ step }) => step ?? [])),
        runs: of.length,
        runId: of[0]!.runId,
      }))
      .toSorted((left, right) => right.runs - left.runs)
      .slice(0, MAX_FAILING),
  };
}
