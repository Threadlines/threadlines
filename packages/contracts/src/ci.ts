import * as Schema from "effect/Schema";

import {
  IsoDateTime,
  NonNegativeInt,
  PositiveInt,
  ProjectId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import { SourceControlProviderKind } from "./sourceControl.ts";

/**
 * A run, a job or a workflow, kept as text because it goes into paths. The host's own
 * number, or one the server makes from its UUID or name where the host has no number.
 */
export const CiId = Schema.String.check(Schema.isPattern(/^[0-9]{1,20}$/));
export type CiId = typeof CiId.Type;

/**
 * A repository as one call addresses it. The project supplies the working
 * directory and the account; the repository is usually the project's own remote,
 * and is another one on the same host for a pull request opened elsewhere.
 */
export const CiRepositoryRef = Schema.Struct({
  projectId: ProjectId,
  /** `owner/name`, in whatever spelling the host reports. */
  repository: TrimmedNonEmptyString,
  /** Expected canonical host for `projectId`; rejected if the project's remote moved elsewhere. */
  host: Schema.optionalKey(TrimmedNonEmptyString),
});
export type CiRepositoryRef = typeof CiRepositoryRef.Type;

/** What a client says about itself when it asks which repositories there are. */
export const CiClientInput = Schema.Struct({
  /** It knows hosts other than GitHub. Absent from older ones, which are told of GitHub only. */
  allHosts: Schema.optionalKey(Schema.Boolean),
});
export type CiClientInput = typeof CiClientInput.Type;

/** One repository this server's projects push to, listed once however many projects share it. */
export const CiRepository = Schema.Struct({
  /** The project whose folder the calls run in. */
  projectId: ProjectId,
  projectTitle: TrimmedNonEmptyString,
  provider: SourceControlProviderKind,
  /** Canonical lowercased host, e.g. `github.com`. */
  host: TrimmedNonEmptyString,
  repository: TrimmedNonEmptyString,
});
export type CiRepository = typeof CiRepository.Type;

export const CiRepositoriesResult = Schema.Struct({
  repositories: Schema.Array(CiRepository),
});
export type CiRepositoriesResult = typeof CiRepositoriesResult.Type;

/**
 * `waiting` is held back by the host: an approval, a deployment rule or another
 * run in the same group. `neutral` finished without passing or failing.
 */
export const CiStatus = Schema.Literals([
  "queued",
  "waiting",
  "running",
  "success",
  "failure",
  "timed-out",
  "cancelled",
  "skipped",
  "neutral",
]);
export type CiStatus = typeof CiStatus.Type;

/** `main` is the default branch; `release` is a release event or a version tag. */
export const CiRunKind = Schema.Literals([
  "pull-request",
  "merge-queue",
  "main",
  "release",
  "other",
]);
export type CiRunKind = typeof CiRunKind.Type;

export const CiActor = Schema.Struct({
  login: TrimmedNonEmptyString,
  avatarUrl: Schema.NullOr(Schema.String),
});
export type CiActor = typeof CiActor.Type;

export const CiRun = Schema.Struct({
  id: CiId,
  /** Counts up each time the run is re-run. Stays at 1 on hosts that don't count, such as GitLab. */
  attempt: PositiveInt,
  number: PositiveInt,
  title: TrimmedNonEmptyString,
  workflowId: CiId,
  workflowName: TrimmedNonEmptyString,
  /** The workflow's file in the repository; null for runs the host makes up itself. */
  workflowPath: Schema.NullOr(TrimmedNonEmptyString),
  /** What started it, by GitHub's name whichever the host: `push`, `schedule`, `workflow_dispatch`. */
  event: TrimmedNonEmptyString,
  kind: CiRunKind,
  status: CiStatus,
  branch: Schema.NullOr(TrimmedNonEmptyString),
  /**
   * The repository the branch is in: a fork's own name for its pull request.
   * Absent from older servers, and once a fork is deleted.
   */
  headRepository: Schema.optionalKey(TrimmedNonEmptyString),
  commitSha: TrimmedNonEmptyString,
  actor: Schema.NullOr(CiActor),
  /** The pull request it ran for, including one in the merge queue. */
  pullRequestNumber: Schema.NullOr(PositiveInt),
  createdAt: IsoDateTime,
  /** When this attempt started. */
  startedAt: IsoDateTime,
  updatedAt: IsoDateTime,
  /**
   * When it ended, on a host that may start a run again without counting the
   * attempt (all but GitHub): a later end is then another attempt.
   */
  endedAt: Schema.optionalKey(IsoDateTime),
  /**
   * Only on a `waiting` run, and true when all of it that could run has passed
   * and the rest is a step that someone starts by hand, or never does.
   */
  passedSoFar: Schema.optionalKey(Schema.Boolean),
  url: TrimmedNonEmptyString,
  /**
   * How far a live run is. The host lists a job once the jobs it needs are
   * done, so `total` can still grow. Absent when the jobs were not read.
   */
  progress: Schema.optionalKey(
    Schema.Struct({
      done: NonNegativeInt,
      total: NonNegativeInt,
      /** The step in progress, while exactly one job is running. */
      step: Schema.NullOr(TrimmedNonEmptyString),
      /** How many of `done` failed, and how many jobs run now. Absent from older servers. */
      failed: Schema.optionalKey(NonNegativeInt),
      running: Schema.optionalKey(NonNegativeInt),
    }),
  ),
  /** The first failed job and its step. Absent when nothing failed or the jobs were not read. */
  failure: Schema.optionalKey(
    Schema.Struct({
      job: TrimmedNonEmptyString,
      step: Schema.NullOr(TrimmedNonEmptyString),
    }),
  ),
});
export type CiRun = typeof CiRun.Type;

export const CiRunsFilter = Schema.Literals(["all", "pull-requests", "main"]);
export type CiRunsFilter = typeof CiRunsFilter.Type;

export const CiRunsInput = Schema.Struct({
  ...CiRepositoryRef.fields,
  filter: CiRunsFilter,
  /**
   * Only this workflow's runs, without `progress` and `failure`. An older server
   * doesn't know it and answers with every workflow's.
   */
  workflowId: Schema.optionalKey(CiId),
  /** Starts at 1. */
  page: Schema.optionalKey(PositiveInt),
});
export type CiRunsInput = typeof CiRunsInput.Type;

export const CiRunAction = Schema.Literals(["cancel", "rerun-failed", "rerun-all"]);
export type CiRunAction = typeof CiRunAction.Type;

/** What the signed-in account may do. The host still decides on every call. */
export const CiAccess = Schema.Struct({
  /** May start, cancel and re-run. */
  canWrite: Schema.Boolean,
  canAdminister: Schema.Boolean,
  defaultBranch: TrimmedNonEmptyString,
  /** What the host can do to a run. Absent when it can do all of it, and from older servers. */
  runActions: Schema.optionalKey(Schema.Array(CiRunAction)),
});
export type CiAccess = typeof CiAccess.Type;

export const CiRunsResult = Schema.Struct({
  access: CiAccess,
  runs: Schema.Array(CiRun),
  hasMore: Schema.Boolean,
  /** When the server read this, by its own clock, so a client with a wrong clock can still time a step. */
  readAt: IsoDateTime,
});
export type CiRunsResult = typeof CiRunsResult.Type;

export const CiStep = Schema.Struct({
  number: PositiveInt,
  name: TrimmedNonEmptyString,
  status: CiStatus,
  startedAt: Schema.NullOr(IsoDateTime),
  completedAt: Schema.NullOr(IsoDateTime),
});
export type CiStep = typeof CiStep.Type;

export const CiJob = Schema.Struct({
  id: CiId,
  name: TrimmedNonEmptyString,
  status: CiStatus,
  /** When it was ready to start and began to wait for a machine. Absent where the host doesn't say. */
  queuedAt: Schema.optionalKey(IsoDateTime),
  startedAt: Schema.NullOr(IsoDateTime),
  completedAt: Schema.NullOr(IsoDateTime),
  url: Schema.NullOr(TrimmedNonEmptyString),
  steps: Schema.Array(CiStep),
  /** What the host says about a job that failed before any step could run. */
  message: Schema.optionalKey(TrimmedNonEmptyString),
  /** It lists no steps, but its whole log can be read. */
  hasLog: Schema.optionalKey(Schema.Boolean),
});
export type CiJob = typeof CiJob.Type;

export const CiRunInput = Schema.Struct({
  ...CiRepositoryRef.fields,
  runId: CiId,
});
export type CiRunInput = typeof CiRunInput.Type;

export const CiRunDetail = Schema.Struct({
  access: CiAccess,
  run: CiRun,
  /** In the host's order. Empty while queued, and when the host could not start the run. */
  jobs: Schema.Array(CiJob),
  readAt: IsoDateTime,
});
export type CiRunDetail = typeof CiRunDetail.Type;

/** The most lines one `ci.jobLog` call returns. */
export const CI_LOG_MAX_LINES = 2_000;

export const CiJobLogInput = Schema.Struct({
  ...CiRepositoryRef.fields,
  runId: CiId,
  jobId: CiId,
  /** Which step to read; the whole job when absent. */
  stepNumber: Schema.optionalKey(PositiveInt),
  /** How many lines to return, counted back from the step's last. */
  lines: PositiveInt.check(Schema.isLessThanOrEqualTo(CI_LOG_MAX_LINES)),
});
export type CiJobLogInput = typeof CiJobLogInput.Type;

export const CiLogLine = Schema.Struct({
  text: Schema.String,
  level: Schema.optionalKey(Schema.Literals(["error", "warning"])),
});
export type CiLogLine = typeof CiLogLine.Type;

export const CiJobLog = Schema.Struct({
  lines: Schema.Array(CiLogLine),
  /** Earlier lines of the same step that were left out. */
  omitted: NonNegativeInt,
  /** The job's log was too long to read whole, so what an early step printed may be missing. */
  startMissing: Schema.optionalKey(Schema.Boolean),
});
export type CiJobLog = typeof CiJobLog.Type;

export const CiWorkflowInputType = Schema.Literals([
  "string",
  "number",
  "boolean",
  "choice",
  "environment",
]);
export type CiWorkflowInputType = typeof CiWorkflowInputType.Type;

export const CiWorkflowInput = Schema.Struct({
  name: TrimmedNonEmptyString,
  description: Schema.NullOr(TrimmedNonEmptyString),
  type: CiWorkflowInputType,
  required: Schema.Boolean,
  /** As the host takes it: `true` and `false` for a boolean. Empty when there is none. */
  defaultValue: Schema.String,
  /** The values a choice or an environment allows; empty for the rest. */
  options: Schema.Array(Schema.String),
});
export type CiWorkflowInput = typeof CiWorkflowInput.Type;

/** A workflow the user can start by hand. */
export const CiWorkflow = Schema.Struct({
  id: CiId,
  name: TrimmedNonEmptyString,
  path: TrimmedNonEmptyString,
  inputs: Schema.Array(CiWorkflowInput),
});
export type CiWorkflow = typeof CiWorkflow.Type;

export const CiWorkflowsInput = CiRepositoryRef;
export type CiWorkflowsInput = typeof CiWorkflowsInput.Type;

export const CiWorkflowsResult = Schema.Struct({
  access: CiAccess,
  workflows: Schema.Array(CiWorkflow),
});
export type CiWorkflowsResult = typeof CiWorkflowsResult.Type;

export const CiRefsInput = Schema.Struct({
  ...CiRepositoryRef.fields,
  /** Part of a name, to find the ones a long list leaves out. */
  query: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(255))),
});
export type CiRefsInput = typeof CiRefsInput.Type;

