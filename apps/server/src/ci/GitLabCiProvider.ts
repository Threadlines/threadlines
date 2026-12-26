/** GitLab pipelines through `glab`, so it uses the account the user already signed in with. */
import type { CiAccess, CiJob, CiRun } from "@threadlines/contracts";
import { formatSchemaError } from "@threadlines/shared/schemaJson";
import { canonicalSourceControlHost } from "@threadlines/shared/sourceControl";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as GitLabCli from "../sourceControl/GitLabCli.ts";
import type { VcsProcessOutput } from "../vcs/VcsProcess.ts";
import {
  CiProviderError,
  type CiProviderErrorReason,
  type CiProviderRepository,
  type CiProviderShape,
  type CiRawLog,
  type CiRunsQuery,
  sinceCreated,
} from "./CiProvider.ts";
import { CiRequests } from "./ciRequestBudget.ts";
import { type CiSilence, hostFailure, unreadableAnswer } from "./ciShared.ts";
import {
  ACCESS_QUERY,
  FAILED_JOBS_READ,
  failedJobsQuery,
  hostAnswer,
  JOBS_QUERY,
  missingFields,
  RawAccess,
  RawBranchesJson,
  RawFailedJobs,
  RawJobs,
  type RawJobsPipeline,
  RawReply,
  RawRunReply,
  RawRuns,
  RawStart,
  RawStartedJson,
  type RawStartProject,
  RawTagsJson,
  RUN_QUERY,
  RUNS_CURSOR_QUERY,
  RUNS_QUERY,
  START_QUERY,
  type StartField,
  toAccess,
  toJobs,
  toLogText,
  toRefs,
  toRun,
  toStartFields,
  toStartRequest,
  WORKFLOW_ID,
  WORKFLOW_NAME,
  withoutFields,
} from "./gitLabCi.ts";

/** How many pipelines at a manual job are looked into at once. GitLab limits how much a query asks. */
const MAX_PAUSED_READS = 20;
const MAX_PAUSED = 500;
/** GitLab's own limit for one page. */
const MAX_PAGE_SIZE = 100;
/** 1,000 jobs. */
const MAX_JOB_PAGES = 10;
/** Where the pages of the lists last read start, for a client that asks for the next one. */
const MAX_CURSORS = 500;
/** How many pages may be passed over to reach one whose start is no longer known. */
const MAX_PAGES_TO_WALK = 20;
/** Commit messages come with the runs and the branches. */
const ANSWER_MAX_BYTES = 8_000_000;
/** How much of a log is read. */
const LOG_MAX_BYTES = 2_000_000;
/** A log this long is read whole when the server can't send its end alone. */
const WHOLE_LOG_MAX_BYTES = 32_000_000;
const LOG_TIMEOUT_MS = 60_000;
/** GitLab works the start form out in the background, and answers null until it has it. */
const FORM_TRIES = 5;
const FORM_WAIT = Duration.millis(1_500);
const BRANCHES_PER_PAGE = 100;
const TAGS_PER_PAGE = 30;
/** What a self-managed GitLab allows an account in an hour unless told otherwise. gitlab.com allows more. */
const REQUESTS_AN_HOUR = 7_200;
const DEFAULT_CONFIG_PATH = ".gitlab-ci.yml";

const PATH_SEGMENT = /^[A-Za-z0-9_.][A-Za-z0-9_.+-]*$/u;
const ID_PATTERN = /^[0-9]{1,20}$/u;
const decodeReply = Schema.decodeUnknownOption(RawReply);
const decodeStarted = Schema.decodeUnknownOption(RawStartedJson);
const pipelineGid = (runId: string) => `gid://gitlab/Ci::Pipeline/${runId}`;
const JSON_BODY = ["--input", "-", "--header", "Content-Type: application/json"];

/** Only what says that no connection was made: a "read tcp" that times out comes after the request. */
const UNREACHABLE =
  /error connecting to|dial tcp|no such host|connection refused|network is unreachable|tls handshake/iu;
const SIGNED_OUT = /auth login|not logged in|not authenticated|invalid token|unauthorized/iu;

