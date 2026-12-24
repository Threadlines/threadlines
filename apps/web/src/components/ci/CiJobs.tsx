import type {
  CiJob,
  CiJobLog,
  CiRun,
  CiRunDetail,
  CiStep,
  EnvironmentId,
} from "@threadlines/contracts";
import { useQuery } from "@tanstack/react-query";
import { ChevronRightIcon } from "lucide-react";
import { useState } from "react";

import {
  ciErrorText,
  ciJobLogQueryOptions,
  ciRunQueryOptions,
  ciSourceKey,
} from "../../lib/ciReactQuery";
import { openExternalUrl } from "../../lib/externalLinks";
import { cn } from "../../lib/utils";
import { TEXT_BUTTON_CLASS } from "../pull-requests/pullRequestPresentation";
import { Button } from "../ui/button";
import { Skeleton } from "../ui/skeleton";
import {
  ciFailedStep,
  ciHostName,
  ciRunSetup,
  ciJobOfCheck,
  ciJobStatusLine,
  ciJobSpans,
  ciJobTimeText,
  ciJobsOpenAtStart,
  hasCiJobLog,
  isCiFailed,
  isCiLive,
  splitCiJobs,
  type CiJobSpan,
  type CiSource,
} from "./ci.logic";
import {
  CI_CHEVRON_CLASS,
  CI_FOLD_CLASS,
  CI_TIME_CLASS,
  CiElapsed,
  CiStatusGlyph,
  ciFillClass,
} from "./ciPresentation";

/**
 * A run's jobs, each opening on its steps, and a step on its log. The page and
 * the pull request panel both draw it; whoever does keeps `detail` current.
 */
