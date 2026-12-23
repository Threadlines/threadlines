import type {
  CiJob,
  CiRepository,
  CiRepositoryRef,
  CiRun,
  CiRunDetail,
  CiRunsFilter,
  CiStatus,
  CiStep,
  EnvironmentId,
} from "@threadlines/contracts";

import { formatWorkingDurationLabel } from "../../timestampFormat";
import { ciRepositoryKey } from "./ciRoute.logic";

/** One computer's way to a repository. */
export interface CiSource {
  readonly environmentId: EnvironmentId;
  readonly repository: CiRepositoryRef;
}

/** A repository on the page, once however many computers have it. */
export interface CiRepositoryEntry {
  readonly key: string;
  readonly host: string;
  readonly repository: string;
  /** The computers that have it, in the order they are asked. */
  readonly sources: readonly CiSource[];
}

export function mergeCiRepositories(
  computers: readonly {
    readonly environmentId: EnvironmentId;
    readonly repositories: readonly CiRepository[];
  }[],
): CiRepositoryEntry[] {
  const byKey = new Map<string, CiRepositoryEntry & { readonly sources: CiSource[] }>();
  for (const { environmentId, repositories } of computers) {
    for (const { projectId, host, repository } of repositories) {
      const key = ciRepositoryKey({ host, repository });
      const entry = byKey.get(key) ?? { key, host, repository, sources: [] };
      entry.sources.push({ environmentId, repository: { projectId, host, repository } });
      byKey.set(key, entry);
    }
  }
  return [...byKey.values()].toSorted((left, right) => left.key.localeCompare(right.key));
}

/** Each repository's short name, with its owner (and host) only where two would read the same. */
export function ciRepositoryLabels(
  repositories: readonly Pick<CiRepositoryEntry, "key" | "host" | "repository">[],
): ReadonlyMap<string, string> {
  const shortName = (repository: string) => repository.slice(repository.lastIndexOf("/") + 1);
  const count = (label: string, of: (entry: { readonly repository: string }) => string) =>
    repositories.filter((entry) => of(entry).toLowerCase() === label.toLowerCase()).length;
  return new Map(
    repositories.map((entry) => {
      const short = shortName(entry.repository);
      if (count(short, ({ repository }) => shortName(repository)) === 1) return [entry.key, short];
      return count(entry.repository, ({ repository }) => repository) === 1
        ? [entry.key, entry.repository]
        : [entry.key, `${entry.host}/${entry.repository}`];
    }),
  );
}

export function isCiLive(status: CiStatus): boolean {
  return status === "running" || status === "queued" || status === "waiting";
}

export function isCiFailed(status: CiStatus): boolean {
  return status === "failure" || status === "timed-out";
}

export const CI_STATUS_WORDS: Readonly<Record<CiStatus, string>> = {
  queued: "Queued",
  waiting: "Waiting",
  running: "Running",
  success: "Passed",
  failure: "Failed",
  "timed-out": "Timed out",
  cancelled: "Cancelled",
  skipped: "Skipped",
  neutral: "Finished",
};

/** Whether a run belongs on a tab, as the server's own filter decides it. */
export function matchesCiFilter(run: Pick<CiRun, "kind">, filter: CiRunsFilter): boolean {
  if (filter === "all") return true;
  return filter === "main"
    ? run.kind === "main" || run.kind === "release"
    : run.kind === "pull-request" || run.kind === "merge-queue";
}

export interface CiRunRow {
  readonly repositoryKey: string;
  readonly environmentId: EnvironmentId;
  readonly run: CiRun;
}

export interface CiRunGroups {
  readonly running: readonly CiRunRow[];
  readonly finished: readonly CiRunRow[];
  /** Quick passing runs that did no real work, shown as one line. */
  readonly background: readonly CiRunRow[];
}