/** What a workflow can be started on. */
export const CiRefsResult = Schema.Struct({
  /** By last commit, newest first. A name that is exactly the query leads, here and in `tags`. */
  branches: Schema.Array(TrimmedNonEmptyString),
  tags: Schema.Array(TrimmedNonEmptyString),
  /** The repository has more that match than these. */
  hasMore: Schema.Boolean,
});
export type CiRefsResult = typeof CiRefsResult.Type;

/** Starts a workflow on the project's own remote; any other repository is refused. */
export const CiDispatchInput = Schema.Struct({
  ...CiRepositoryRef.fields,
  workflowId: CiId,
  /** A branch or a tag. */
  ref: TrimmedNonEmptyString,
  inputs: Schema.Record(Schema.String, Schema.String),
});
export type CiDispatchInput = typeof CiDispatchInput.Type;

export const CiDispatchResult = Schema.Struct({
  /** Null when the host started it without saying which run it is. */
  runId: Schema.NullOr(CiId),
});
export type CiDispatchResult = typeof CiDispatchResult.Type;

export const CiRunActionInput = Schema.Struct({
  ...CiRepositoryRef.fields,
  runId: CiId,
  action: CiRunAction,
});
export type CiRunActionInput = typeof CiRunActionInput.Type;

/** The Insights tab's two spans: the last week and the last month, today included. */
export const CiInsightSpan = Schema.Literals([7, 30]);
export type CiInsightSpan = typeof CiInsightSpan.Type;