export function CiJobs({
  source,
  detail,
}: {
  readonly source: CiSource;
  readonly detail: CiRunDetail;
}) {
  const { run, jobs } = detail;
  const [openById, setOpenById] = useState<Readonly<Record<string, boolean>>>({});
  const [showsPassed, setShowsPassed] = useState(false);
  // A job opens once by itself and never closes by itself: one closing as the
  // next begins would pull the page from under the reader.
  const newlyOpen = ciJobsOpenAtStart(jobs).filter((id) => openById[id] === undefined);
  if (newlyOpen.length > 0) {
    setOpenById({ ...openById, ...Object.fromEntries(newlyOpen.map((id) => [id, true])) });
  }

  if (jobs.length === 0) {
    return (
      <p className="py-3 text-sm text-muted-foreground">
        {isCiLive(run.status)
          ? `The jobs show up here once ${ciHostName(source)} starts them.`
          : isCiFailed(run.status)
            ? `${ciHostName(source)} couldn't start this run. Check ${ciRunSetup(source.provider)} for errors.`
            : "This run has no jobs."}
      </p>
    );
  }

  const { shown, passed } = splitCiJobs(detail);
  const spans = ciJobSpans(jobs, detail.readAt);
  const renderJob = (job: CiJob) => (
    <CiJobRow
      key={job.id}
      source={source}
      run={run}
      job={job}
      span={spans?.get(job.id) ?? null}
      hasTimeline={spans !== null}
      open={openById[job.id] === true}
      onOpenChange={(open) => setOpenById({ ...openById, [job.id]: open })}
    />
  );
  return (
    <div className="@container flex flex-col divide-y divide-border/50" data-testid="ci-jobs">
      {shown.map(renderJob)}
      {passed.length > 0 ? (
        <div>
          <button
            type="button"
            className={CI_FOLD_CLASS}
            aria-expanded={showsPassed}
            onClick={() => setShowsPassed(!showsPassed)}
          >
            <ChevronRightIcon
              aria-hidden
              className={cn(CI_CHEVRON_CLASS, showsPassed && "rotate-90")}
            />
            {passed.length === 1 ? "1 job passed" : `${passed.length} jobs passed`}
          </button>
          {showsPassed ? (
            <div className="flex flex-col divide-y divide-border/50">{passed.map(renderJob)}</div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function CiJobRow({
  source,
  run,
  job,
  span,
  hasTimeline,
  open,
  onOpenChange,
}: {
  readonly source: CiSource;
  readonly run: CiRun;
  readonly job: CiJob;
  /** Null for a job that has not run. */
  readonly span: CiJobSpan | null;
  readonly hasTimeline: boolean;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
}) {
  const statusLine = ciJobStatusLine(job);
  const content = (
    <>
      <CiStatusGlyph status={job.status} />
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="text-sm wrap-anywhere text-foreground">{job.name}</span>
        {statusLine && !open ? (
          <span className="text-xs wrap-anywhere text-muted-foreground">{statusLine}</span>
        ) : null}
      </span>
      {hasTimeline ? <CiJobTimeline span={span} status={job.status} /> : null}
      <CiItemTime
        environmentId={source.environmentId}
        item={job}
        className={hasTimeline ? "@lg:w-16 @lg:text-right" : undefined}
      />
    </>
  );
  const rowClass = "-mx-2 flex w-[calc(100%+1rem)] items-start gap-2.5 px-2 py-2.5 text-left";
  // A job that has not begun, or never ran, has nothing to open.
  if (job.steps.length === 0 && job.message === undefined && !hasCiJobLog(job)) {
    return (
      <div>
        <div className={rowClass}>{content}</div>
      </div>
    );
  }
  return (
    <div>
      <button
        type="button"
        className={cn(
          rowClass,
          "cursor-pointer rounded-md transition-colors hover:bg-muted focus-ring",
        )}
        aria-expanded={open}
        onClick={() => onOpenChange(!open)}
      >
        {content}
      </button>
      {open ? (
        <div className="pb-3 pl-6.5">
          <CiStepList source={source} run={run} job={job} />
        </div>
      ) : null}
    </div>
  );
}

/** When a job ran within its run, so the one that held the others up stands out. */
function CiJobTimeline({
  span,
  status,
}: {
  readonly span: CiJobSpan | null;
  readonly status: CiJob["status"];
}) {
  return (
    <span
      aria-hidden
      className="relative mt-2 hidden h-1 w-2/5 shrink-0 rounded-full bg-muted-foreground/10 @lg:block"
      data-testid="ci-job-timeline"
    >
      {span ? (
        <span
          className={cn("absolute inset-y-0 min-w-1 rounded-full", ciFillClass(status))}
          style={{ left: `${span.start * 100}%`, width: `${span.length * 100}%` }}
        />
      ) : null}
    </span>
  );
}

function CiItemTime({
  environmentId,
  item,
  className,
}: {
  readonly className?: string | undefined;
  readonly environmentId: EnvironmentId;
  readonly item: Pick<CiJob, "status" | "startedAt" | "completedAt">;
}) {
  return (
    <span
      className={cn(
        CI_TIME_CLASS,
        // A word such as "Skipped" stands here in place of a time.
        ["queued", "waiting", "cancelled", "skipped"].includes(item.status) && "font-sans",
        className,
      )}
    >
      {item.status === "running" && item.startedAt ? (
        <CiElapsed environmentId={environmentId} since={item.startedAt} />
      ) : (
        ciJobTimeText(item)
      )}
    </span>
  );
}

function CiStepList({
  source,
  run,
  job,
}: {
  readonly source: CiSource;
  readonly run: CiRun;
  readonly job: CiJob;
}) {
  const failedStep = ciFailedStep(job);
  // The host has no log at all until the job is over.
  const hasLog = !isCiLive(job.status);
  return (
    <>
      {job.message === undefined ? null : (
        <p className="py-1 text-xs whitespace-pre-wrap wrap-anywhere text-foreground">
          {job.message}
        </p>
      )}
      {job.steps.length > 0 ? (
        <ol className="flex flex-col">
          {job.steps.map((step) => (
            <CiStepRow
              key={step.number}
              source={source}
              run={run}
              job={job}
              step={step}
              hasLog={hasLog && step.status !== "skipped" && !isCiLive(step.status)}
              opensLog={step.number === failedStep?.number}
            />
          ))}
        </ol>
      ) : hasCiJobLog(job) ? (
        <CiStepLog source={source} run={run} job={job} stepNumber={null} />
      ) : null}
      {failedStep && !hasLog ? (
        <p className="pt-1 text-xs text-muted-foreground">
          The log appears once this job finishes.
        </p>
      ) : null}
    </>
  );
}

function CiStepRow({
  source,
  run,
  job,
  step,
  hasLog,
  opensLog,
}: {
  readonly source: CiSource;
  readonly run: CiRun;
  readonly job: CiJob;
  readonly step: CiStep;
  readonly hasLog: boolean;
  /** The step that failed shows its log without being asked. */
  readonly opensLog: boolean;
}) {
  const [toggled, setToggled] = useState<boolean | null>(null);
  const open = hasLog && (toggled ?? opensLog);
  const isRunning = step.status === "running";
  const content = (
    <>
      <CiStatusGlyph status={step.status} size="step" />
      <span
        className={cn(
          "min-w-0 flex-1 text-xs leading-5 wrap-anywhere",
          isRunning || isCiFailed(step.status) ? "text-foreground" : "text-muted-foreground",
        )}
      >
        {step.name}
      </span>
      {/* A queue of "Queued" down the list says nothing its glyphs don't. */}
      {step.status === "queued" ? null : (
        <CiItemTime environmentId={source.environmentId} item={step} />
      )}
    </>
  );
  const rowClass = "-mx-1.5 flex w-[calc(100%+0.75rem)] items-start gap-2 px-1.5 py-0.5 text-left";
  return (
    <li>
      {hasLog ? (
        <button
          type="button"
          className={cn(
            rowClass,
            "cursor-pointer rounded-md transition-colors hover:bg-muted focus-ring pointer-coarse:py-1.5",
          )}
          aria-expanded={open}
          onClick={() => setToggled(!open)}
        >
          {content}
        </button>
      ) : (
        <div className={rowClass}>{content}</div>
      )}
      {open ? <CiStepLog source={source} run={run} job={job} stepNumber={step.number} /> : null}
    </li>
  );
}

const LOG_LINES_SHOWN = 15;

/** The end of a step's log. The text is whatever the job printed, so it is only ever text. */
function CiStepLog({
  source,
  run,
  job,
  stepNumber,
}: {
  readonly source: CiSource;
  readonly run: CiRun;
  readonly job: CiJob;
  readonly stepNumber: number | null;
}) {
  const [showsAll, setShowsAll] = useState(false);
  const log = useQuery(ciJobLogQueryOptions({ source, run, job, stepNumber }));

  if (log.isPending) {
    return (
      <div
        role="status"
        aria-label="Loading log"
        className="my-1.5 flex flex-col gap-2 rounded-lg bg-muted p-2.5"
      >
        <Skeleton className="h-2.5 w-4/5 rounded-full" />
        <Skeleton className="h-2.5 w-3/5 rounded-full" />
        <Skeleton className="h-2.5 w-2/3 rounded-full" />
      </div>
    );
  }
  if (log.isError) {
    return (
      <div className="my-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
        <span className="min-w-0 wrap-anywhere">{ciErrorText(log.error)}</span>
        <button
          type="button"
          className={cn(TEXT_BUTTON_CLASS, "underline underline-offset-2")}
          onClick={() => void log.refetch()}
        >
          Try again
        </button>
      </div>
    );
  }
  const { lines, omitted, startMissing = false } = log.data;
  // Without a step it is the whole job's log.
  const part = stepNumber === null ? "job" : "step";
  if (lines.length === 0 && !startMissing) {
    return <p className="my-1.5 text-xs text-muted-foreground">This {part} printed nothing.</p>;
  }
  const canShowMore = lines.length > LOG_LINES_SHOWN;
  const jobUrl = job.url;
  return (
    <div className="my-1.5">
      {lines.length === 0 ? (
        <p className="text-xs text-muted-foreground">
          This job's log is too long to show {stepNumber === null ? "" : "this step "}here.
        </p>
      ) : (
        <CiLogText lines={showsAll ? lines : lines.slice(-LOG_LINES_SHOWN)} />
      )}
      <div className="mt-1 flex flex-wrap gap-x-4 gap-y-1 text-xs">
        {canShowMore ? (
          <button
            type="button"
            className={cn(TEXT_BUTTON_CLASS, "text-muted-foreground pointer-coarse:py-1.5")}
            onClick={() => setShowsAll(!showsAll)}
          >
            {showsAll ? "Show less" : "Show more"}
          </button>
        ) : null}
        {(omitted > 0 || startMissing) && jobUrl !== null && (showsAll || !canShowMore) ? (
          <button
            type="button"
            className={cn(TEXT_BUTTON_CLASS, "text-muted-foreground pointer-coarse:py-1.5")}
            onClick={() => openExternalUrl(jobUrl)}
          >
            Open log on {ciHostName(source)}
          </button>
        ) : null}
      </div>
    </div>
  );
}

function CiLogText({ lines }: { readonly lines: CiJobLog["lines"] }) {
  return (
    <pre
      className="rounded-lg bg-muted p-2.5 font-mono text-[11px] leading-relaxed whitespace-pre-wrap wrap-anywhere text-foreground select-text"
      data-testid="ci-log"
    >
      {lines.map((line, index) => (
        <span
          // oxlint-disable-next-line react/no-array-index-key -- counted from the end, which stays put when earlier lines come in
          key={lines.length - index}
          className={cn(
            "block min-h-[1lh]",
            line.level === "error" && "text-destructive-foreground",
            line.level === "warning" && "text-warning-foreground",
          )}
        >
          {line.text}
        </span>
      ))}
    </pre>
  );
}

/**
 * One job of a run that is not open anywhere, such as a pull request's check,
 * or all of them: reads the run by itself and keeps it current while it is live.
 */
export function CiJobSteps({
  source,
  runId,
  jobId,
  checkName,
}: {
  readonly source: CiSource;
  readonly runId: string;
  /** Null for a check that only says which run it is of. */
  readonly jobId: string | null;
  readonly checkName: string;
}) {
  const run = useQuery(
    ciRunQueryOptions({ repositoryKey: ciSourceKey(source), sources: [source], runId }),
  );
  if (run.isPending) {
    return (
      <div role="status" aria-label="Loading steps" className="flex flex-col gap-2.5 py-1.5">
        <Skeleton className="h-2.5 w-2/5 rounded-full" />
        <Skeleton className="h-2.5 w-3/5 rounded-full" />
        <Skeleton className="h-2.5 w-1/2 rounded-full" />
      </div>
    );
  }
  if (run.data === undefined) {
    return (
      <div className="flex flex-wrap items-center gap-2 py-1 text-xs text-muted-foreground">
        <span className="min-w-0 wrap-anywhere">{ciErrorText(run.error)}</span>
        <Button variant="ghost" size="xs" onClick={() => void run.refetch()}>
          Try again
        </Button>
      </div>
    );
  }
  const job =
    jobId === null
      ? ciJobOfCheck(run.data.jobs, checkName)
      : run.data.jobs.find((candidate) => candidate.id === jobId);
  if (!job) {
    if (jobId === null) return <CiJobs source={source} detail={run.data} />;
    // A re-run gives its jobs new ids.
    return (
      <p className="py-1 text-xs text-muted-foreground">
        This job is from an earlier attempt. Refresh to see the latest check.
      </p>
    );
  }
  if (job.steps.length === 0 && job.message === undefined && !hasCiJobLog(job)) {
    return (
      <p className="py-1 text-xs text-muted-foreground">
        {job.status === "running"
          ? job.hasLog === true
            ? "The log appears once this job finishes."
            : "Starting this job."
          : isCiLive(job.status)
            ? "This job hasn't started yet."
            : "This job has no steps."}
      </p>
    );
  }
  return <CiStepList source={source} run={run.data.run} job={job} />;
}
