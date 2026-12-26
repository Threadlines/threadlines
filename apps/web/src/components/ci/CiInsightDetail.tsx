import type {
  CiInsightJobsResult,
  CiInsightLine,
  CiInsightSpan,
  CiInsightsResult,
} from "@threadlines/contracts";
import { useQuery } from "@tanstack/react-query";
import { type KeyboardEvent, type PointerEvent, type ReactNode, useState } from "react";

import { ciInsightJobsQueryOptions } from "../../lib/ciInsightsQuery";
import { ciErrorText } from "../../lib/ciReactQuery";
import { cn } from "../../lib/utils";
import { MetaSeparator } from "../pull-requests/pullRequestPresentation";
import { Skeleton } from "../ui/skeleton";
import { ciDuration } from "./ci.logic";
import {
  CI_STAGE_LABELS,
  type CiInsightDay,
  formatInsightDay,
  insightChange,
  insightChartTop,
  insightDays,
  insightNumbers,
  insightPasses,
  insightPeriod,
} from "./ciInsights.logic";

const HEADING_CLASS = "text-xs font-medium text-muted-foreground select-none";
const STATS_CLASS = "mt-3 grid grid-cols-2 gap-x-6 gap-y-4 @lg:grid-cols-4";
const LISTS_CLASS = "mt-6 grid gap-x-10 gap-y-6 @lg:grid-cols-2";

/** One workflow at one stage: its numbers, its days, and the jobs behind them. */
export function CiInsightDetail({
  of,
  line,
  span,
  answer,
  onOpenRun,
}: {
  readonly of: Omit<Parameters<typeof ciInsightJobsQueryOptions>[0], "line" | "span" | "numbers">;
  readonly line: CiInsightLine;
  readonly span: CiInsightSpan;
  readonly answer: CiInsightsResult;
  readonly onOpenRun: (runId: string) => void;
}) {
  const numbers = insightNumbers(line, span);
  const jobs = useQuery({
    ...ciInsightJobsQueryOptions({ ...of, line: line.id, span, numbers }),
    enabled: answer.hasJobs,
  });
  const passes = insightPasses(numbers, answer.countsReruns);
  return (
    <section className="mt-6" data-testid="ci-insight-detail">
      <h2 className="flex min-w-0 items-baseline gap-1.5">
        <span className="truncate text-sm font-medium">{line.name}</span>
        <span className="shrink-0 text-xs text-muted-foreground">{CI_STAGE_LABELS[line.kind]}</span>
      </h2>
      <dl className={STATS_CLASS}>
        <CiInsightStat
          label="Typical time"
          value={numbers.typicalMs === null ? "-" : ciDuration(numbers.typicalMs)}
          note={insightChange(line, span, answer)}
        />
        <CiInsightStat
          label="Slowest 10%"
          value={numbers.slowMs === null ? "-" : ciDuration(numbers.slowMs)}
          note={numbers.slowMs === null ? "Too few runs to tell" : "or longer"}
        />
        <CiInsightStat
          label={answer.countsReruns ? "Passed first try" : "Passed"}
          value={passes.share}
          note={
            passes.of === 0
              ? "No runs passed or failed"
              : `${passes.count.toLocaleString()} of ${passes.of.toLocaleString()} ${passes.of === 1 ? "run" : "runs"}`
          }
        />
        <CiInsightStat
          label="Failed"
          value={numbers.failed.toLocaleString()}
          note={
            numbers.passedOnRerun > 0
              ? `${numbers.passedOnRerun.toLocaleString()} ${numbers.failed > 0 ? "more " : ""}passed on a re-run`
              : null
          }
        />
      </dl>
      <CiInsightChart
        days={insightDays(line, span, answer)}
        hasTimes={numbers.typicalMs !== null}
      />
      {answer.hasJobs ? (
        <div className={LISTS_CLASS}>
          {jobs.data ? (
            <CiInsightJobs
              jobs={jobs.data.jobs}
              period={insightPeriod(answer, jobs.data.span)}
              onOpenRun={onOpenRun}
            />
          ) : jobs.error ? (
            <p className="text-xs wrap-anywhere text-muted-foreground @lg:col-span-2">
              Couldn't load jobs: {ciErrorText(jobs.error)}
            </p>
          ) : (
            <CiInsightJobsSkeleton />
          )}
        </div>
      ) : null}
    </section>
  );
}

