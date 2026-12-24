/** GitHub Actions through `gh`, so it uses the account the user already signed in with. */
import type { CiAccess, CiJob, CiRun, CiWorkflow } from "@threadlines/contracts";
import { formatSchemaError } from "@threadlines/shared/schemaJson";
import { canonicalSourceControlHost } from "@threadlines/shared/sourceControl";
import * as Cache from "effect/Cache";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import * as GitHubCli from "../sourceControl/GitHubCli.ts";
import {
  CiProvider,
  CiProviderError,
  type CiProviderErrorReason,
  type CiProviderRepository,
  type CiRawLog,
  RATE_LIMITED,
} from "./CiProvider.ts";
import { CiRequests } from "./ciRequestBudget.ts";
import {
  JOBS_JQ,
  parseDispatchInputs,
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
const UNREACHABLE =
  /error connecting to|dial tcp|no such host|connection refused|network is unreachable|tls handshake|i\/o timeout/iu;

const TIMED_OUT_READ = "GitHub didn't answer in time. Try again.";
/** A write may have worked, so trying again blindly could start it twice. */
const TIMED_OUT: Readonly<Record<string, string>> = {
  dispatch:
    "GitHub didn't answer in time, so the workflow may have started. Check the run list before trying again.",
  runAction:
    "GitHub didn't answer in time, so this may have worked. Check the run before trying again.",
};

/**
 * What to say on screen: GitHub's own answer, or a sentence of ours. Anything
 * else `gh` or the process runner says can name the command and local folders.
 */
function failureDetail(operation: string, reason: CiProviderErrorReason, detail: string): string {
  if (reason === "missing-tool") {
    return "GitHub CLI (gh) isn't installed on this computer. Install it and try again.";
  }
  if (reason === "unauthenticated") {
    return "This computer isn't signed in to GitHub. Sign in under Source Control settings.";
  }
  if (reason === "rate-limited") {
    return RATE_LIMITED;
  }
  const lines = detail.split("\n").map((line) => line.trim());
  const answer = lines.flatMap((line) => GITHUB_ANSWER.exec(line)?.[1] ?? []).at(-1);
  if (answer === "Not Found")
    return "Couldn't find that on GitHub. Check your access and try again.";
  if (answer !== undefined) return answer.slice(0, MESSAGE_MAX_LENGTH);
  if (detail.includes("VcsProcessTimeoutError")) return TIMED_OUT[operation] ?? TIMED_OUT_READ;
  return UNREACHABLE.test(detail)
    ? "This computer can't reach GitHub. Check its connection and try again."
    : "The GitHub CLI stopped before GitHub answered. Try again.";
}

const toError = (operation: string) => (error: GitHubCli.GitHubCliError) => {
  const reason = failureReason(error);
  return new CiProviderError({
    operation,
    reason,
    detail: failureDetail(operation, reason, error.detail),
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
        }).pipe(
          Effect.andThen(
            new CiProviderError({
              operation,
              reason: "failed",
              detail: "GitHub sent an answer Threadlines can't read. Try again.",
            }),
          ),
        ),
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

  return CiProvider.of({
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
          : [`created=${encodeURIComponent(`>=${query.createdSince}`)}`]),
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

    listJobs: Effect.fn("GitHubCi.listJobs")(function* (repository, runId) {
      const { path } = yield* checked("listJobs", repository, [runId]);
      const jobs: CiJob[] = [];
      for (let page = 1; page <= MAX_JOB_PAGES; page += 1) {
        const raw = yield* read(
          "listJobs",
          repository,
          `${path}/actions/runs/${runId}/jobs?filter=latest&per_page=${JOBS_PER_PAGE}&page=${page}`,
          JOBS_JQ,
          RawJobsJson,
        );
        jobs.push(...raw.jobs.map(toJob));
        if (raw.jobs.length < JOBS_PER_PAGE || jobs.length >= raw.total) break;
      }
      return yield* Effect.forEach(jobs, withMessage(repository, path), { concurrency: 4 });
    }),

    jobLog: Effect.fn("GitHubCi.jobLog")(function* (repository, jobId): Effect.fn.Return<
      CiRawLog,
      CiProviderError
    > {
      const { path } = yield* checked("jobLog", repository, [jobId]);
      const logPath = `${path}/actions/jobs/${jobId}/logs`;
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
  });
});

export const layer = Layer.effect(CiProvider, make());