const BACKGROUND_RUN_MAX_MS = 60_000;
/** A run that took this many times less than its workflow can take skipped the work. */
const SKIPPED_WORK_RATIO = 3;
/** Runs that check or ship code. The rest mind labels, sizes and schedules. */
const CODE_EVENTS: ReadonlySet<string> = new Set([
  "push",
  "pull_request",
  "merge_group",
  "release",
]);

function backgroundRunTest(rows: readonly CiRunRow[]): (row: CiRunRow) => boolean {
  const took = ({ run }: CiRunRow) => Date.parse(run.updatedAt) - Date.parse(run.startedAt);
  const workflowOf = (row: CiRunRow) => `${row.repositoryKey}#${row.run.workflowId}`;
  const longest = new Map<string, number>();
  for (const row of rows) {
    if (row.run.status !== "success") continue;
    const workflow = workflowOf(row);
    longest.set(workflow, Math.max(longest.get(workflow) ?? 0, took(row)));
  }
  return (row) => {
    const { status, event } = row.run;
    if (status !== "success" || event === "workflow_dispatch") return false;
    if (took(row) >= BACKGROUND_RUN_MAX_MS) return false;
    // A project whose checks are always this quick still wants to see them.
    return (
      !CODE_EVENTS.has(event) ||
      took(row) * SKIPPED_WORK_RATIO <= (longest.get(workflowOf(row)) ?? 0)
    );
  };
}

export function groupCiRuns(rows: readonly CiRunRow[]): CiRunGroups {
  const newestBy = (field: "startedAt" | "updatedAt") => (left: CiRunRow, right: CiRunRow) =>
    Date.parse(right.run[field]) - Date.parse(left.run[field]);
  const running = rows.filter(({ run }) => isCiLive(run.status)).toSorted(newestBy("startedAt"));
  const done = rows.filter(({ run }) => !isCiLive(run.status)).toSorted(newestBy("updatedAt"));
  const isBackground = backgroundRunTest(done);
  const background = done.filter(isBackground);
  // Alone on the page they are what there is to see.
  if (running.length === 0 && background.length === done.length) {
    return { running, finished: done, background: [] };
  }
  return { running, finished: done.filter((row) => !isBackground(row)), background };
}

/**
 * How far a live run is. The host lists a job once the jobs it needs are done,
 * so with every listed job done and the run still going, more are on the way.
 */
function ciProgressText(progress: {
  readonly done: number;
  readonly total: number;
  readonly step: string | null;
}): string {
  if (progress.total === 0) return "Starting";
  if (progress.done >= progress.total) return "Starting the next jobs";
  return (
    progress.step ??
    `${progress.done} of ${progress.total} ${progress.total === 1 ? "job" : "jobs"} done`
  );
}

export const CI_WAITING_TEXT = "Waiting for approval or another run";

/** The one bold line under a row's title, or null when the glyph says it all. */
export function ciRunStatusLine(run: CiRun): string | null {
  switch (run.status) {
    case "queued":
      return "Queued";
    case "waiting":
      return CI_WAITING_TEXT;
    case "running":
      return run.progress ? ciProgressText(run.progress) : "Running";
    case "failure":
      return run.failure ? (run.failure.step ?? run.failure.job) : "Failed";
    case "timed-out":
      return run.failure ? `Timed out: ${run.failure.step ?? run.failure.job}` : "Timed out";
    case "cancelled":
    case "skipped":
      return CI_STATUS_WORDS[run.status];
    case "success":
    case "neutral":
      return null;
  }
}

/** What it ran on: the pull request, else the branch, else the commit. */
export function ciRunTarget(
  run: Pick<CiRun, "pullRequestNumber" | "branch" | "commitSha">,
): string {
  if (run.pullRequestNumber !== null) return `#${run.pullRequestNumber}`;
  return run.branch ?? run.commitSha.slice(0, 7);
}

/** The workflow, unless the title is its name already, and what it ran on. */
export function ciRunPlace(run: CiRun): string[] {
  return [
    ...(run.workflowName === run.title ? [] : [run.workflowName]),
    ...(run.kind === "merge-queue" ? ["merge queue"] : []),
    ciRunTarget(run),
  ];
}

