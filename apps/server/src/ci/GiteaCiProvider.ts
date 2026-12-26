/** Gitea and Forgejo Actions, through the token saved for the host. Codeberg is a Forgejo. */
import type { CiJob, CiRun, CiRunAction } from "@threadlines/contracts";
import { formatSchemaError } from "@threadlines/shared/schemaJson";
import { sourceControlHostLabel } from "@threadlines/shared/sourceControl";
import * as Cache from "effect/Cache";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";

import * as GiteaApi from "../sourceControl/GiteaApi.ts";
import { ciIdFromName } from "./ciIds.ts";
import {
  CiProviderError,
  type CiProviderErrorReason,
  type CiProviderRepository,
  type CiProviderShape,
  type CiRawLog,
  type CiRunsPage,
  type CiRunsQuery,
  sinceCreated,
} from "./CiProvider.ts";
import { CiRequests } from "./ciRequestBudget.ts";
import { hostFailure, httpSilence, splitRef, unreadableAnswer } from "./ciShared.ts";
import {
  abilitiesOf,
  type GiteaAbilities,
  RawBranchesJson,
  RawDispatchJson,
  RawFolderJson,
  RawForgejoJobJson,
  RawForgejoJobsJson,
  RawForgejoRunJson,
  RawForgejoRunsJson,
  RawGiteaJobsJson,
  RawGiteaRunJson,
  RawGiteaRunsJson,
  RawRepositoryJson,
  RawTagsJson,
  RawVersionJson,
  readWorkflowFile,
  type RunContext,
  toAccess,
  toForgejoJob,
  toForgejoRun,
  toGiteaJob,
  toGiteaRun,
  toRefs,
  toWorkflow,
  workflowFolders,
  type WorkflowFile,
} from "./giteaCi.ts";

const KIND = "gitea";
/** What both allow in a page unless their owner changed it. */
const MAX_PAGE_SIZE = 50;
/** 500 jobs. */
const MAX_JOB_PAGES = 10;
/** Before Gitea 1.27 one workflow's runs have to be picked out of everyone's: this many pages at a time. */
const SCAN_PAGES = 4;
/** Forgejo gives steps for one job at a time. Past this a job is listed without them. */
const MAX_LIVE_JOB_READS = 8;
const MAX_JOB_READS = 100;
const MAX_BRANCH_PAGES = 4;
const MAX_TAG_PAGES = 2;
const MAX_WORKFLOW_FILES = 60;
const WORKFLOW_FILE_MAX_BYTES = 256_000;
const LOG_MAX_BYTES = 2_000_000;
const TIMEOUT = Duration.seconds(30);
const LOG_TIMEOUT = Duration.seconds(60);
const VERSION_TTL = Duration.minutes(10);
const WORKFLOWS_TTL = Duration.minutes(10);
/** How many finished jobs, workflow files and file names are remembered. */
const REMEMBERED = 2_000;

const NAME_PATTERN = /^[A-Za-z0-9._-]+$/u;
const ID_PATTERN = /^[0-9]{1,20}$/u;