export const CiInsightsInput = Schema.Struct({
  ...CiRepositoryRef.fields,
  /** Whose days are meant, by its IANA name. */
  timeZone: TrimmedNonEmptyString,
  /** Answers with what this computer has kept and asks the host for no runs. */
  storedOnly: Schema.optionalKey(Schema.Boolean),
});
export type CiInsightsInput = typeof CiInsightsInput.Type;

const insightNumbers = {
  /** Finished runs, however they ended. */
  runs: NonNegativeInt,
  passed: NonNegativeInt,
  /** How many of `passed` had to be run again first. */
  passedOnRerun: NonNegativeInt,
  failed: NonNegativeInt,
  /** Half of the runs that passed the first time took less. Null when none did. */
  typicalMs: Schema.NullOr(NonNegativeInt),
  /** Nine in ten of them took less. Null with too few to tell. */
  slowMs: Schema.NullOr(NonNegativeInt),
};
export const CiInsightNumbers = Schema.Struct(insightNumbers);
export type CiInsightNumbers = typeof CiInsightNumbers.Type;

/** One workflow at one stage, or one kind of it such as a nightly release. */
export const CiInsightLine = Schema.Struct({
  id: TrimmedNonEmptyString,
  name: TrimmedNonEmptyString,
  kind: CiRunKind,
  week: CiInsightNumbers,
  month: CiInsightNumbers,
  /** The same number of days before. Null while the runs known don't go back that far. */
  previousWeek: Schema.NullOr(CiInsightNumbers),
  previousMonth: Schema.NullOr(CiInsightNumbers),
  /** The last month's days that had runs, oldest first. */
  days: Schema.Array(
    Schema.Struct({
      /** `2026-12-26`, in the time zone asked for. */
      day: TrimmedNonEmptyString,
      ...insightNumbers,
    }),
  ),
});
export type CiInsightLine = typeof CiInsightLine.Type;