function CiInsightStat({
  label,
  value,
  note,
}: {
  readonly label: string;
  readonly value: string;
  readonly note: string | null;
}) {
  return (
    // Room for two lines of note, so nothing below moves when one comes or goes.
    <div className="flex min-h-19 min-w-0 flex-col">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="text-xl leading-7 font-medium tracking-tight">{value}</dd>
      <dd className="text-xs text-pretty text-muted-foreground">{note}</dd>
    </div>
  );
}

const CHART_CLASS = "h-32";
const CHART_BAR_CLASS = "w-3/4 max-w-3 rounded-t-xs";
/** Up to this many days, each has its name under it. */
const NAMED_DAYS = 7;

/**
 * A column per day: solid up to the typical time, then faint up to what the
 * slowest tenth took. Pointing at a day tells about it in the legend's place.
 */
function CiInsightChart({
  days,
  hasTimes,
}: {
  readonly days: readonly CiInsightDay[];
  readonly hasTimes: boolean;
}) {
  const [pointed, setPointed] = useState<number | null>(null);
  const top = insightChartTop(days);
  const told = pointed === null ? undefined : days[pointed];
  const pointAt = (event: PointerEvent<HTMLDivElement>) => {
    const { left, width } = event.currentTarget.getBoundingClientRect();
    const index = Math.floor(((event.clientX - left) / width) * days.length);
    setPointed(Math.min(days.length - 1, Math.max(0, index)));
  };
  const moveAlong = (event: KeyboardEvent<HTMLDivElement>) => {
    const step = event.key === "ArrowLeft" ? -1 : event.key === "ArrowRight" ? 1 : 0;
    if (step === 0) return;
    event.preventDefault();
    setPointed(Math.min(days.length - 1, Math.max(0, (pointed ?? days.length) + step)));
  };
  const height = (ms: number) => `${(ms / top) * 100}%`;
  return (
    <div className="mt-6">
      <div className="flex h-4 items-center justify-between gap-3 text-xs text-muted-foreground">
        <h3 className={cn(HEADING_CLASS, "shrink-0")}>Time per day</h3>
        <p className="min-w-0 truncate" aria-live="polite" data-testid="ci-insight-told">
          {told ? (
            <CiInsightTold day={told} />
          ) : !hasTimes ? null : (
            <span className="flex items-center gap-3 select-none">
              <CiLegendEntry className="bg-primary-graph">Typical</CiLegendEntry>
              {days.some(({ numbers }) => numbers?.slowMs != null) ? (
                <CiLegendEntry className="bg-primary-graph/25">Slowest 10%</CiLegendEntry>
              ) : null}
            </span>
          )}
        </p>
      </div>
      <div className="mt-3 flex gap-2">
        <div
          role="group"
          tabIndex={0}
          aria-label="Time per day. Use the arrow keys to move between days."
          className={cn(
            "relative flex min-w-0 flex-1 touch-pan-y items-end rounded-xs focus-ring",
            CHART_CLASS,
          )}
          data-testid="ci-insight-chart"
          onPointerMove={pointAt}
          onPointerDown={pointAt}
          onPointerLeave={(event) => {
            // A finger that lifts leaves too, and has only just asked.
            if (event.pointerType === "mouse") setPointed(null);
          }}
          onKeyDown={moveAlong}
          onBlur={() => setPointed(null)}
        >
          {["top-0", "top-1/2", "bottom-0"].map((place) => (
            <span
              key={place}
              aria-hidden
              className={cn("absolute inset-x-0 border-t border-border/60", place)}
            />
          ))}
          {days.map(({ day, numbers }, index) => (
            <span
              key={day}
              aria-hidden
              className={cn(
                "relative flex h-full min-w-0 flex-1 items-end justify-center transition-opacity",
                pointed !== null && pointed !== index && "opacity-45",
              )}
            >
              {numbers === null || numbers.typicalMs === null ? null : (
                <>
                  {numbers.slowMs === null ? null : (
                    <span
                      className={cn(CHART_BAR_CLASS, "absolute bottom-0 bg-primary-graph/25")}
                      style={{ height: height(numbers.slowMs) }}
                    />
                  )}
                  <span
                    className={cn(CHART_BAR_CLASS, "relative bg-primary-graph")}
                    style={{ height: height(numbers.typicalMs) }}
                  />
                </>
              )}
            </span>
          ))}
        </div>
        <div
          aria-hidden
          className={cn(
            "relative w-11 shrink-0 font-mono text-[11px] leading-none text-muted-foreground tabular-nums select-none",
            CHART_CLASS,
          )}
        >
          {hasTimes ? (
            <>
              <span className="absolute top-0 -translate-y-1/2">{ciDuration(top)}</span>
              <span className="absolute top-1/2 -translate-y-1/2">{ciDuration(top / 2)}</span>
            </>
          ) : null}
        </div>
      </div>
      <div
        aria-hidden
        className="mt-1.5 flex h-4.5 justify-between pe-13 text-[11px] text-muted-foreground select-none"
      >
        {days.length > NAMED_DAYS ? (
          <>
            <span>{formatInsightDay(days[0]!.at)}</span>
            <span>Today</span>
          </>
        ) : (
          days.map(({ day, at }, index) => (
            <span key={day} className="min-w-0 flex-1 text-center">
              {index === days.length - 1 ? "Today" : formatWeekday(at)}
            </span>
          ))
        )}
      </div>
    </div>
  );
}