function failureReason(status: number | null, said: string): CiProviderErrorReason {
  switch (status) {
    case 401:
      return "unauthenticated";
    case 403:
      return "forbidden";
    case 404:
      return "not-found";
    case 429:
      return "rate-limited";
    default:
      if (/rate limit|too many requests/iu.test(said)) return "rate-limited";
      return SIGNED_OUT.test(said) ? "unauthenticated" : "failed";
  }
}

const failure = (input: {
  readonly operation: string;
  readonly host: string;
  readonly reason: CiProviderErrorReason;
  readonly answer?: string | null;
  readonly silence?: CiSilence | null;
}) => hostFailure({ kind: "gitlab", ...input });

/** `glab` answered with an error: what the host said is in its output, the status in what it printed. */
function refused(operation: string, host: string, output: VcsProcessOutput): CiProviderError {
  // "glab: 404 Project Not Found (HTTP 404)", or "HTTP/2.0 404 Not Found" where headers were asked for.
  const status =
    /\bHTTP (\d{3})\b/u.exec(output.stderr) ?? /^HTTP\/\S+ (\d{3})/u.exec(output.stdout);
  const answer = hostAnswer(output.stdout);
  return failure({
    operation,
    host,
    reason: failureReason(status === null ? null : Number(status[1]), `${output.stderr} ${answer}`),
    answer,
    silence: UNREACHABLE.test(output.stderr) ? "unreachable" : null,
  });
}

/**
 * `glab` didn't run or didn't end. The text of this error can name the command and
 * the folder, or call it a missing merge request, so only its cause is looked at.
 */
const didNotAnswer =
  (operation: string, host: string) =>
  ({ cause }: GitLabCli.GitLabCliError): CiProviderError => {
    const tag =
      typeof cause === "object" && cause !== null && "_tag" in cause ? cause._tag : undefined;
    return failure({
      operation,
      host,
      reason: tag === "VcsProcessSpawnError" ? "missing-tool" : "failed",
      silence: tag === "VcsProcessTimeoutError" ? "timed-out" : null,
    });
  };

