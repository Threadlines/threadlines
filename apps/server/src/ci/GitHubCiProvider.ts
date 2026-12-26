/** GitHub Actions through `gh`, so it uses the account the user already signed in with. */
import type { CiAccess, CiJob, CiRun, CiWorkflow } from "@threadlines/contracts";
import { formatSchemaError } from "@threadlines/shared/schemaJson";
import { canonicalSourceControlHost } from "@threadlines/shared/sourceControl";
import * as Cache from "effect/Cache";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";

import * as GitHubCli from "../sourceControl/GitHubCli.ts";
import {
  CiProviderError,
  type CiProviderErrorReason,
  type CiProviderRepository,
  type CiProviderShape,
  type CiRawLog,
} from "./CiProvider.ts";
import { CiRequests } from "./ciRequestBudget.ts";
import { hostFailure, parseDispatchInputs, unreadableAnswer } from "./ciShared.ts";
import {
  JOBS_JQ,
  RawAccessJson,
  RawAnnotationsJson,
  RawDispatchJson,
  RawJobsJson,
  RawRefsJson,
  RawRunJson,
  RawRunsJson,
  RawWorkflowFilesJson,
  RawWorkflowsJson,
  REFS_QUERY,
  RUN_JQ,
  toAccess,
  toJob,
  toRefs,
  toRun,
  WORKFLOW_FILES_QUERY,
} from "./gitHubCi.ts";

const JOBS_PER_PAGE = 100;
/** 1,000 jobs. One matrix can hold 256, and a run can have several. */
const MAX_JOB_PAGES = 10;
const WORKFLOWS_PER_PAGE = 100;
const MAX_WORKFLOW_PAGES = 5;
/** How much of a log is read. A typical job here writes 450 KB. */
const LOG_MAX_BYTES = 2_000_000;
/** Room for the response headers that come before the log itself. */
const LOG_HEADER_BYTES = 16_000;
const LOG_TIMEOUT_MS = 60_000;
const WORKFLOW_FILES_MAX_BYTES = 8_000_000;
const WORKFLOW_NAMES_TTL = Duration.minutes(10);
const MESSAGE_MAX_LENGTH = 1_000;

const OWNER_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]*$/u;
const NAME_PATTERN = /^[A-Za-z0-9._-]+$/u;
const ID_PATTERN = /^[0-9]{1,20}$/u;

function failureReason(error: GitHubCli.GitHubCliError): CiProviderErrorReason {
  const detail = error.detail.toLowerCase();
  if (detail.includes("not available on path")) return "missing-tool";
  if (
    detail.includes("not authenticated") ||
    detail.includes("bad credentials") ||
    detail.includes("requires authentication")
  ) {
    return "unauthenticated";
  }
  if (detail.includes("rate limit")) return "rate-limited";
  switch (GitHubCli.gitHubHttpStatus(error)) {
    case 401:
      return "unauthenticated";
    case 403:
      return "forbidden";
    case 404:
    case 410:
      return "not-found";
    case 429:
      return "rate-limited";
    default:
      return "failed";
  }
}

/** How `gh` passes on what GitHub answered: "gh: Not Found (HTTP 404)". */
const GITHUB_ANSWER =
  /^(?:VCS process failed in .* exited with \d+ - )?gh: (.+?)(?: \(HTTP \d{3}\))?$/u;
/** Only what says that no connection was made: a "read tcp" that times out comes after the request. */
const UNREACHABLE =
  /error connecting to|dial tcp|no such host|connection refused|network is unreachable|tls handshake/iu;

const toError =
  (operation: string) =>
  (error: GitHubCli.GitHubCliError): CiProviderError => {
    const { detail } = error;
    const answer = detail
      .split("\n")
      .flatMap((line) => GITHUB_ANSWER.exec(line.trim())?.[1] ?? [])
      .at(-1);
    return hostFailure({
      operation,
      kind: "github",
      host: "github.com",
      reason: failureReason(error),
      answer: answer === undefined || answer === "Not Found" ? null : answer,
      silence: detail.includes("VcsProcessTimeoutError")
        ? "timed-out"
        : UNREACHABLE.test(detail)
          ? "unreachable"
          : null,
    });
  };