const formatWeekday = (at: Date) =>
  new Intl.DateTimeFormat(undefined, { weekday: "short" }).format(at);

function CiLegendEntry({
  className,
  children,
}: {
  readonly className: string;
  readonly children: ReactNode;
}) {
  return (
    <span className="flex items-center gap-1.5">
      <span aria-hidden className={cn("size-2 rounded-xs", className)} />
      {children}
    </span>
  );
}

function CiInsightTold({ day: { at, numbers, isLeftOut } }: { readonly day: CiInsightDay }) {
  return (
    <span className="flex items-center gap-1.5 tabular-nums">
      <span className="text-foreground">{formatInsightDay(at)}</span>
      {numbers === null ? (
        <CiInsightFact>{isLeftOut ? "Not counted" : "No runs"}</CiInsightFact>
      ) : (
        <>
          {numbers.typicalMs === null ? null : (
            <CiInsightFact>{ciDuration(numbers.typicalMs)}</CiInsightFact>
          )}
          {numbers.slowMs === null ? null : (
            <CiInsightFact className="@max-lg:hidden">
              slowest 10% {ciDuration(numbers.slowMs)}
            </CiInsightFact>
          )}
          <CiInsightFact>{numbers.runs === 1 ? "1 run" : `${numbers.runs} runs`}</CiInsightFact>
          {numbers.failed === 0 ? null : <CiInsightFact>{numbers.failed} failed</CiInsightFact>}
        </>
      )}
    </span>
  );
}

function CiInsightFact({
  className,
  children,
}: {
  readonly className?: string;
  readonly children: ReactNode;
}) {
  return (
    <span className={cn("flex items-center gap-1.5", className)}>
      <MetaSeparator />
      <span>{children}</span>
    </span>
  );
}

const LIST_ROW_CLASS = "flex h-11 items-center gap-3 text-sm";
const ROWS_SHOWN = 5;

function CiInsightList({
  title,
  note,
  children,
}: {
  readonly title: string;
  readonly note: string;
  readonly children: ReactNode;
}) {
  return (
    <section className="min-w-0">
      <h3 className={HEADING_CLASS}>{title}</h3>
      <p className="mt-0.5 min-h-8 text-xs text-pretty text-muted-foreground">{note}</p>
      <div className="mt-1 flex flex-col divide-y divide-border/50">{children}</div>
    </section>
  );
}

const runCount = (count: number, what: string) =>
  count === 1 ? `the last run that ${what}` : `the last ${count} runs that ${what}`;

