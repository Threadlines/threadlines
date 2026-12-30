import * as Cache from "effect/Cache";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import {
  CiServiceError,
  type CiAccess,
  type CiClientInput,
  type CiDispatchInput,
  type CiDispatchResult,
  type CiJob,
  type CiJobLog,
  type CiJobLogInput,
  type CiRepositoriesResult,
  type CiRepository,
  type CiRepositoryRef,
  type CiRun,
  type CiRunActionInput,
  type CiRunDetail,
  type CiRunInput,
  type CiRunsFilter,
  type CiRunsInput,
  type CiRunsResult,
  type CiWorkflow,
  type CiRefsInput,
  type CiRefsResult,
  type CiWorkflowsInput,
  type CiWorkflowsResult,
  type OrchestrationProjectShell,
} from "@threadlines/contracts";
import {
  canonicalSourceControlHost,
  changeRequestRepositoryName,
  defaultSourceControlHost,
  repositoryHostOf,
  toChangeRequestProviderKind,
} from "@threadlines/shared/sourceControl";

import { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import { readStepLog } from "./ciLog.ts";
import {
  type CiProviderError,
  CiProviderRegistry,
  type CiProviderRepository,
  type CiProviderShape,
  type CiRawLog,
  type CiRunsPage,
  type CiRunsQuery,
  rateLimitedText,
} from "./CiProvider.ts";
import { CiRequests } from "./ciRequestBudget.ts";
import { decodeUrlPart, isFailure, isFinished } from "./ciShared.ts";

export interface CiSource {
  /** `host/owner/name`, lowercased. */
  readonly key: string;
  readonly host: string;
  readonly history: CiProviderShape["history"];
}

export interface CiServiceShape {
  /** Every repository this server's projects push to that has a CI provider, once each. */
  readonly repositories: (
    client: CiClientInput,
  ) => Effect.Effect<CiRepositoriesResult, CiServiceError>;
  readonly runs: (input: CiRunsInput) => Effect.Effect<CiRunsResult, CiServiceError>;
  readonly run: (input: CiRunInput) => Effect.Effect<CiRunDetail, CiServiceError>;
  readonly jobLog: (input: CiJobLogInput) => Effect.Effect<CiJobLog, CiServiceError>;
  readonly workflows: (input: CiWorkflowsInput) => Effect.Effect<CiWorkflowsResult, CiServiceError>;
  readonly refs: (input: CiRefsInput) => Effect.Effect<CiRefsResult, CiServiceError>;
  readonly dispatch: (input: CiDispatchInput) => Effect.Effect<CiDispatchResult, CiServiceError>;
  readonly runAction: (input: CiRunActionInput) => Effect.Effect<void, CiServiceError>;
  readonly invalidateAuthCaches: Effect.Effect<void>;

  // For the failure watcher (CiFailureAlerts): straight reads, counted against
  // the same hourly budget as the page.
  readonly access: (ref: CiRepositoryRef) => Effect.Effect<CiAccess, CiServiceError>;
  readonly scanRuns: (
    ref: CiRepositoryRef,
    query: CiRunsQuery,
  ) => Effect.Effect<CiRunsPage, CiServiceError>;
  /** The names `scanRuns` can list releases by. */
  readonly releaseEvents: (
    ref: CiRepositoryRef,
  ) => Effect.Effect<ReadonlyArray<string>, CiServiceError>;
  readonly readRun: (ref: CiRepositoryRef, runId: string) => Effect.Effect<CiRun, CiServiceError>;
  /** The first failed job of a finished run and its step; null when no job says so. */
  readonly failureOf: (
    ref: CiRepositoryRef,
    run: Pick<CiRun, "id" | "attempt" | "endedAt">,
  ) => Effect.Effect<NonNullable<CiRun["failure"]> | null, CiServiceError>;
  /**
   * When the last job of a finished run ended; null when no job says so. GitHub
   * changes a run's own date again when it deletes the logs, weeks later.
   */
  readonly jobsEndedAt: (
    ref: CiRepositoryRef,
    run: Pick<CiRun, "id" | "attempt" | "endedAt">,
  ) => Effect.Effect<string | null, CiServiceError>;
  /** For the Insights (CiInsights): the repository, once the account proved it can read it. */
  readonly source: (ref: CiRepositoryRef) => Effect.Effect<CiSource, CiServiceError>;
  /** A finished run's jobs in its latest attempt, or in the one before. */
  readonly readJobs: (
    ref: CiRepositoryRef,
    input: { readonly runId: string; readonly earlierAttempt?: number },
  ) => Effect.Effect<ReadonlyArray<CiJob>, CiServiceError>;
  /** True while requests to the host are held back: over the hourly budget, or after a rate limit. */
  readonly holdingBack: (host: string) => Effect.Effect<boolean>;
}

export class CiService extends Context.Service<CiService, CiServiceShape>()(
  "threadlines/ci/CiService",
) {}

const RUNS_PER_PAGE = 100;
/** The narrower lists are several reads each, so half a page of each is enough. */
const NARROW_RUNS_PER_PAGE = 50;
const RUNS_KEEP_MS = 8_000;
/** How many runs' jobs one list reads side by side. */
const DETAILS_AT_ONCE = 8;
const RUN_KEEP_MS = 4_000;
const WORKFLOWS_KEEP_MS = 60_000;
/** Short, so a branch pushed just now is there when someone looks for it. */
const REFS_KEEP_MS = 10_000;
const ACCESS_KEEP_MS = 10 * 60_000;
/** A finished attempt's jobs and logs don't change. */
const FINISHED_KEEP_MS = 6 * 3_600_000;
const LOG_KEEP_MS = 10 * 60_000;
/** Each can be 2 MB. */
const LOG_CACHE_CAPACITY = 8;
/** How many rows of the list say how far they are, and how many say what failed. */
const MAX_LIVE_DETAILS = 8;
const MAX_FAILURE_DETAILS = 8;
const KNOWN_RUNS_MAX = 1_000;

const PROJECTS_UNREADABLE = "This computer couldn't read its projects. Try again.";

/** The first failed job and the step it stopped at. */
function firstFailure(jobs: ReadonlyArray<CiJob>): NonNullable<CiRun["failure"]> | null {
  const job = jobs.find((candidate) => isFailure(candidate.status));
  return job === undefined
    ? null
    : { job: job.name, step: job.steps.find((step) => isFailure(step.status))?.name ?? null };
}

function withJobs(run: CiRun, jobs: ReadonlyArray<CiJob>): CiRun {
  const failure = firstFailure(jobs);
  const running = jobs.filter((job) => job.status === "running");
  return {
    ...run,
    ...(isFinished(run.status)
      ? {}
      : {
          progress: {
            done: jobs.filter((job) => isFinished(job.status)).length,
            total: jobs.length,
            step:
              running.length === 1
                ? (running[0]!.steps.find((step) => step.status === "running")?.name ?? null)
                : null,
            failed: jobs.filter((job) => isFailure(job.status)).length,
            running: running.length,
          },
        }),
    ...(failure === null ? {} : { failure }),
  };
}

interface CiTarget extends CiProviderRepository {
  readonly projectId: CiRepository["projectId"];
  readonly provider: CiProviderShape;
  /** `host/owner/name`, lowercased: names compare without case. */
  readonly key: string;
  /** Whether this is the project's own remote rather than another repository on its host. */
  readonly own: boolean;
}

interface CiProject extends Omit<CiRepository, "provider"> {
  readonly provider: CiProviderShape;
  readonly workspaceRoot: string;
}

/** A workspace project whose remote is on a host with a CI provider; anything else has none to show. */
function toCiProject(
  project: OrchestrationProjectShell,
  providerFor: CiProviderRegistry["Service"]["get"],
): CiProject | null {
  if (project.kind === "general-chat") return null;
  const identity = project.repositoryIdentity;
  const kind = toChangeRequestProviderKind(identity?.provider);
  const provider = kind === null ? null : providerFor(kind);
  if (provider === null) return null;
  const repository = changeRequestRepositoryName(identity);
  const host = repositoryHostOf(identity) ?? defaultSourceControlHost(kind);
  if (repository === null || host === null) return null;
  return {
    projectId: project.id,
    projectTitle: project.title,
    provider,
    host: host.toLowerCase(),
    // Azure DevOps names can have spaces, and a remote's address holds them encoded.
    repository:
      kind === "azure-devops" ? repository.split("/").map(decodeUrlPart).join("/") : repository,
    workspaceRoot: project.workspaceRoot,
  };
}

/**
 * What a filter asks the host for. GitHub filters by one event or branch at a
 * time, and by neither a tag push nor `pull_request_target`, and other hosts
 * filter by less, so the newest runs of every kind are read too.
 */
function queriesFor(
  events: CiProviderShape["events"],
  filter: CiRunsFilter,
  access: CiAccess,
  page: number,
): ReadonlyArray<CiRunsQuery> {
  const ofEvents = (names: ReadonlyArray<string>) =>
    names.map((event) => ({ event, page, perPage: NARROW_RUNS_PER_PAGE }));
  switch (filter) {
    case "all":
      return [{ page, perPage: RUNS_PER_PAGE }];
    case "pull-requests":
      return [...ofEvents(events.pullRequests), { page, perPage: RUNS_PER_PAGE }];
    case "main":
      return [
        { branch: access.defaultBranch, page, perPage: NARROW_RUNS_PER_PAGE },
        ...ofEvents(events.releases),
        { page, perPage: RUNS_PER_PAGE },
      ];
  }
}

/**
 * One workflow's own history. A busy one fills a page with the default branch
 * alone. The rest are asked for without a branch too, because a release by tag
 * is on none.
 */
const historyQuery = (workflowId: string, page: number, branch?: string): CiRunsQuery => ({
  workflowId,
  ...(branch === undefined ? {} : { branch }),
  page,
  perPage: NARROW_RUNS_PER_PAGE,
});

const inFilter = (run: CiRun, filter: CiRunsFilter): boolean =>
  filter === "all" ||
  (filter === "pull-requests"
    ? run.kind === "pull-request" || run.kind === "merge-queue"
    : run.kind === "main" || run.kind === "release");

export const make = Effect.fn("makeCiService")(function* () {
  const providers = yield* CiProviderRegistry;
  const projections = yield* ProjectionSnapshotQuery;
  const budget = yield* CiRequests;
  /** When the host was last asked, by the same clock the budget counts with. */
  let askedAt = 0;
  /** Goes up with every account change, and is part of every cache key. */
  let authGeneration = 0;
  /** Goes up when something is written to a repository, so the next read is fresh. */
  const writes = new Map<string, number>();
  /** The last seen state of a run, to know which of its jobs reads can be reused. */
  const knownRuns = new Map<string, Pick<CiRun, "attempt" | "status" | "endedAt">>();

  const asServiceError = (operation: string) => (error: CiProviderError) =>
    new CiServiceError({ operation, detail: error.detail, reason: error.reason });

  /**
   * One read of the host, refused while the host has asked us to wait. The
   * provider counts the requests it takes.
   */
  const ask = <A>(
    operation: string,
    { host, provider }: Pick<CiTarget, "host" | "provider">,
    effect: Effect.Effect<A, CiProviderError>,
    options: { readonly whileCooling?: boolean } = {},
  ): Effect.Effect<A, CiServiceError> =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      if (options.whileCooling !== true && budget.isCooling(host, now)) {
        return yield* new CiServiceError({
          operation,
          reason: "rate-limited",
          detail: rateLimitedText(provider.kind, host),
        });
      }
      askedAt = now;
      return yield* effect.pipe(
        Effect.tapError((error) =>
          error.reason === "rate-limited"
            ? Clock.currentTimeMillis.pipe(
                Effect.map((at) => {
                  budget.limited(host, at);
                }),
              )
            : Effect.void,
        ),
        Effect.mapError(asServiceError(operation)),
      );
    });

  /**
   * Everything one answer is made of comes from one account: when it changes
   * meanwhile, the whole answer is read again.
   */
  const sameAccount = <A>(
    read: Effect.Effect<A, CiServiceError>,
  ): Effect.Effect<A, CiServiceError> =>
    Effect.suspend(() => {
      const generation = authGeneration;
      return Effect.exit(read).pipe(
        Effect.flatMap((exit) => (generation === authGeneration ? exit : sameAccount(read))),
      );
    });

  /**
   * A short shared cache. The read itself travels with the lookup rather than
   * the key, because two projects can reach one repository.
   */
  const makeReads = <A>(options: {
    readonly capacity: number;
    readonly keepMs: (value: A) => number;
  }) =>
    Effect.gen(function* () {
      const lookups = new Map<
        string,
        { readonly host: string; readonly read: Effect.Effect<A, CiServiceError> }
      >();
      const cache = yield* Cache.makeWith<string, { value: A; host: string }, CiServiceError>(
        (key) =>
          Effect.suspend(() => {
            const lookup = lookups.get(key)!;
            return lookup.read.pipe(Effect.map((value) => ({ value, host: lookup.host })));
          }),
        {
          capacity: options.capacity,
          timeToLive: Exit.match({
            onSuccess: ({ value, host }) =>
              Duration.millis(budget.keepMs(host, options.keepMs(value), askedAt)),
            onFailure: () => Duration.zero,
          }),
        },
      );
      const get = (
        target: CiTarget,
        part: string,
        read: Effect.Effect<A, CiServiceError>,
      ): Effect.Effect<A, CiServiceError> =>
        Effect.suspend(() => {
          const key = `${authGeneration}|${writes.get(target.key) ?? 0}|${target.key}|${part}`;
          lookups.delete(key);
          lookups.set(key, { host: target.host, read });
          for (const oldest of lookups.keys()) {
            if (lookups.size <= options.capacity * 2) break;
            lookups.delete(oldest);
          }
          return Cache.get(cache, key).pipe(Effect.map(({ value }) => value));
        });
      return { get, clear: Cache.invalidateAll(cache) };
    });

  const accessReads = yield* makeReads<CiAccess>({ capacity: 64, keepMs: () => ACCESS_KEEP_MS });
  const runsReads = yield* makeReads<CiRunsResult>({ capacity: 64, keepMs: () => RUNS_KEEP_MS });
  const runReads = yield* makeReads<CiRun>({ capacity: 64, keepMs: () => RUN_KEEP_MS });
  const jobsReads = yield* makeReads<{
    readonly jobs: ReadonlyArray<CiJob>;
    readonly runFinished: boolean;
  }>({
    capacity: 256,
    // While the run goes on, jobs that are all done are only those listed so far.
    keepMs: ({ jobs, runFinished }) =>
      runFinished && jobs.length > 0 && jobs.every((job) => isFinished(job.status))
        ? FINISHED_KEEP_MS
        : RUN_KEEP_MS,
  });
  const logReads = yield* makeReads<CiRawLog>({
    capacity: LOG_CACHE_CAPACITY,
    keepMs: () => LOG_KEEP_MS,
  });
  const workflowReads = yield* makeReads<ReadonlyArray<CiWorkflow>>({
    capacity: 64,
    keepMs: () => WORKFLOWS_KEEP_MS,
  });
  const refsReads = yield* makeReads<CiRefsResult>({ capacity: 64, keepMs: () => REFS_KEEP_MS });

  const resolve = Effect.fn("CiService.resolve")(function* (
    operation: string,
    ref: CiRepositoryRef,
  ): Effect.fn.Return<CiTarget, CiServiceError> {
    const shell = yield* projections
      .getProjectShellById(ref.projectId)
      .pipe(
        Effect.mapError(
          () => new CiServiceError({ operation, reason: "failed", detail: PROJECTS_UNREADABLE }),
        ),
      );
    const project = Option.match(shell, {
      onNone: () => null,
      onSome: (found) => toCiProject(found, providers.get),
    });
    if (project === null) {
      return yield* new CiServiceError({
        operation,
        reason: "unsupported",
        detail: "This project has no repository with CI. Check its remote or reload the page.",
      });
    }
    if (ref.host !== undefined && canonicalSourceControlHost(ref.host) !== project.host) {
      return yield* new CiServiceError({
        operation,
        reason: "unsupported",
        detail: "This project now points to a different host. Reload the page and try again.",
      });
    }
    const repository = ref.repository.trim();
    return {
      projectId: project.projectId,
      provider: project.provider,
      cwd: project.workspaceRoot,
      host: project.host,
      repository,
      key: `${project.host}/${repository}`.toLowerCase(),
      own: repository.toLowerCase() === project.repository.toLowerCase(),
    };
  });

  const listProjects = (operation: string) =>
    projections.listProjectShells().pipe(
      Effect.mapError(
        () => new CiServiceError({ operation, reason: "failed", detail: PROJECTS_UNREADABLE }),
      ),
      Effect.map((shells) => {
        const byRemote = new Map<string, CiProject>();
        for (const shell of shells) {
          const project = toCiProject(shell, providers.get);
          if (project === null) continue;
          const key = `${project.host}/${project.repository}`.toLowerCase();
          if (!byRemote.has(key)) byRemote.set(key, project);
        }
        return [...byRemote.values()];
      }),
    );

  const accessOf = (target: CiTarget) =>
    accessReads.get(target, "access", ask("access", target, target.provider.access(target)));

  const remember = (target: CiTarget, runs: ReadonlyArray<CiRun>) => {
    for (const run of runs) {
      const key = `${target.key}#${run.id}`;
      knownRuns.delete(key);
      knownRuns.set(key, {
        attempt: run.attempt,
        status: run.status,
        ...(run.endedAt === undefined ? {} : { endedAt: run.endedAt }),
      });
    }
    for (const key of knownRuns.keys()) {
      if (knownRuns.size <= KNOWN_RUNS_MAX) break;
      knownRuns.delete(key);
    }
  };

  /**
   * A run's jobs are kept apart by attempt and by whether the run had finished, so
   * a list read while it ran is never taken for its final one. By when it ended
   * too, where the host starts a run again without counting attempts.
   */
  const jobsKey = (runId: string, run: Pick<CiRun, "attempt" | "status" | "endedAt">) =>
    `jobs|${runId}|${run.attempt}|${isFinished(run.status) ? `finished ${run.endedAt ?? ""}` : "live"}`;
  const jobsOf = (
    target: CiTarget,
    runId: string,
    run: Pick<CiRun, "attempt" | "status" | "endedAt">,
  ) => {
    const runFinished = isFinished(run.status);
    return jobsReads
      .get(
        target,
        jobsKey(runId, run),
        ask("jobs", target, target.provider.listJobs(target, runId)).pipe(
          Effect.map((jobs) => ({ jobs, runFinished })),
        ),
      )
      .pipe(Effect.map(({ jobs }) => jobs));
  };

  /** Adds how far live runs are and what failed ones failed at, for the newest of each. */
  const withDetails = Effect.fnUntraced(function* (target: CiTarget, runs: ReadonlyArray<CiRun>) {
    if (budget.isHoldingBack(target.host, yield* Clock.currentTimeMillis)) return runs;
    const live = runs.filter((run) => run.status === "running").slice(0, MAX_LIVE_DETAILS);
    const failed = runs.filter((run) => isFailure(run.status)).slice(0, MAX_FAILURE_DETAILS);
    const wanted = new Set([...live, ...failed].map((run) => run.id));
    return yield* Effect.forEach(
      runs,
      (run) =>
        wanted.has(run.id)
          ? jobsOf(target, run.id, run).pipe(
              Effect.map((jobs) => withJobs(run, jobs)),
              // The row is still worth showing without them.
              Effect.orElseSucceed(() => run),
            )
          : Effect.succeed(run),
      { concurrency: DETAILS_AT_ONCE },
    );
  });

  const readAt = DateTime.now.pipe(Effect.map(DateTime.formatIso));

  const runs: CiServiceShape["runs"] = Effect.fn("CiService.runs")(function* (input) {
    const target = yield* resolve("runs", input);
    const page = input.page ?? 1;
    const { workflowId } = input;
    return yield* runsReads.get(
      target,
      `runs|${input.filter}|${page}|${workflowId ?? ""}`,
      Effect.gen(function* () {
        const access = yield* accessOf(target);
        const list = (query: CiRunsQuery) =>
          ask("runs", target, target.provider.listRuns(target, access, query));
        const pages: CiRunsPage[] = [];
        if (workflowId === undefined) {
          pages.push(
            ...(yield* Effect.forEach(
              queriesFor(target.provider.events, input.filter, access, page),
              list,
              { concurrency: 2 },
            )),
          );
        } else {
          if (input.filter === "main") {
            pages.push(yield* list(historyQuery(workflowId, page, access.defaultBranch)));
          }
          if (!pages.some((result) => result.hasMore)) {
            pages.push(yield* list(historyQuery(workflowId, page)));
          }
        }
        const byId = new Map(
          pages
            .flatMap((result) => result.runs)
            .filter((run) => inFilter(run, input.filter))
            .map((run) => [run.id, run]),
        );
        const found = [...byId.values()].toSorted(
          (a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt),
        );
        remember(target, found);
        return {
          access,
          runs: workflowId === undefined ? yield* withDetails(target, found) : found,
          hasMore: pages.some((result) => result.hasMore),
          readAt: yield* readAt,
        };
      }),
    );
  });

  const readRunFresh = (target: CiTarget, access: CiAccess, runId: string) =>
    runReads
      .get(
        target,
        `run|${runId}`,
        ask("run", target, target.provider.getRun(target, access, runId)),
      )
      .pipe(Effect.tap((run) => Effect.sync(() => remember(target, [run]))));

  const run: CiServiceShape["run"] = Effect.fn("CiService.run")(function* (input) {
    const target = yield* resolve("run", input);
    const access = yield* accessOf(target);
    // Both at once when the list already told us which attempt to expect.
    const known = knownRuns.get(`${target.key}#${input.runId}`);
    const [current, early] = yield* Effect.all(
      [
        readRunFresh(target, access, input.runId),
        known === undefined
          ? Effect.succeed(null)
          : jobsOf(target, input.runId, known).pipe(Effect.orElseSucceed(() => null)),
      ],
      { concurrency: 2 },
    );
    const jobs =
      early !== null &&
      known !== undefined &&
      jobsKey(input.runId, known) === jobsKey(input.runId, current)
        ? early
        : yield* jobsOf(target, input.runId, current);
    return { access, run: withJobs(current, jobs), jobs, readAt: yield* readAt };
  });

  const jobLog: CiServiceShape["jobLog"] = Effect.fn("CiService.jobLog")(function* (input) {
    const target = yield* resolve("jobLog", input);
    const access = yield* accessOf(target);
    const current = yield* readRunFresh(target, access, input.runId);
    const jobs = yield* jobsOf(target, input.runId, current);
    // The log is addressed by job alone, so make sure it is this run's.
    const job = jobs.find((candidate) => candidate.id === input.jobId);
    if (job === undefined) {
      return yield* new CiServiceError({
        operation: "jobLog",
        reason: "not-found",
        detail: "This job isn't in the run's latest attempt. Reload to see the latest jobs.",
      });
    }
    if (!isFinished(job.status)) {
      return yield* new CiServiceError({
        operation: "jobLog",
        reason: "log-not-ready",
        detail: "The log appears once the job finishes.",
      });
    }
    const { provider } = target;
    const { runId, stepNumber } = input;
    const raw = yield* logReads.get(
      target,
      `log|${runId}|${job.id}|${job.completedAt ?? current.endedAt ?? current.startedAt}|${provider.logsPerStep ? (stepNumber ?? "") : ""}`,
      ask(
        "jobLog",
        target,
        provider.jobLog(target, {
          runId,
          job,
          ...(stepNumber === undefined ? {} : { stepNumber }),
        }),
      ),
    );
    const log = readStepLog({
      text: raw.text,
      steps: job.steps,
      stepNumber: raw.isStep === true ? undefined : stepNumber,
      limit: input.lines,
    });
    return raw.truncated ? { ...log, startMissing: true } : log;
  });

  const workflows: CiServiceShape["workflows"] = Effect.fn("CiService.workflows")(
    function* (input) {
      const target = yield* resolve("workflows", input);
      const access = yield* accessOf(target);
      const found = yield* workflowReads.get(
        target,
        "workflows",
        ask("workflows", target, target.provider.listWorkflows(target, access)),
      );
      return { access, workflows: found };
    },
  );

  const refs: CiServiceShape["refs"] = Effect.fn("CiService.refs")(function* (input) {
    const target = yield* resolve("refs", input);
    const query = input.query ?? "";
    return yield* refsReads.get(
      target,
      `refs|${query}`,
      ask("refs", target, target.provider.listRefs(target, query)),
    );
  });

  const wrote = (target: CiTarget) => {
    writes.set(target.key, (writes.get(target.key) ?? 0) + 1);
  };

  /** Where something may be written: the project's own remote and nowhere else. */
  const resolveOwn = Effect.fn("CiService.resolveOwn")(function* (
    operation: string,
    ref: CiRepositoryRef,
  ): Effect.fn.Return<CiTarget, CiServiceError> {
    const target = yield* resolve(operation, ref);
    if (target.own) return target;
    return yield* new CiServiceError({
      operation,
      reason: "unsupported",
      detail: "This project now points to a different repository. Reload the page and try again.",
    });
  });

  const dispatch: CiServiceShape["dispatch"] = Effect.fn("CiService.dispatch")(function* (input) {
    const target = yield* resolveOwn("dispatch", input);
    const runId = yield* ask("dispatch", target, target.provider.dispatch(target, input), {
      whileCooling: true,
    }).pipe(Effect.ensuring(Effect.sync(() => wrote(target))));
    return { runId };
  });

  const runAction: CiServiceShape["runAction"] = Effect.fn("CiService.runAction")(
    function* (input) {
      const target = yield* resolveOwn("runAction", input);
      yield* ask(
        "runAction",
        target,
        target.provider.runAction(target, input.runId, input.action),
        { whileCooling: true },
      ).pipe(Effect.ensuring(Effect.sync(() => wrote(target))));
    },
  );

  return CiService.of({
    repositories: ({ allHosts }) =>
      listProjects("repositories").pipe(
        Effect.map((projects) => ({
          repositories: projects
            .map(({ workspaceRoot: _workspaceRoot, provider, ...repository }) => ({
              ...repository,
              provider: provider.kind,
            }))
            .filter(({ provider }) => allHosts === true || provider === "github"),
        })),
      ),
    runs: (input) => sameAccount(runs(input)),
    run: (input) => sameAccount(run(input)),
    jobLog: (input) => sameAccount(jobLog(input)),
    workflows: (input) => sameAccount(workflows(input)),
    refs: (input) => sameAccount(refs(input)),
    dispatch,
    runAction,
    invalidateAuthCaches: Effect.gen(function* () {
      authGeneration += 1;
      knownRuns.clear();
      budget.reset();
      yield* accessReads.clear;
      yield* runsReads.clear;
      yield* runReads.clear;
      yield* jobsReads.clear;
      yield* logReads.clear;
      yield* workflowReads.clear;
      yield* refsReads.clear;
      yield* providers.invalidateAuthCaches;
    }),
    access: (ref) => resolve("access", ref).pipe(Effect.flatMap(accessOf)),
    scanRuns: Effect.fn("CiService.scanRuns")(function* (ref, query) {
      const target = yield* resolve("scanRuns", ref);
      const access = yield* accessOf(target);
      return yield* ask("scanRuns", target, target.provider.listRuns(target, access, query));
    }),
    releaseEvents: (ref) =>
      resolve("scanRuns", ref).pipe(Effect.map(({ provider }) => provider.events.releases)),
    readRun: Effect.fn("CiService.readRun")(function* (ref, runId) {
      const target = yield* resolve("readRun", ref);
      return yield* readRunFresh(target, yield* accessOf(target), runId);
    }),
    failureOf: Effect.fn("CiService.failureOf")(function* (ref, failed) {
      const target = yield* resolve("failureOf", ref);
      return firstFailure(yield* jobsOf(target, failed.id, { ...failed, status: "failure" }));
    }),
    jobsEndedAt: Effect.fn("CiService.jobsEndedAt")(function* (ref, ended) {
      const target = yield* resolve("jobsEndedAt", ref);
      const jobs = yield* jobsOf(target, ended.id, { ...ended, status: "failure" });
      return (
        jobs
          .flatMap(({ completedAt }) => completedAt ?? [])
          .toSorted((left, right) => Date.parse(left) - Date.parse(right))
          .at(-1) ?? null
      );
    }),
    source: (ref) =>
      sameAccount(
        Effect.gen(function* () {
          const target = yield* resolve("source", ref);
          yield* accessOf(target);
          return { key: target.key, host: target.host, history: target.provider.history };
        }),
      ),
    readJobs: Effect.fn("CiService.readJobs")(function* (ref, { runId, earlierAttempt }) {
      const target = yield* resolve("readJobs", ref);
      return yield* ask(
        "readJobs",
        target,
        target.provider.listJobs(target, runId, {
          brief: true,
          ...(earlierAttempt === undefined ? {} : { attempt: earlierAttempt }),
        }),
      );
    }),
    holdingBack: (host) =>
      Clock.currentTimeMillis.pipe(Effect.map((now) => budget.isHoldingBack(host, now))),
  });
});

export const layer = Layer.effect(CiService, make());