/** Splits `gh api -i` output into the headers we need and the body. */
export function splitLogResponse(stdout: string): {
  readonly body: string;
  /** The log's full size, when GitHub sent only part of it. */
  readonly total: number | null;
} {
  const end = /\r?\n\r?\n/u.exec(stdout);
  if (!stdout.startsWith("HTTP/") || end === null) return { body: stdout, total: null };
  const total = /^content-range:\s*bytes \d+-\d+\/(\d+)/imu.exec(stdout.slice(0, end.index));
  return {
    body: stdout.slice(end.index + end[0].length),
    total: total === null ? null : Number(total[1]),
  };
}

export const make = Effect.fn("makeGitHubCiProvider")(function* () {
  const github = yield* GitHubCli.GitHubCli;
  const budget = yield* CiRequests;
  /** Newer `gh` won't print a log's color codes without this flag; older ones don't know it. */
  let allowsEscapeFlag = true;

  const checked = (
    operation: string,
    repository: CiProviderRepository,
    ids: ReadonlyArray<string>,
  ) =>
    Effect.suspend(() => {
      const [owner = "", name = "", ...rest] = repository.repository.trim().split("/");
      const valid =
        rest.length === 0 &&
        OWNER_PATTERN.test(owner) &&
        NAME_PATTERN.test(name) &&
        name !== "." &&
        name !== ".." &&
        ids.every((id) => ID_PATTERN.test(id));
      return valid
        ? Effect.succeed({ owner, name, path: `repos/${owner}/${name}` })
        : Effect.fail(
            new CiProviderError({
              operation,
              reason: "not-found",
              detail: "That isn't a valid GitHub repository or ID. Reload the page and try again.",
            }),
          );
    });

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
    const host = canonicalSourceControlHost(repository.host) ?? "github.com";
    return Clock.currentTimeMillis.pipe(
      Effect.tap((now) => Effect.sync(() => budget.note(host, now))),
      Effect.andThen(
        github.execute({
          cwd: repository.cwd,
          host,
          args: ["api", ...(host === "github.com" ? [] : ["--hostname", host]), ...args],
          ...options,
        }),
      ),
    );
  };

  const decode = <S extends Schema.Codec<unknown, string>>(
    operation: string,
    schema: S,
    stdout: string,
  ) =>
    Schema.decodeUnknownEffect(schema)(stdout.trim()).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("GitHub's CI answer could not be read", {
          operation,
          detail: formatSchemaError(cause),
        }).pipe(Effect.andThen(unreadableAnswer(operation, "github", "github.com"))),
      ),
    );

  const read = <S extends Schema.Codec<unknown, string>>(
    operation: string,
    repository: CiProviderRepository,
    path: string,
    jq: string,
    schema: S,
  ) =>
    call(operation, repository, [path, "--jq", jq]).pipe(
      Effect.mapError(toError(operation)),
      Effect.flatMap((output) => decode(operation, schema, output.stdout)),
    );

  const readWorkflowEntries = (repository: CiProviderRepository, path: string) =>
    Effect.gen(function* () {
      const entries: Array<(typeof RawWorkflowsJson.Type)[number]> = [];
      for (let page = 1; page <= MAX_WORKFLOW_PAGES; page += 1) {
        const found = yield* read(
          "listWorkflows",
          repository,
          `${path}/actions/workflows?per_page=${WORKFLOWS_PER_PAGE}&page=${page}`,
          "[.workflows[] | {id, name, path, state}]",
          RawWorkflowsJson,
        );
        entries.push(...found);
        if (found.length < WORKFLOWS_PER_PAGE) break;
      }
      return entries;
    });

  const nameRepositories = new Map<string, CiProviderRepository>();
  const workflowNames = yield* Cache.makeWith<string, ReadonlyMap<string, string>>(
    (key) =>
      Effect.suspend(() => {
        const repository = nameRepositories.get(key);
        if (repository === undefined) return Effect.succeed(new Map<string, string>());
        return readWorkflowEntries(repository, `repos/${repository.repository}`).pipe(
          Effect.map((entries) => new Map(entries.map((entry) => [String(entry.id), entry.name]))),
          // A run still has a usable name of its own.
          Effect.orElseSucceed(() => new Map<string, string>()),
        );
      }),
    {
      capacity: 64,
      timeToLive: Exit.match({
        onSuccess: (names) => (names.size === 0 ? Duration.seconds(30) : WORKFLOW_NAMES_TTL),
        onFailure: () => Duration.zero,
      }),
    },
  );
  const namesOf = (repository: CiProviderRepository) =>
    Effect.suspend(() => {
      const key = `${repository.host}/${repository.repository}`.toLowerCase();
      nameRepositories.set(key, repository);
      return Cache.get(workflowNames, key);
    });

  const readLogPart = (repository: CiProviderRepository, path: string, range: string) =>
    Effect.gen(function* () {
      const attempt = (withFlag: boolean) =>
        call(
          "jobLog",
          repository,
          [
            path,
            "-i",
            "-H",
            `Range: bytes=${range}`,
            ...(withFlag ? ["--allow-escape-sequences"] : []),
          ],
          { timeoutMs: LOG_TIMEOUT_MS, maxOutputBytes: LOG_MAX_BYTES + LOG_HEADER_BYTES },
        );
      const output = yield* attempt(allowsEscapeFlag).pipe(
        Effect.catchIf(
          (error) => allowsEscapeFlag && error.detail.includes("unknown flag"),
          () => {
            allowsEscapeFlag = false;
            return attempt(false);
          },
        ),
      );
      return splitLogResponse(output.stdout);
    }).pipe(
      Effect.mapError((error) => {
        const failure = toError("jobLog")(error);
        return failure.reason === "not-found"
          ? new CiProviderError({
              operation: "jobLog",
              reason: "log-not-ready",
              detail:
                "GitHub has no log for this job. It may still be processing, or it may have expired.",
            })
          : failure;
      }),
    );

  /** Why a job failed without running a step: no runner, a billing limit, a lost machine. */
  const withMessage = (repository: CiProviderRepository, path: string) => (job: CiJob) =>
    job.steps.length > 0 || (job.status !== "failure" && job.status !== "timed-out")
      ? Effect.succeed(job)
      : read(
          "listJobs",
          repository,
          `${path}/check-runs/${job.id}/annotations?per_page=5`,
          "[.[] | .message // empty]",
          RawAnnotationsJson,
        ).pipe(
          Effect.map((messages): CiJob => {
            const message = messages.join("\n").trim().slice(0, MESSAGE_MAX_LENGTH);
            return message === "" ? job : { ...job, message };
          }),
          Effect.orElseSucceed(() => job),
        );

  const provider: CiProviderShape = {
    kind: "github",
    events: { pullRequests: ["pull_request", "merge_group"], releases: ["release"] },
    logsPerStep: false,
    history: { byTime: true, attempts: "readable", hasJobs: true },

    access: Effect.fn("GitHubCi.access")(function* (repository) {
      const { path } = yield* checked("access", repository, []);
      const raw = yield* read(
        "access",
        repository,
        path,
        "{default_branch, permissions}",
        RawAccessJson,
      );
      return toAccess(raw);
    }),

    listRuns: Effect.fn("GitHubCi.listRuns")(function* (repository, access, query) {
      const { path } = yield* checked(
        "listRuns",
        repository,
        query.workflowId === undefined ? [] : [query.workflowId],
      );
      const scope =
        query.workflowId === undefined ? "actions" : `actions/workflows/${query.workflowId}`;
      const search = [
        `per_page=${query.perPage}`,
        `page=${query.page}`,
        ...(query.branch === undefined ? [] : [`branch=${encodeURIComponent(query.branch)}`]),
        ...(query.event === undefined ? [] : [`event=${encodeURIComponent(query.event)}`]),
        ...(query.failedOnly === true ? ["status=failure"] : []),
        ...(query.createdSince === undefined
          ? []
          : [
              `created=${encodeURIComponent(
                query.createdUntil === undefined
                  ? `>=${query.createdSince}`
                  : `${query.createdSince}..${query.createdUntil}`,
              )}`,
            ]),
      ].join("&");
      const [raw, names] = yield* Effect.all(
        [
          read(
            "listRuns",
            repository,
            `${path}/${scope}/runs?${search}`,
            `{total: .total_count, runs: [.workflow_runs[] | ${RUN_JQ}]}`,
            RawRunsJson,
          ),
          namesOf(repository),
        ],
        { concurrency: 2 },
      );
      return {
        runs: raw.runs.map((run) =>
          toRun(run, { defaultBranch: access.defaultBranch, workflowNames: names }),
        ),
        hasMore: query.page * query.perPage < raw.total && raw.runs.length > 0,
        total: raw.total,
      };
    }),

    getRun: Effect.fn("GitHubCi.getRun")(function* (
      repository,
      access: CiAccess,
      runId,
    ): Effect.fn.Return<CiRun, CiProviderError> {
      const { path } = yield* checked("getRun", repository, [runId]);
      const [raw, names] = yield* Effect.all(
        [
          read("getRun", repository, `${path}/actions/runs/${runId}`, RUN_JQ, RawRunJson),
          namesOf(repository),
        ],
        { concurrency: 2 },
      );
      return toRun(raw, { defaultBranch: access.defaultBranch, workflowNames: names });
    }),

    listJobs: Effect.fn("GitHubCi.listJobs")(function* (repository, runId, options = {}) {
      const { path } = yield* checked("listJobs", repository, [runId]);
      const { attempt, brief = false } = options;
      const from =
        attempt === undefined
          ? `${path}/actions/runs/${runId}/jobs?filter=latest&`
          : `${path}/actions/runs/${runId}/attempts/${attempt}/jobs?`;
      const jobs: CiJob[] = [];
      for (let page = 1; page <= MAX_JOB_PAGES; page += 1) {
        const raw = yield* read(
          "listJobs",
          repository,
          `${from}per_page=${JOBS_PER_PAGE}&page=${page}`,
          JOBS_JQ,
          RawJobsJson,
        );
        jobs.push(...raw.jobs.map(toJob));
        if (raw.jobs.length < JOBS_PER_PAGE || jobs.length >= raw.total) break;
      }
      if (brief) return jobs;
      return yield* Effect.forEach(jobs, withMessage(repository, path), { concurrency: 4 });
    }),

    jobLog: Effect.fn("GitHubCi.jobLog")(function* (
      repository,
      { job },
    ): Effect.fn.Return<CiRawLog, CiProviderError> {
      const { path } = yield* checked("jobLog", repository, [job.id]);
      const logPath = `${path}/actions/jobs/${job.id}/logs`;
      const first = yield* readLogPart(repository, logPath, `0-${LOG_MAX_BYTES - 1}`);
      if (first.total === null || first.total <= LOG_MAX_BYTES) {
        return { text: first.body, truncated: false };
      }
      // The end is where a failure is, and GitHub ignores "the last n bytes" as a range.
      const start = first.total - LOG_MAX_BYTES;
      const last = yield* readLogPart(repository, logPath, `${start}-${first.total - 1}`);
      return { text: last.body.slice(last.body.indexOf("\n") + 1), truncated: true };
    }),

    listWorkflows: Effect.fn("GitHubCi.listWorkflows")(function* (repository) {
      const { owner, name, path } = yield* checked("listWorkflows", repository, []);
      const [entries, files] = yield* Effect.all(
        [
          readWorkflowEntries(repository, path),
          call("listWorkflows", repository, ["graphql", "--input", "-"], {
            stdin: JSON.stringify({ query: WORKFLOW_FILES_QUERY, variables: { owner, name } }),
            maxOutputBytes: WORKFLOW_FILES_MAX_BYTES,
          }).pipe(
            Effect.mapError(toError("listWorkflows")),
            Effect.flatMap((output) =>
              decode("listWorkflows", RawWorkflowFilesJson, output.stdout),
            ),
          ),
        ],
        { concurrency: 2 },
      );
      const environments =
        files.data.repository?.environments?.nodes?.flatMap((node) => node?.name ?? []) ?? [];
      const textByPath = new Map<string, string>(
        files.data.repository?.object?.entries?.flatMap((entry) =>
          entry.object?.text && entry.object.isTruncated !== true
            ? [[`.github/workflows/${entry.name}`, entry.object.text] as const]
            : [],
        ) ?? [],
      );
      return entries.flatMap((entry): ReadonlyArray<CiWorkflow> => {
        const text = textByPath.get(entry.path);
        if (entry.state !== "active" || text === undefined) return [];
        const inputs = parseDispatchInputs(text, environments);
        return inputs === null
          ? []
          : [
              {
                id: String(entry.id),
                name: entry.name.trim() || entry.path,
                path: entry.path,
                inputs,
              },
            ];
      });
    }),

    listRefs: Effect.fn("GitHubCi.listRefs")(function* (repository, query) {
      const { owner, name } = yield* checked("listRefs", repository, []);
      const output = yield* call("listRefs", repository, ["graphql", "--input", "-"], {
        stdin: JSON.stringify({
          query: REFS_QUERY,
          variables: {
            owner,
            name,
            query,
            branch: `refs/heads/${query}`,
            tag: `refs/tags/${query}`,
          },
        }),
      }).pipe(Effect.mapError(toError("listRefs")));
      return toRefs(yield* decode("listRefs", RawRefsJson, output.stdout));
    }),

    dispatch: Effect.fn("GitHubCi.dispatch")(function* (repository, input) {
      const { path } = yield* checked("dispatch", repository, [input.workflowId]);
      const post = (withDetails: boolean) =>
        call(
          "dispatch",
          repository,
          [
            "-X",
            "POST",
            `${path}/actions/workflows/${input.workflowId}/dispatches`,
            "--input",
            "-",
          ],
          {
            stdin: JSON.stringify({
              ref: input.ref,
              inputs: input.inputs,
              ...(withDetails ? { return_run_details: true } : {}),
            }),
          },
        );
      const output = yield* post(true).pipe(
        // An older GitHub Enterprise refuses the option before it starts anything.
        Effect.catchIf(
          (error) =>
            GitHubCli.gitHubHttpStatus(error) === 422 &&
            error.detail.includes("return_run_details"),
          () => post(false),
        ),
        Effect.mapError(toError("dispatch")),
      );
      if (output.stdout.trim() === "") return null;
      // It has started by now, so an answer we can't read must not look like a failure.
      const answer = yield* decode("dispatch", RawDispatchJson, output.stdout).pipe(
        Effect.orElseSucceed(() => ({ workflow_run_id: null })),
      );
      return typeof answer.workflow_run_id === "number" ? String(answer.workflow_run_id) : null;
    }),

    runAction: Effect.fn("GitHubCi.runAction")(function* (repository, runId, action) {
      const { path } = yield* checked("runAction", repository, [runId]);
      const endpoint = {
        cancel: "cancel",
        "rerun-failed": "rerun-failed-jobs",
        "rerun-all": "rerun",
      }[action];
      yield* call("runAction", repository, [
        "-X",
        "POST",
        `${path}/actions/runs/${runId}/${endpoint}`,
      ]).pipe(Effect.mapError(toError("runAction")));
    }),

    invalidateAuthCaches: Cache.invalidateAll(workflowNames),
  };
  return provider;
});