const NOT_FOUND = /^(?:not found|the target couldn't be found)\.?$/iu;

function toError(
  operation: string,
  host: string,
  isWrite: boolean,
  error: GiteaApi.GiteaApiError,
): CiProviderError {
  const reason = ((): CiProviderErrorReason => {
    if (error.detail.startsWith("Not signed in")) return "unauthenticated";
    switch (error.status) {
      case 401:
        return "unauthenticated";
      case 403:
        return "forbidden";
      // A repository that was renamed answers with a redirect, which is never followed.
      case 301:
      case 302:
      case 307:
      case 308:
      case 404:
      case 410:
        return "not-found";
      case 429:
        return "rate-limited";
      default:
        return "failed";
    }
  })();
  const silence = httpSilence(error, isWrite);
  const answer = /returned HTTP \d{3}: (.+)\.$/su.exec(error.detail)?.[1]?.trim();
  return hostFailure({
    operation,
    kind: KIND,
    host,
    reason,
    answer: silence !== null || answer === undefined || NOT_FOUND.test(answer) ? null : answer,
    silence,
  });
}

const encodePath = (path: string) => path.split("/").map(encodeURIComponent).join("/");
/** Whether a path stays below the address it is put into: `..` would lead out of it. */
const isPlainPath = (path: string) =>
  path.split("/").every((part) => part !== "" && part !== "." && part !== "..");

const remember = <A>(kept: Map<string, A>, key: string, value: A) => {
  kept.delete(key);
  kept.set(key, value);
  if (kept.size > REMEMBERED) kept.delete(kept.keys().next().value!);
};

export const make = Effect.fn("makeGiteaCiProvider")(function* () {
  const gitea = yield* GiteaApi.GiteaApi;
  const budget = yield* CiRequests;
  /** A finished job's steps, which take a request each on Forgejo. */
  const finishedJobs = new Map<string, CiJob>();
  /** By the file's own hash, so a list read again costs one request. */
  const parsedFiles = new Map<string, WorkflowFile>();
  /** Which file a workflow's id was made from, for one that is only on another branch. */
  const fileNames = new Map<string, string>();
  /** Repositories with Actions turned off. */
  const withoutActions = new Set<string>();

  const keyOf = ({ host, repository }: Pick<CiProviderRepository, "host" | "repository">) =>
    `${host}/${repository}`.toLowerCase();

  const checked = (
    operation: string,
    { repository }: CiProviderRepository,
    ids: ReadonlyArray<string> = [],
  ) =>
    Effect.suspend(() => {
      const parts = repository.trim().split("/");
      const valid =
        parts.length === 2 &&
        parts.every((part) => NAME_PATTERN.test(part) && part !== "." && part !== "..") &&
        ids.every((id) => ID_PATTERN.test(id));
      return valid
        ? Effect.succeed(`/repos/${parts.join("/")}`)
        : Effect.fail(
            new CiProviderError({
              operation,
              reason: "not-found",
              detail: "That isn't a valid repository or ID. Reload the page and try again.",
            }),
          );
    });

  const call = (
    operation: string,
    host: string,
    path: string,
    options: { readonly body?: unknown; readonly post?: boolean; readonly lastBytes?: number } = {},
  ) =>
    Clock.currentTimeMillis.pipe(
      Effect.tap((now) => Effect.sync(() => budget.note(host, now))),
      Effect.andThen(
        gitea.request({
          host,
          method: options.post === true ? "POST" : "GET",
          path,
          ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
          ...(options.lastBytes === undefined
            ? {}
            : { lastBytes: options.lastBytes, accept: "*/*" }),
        }),
      ),
      Effect.catchIf(
        // It was accepted, only the answer's text was lost.
        ({ status }) => options.post === true && status !== undefined && status < 300,
        ({ status }): Effect.Effect<GiteaApi.GiteaApiResponse> =>
          Effect.succeed({ status: status!, body: "", headers: {} }),
      ),
      Effect.mapError((error) => toError(operation, host, options.post === true, error)),
      Effect.timeoutOrElse({
        duration: options.lastBytes === undefined ? TIMEOUT : LOG_TIMEOUT,
        orElse: () =>
          Effect.fail(
            hostFailure({ operation, kind: KIND, host, reason: "failed", silence: "timed-out" }),
          ),
      }),
    );

  const decode = <S extends Schema.Codec<unknown, string>>(
    operation: string,
    host: string,
    schema: S,
    body: string,
  ) =>
    Schema.decodeUnknownEffect(schema)(body).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Gitea's CI answer could not be read", {
          operation,
          detail: formatSchemaError(cause),
        }).pipe(Effect.andThen(unreadableAnswer(operation, KIND, host))),
      ),
    );

  const read = <S extends Schema.Codec<unknown, string>>(
    operation: string,
    host: string,
    path: string,
    schema: S,
  ) =>
    call(operation, host, path).pipe(
      Effect.flatMap(({ body }) => decode(operation, host, schema, body)),
    );

  const orNull = <A>(effect: Effect.Effect<A, CiProviderError>) =>
    effect.pipe(
      Effect.catch((error) =>
        error.reason === "not-found" ? Effect.succeed(null) : Effect.fail(error),
      ),
    );

  const abilities = yield* Cache.makeWith<string, GiteaAbilities, CiProviderError>(
    (host) =>
      read("access", host, "/version", RawVersionJson).pipe(
        Effect.map(({ version }) => abilitiesOf(version ?? "")),
      ),
    {
      capacity: 32,
      timeToLive: (exit) => (Exit.isSuccess(exit) ? VERSION_TTL : Duration.zero),
    },
  );

  const tooOld = (
    operation: string,
    able: GiteaAbilities,
    what: string,
    needed: { readonly gitea: string; readonly forgejo: string },
  ) =>
    new CiProviderError({
      operation,
      reason: "failed",
      detail: `This server runs ${able.name}, which doesn't let other apps ${what}. That needs ${able.forgejo ? `Forgejo ${needed.forgejo}` : `Gitea ${needed.gitea}`} or later.`,
    });

  const readFiles = Effect.fn("GiteaCi.readFiles")(function* (
    host: string,
    path: string,
  ): Effect.fn.Return<ReadonlyMap<string, WorkflowFile>, CiProviderError> {
    const able = yield* Cache.get(abilities, host);
    for (const folder of workflowFolders(able)) {
      const entries = yield* orNull(
        read("listWorkflows", host, `${path}/contents/${folder}`, RawFolderJson),
      );
      if (entries === null) continue;
      const wanted = entries
        .filter(
          (entry) =>
            /\.ya?ml$/iu.test(entry.name) &&
            isPlainPath(entry.path) &&
            (entry.size ?? 0) <= WORKFLOW_FILE_MAX_BYTES,
        )
        .slice(0, MAX_WORKFLOW_FILES);
      const files = yield* Effect.forEach(
        wanted,
        (entry) => {
          const kept = entry.sha ? `${path}/${entry.path}/${entry.sha}` : null;
          const known = kept === null ? undefined : parsedFiles.get(kept);
          if (known !== undefined) return Effect.succeed(known);
          return orNull(call("listWorkflows", host, `${path}/raw/${encodePath(entry.path)}`)).pipe(
            Effect.map((answer) => {
              if (answer === null) return null;
              const file = readWorkflowFile(entry, answer.body);
              if (kept !== null) remember(parsedFiles, kept, file);
              return file;
            }),
          );
        },
        { concurrency: 6 },
      );
      return new Map(files.flatMap((file) => (file === null ? [] : [[file.file, file]])));
    }
    return new Map();
  });

  /** By `host/owner/name`: neither part can have a slash. */
  const workflowFiles = yield* Cache.makeWith<
    string,
    ReadonlyMap<string, WorkflowFile>,
    CiProviderError
  >(
    (key) => {
      const [host = "", ...repository] = key.split("/");
      return readFiles(host, `/repos/${repository.join("/")}`);
    },
    {
      capacity: 64,
      timeToLive: Exit.match({
        onSuccess: (files) => (files.size === 0 ? Duration.seconds(60) : WORKFLOWS_TTL),
        onFailure: () => Duration.zero,
      }),
    },
  );

  const contextOf = (repository: CiProviderRepository, defaultBranch: string) =>
    Effect.gen(function* () {
      const workflows = yield* Cache.get(workflowFiles, keyOf(repository));
      const now = yield* Clock.currentTimeMillis;
      return { defaultBranch, workflows, now: new Date(now).toISOString() } satisfies RunContext;
    });

  /** The file behind a workflow's id, which only goes one way. */
  const fileOf = (operation: string, repository: CiProviderRepository, workflowId: string) =>
    Effect.gen(function* () {
      const files = yield* Cache.get(workflowFiles, keyOf(repository));
      const found =
        [...files.keys()].find((file) => ciIdFromName(file) === workflowId) ??
        fileNames.get(workflowId);
      if (found !== undefined) return found;
      return yield* new CiProviderError({
        operation,
        reason: "not-found",
        detail:
          "Couldn't find this workflow's file in the repository. Reload the page and try again.",
      });
    });

  const readRunsPage = (
    repository: CiProviderRepository,
    path: string,
    able: GiteaAbilities,
    context: RunContext,
    search: ReadonlyArray<string>,
    page: number,
    limit: number,
  ): Effect.Effect<CiRunsPage, CiProviderError> => {
    const address = `${path}?${[`limit=${limit}`, `page=${page}`, ...search].join("&")}`;
    const { host } = repository;
    const more = (total: number, count: number) => count > 0 && page * limit < total;
    const found = able.forgejo
      ? read("listRuns", host, address, RawForgejoRunsJson).pipe(
          Effect.map(({ workflow_runs: runs, total_count: total }) => ({
            runs: (runs ?? []).map((run) => toForgejoRun(run, context)),
            hasMore: more(total, runs?.length ?? 0),
          })),
        )
      : read("listRuns", host, address, RawGiteaRunsJson).pipe(
          Effect.map(({ workflow_runs: runs, total_count: total }) => ({
            runs: (runs ?? []).map((run) => toGiteaRun(run, context)),
            hasMore: more(total, runs?.length ?? 0),
          })),
        );
    return found.pipe(
      Effect.tap(({ runs }) =>
        Effect.sync(() => {
          for (const run of runs) {
            if (run.workflowPath !== null) continue;
            // The workflow is on another branch, so its name is still the file's.
            remember(fileNames, run.workflowId, run.workflowName);
          }
        }),
      ),
    );
  };

  const byNewest = (left: CiRun, right: CiRun) =>
    Date.parse(right.createdAt) - Date.parse(left.createdAt) || right.number - left.number;

  const listRuns = Effect.fn("GiteaCi.listRuns")(function* (
    repository: CiProviderRepository,
    defaultBranch: string,
    query: CiRunsQuery,
  ): Effect.fn.Return<CiRunsPage, CiProviderError> {
    const path = yield* checked(
      "listRuns",
      repository,
      query.workflowId === undefined ? [] : [query.workflowId],
    );
    if (withoutActions.has(keyOf(repository))) return { runs: [], hasMore: false };
    const able = yield* Cache.get(abilities, repository.host);
    if (!able.runs) {
      return yield* tooOld("listRuns", able, "list runs", { gitea: "1.25", forgejo: "15" });
    }
    const context = yield* contextOf(repository, defaultBranch);
    const file =
      query.workflowId === undefined
        ? null
        : yield* fileOf("listRuns", repository, query.workflowId);
    const { branch, createdSince, page } = query;
    const limit = Math.min(query.perPage, MAX_PAGE_SIZE);
    const search = [
      ...(query.event === undefined ? [] : [`event=${encodeURIComponent(query.event)}`]),
      ...(query.failedOnly === true ? ["status=failure"] : []),
    ];
    const runsPath = `${path}/actions/runs`;

    if (able.forgejo) {
      const wanted =
        file === null ? search : [...search, `workflow_id=${encodeURIComponent(file)}`];
      // A scheduled run is kept under the branch's plain name and a pushed one under its full ref.
      const refs = branch === undefined ? [null] : [`refs/heads/${branch}`, branch];
      const pages = yield* Effect.forEach(
        refs,
        (ref) =>
          readRunsPage(
            repository,
            runsPath,
            able,
            context,
            ref === null ? wanted : [...wanted, `ref=${encodeURIComponent(ref)}`],
            page,
            limit,
          ).pipe(Effect.map((found) => sinceCreated(found, createdSince))),
        { concurrency: 2 },
      );
      return {
        runs: pages.flatMap((found) => found.runs).toSorted(byNewest),
        hasMore: pages.some((found) => found.hasMore),
      };
    }

    const wanted =
      branch === undefined ? search : [...search, `branch=${encodeURIComponent(branch)}`];
    if (file === null || able.workflowRuns) {
      const from =
        file === null ? runsPath : `${path}/actions/workflows/${encodeURIComponent(file)}/runs`;
      return sinceCreated(
        yield* readRunsPage(repository, from, able, context, wanted, page, limit),
        createdSince,
      );
    }
    const runs: CiRun[] = [];
    for (let part = 1; part <= SCAN_PAGES; part += 1) {
      const found = sinceCreated(
        yield* readRunsPage(
          repository,
          runsPath,
          able,
          context,
          wanted,
          (page - 1) * SCAN_PAGES + part,
          MAX_PAGE_SIZE,
        ),
        createdSince,
      );
      runs.push(...found.runs.filter((run) => run.workflowId === query.workflowId));
      if (!found.hasMore) return { runs, hasMore: false };
    }
    return { runs, hasMore: true };
  });

  const readForgejoJobs = Effect.fn("GiteaCi.readForgejoJobs")(function* (
    host: string,
    path: string,
    runId: string,
    able: GiteaAbilities,
  ): Effect.fn.Return<ReadonlyArray<CiJob>, CiProviderError> {
    const listed =
      (yield* read("listJobs", host, `${path}/actions/runs/${runId}/jobs`, RawForgejoJobsJson)) ??
      [];
    if (!able.stepLogs) return listed.map(toForgejoJob);
    let liveReads = 0;
    let reads = 0;
    const plan = listed.map((raw) => {
      const job = toForgejoJob(raw);
      const kept = `${host}${path}/${raw.id}/${raw.attempt ?? 1}/${raw.status}`.toLowerCase();
      const known = finishedJobs.get(kept);
      const live = job.status === "running";
      // No runner has taken it, so it has no steps yet.
      const wanted =
        known === undefined &&
        (raw.task_id ?? 0) > 0 &&
        (live ? liveReads < MAX_LIVE_JOB_READS : reads < MAX_JOB_READS);
      if (wanted && live) liveReads += 1;
      else if (wanted) reads += 1;
      return { job: known ?? job, kept, live, wanted };
    });
    return yield* Effect.forEach(
      plan,
      ({ job, kept, live, wanted }) =>
        wanted
          ? read("listJobs", host, `${path}/actions/jobs/${job.id}`, RawForgejoJobJson).pipe(
              Effect.map(toForgejoJob),
              Effect.tap((detail) =>
                Effect.sync(() => {
                  if (!live) remember(finishedJobs, kept, detail);
                }),
              ),
            )
          : Effect.succeed(job),
      { concurrency: 6 },
    );
  });

  const provider: CiProviderShape = {
    kind: KIND,
    events: { pullRequests: ["pull_request"], releases: ["release"] },
    logsPerStep: true,
    history: { byTime: false, attempts: "uncounted", hasJobs: false },

    access: Effect.fn("GiteaCi.access")(function* (repository) {
      const path = yield* checked("access", repository);
      const [raw, able] = yield* Effect.all(
        [
          read("access", repository.host, path, RawRepositoryJson),
          Cache.get(abilities, repository.host),
        ],
        { concurrency: 2 },
      );
      if (raw.has_actions === false) withoutActions.add(keyOf(repository));
      else withoutActions.delete(keyOf(repository));
      return toAccess(raw, able);
    }),

    listRuns: (repository, access, query) => listRuns(repository, access.defaultBranch, query),

    getRun: Effect.fn("GiteaCi.getRun")(function* (repository, access, runId): Effect.fn.Return<
      CiRun,
      CiProviderError
    > {
      const path = yield* checked("getRun", repository, [runId]);
      const { host } = repository;
      const able = yield* Cache.get(abilities, host);
      const address = `${path}/actions/runs/${runId}`;
      const context = yield* contextOf(repository, access.defaultBranch);
      return able.forgejo
        ? toForgejoRun(yield* read("getRun", host, address, RawForgejoRunJson), context)
        : toGiteaRun(yield* read("getRun", host, address, RawGiteaRunJson), context);
    }),

    listJobs: Effect.fn("GiteaCi.listJobs")(function* (repository, runId) {
      const path = yield* checked("listJobs", repository, [runId]);
      const { host } = repository;
      const able = yield* Cache.get(abilities, host);
      if (!able.jobs) {
        return yield* tooOld("listJobs", able, "list a run's jobs", {
          gitea: "1.25",
          forgejo: "16",
        });
      }
      if (able.forgejo) return yield* readForgejoJobs(host, path, runId, able);
      const jobs: CiJob[] = [];
      for (let page = 1; page <= MAX_JOB_PAGES; page += 1) {
        const raw = yield* read(
          "listJobs",
          host,
          `${path}/actions/runs/${runId}/jobs?limit=${MAX_PAGE_SIZE}&page=${page}`,
          RawGiteaJobsJson,
        );
        const found = raw.jobs ?? [];
        jobs.push(...found.map((job) => toGiteaJob(job, able)));
        if (found.length === 0 || jobs.length >= raw.total_count) break;
      }
      return jobs;
    }),

    jobLog: Effect.fn("GiteaCi.jobLog")(function* (
      repository,
      { job, stepNumber },
    ): Effect.fn.Return<CiRawLog, CiProviderError> {
      const path = yield* checked("jobLog", repository, [job.id]);
      const { host } = repository;
      const able = yield* Cache.get(abilities, host);
      const isStep = able.stepLogs && stepNumber !== undefined;
      const answer = yield* call(
        "jobLog",
        host,
        `${path}/actions/jobs/${job.id}/logs${isStep ? `?step=${stepNumber - 1}` : ""}`,
        { lastBytes: LOG_MAX_BYTES },
      ).pipe(
        Effect.mapError((error) =>
          error.reason === "not-found"
            ? new CiProviderError({
                operation: "jobLog",
                reason: "log-not-ready",
                detail: `${sourceControlHostLabel(KIND, host)} has no log for this ${isStep ? "step" : "job"}. It may still be processing, or it may have expired.`,
              })
            : error,
        ),
      );
      const truncated = answer.truncated === true;
      return {
        // The first line left is only its end.
        text: truncated ? answer.body.slice(answer.body.indexOf("\n") + 1) : answer.body,
        truncated,
        ...(isStep ? { isStep: true } : {}),
      };
    }),

    listWorkflows: Effect.fn("GiteaCi.listWorkflows")(function* (repository) {
      yield* checked("listWorkflows", repository);
      if (withoutActions.has(keyOf(repository))) return [];
      // The user may have come right after adding one.
      yield* Cache.invalidate(workflowFiles, keyOf(repository));
      const files = yield* Cache.get(workflowFiles, keyOf(repository));
      return [...files.values()].flatMap((file) => toWorkflow(file) ?? []);
    }),

    listRefs: Effect.fn("GiteaCi.listRefs")(function* (repository, query) {
      const path = yield* checked("listRefs", repository);
      const { host } = repository;
      const search = query === "" ? "" : `&q=${encodeURIComponent(query)}`;
      const readAll = <A>(
        kind: "branches" | "tags",
        schema: Schema.Codec<ReadonlyArray<A> | null, string>,
        maxPages: number,
      ) =>
        Effect.gen(function* () {
          const found: A[] = [];
          for (let page = 1; page <= maxPages; page += 1) {
            const names =
              (yield* read(
                "listRefs",
                host,
                `${path}/${kind}?limit=${MAX_PAGE_SIZE}&page=${page}${search}`,
                schema,
              )) ?? [];
            found.push(...names);
            if (names.length < MAX_PAGE_SIZE) return { found, hasMore: false };
          }
          return { found, hasMore: true };
        });
      const exists = (kind: "branches" | "tags") =>
        !isPlainPath(query)
          ? Effect.succeed(false)
          : orNull(call("listRefs", host, `${path}/${kind}/${encodePath(query)}`)).pipe(
              Effect.map((answer) => answer !== null),
            );
      const [branches, tags, branch, tag] = yield* Effect.all(
        [
          readAll("branches", RawBranchesJson, MAX_BRANCH_PAGES),
          readAll("tags", RawTagsJson, MAX_TAG_PAGES),
          exists("branches"),
          exists("tags"),
        ],
        { concurrency: 4 },
      );
      return toRefs({
        query,
        branches: branches.found,
        tags: tags.found,
        exact: { branch, tag },
        hasMore: branches.hasMore || tags.hasMore,
      });
    }),

    dispatch: Effect.fn("GiteaCi.dispatch")(function* (repository, input) {
      const path = yield* checked("dispatch", repository, [input.workflowId]);
      const { host } = repository;
      // A read that gets no answer has started nothing, so these go by another name.
      const file = yield* fileOf("readWorkflow", repository, input.workflowId);
      const { kind, name } = splitRef(input.ref);
      if (!isPlainPath(name)) {
        return yield* new CiProviderError({
          operation: "dispatch",
          reason: "not-found",
          detail: `This repository has no branch or tag named ${input.ref}. Check the name and try again.`,
        });
      }
      // Both take a plain name for a branch, so a tag has to be told apart.
      const refKind =
        kind ??
        ((yield* orNull(call("readWorkflow", host, `${path}/branches/${encodePath(name)}`))) ===
        null
          ? "tags"
          : "heads");
      const answer = yield* call(
        "dispatch",
        host,
        `${path}/actions/workflows/${encodeURIComponent(file)}/dispatches?return_run_details=true`,
        {
          post: true,
          body: {
            ref: `refs/${refKind}/${name}`,
            inputs: input.inputs,
            return_run_info: true,
          },
        },
      );
      if (answer.body.trim() === "") return null;
      // It has started by now, so an answer we can't read must not look like a failure.
      const started = yield* decode("dispatch", host, RawDispatchJson, answer.body).pipe(
        Effect.orElseSucceed(() => null),
      );
      const id = started?.workflow_run_id ?? started?.id ?? 0;
      return id > 0 ? String(id) : null;
    }),

    runAction: Effect.fn("GiteaCi.runAction")(function* (repository, runId, action) {
      const path = yield* checked("runAction", repository, [runId]);
      const { host } = repository;
      const able = yield* Cache.get(abilities, host);
      if (!able.runActions.includes(action)) {
        return yield* new CiProviderError({
          operation: "runAction",
          reason: "failed",
          detail: `${able.name} doesn't let other apps do that. Open the run on ${sourceControlHostLabel(KIND, host)} instead.`,
        });
      }
      const endpoint = {
        cancel: "cancel",
        "rerun-failed": "rerun-failed-jobs",
        "rerun-all": "rerun",
      } satisfies Record<CiRunAction, string>;
      yield* call("runAction", host, `${path}/actions/runs/${runId}/${endpoint[action]}`, {
        post: true,
      });
    }),

    invalidateAuthCaches: Effect.gen(function* () {
      finishedJobs.clear();
      parsedFiles.clear();
      withoutActions.clear();
      yield* Cache.invalidateAll(abilities);
      yield* Cache.invalidateAll(workflowFiles);
    }),
  };
  return provider;
});