export const CiInsightsResult = Schema.Struct({
  /** Pull requests first, then the later stages; what takes the most time first in each. */
  lines: Schema.Array(CiInsightLine),
  /** Every run since then is counted. Null when none were read yet. */
  since: Schema.NullOr(IsoDateTime),
  /**
   * `more`: ask again for older runs. `paused`: some are left, but too many
   * requests went to the host in the last hour. `done`: none are left to read.
   */
  reading: Schema.Literals(["more", "paused", "done"]),
  /** The host counts re-runs. Where it doesn't, one that passed on a re-run looks like any other. */
  countsReruns: Schema.Boolean,
  /** `ci.insightJobs` has an answer for this host. */
  hasJobs: Schema.Boolean,
  readAt: IsoDateTime,
});
export type CiInsightsResult = typeof CiInsightsResult.Type;

export const CiInsightJobsInput = Schema.Struct({
  ...CiRepositoryRef.fields,
  timeZone: TrimmedNonEmptyString,
  /** A line's `id`. */
  line: TrimmedNonEmptyString,
  span: CiInsightSpan,
});
export type CiInsightJobsInput = typeof CiInsightJobsInput.Type;

/** What a line's latest runs spent their time on and failed at. A sample: each run is a request. */
export const CiInsightJobsResult = Schema.Struct({
  /** How many runs that passed the first time `jobs` and `waitMs` come from. */
  passedRuns: NonNegativeInt,
  /** How long a job typically waits for a machine. Null where the host doesn't say. */
  waitMs: Schema.NullOr(NonNegativeInt),
  /** The slowest first. */
  jobs: Schema.Array(
    Schema.Struct({
      name: TrimmedNonEmptyString,
      /** How many parts it is split into; the longest one counts. */
      parts: PositiveInt,
      typicalMs: NonNegativeInt,
    }),
  ),
  /** How many runs that failed `failing` comes from. */
  failedRuns: NonNegativeInt,
  /** Whether those that passed only on a re-run are among them. */
  countsReruns: Schema.Boolean,
  /** How many of those the host failed before any job began. */
  neverStarted: NonNegativeInt,
  /** What failed most often first. */
  failing: Schema.Array(
    Schema.Struct({
      job: TrimmedNonEmptyString,
      /** The step it failed at most often. */
      step: Schema.NullOr(TrimmedNonEmptyString),
      runs: PositiveInt,
      /** The newest run it failed in. */
      runId: CiId,
    }),
  ),
});
export type CiInsightJobsResult = typeof CiInsightJobsResult.Type;