/** The line under an open run's title: what is happening, or how it ended and how long it took. */
export function ciDetailStatusText({ run, jobs }: Pick<CiRunDetail, "run" | "jobs">): string {
  if (run.status === "queued") return "Queued";
  if (run.status === "waiting") return CI_WAITING_TEXT;
  if (run.status === "running") {
    return ciProgressText({
      done: jobs.filter((job) => !isCiLive(job.status)).length,
      total: jobs.length,
      step: null,
    });
  }
  if (run.status === "skipped") return "Skipped";
  const took = ciSpan(run.startedAt, run.updatedAt);
  return run.status === "timed-out" || run.status === "cancelled"
    ? `${CI_STATUS_WORDS[run.status]} after ${took}`
    : `${CI_STATUS_WORDS[run.status]} in ${took}`;
}

/** How long something finished took: "45s", "3m 5s", "1h 4m". */
export function ciSpan(startedAt: string, completedAt: string): string {
  return formatWorkingDurationLabel(startedAt, Date.parse(completedAt));
}

/** A running clock: "0:07", "12:31", "1:02:03". */
export function ciClock(elapsedMs: number): string {
  const total = Math.max(0, Math.floor(elapsedMs / 1_000));
  const seconds = String(total % 60).padStart(2, "0");
  const minutes = Math.floor(total / 60);
  if (minutes < 60) return `${minutes}:${seconds}`;
  return `${Math.floor(minutes / 60)}:${String(minutes % 60).padStart(2, "0")}:${seconds}`;
}

/** Each open failed job reads its log, so a matrix that failed whole opens only its first few. */
const MAX_FAILED_JOBS_OPEN = 5;

/** The jobs that start open: what failed, the only job there is, or the only one running. */
export function ciJobsOpenAtStart(jobs: readonly CiJob[]): readonly string[] {
  const failed = jobs.filter((job) => isCiFailed(job.status)).slice(0, MAX_FAILED_JOBS_OPEN);
  const running = jobs.filter((job) => job.status === "running");
  return [
    ...failed,
    ...(running.length === 1 ? running : []),
    ...(jobs.length === 1 ? jobs : []),
  ].map((job) => job.id);
}

/** Passed jobs step aside once the run is over and something in it failed. */
export function splitCiJobs({ run, jobs }: Pick<CiRunDetail, "run" | "jobs">): {
  readonly shown: readonly CiJob[];
  readonly passed: readonly CiJob[];
} {
  if (isCiLive(run.status) || !jobs.some((job) => isCiFailed(job.status))) {
    return { shown: jobs, passed: [] };
  }
  return {
    shown: jobs.filter((job) => job.status !== "success"),
    passed: jobs.filter((job) => job.status === "success"),
  };
}

export function ciFailedStep(job: Pick<CiJob, "steps">): CiStep | null {
  return job.steps.find((step) => isCiFailed(step.status)) ?? null;
}

/** The line under a job's name, or null. */
export function ciJobStatusLine(job: CiJob): string | null {
  if (job.status === "running") {
    return job.steps.find((step) => step.status === "running")?.name ?? null;
  }
  if (!isCiFailed(job.status)) return null;
  const step = ciFailedStep(job);
  if (!step) return null;
  return `${step.status === "timed-out" || job.status === "timed-out" ? "Timed out" : "Failed at"}: ${step.name}`;
}

export function ciJobTimeText(item: Pick<CiJob, "status" | "startedAt" | "completedAt">): string {
  if (item.status === "queued" || item.status === "waiting") return CI_STATUS_WORDS[item.status];
  if (item.status === "cancelled" || item.status === "skipped") return CI_STATUS_WORDS[item.status];
  return item.startedAt && item.completedAt ? ciSpan(item.startedAt, item.completedAt) : "";
}