export const make = Effect.fn("makeGitLabCiProvider")(function* () {
  const gitlab = yield* GitLabCli.GitLabCli;
  const budget = yield* CiRequests;
  /** By host: the optional fields its version doesn't have. */
  const missing = new Map<string, ReadonlySet<string>>();
  /** By list and page: the cursor that page starts after. */
  const cursors = new Map<string, string>();
  /** Pipelines at a manual job, and whether everything before it passed. */
  const paused = new Map<string, boolean>();
  /** By repository: the form the user last saw. */
  const forms = new Map<string, ReadonlyArray<StartField>>();

  const hostOf = (repository: CiProviderRepository) =>
    canonicalSourceControlHost(repository.host) ?? "gitlab.com";
  const keyOf = (repository: CiProviderRepository) =>
    `${hostOf(repository)}/${repository.repository.trim()}`.toLowerCase();

  const checked = (
    operation: string,
    repository: CiProviderRepository,
    ids: ReadonlyArray<string>,
  ) =>
    Effect.suspend(() => {
      const fullPath = repository.repository.trim();
      const segments = fullPath.split("/");
      const valid =
        segments.length > 1 &&
        segments.every(
          (segment) => PATH_SEGMENT.test(segment) && segment !== "." && segment !== "..",
        ) &&
        ids.every((id) => ID_PATTERN.test(id));
      return valid
        ? Effect.succeed({ fullPath, path: `projects/${encodeURIComponent(fullPath)}` })
        : Effect.fail(
            new CiProviderError({
              operation,
              reason: "not-found",
              detail: "That isn't a valid GitLab project or ID. Reload the page and try again.",
            }),
          );
    });

  /** One request, whatever its answer: a refusal says why in what it printed. */
  const call = (
    operation: string,
    repository: CiProviderRepository,
    args: ReadonlyArray<string>,
    options: {
      readonly stdin?: string;
      readonly timeoutMs?: number;
      readonly maxOutputBytes?: number;
    } = {},
  ) => {
    const host = hostOf(repository);
    return Clock.currentTimeMillis.pipe(
      Effect.tap((now) => Effect.sync(() => budget.note(host, now, REQUESTS_AN_HOUR))),
      Effect.andThen(
        gitlab.execute({
          cwd: repository.cwd,
          args: ["api", "--hostname", host, ...args],
          allowNonZeroExit: true,
          maxOutputBytes: ANSWER_MAX_BYTES,
          ...options,
        }),
      ),
      Effect.mapError(didNotAnswer(operation, host)),
    );
  };

  /** One request that has to work. */
  const request = (...input: Parameters<typeof call>) =>
    call(...input).pipe(
      Effect.flatMap((output) =>
        Number(output.exitCode) === 0
          ? Effect.succeed(output)
          : Effect.fail(refused(input[0], hostOf(input[1]), output)),
      ),
    );

  const decode = <S extends Schema.Codec<unknown, unknown>>(
    operation: string,
    host: string,
    schema: S,
    answer: unknown,
  ) =>
    Schema.decodeUnknownEffect(schema)(answer).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("GitLab's CI answer could not be read", {
          operation,
          detail: formatSchemaError(cause),
        }).pipe(Effect.andThen(unreadableAnswer(operation, "gitlab", host))),
      ),
    );

  const readJson = <S extends Schema.Codec<unknown, string>>(
    operation: string,
    repository: CiProviderRepository,
    path: string,
    schema: S,
  ) =>
    request(operation, repository, [path]).pipe(
      Effect.flatMap(({ stdout }) => decode(operation, hostOf(repository), schema, stdout.trim())),
    );

  /**
   * One GraphQL read. An older server refuses a query with a field it doesn't
   * know, so it is asked again without those, and from then on right away.
   */
  const graphql = Effect.fnUntraced(function* (
    operation: string,
    repository: CiProviderRepository,
    query: string,
    variables: Readonly<Record<string, unknown>>,
  ) {
    const host = hostOf(repository);
    const ask = Effect.gen(function* () {
      const output = yield* call(
        operation,
        repository,
        ["graphql", "--method", "POST", ...JSON_BODY],
        {
          stdin: JSON.stringify({
            query: withoutFields(query, missing.get(host) ?? new Set()),
            variables,
          }),
        },
      );
      const reply = Option.getOrNull(decodeReply(output.stdout.trim()));
      const problems = (reply?.errors ?? []).flatMap(({ message }) => message ?? []);
      return { output, reply, problems };
    });
    let answer = yield* ask;
    const unknown = missingFields(query, answer.problems);
    if (unknown.length > 0) {
      missing.set(host, new Set([...(missing.get(host) ?? []), ...unknown]));
      answer = yield* ask;
    }
    const { output, reply, problems } = answer;
    if (reply?.data === undefined || reply.data === null) {
      return yield* Number(output.exitCode) === 0 && problems.length === 0
        ? unreadableAnswer(operation, "gitlab", host)
        : refused(operation, host, output);
    }
    return { data: reply.data, output, problems };
  });

  /** The project part of a GraphQL answer. GitLab says "null" for one the account can't see. */
  const readProject = Effect.fnUntraced(function* <P>(
    operation: string,
    repository: CiProviderRepository,
    query: string,
    variables: Readonly<Record<string, unknown>>,
    schema: Schema.Codec<
      { readonly currentUser?: { readonly id: string } | null | undefined; readonly project: P },
      unknown
    >,
    options: {
      /** Take what there is when a part of the answer failed. */
      readonly partial?: boolean;
    } = {},
  ) {
    const host = hostOf(repository);
    const answer = yield* graphql(operation, repository, query, {
      path: repository.repository.trim(),
      ...variables,
    });
    if (answer.problems.length > 0 && options.partial !== true) {
      return yield* refused(operation, host, answer.output);
    }
    const { currentUser, project } = yield* decode(operation, host, schema, answer.data);
    if (project === null) {
      // Without an account a private project is missing too, and that isn't the same.
      return yield* failure({
        operation,
        host,
        reason: currentUser === null ? "unauthenticated" : "not-found",
      });
    }
    return { project: project as NonNullable<P>, hasProblems: answer.problems.length > 0 };
  });

  const remember = <V>(kept: Map<string, V>, max: number, key: string, value: V) => {
    kept.delete(key);
    kept.set(key, value);
    for (const oldest of kept.keys()) {
      if (kept.size <= max) break;
      kept.delete(oldest);
    }
  };

  /**
   * Says which runs passed all they could. GitLab calls a pipeline "manual" too
   * when a job beside the manual one failed, so those that can alert are asked.
   */
  const withPassed = Effect.fnUntraced(function* (
    repository: CiProviderRepository,
    runs: ReadonlyArray<CiRun>,
  ) {
    const keyOfRun = (run: CiRun) => `${keyOf(repository)}/${run.id}/${run.updatedAt}`;
    const isPaused = (run: CiRun) =>
      run.passedSoFar === false && (run.kind === "main" || run.kind === "release");
    const unknown = runs
      .filter((run) => isPaused(run) && !paused.has(keyOfRun(run)))
      .slice(0, MAX_PAUSED_READS);
    if (unknown.length > 0) {
      const failed = yield* readProject(
        "listRuns",
        repository,
        failedJobsQuery(unknown.map((run) => run.id)),
        {},
        RawFailedJobs,
      ).pipe(
        Effect.map(({ project }) => project),
        // The runs are worth showing without it.
        Effect.orElseSucceed(() => null),
      );
      for (const run of unknown) {
        const jobs = failed?.[`run${run.id}`]?.jobs?.nodes;
        // Not answered, so it is asked again: the pipeline itself may stay as it is for days.
        if (!jobs) continue;
        const passed =
          jobs.length < FAILED_JOBS_READ &&
          jobs.every((job) => job?.allowFailure === true || job?.retried === true);
        remember(paused, MAX_PAUSED, keyOfRun(run), passed);
      }
    }
    return runs.map((run) =>
      isPaused(run) && paused.get(keyOfRun(run)) === true ? { ...run, passedSoFar: true } : run,
    );
  });

  /** One page of runs. GitLab's pages follow a cursor, so the one before says where it starts. */
  const readRunsPage = Effect.fnUntraced(function* (
    repository: CiProviderRepository,
    filter: Readonly<Record<string, unknown>>,
    page: number,
  ) {
    const list = `${keyOf(repository)}|${JSON.stringify(filter)}`;
    const read = (query: string, at: number) =>
      Effect.gen(function* () {
        const after = cursors.get(`${list}|${at}`);
        const { project } = yield* readProject(
          "listRuns",
          repository,
          query,
          { ...filter, ...(at === 1 || after === undefined ? {} : { after }) },
          RawRuns,
        );
        const next = project.pipelines?.pageInfo;
        const cursor = next?.hasNextPage === true ? next.endCursor : null;
        if (cursor) remember(cursors, MAX_CURSORS, `${list}|${at + 1}`, cursor);
        return {
          project: project.fullPath,
          nodes: project.pipelines?.nodes ?? [],
          hasMore: Boolean(cursor),
        };
      });
    let known = page;
    while (known > 1 && !cursors.has(`${list}|${known}`)) known -= 1;
    if (page - known > MAX_PAGES_TO_WALK) {
      return yield* new CiProviderError({
        operation: "listRuns",
        reason: "failed",
        detail: "Couldn't load these older runs. Reload the page and try again.",
      });
    }
    for (; known < page; known += 1) {
      const passed = yield* read(RUNS_CURSOR_QUERY, known);
      if (!passed.hasMore) return { ...passed, nodes: [] };
    }
    return yield* read(RUNS_QUERY, page);
  });

  const filterOf = (query: CiRunsQuery) => ({
    first: Math.min(query.perPage, MAX_PAGE_SIZE),
    ...(query.branch === undefined ? {} : { ref: query.branch }),
    // The newest pipeline of each tag, which is the nearest GitLab has to releases.
    ...(query.event === "release" ? { scope: "TAGS" } : {}),
    ...(query.event === "pull_request" ? { source: "merge_request_event" } : {}),
    ...(query.failedOnly === true ? { status: "FAILED" } : {}),
  });

  const readAccess = (operation: string, repository: CiProviderRepository) =>
    readProject(operation, repository, ACCESS_QUERY, {}, RawAccess).pipe(
      Effect.map(({ project }) => toAccess(project)),
    );

  /** The start form as the default branch's file has it; null when there is no such file. */
  const readForm = Effect.fnUntraced(function* (
    operation: string,
    repository: CiProviderRepository,
    access: CiAccess,
  ) {
    const read = (file: string) =>
      readProject(
        operation,
        repository,
        START_QUERY,
        { ref: access.defaultBranch, files: [file] },
        RawStart,
        { partial: true },
      );
    const configPath = (project: RawStartProject) =>
      project.ciConfigPathOrDefault?.trim() || DEFAULT_CONFIG_PATH;
    let file = DEFAULT_CONFIG_PATH;
    let answer = yield* read(file);
    if (configPath(answer.project) !== file) {
      file = configPath(answer.project);
      answer = yield* read(file);
    }
    // The file can be another project's ("ci.yml@group/project") or an address.
    const isElsewhere = file.includes("@") || file.includes("://");
    if (!isElsewhere && (answer.project.repository?.blobs?.nodes ?? []).length === 0) return null;
    // A server without the field leaves it out. Null is for "not yet", and for an account that can't start one.
    const isPending = () =>
      !answer.hasProblems &&
      (answer.project.ciConfigVariables === null ||
        answer.project.ciPipelineCreationInputs === null);
    for (let tries = 1; access.canWrite && isPending() && tries < FORM_TRIES; tries += 1) {
      yield* Effect.sleep(FORM_WAIT);
      answer = yield* read(file);
    }
    const fields = toStartFields(answer.project);
    forms.set(keyOf(repository), fields);
    return { file, fields };
  });

  const readTrace = (
    repository: CiProviderRepository,
    args: ReadonlyArray<string>,
    maxOutputBytes: number,
  ) =>
    request("jobLog", repository, args, { timeoutMs: LOG_TIMEOUT_MS, maxOutputBytes }).pipe(
      Effect.mapError((error) =>
        error.reason === "not-found"
          ? new CiProviderError({
              operation: "jobLog",
              reason: "log-not-ready",
              detail:
                "GitLab has no log for this job. It may still be processing, or it may have been erased.",
            })
          : error,
      ),
    );

  const provider: CiProviderShape = {
    kind: "gitlab",
    // Merge trains come with the merge request pipelines: GitLab has one name for both.
    events: { pullRequests: ["pull_request"], releases: ["release"] },
    logsPerStep: false,
    history: { byTime: false, attempts: "uncounted", hasJobs: true },

    access: Effect.fn("GitLabCi.access")(function* (repository) {
      yield* checked("access", repository, []);
      return yield* readAccess("access", repository);
    }),

    listRuns: Effect.fn("GitLabCi.listRuns")(function* (repository, access, query) {
      const ids = query.workflowId === undefined ? [] : [query.workflowId];
      yield* checked("listRuns", repository, ids);
      if (query.workflowId !== undefined && query.workflowId !== WORKFLOW_ID) {
        return yield* failure({
          operation: "listRuns",
          host: hostOf(repository),
          reason: "not-found",
        });
      }
      const { project, nodes, hasMore } = yield* readRunsPage(
        repository,
        filterOf(query),
        query.page,
      );
      const context = {
        host: hostOf(repository),
        project,
        defaultBranch: access.defaultBranch,
      };
      const runs = nodes.flatMap((node) => toRun(node, context) ?? []);
      const listed = sinceCreated({ runs, hasMore }, query.createdSince);
      return { ...listed, runs: yield* withPassed(repository, listed.runs) };
    }),

    getRun: Effect.fn("GitLabCi.getRun")(function* (repository, access, runId) {
      yield* checked("getRun", repository, [runId]);
      const host = hostOf(repository);
      const { project } = yield* readProject(
        "getRun",
        repository,
        RUN_QUERY,
        { id: pipelineGid(runId) },
        RawRunReply,
      );
      if (project.pipeline === null) {
        return yield* failure({ operation: "getRun", host, reason: "not-found" });
      }
      const run = toRun(project.pipeline, {
        host,
        project: project.fullPath,
        defaultBranch: access.defaultBranch,
      });
      if (run === null) return yield* unreadableAnswer("getRun", "gitlab", host);
      return (yield* withPassed(repository, [run]))[0] ?? run;
    }),

    listJobs: Effect.fn("GitLabCi.listJobs")(function* (repository, runId): Effect.fn.Return<
      ReadonlyArray<CiJob>,
      CiProviderError
    > {
      yield* checked("listJobs", repository, [runId]);
      const host = hostOf(repository);
      const nodes: unknown[] = [];
      let pipeline: RawJobsPipeline | null = null;
      let after: string | null | undefined;
      for (let page = 1; page <= MAX_JOB_PAGES; page += 1) {
        const { project } = yield* readProject(
          "listJobs",
          repository,
          JOBS_QUERY,
          { id: pipelineGid(runId), ...(after ? { after } : {}) },
          RawJobs,
        );
        pipeline = project.pipeline;
        if (pipeline === null) {
          return yield* failure({ operation: "listJobs", host, reason: "not-found" });
        }
        nodes.push(...(pipeline.jobs?.nodes ?? []));
        after = pipeline.jobs?.pageInfo.endCursor;
        if (pipeline.jobs?.pageInfo.hasNextPage !== true || !after) break;
      }
      return pipeline === null ? [] : toJobs(nodes, pipeline, host);
    }),

    jobLog: Effect.fn("GitLabCi.jobLog")(function* (
      repository,
      { job },
    ): Effect.fn.Return<CiRawLog, CiProviderError> {
      const { path } = yield* checked("jobLog", repository, [job.id]);
      const tracePath = `${path}/jobs/${job.id}/trace`;
      const first = yield* readTrace(repository, [tracePath], LOG_MAX_BYTES);
      if (!first.stdoutTruncated) return { text: toLogText(first.stdout), truncated: false };
      // The end is where a failure is. Newer servers send a log from a given byte on.
      const headers = yield* readTrace(
        repository,
        [tracePath, "--method", "HEAD", "--include"],
        LOG_MAX_BYTES,
      ).pipe(Effect.orElseSucceed(() => null));
      const size = Number(/^content-length:\s*(\d+)/imu.exec(headers?.stdout ?? "")?.[1] ?? 0);
      let last =
        size > LOG_MAX_BYTES
          ? yield* readTrace(
              repository,
              [`${tracePath}?byte_offset=${size - LOG_MAX_BYTES}`],
              LOG_MAX_BYTES + 1,
            )
          : first;
      // An older one ignores that and starts from the beginning again.
      if (last.stdoutTruncated) {
        last = yield* readTrace(repository, [tracePath], WHOLE_LOG_MAX_BYTES);
      }
      if (last.stdoutTruncated) {
        return yield* new CiProviderError({
          operation: "jobLog",
          reason: "failed",
          detail: "This job's log is too long to read here. Open the job on GitLab to see it.",
        });
      }
      const end = last.stdout.slice(-LOG_MAX_BYTES);
      return { text: toLogText(end.slice(end.indexOf("\n") + 1)), truncated: true };
    }),

    listWorkflows: Effect.fn("GitLabCi.listWorkflows")(function* (repository, access) {
      yield* checked("listWorkflows", repository, []);
      const form = yield* readForm("listWorkflows", repository, access);
      return form === null
        ? []
        : [
            {
              id: WORKFLOW_ID,
              name: WORKFLOW_NAME,
              path: form.file,
              inputs: form.fields.map(({ input }) => input),
            },
          ];
    }),

    listRefs: Effect.fn("GitLabCi.listRefs")(function* (repository, query) {
      const { path } = yield* checked("listRefs", repository, []);
      const search = query === "" ? "" : `&search=${encodeURIComponent(query)}`;
      const [branches, tags] = yield* Effect.all(
        [
          readJson(
            "listRefs",
            repository,
            `${path}/repository/branches?per_page=${BRANCHES_PER_PAGE}&sort=updated_desc${search}`,
            RawBranchesJson,
          ),
          readJson(
            "listRefs",
            repository,
            `${path}/repository/tags?per_page=${TAGS_PER_PAGE}&order_by=updated&sort=desc${search}`,
            RawTagsJson,
          ),
        ],
        { concurrency: 2 },
      );
      /** A full page can leave out the very name that was typed. */
      const exact = <S extends typeof RawBranchesJson | typeof RawTagsJson>(
        kind: "branches" | "tags",
        schema: S,
        isLeftOut: boolean,
      ) =>
        isLeftOut
          ? readJson(
              "listRefs",
              repository,
              `${path}/repository/${kind}?per_page=1&search=${encodeURIComponent(`^${query}$`)}`,
              schema,
            )
          : Effect.succeed([]);
      const isLeftOut = (found: ReadonlyArray<{ readonly name: string }>, limit: number) =>
        query !== "" && found.length >= limit && !found.some(({ name }) => name === query);
      const [branch, tag] = yield* Effect.all(
        [
          exact("branches", RawBranchesJson, isLeftOut(branches, BRANCHES_PER_PAGE)),
          exact("tags", RawTagsJson, isLeftOut(tags, TAGS_PER_PAGE)),
        ],
        { concurrency: 2 },
      );
      return toRefs(query, {
        branches: [...branches, ...branch],
        tags: [...tags, ...tag],
        hasMore: branches.length >= BRANCHES_PER_PAGE || tags.length >= TAGS_PER_PAGE,
      });
    }),

    dispatch: Effect.fn("GitLabCi.dispatch")(function* (repository, input) {
      const { path } = yield* checked("dispatch", repository, [input.workflowId]);
      const host = hostOf(repository);
      if (input.workflowId !== WORKFLOW_ID) {
        return yield* failure({ operation: "dispatch", host, reason: "not-found" });
      }
      const names = Object.keys(input.inputs);
      const isKnown = (fields: ReadonlyArray<StartField>) =>
        names.every((name) => fields.some((field) => field.input.name === name));
      // The form says which values are variables and which are inputs, and of what type.
      let fields = forms.get(keyOf(repository)) ?? [];
      if (!isKnown(fields)) {
        const access = yield* readAccess("listWorkflows", repository);
        fields = (yield* readForm("listWorkflows", repository, access))?.fields ?? [];
      }
      const start = isKnown(fields)
        ? toStartRequest(input.ref, fields, input.inputs)
        : { problem: "This pipeline's form changed. Reopen it and try again." };
      if ("problem" in start) {
        return yield* new CiProviderError({
          operation: "dispatch",
          reason: "failed",
          detail: start.problem,
        });
      }
      const output = yield* request(
        "dispatch",
        repository,
        [`${path}/pipeline`, "--method", "POST", ...JSON_BODY],
        { stdin: JSON.stringify(start.body) },
      );
      const started = decodeStarted(output.stdout.trim());
      // It did start, so an answer that can't be read is no failure.
      return Option.match(started, { onNone: () => null, onSome: ({ id }) => String(id) });
    }),

    runAction: Effect.fn("GitLabCi.runAction")(function* (repository, runId, action) {
      const { path } = yield* checked("runAction", repository, [runId]);
      if (action === "rerun-all") {
        return yield* new CiProviderError({
          operation: "runAction",
          reason: "failed",
          detail: "GitLab can't re-run all jobs. Re-run the failed jobs or start a new pipeline.",
        });
      }
      // GitLab looks the pipeline up inside the project, and answers 404 for another one's.
      yield* request("runAction", repository, [
        `${path}/pipelines/${runId}/${action === "cancel" ? "cancel" : "retry"}`,
        "--method",
        "POST",
      ]);
    }),

    invalidateAuthCaches: Effect.sync(() => {
      missing.clear();
      cursors.clear();
      paused.clear();
      forms.clear();
    }),
  };
  return provider;
});