function CiInsightJobs({
  jobs,
  period,
  onOpenRun,
}: {
  readonly jobs: CiInsightJobsResult;
  /** The days they are from, to end a sentence with. */
  readonly period: string;
  readonly onOpenRun: (runId: string) => void;
}) {
  const slowest = jobs.jobs.slice(0, ROWS_SHOWN);
  const longest = Math.max(1, ...slowest.map(({ typicalMs }) => typicalMs));
  const passed = jobs.countsReruns ? "passed on the first try" : "passed";
  const failed = jobs.countsReruns ? "failed or needed a re-run" : "failed";
  const noneFailed = jobs.countsReruns ? "Nothing failed" : "No run ended in failure";
  return (
    <>
      <CiInsightList
        title="Slowest jobs"
        note={
          jobs.passedRuns === 0
            ? `No run ${passed} ${period}.`
            : `In ${runCount(jobs.passedRuns, passed)}.${
                jobs.waitMs === null
                  ? ""
                  : ` A job typically waited ${ciDuration(jobs.waitMs)} for a runner.`
              }`
        }
      >
        {slowest.map((job) => (
          <div key={job.name} className={LIST_ROW_CLASS}>
            <span className="flex min-w-0 flex-1 flex-col gap-1.5">
              <span className="flex min-w-0 items-baseline gap-1.5">
                <span className="truncate text-foreground/90">{job.name}</span>
                {job.parts === 1 ? null : (
                  <span className="shrink-0 text-xs text-muted-foreground">
                    longest of {job.parts}
                  </span>
                )}
              </span>
              <span
                aria-hidden
                className="h-1 min-w-1 rounded-full bg-primary-graph"
                style={{ width: `${(job.typicalMs / longest) * 100}%` }}
              />
            </span>
            <span className="w-16 shrink-0 text-right font-mono text-xs tabular-nums">
              {ciDuration(job.typicalMs)}
            </span>
          </div>
        ))}
      </CiInsightList>
      <CiInsightList
        title="What fails most"
        note={
          jobs.failedRuns === 0
            ? `${noneFailed} ${period}.`
            : `In ${runCount(jobs.failedRuns, failed)}.${
                jobs.neverStarted === 0
                  ? ""
                  : ` ${jobs.failedRuns === 1 ? "It" : jobs.neverStarted} failed before any job started.`
              }`
        }
      >
        {jobs.failing.slice(0, ROWS_SHOWN).map(({ job, step, runs, runId }) => (
          <div key={job} className="h-11">
            <button
              type="button"
              className="-mx-2 flex h-full w-[calc(100%+1rem)] cursor-pointer items-center gap-3 rounded-md px-2 text-left text-sm transition-colors hover:bg-foreground/3 focus-ring"
              aria-label={`${job}, failed in ${runs} of ${jobs.failedRuns} ${jobs.failedRuns === 1 ? "run" : "runs"}. Open the latest.`}
              data-testid="ci-insight-failing"
              onClick={() => onOpenRun(runId)}
            >
              <span className="flex min-w-0 flex-1 flex-col">
                <span className="truncate text-foreground/90">{job}</span>
                {step === null || step.toLowerCase() === job.toLowerCase() ? null : (
                  <span className="truncate text-xs text-muted-foreground">{step}</span>
                )}
              </span>
              <span className="shrink-0 font-mono text-xs tabular-nums">
                {runs} of {jobs.failedRuns}
              </span>
            </button>
          </div>
        ))}
      </CiInsightList>
    </>
  );
}

function CiInsightJobsSkeleton() {
  return ["Slowest jobs", "What fails most"].map((title) => (
    <div key={title} role="status" aria-label="Loading jobs">
      <h3 className={HEADING_CLASS}>{title}</h3>
      <div className="mt-0.5 flex h-8 items-start pt-1">
        <Skeleton className="h-2.5 w-40 rounded-full" />
      </div>
      <div className="mt-1 flex flex-col divide-y divide-border/50">
        {["w-24", "w-36", "w-20", "w-32", "w-28"].map((width) => (
          <div key={width} className={LIST_ROW_CLASS}>
            <span className="flex-1">
              <Skeleton className={cn("h-3 rounded-full", width)} />
            </span>
            <Skeleton className="h-2.5 w-10 rounded-full" />
          </div>
        ))}
      </div>
    </div>
  ));
}

export function CiInsightDetailSkeleton() {
  return (
    <div className="mt-6">
      <div className="flex h-5 items-center">
        <Skeleton className="h-3 w-28 rounded-full" />
      </div>
      <div className={STATS_CLASS}>
        {["Typical time", "Slowest 10%", "Passed first try", "Failed"].map((label) => (
          <div key={label} className="flex min-h-19 flex-col">
            <span className="text-xs text-muted-foreground">{label}</span>
            <span className="flex h-7 items-center">
              <Skeleton className="h-4 w-16 rounded-full" />
            </span>
            <Skeleton className="mt-1 h-2.5 w-24 rounded-full" />
          </div>
        ))}
      </div>
      <h3 className={cn(HEADING_CLASS, "mt-6 h-4")}>Time per day</h3>
      <Skeleton className={cn("mt-3 rounded-md", CHART_CLASS)} />
      <div className="mt-1.5 h-4.5" />
      <div className={LISTS_CLASS}>
        <CiInsightJobsSkeleton />
      </div>
    </div>
  );
}