/**
 * A workflow that went from passing to failing on the default branch or in a
 * release. Runs of one workflow that carry different titles (a nightly and a
 * stable release, say) are followed separately.
 */
export const CiFailure = Schema.Struct({
  /**
   * The same on every computer that watches the repository: host, repository,
   * run and attempt. Clients use it to show one notice however many report it.
   */
  id: TrimmedNonEmptyString,
  projectId: ProjectId,
  host: TrimmedNonEmptyString,
  repository: TrimmedNonEmptyString,
  runId: CiId,
  workflowName: TrimmedNonEmptyString,
  title: TrimmedNonEmptyString,
  kind: CiRunKind,
  branch: Schema.NullOr(TrimmedNonEmptyString),
  /** The first job that failed, once read. */
  job: Schema.NullOr(TrimmedNonEmptyString),
  url: TrimmedNonEmptyString,
  failedAt: IsoDateTime,
  /** False for a failure that was already old, or found on the first look: listed, never announced. */
  announce: Schema.Boolean,
  seen: Schema.Boolean,
});
export type CiFailure = typeof CiFailure.Type;

export const CiWatchedRepository = Schema.Struct({
  host: TrimmedNonEmptyString,
  repository: TrimmedNonEmptyString,
  /** Whether failures here alert. On by default only where the account administers the repository. */
  enabled: Schema.Boolean,
  /**
   * When the user last chose; null while it is the default. The newest choice
   * wins, so a computer that was away catches up without undoing a later one.
   */
  changedAt: Schema.NullOr(IsoDateTime),
});
export type CiWatchedRepository = typeof CiWatchedRepository.Type;

export const CiAlertsSnapshot = Schema.Struct({
  repositories: Schema.Array(CiWatchedRepository),
  /** Only what is still broken: a later pass takes a failure out. Newest first. */
  failures: Schema.Array(CiFailure),
});
export type CiAlertsSnapshot = typeof CiAlertsSnapshot.Type;

export const CiAlertsUpdateInput = Schema.Struct({
  /** Failures the user has looked at, on this computer or another. Unknown ids are ignored. */
  seen: Schema.optionalKey(Schema.Array(TrimmedNonEmptyString).check(Schema.isMaxLength(500))),
  watch: Schema.optionalKey(CiWatchedRepository),
});
export type CiAlertsUpdateInput = typeof CiAlertsUpdateInput.Type;

export class CiServiceError extends Schema.TaggedError<CiServiceError>()("CiServiceError", {
  operation: Schema.String,
  detail: Schema.String,
  reason: Schema.Literals([
    "missing-tool",
    "unauthenticated",
    "rate-limited",
    "not-found",
    "log-not-ready",
    "forbidden",
    "unsupported",
    "failed",
  ]),
}) {
  override get message(): string {
    return `CI service failed in ${this.operation}: ${this.detail}`;
  }
}
