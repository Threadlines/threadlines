/** Azure Pipelines through `az devops invoke`, so it uses the account the user already signed in with. */
import type { CiAccess, CiJob, CiRun, CiWorkflow } from "@threadlines/contracts";
import { formatSchemaError } from "@threadlines/shared/schemaJson";
import {
  buildAzureDevOpsOrganizationUrl,
  canonicalSourceControlHost,
} from "@threadlines/shared/sourceControl";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import { decodeAzureDevOpsRepositoryIdentityJson } from "../pullRequest/azureDevOpsPullRequest.ts";
import {
  AZURE_DEVOPS_BINARY_LIMIT_EXCEEDED_MARKER,
  AzureDevOpsCli,
  type AzureDevOpsCliError,
  type AzureDevOpsInvokeInput,
  isSafeForAzCommand,
} from "../sourceControl/AzureDevOpsCli.ts";
import {
  type AzureJob,
  type AzureRepository,
  belongsTo,
  canBeStarted,
  type FoundTitles,
  missingTitle,
  parsePipelineParameters,
  pipelineFile,
  plainBranch,
  RawBuild,
  RawBuildJson,
  RawCommit,
  RawDefinition,
  RawDefinitionJson,
  RawFileJson,
  RawListJson,
  RawLog,
  RawPermissionsJson,
  RawPullRequest,
  RawRef,
  RawRepositoryJson,
  RawStartedJson,
  RawTimelineJson,
  readEntries,
  runUrl,
  splitInputs,
  toJobs,
  toRun,
  variableInputs,
} from "./azureDevOpsCi.ts";
import {
  CiProviderError,
  type CiProviderErrorReason,
  type CiProviderRepository,
  type CiProviderShape,
  type CiRawLog,
  type CiRunsPage,
  sinceCreated,
} from "./CiProvider.ts";
import { CiRequests } from "./ciRequestBudget.ts";
import { decodeUrlPart, hostFailure, splitRef, unreadableAnswer } from "./ciShared.ts";

const KIND = "azure-devops";
const HOST = "dev.azure.com";
const API_VERSION = "7.1";

/** 100 builds are 0.5 MB, and a big run's timeline 1.5 MB, before `az` indents them. */
const OUTPUT_MAX_BYTES = 32_000_000;
const PERMISSION_TIMEOUT_MS = 15_000;
const WRITE_TIMEOUT_MS = 60_000;
const LOG_TIMEOUT_MS = 60_000;
/** How much of a log is kept, and the most that is read into memory to get there. */
const LOG_MAX_BYTES = 2_000_000;
const LOG_READ_MAX_BYTES = 8_000_000;
/** How many of its last lines to ask for when a log is larger than that. */
const LOG_TAIL_LINES = [20_000, 5_000, 1_000];

const MAX_PIPELINES = 200;
const MAX_BRANCHES = 100;
const MAX_TAGS = 100;
/** Azure lists tags by name only, so more are read to find the newest versions among them. */
const TAGS_READ = 500;
const PULL_REQUESTS_READ = 100;

const MINUTE_MS = 60_000;
const REPOSITORY_KEEP_MS = 10 * MINUTE_MS;
const TITLE_KEEP_MS = 10 * MINUTE_MS;
const FILE_KEEP_MS = 5 * MINUTE_MS;

const BUILD_PERMISSIONS = "33344d9c-fc72-4d6f-aba5-fa317101a7e9";
const QUEUE_BUILDS = 128;
const GIT_PERMISSIONS = "2e9eb7ed-3c0a-47d4-87c1-0ffdd275fd87";
const MANAGE_PERMISSIONS = 8192;

const ID_PATTERN = /^[0-9]{1,20}$/u;
const GUID_PATTERN = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu;
/** What Azure allows in a project's or a repository's name, near enough to keep a path in one piece. */
const NAME_PATTERN = /^(?![.-]+$)[^\p{Cc}\\/:*?"<>|#{}]{1,256}$/u;

const decodePermissions = Schema.decodeUnknownEffect(RawPermissionsJson);

const taggedCause = (error: AzureDevOpsCliError): { readonly _tag: string } | null => {
  const { cause } = error;
  return typeof cause === "object" &&
    cause !== null &&
    "_tag" in cause &&
    typeof cause._tag === "string"
    ? { _tag: cause._tag }
    : null;
};

/**
 * What `az` printed. The error's own `detail` can blame the sign-in or the
 * extension for a word in the command or the folder, so the process's is read.
 */
function printedBy(error: AzureDevOpsCliError): string {
  const { cause } = error;
  if (taggedCause(error) === null) return error.detail;
  return typeof cause === "object" &&
    cause !== null &&
    "detail" in cause &&
    typeof cause.detail === "string"
    ? cause.detail
    : "";
}

const MISSING_TOOL =
  /not available on path|command not found|requires the extension|requires the .azure-devops. extension|'devops' is (?:misspelled|not)/iu;
const RATE_LIMITED = /TF400733|rate limit|too many requests|exceeding usage/iu;
const NOT_FOUND =
  /TF401019|TF401174|TF200016|VS800075|does not exist|(?:could|was) not (?:be )?found/iu;
const SIGNED_OUT =
  /TF400813|requires user authentication|az login|az devops login|not logged in|not authenticated|AADSTS\d+/iu;
const FORBIDDEN =
  /access denied|TF401027|TF50309|TF215106|needs? .{1,80}permission|not have permission/iu;
/** Only what says that no connection was made: after that a write may have arrived. */
const UNREACHABLE =
  /max retries exceeded|failed to establish a new connection|name or service not known|nodename nor servname|getaddrinfo|connection refused|network is unreachable/iu;

function failureReason(error: AzureDevOpsCliError, printed: string): CiProviderErrorReason {
  if (taggedCause(error)?._tag === "VcsProcessSpawnError" || MISSING_TOOL.test(printed)) {
    return "missing-tool";
  }
  switch (/returned an? (\d{3}) status code/u.exec(printed)?.[1]) {
    case "401":
      return "unauthenticated";
    case "403":
      return "forbidden";
    case "404":
      return "not-found";
    case "429":
      return "rate-limited";
  }
  if (RATE_LIMITED.test(printed)) return "rate-limited";
  // "... does not exist or you do not have permissions" is how Azure says 404.
  if (NOT_FOUND.test(printed)) return "not-found";
  if (SIGNED_OUT.test(printed)) return "unauthenticated";
  return FORBIDDEN.test(printed) ? "forbidden" : "failed";
}

/**
 * Sentences only Azure DevOps itself writes. `az` prints its own complaints the
 * same way, and those can hold a local path or an argument.
 */
const AZURE_ANSWER =
  /^ERROR: ((?:(?:TF|VS)\d{4,}: |The requested build \d+ |Build pipeline \d+ |A value for the '|The '[^']+' parameter |Unexpected parameter '|You can't set the following variables|Could not queue the build|A service connection with name |\/[^\s()]+ \(Line: \d+, Col: \d+\): ).+)$/mu;

const toError =
  (operation: string) =>
  (error: AzureDevOpsCliError): CiProviderError => {
    const printed = printedBy(error);
    return hostFailure({
      operation,
      kind: KIND,
      host: HOST,
      reason: failureReason(error, printed),
      answer: AZURE_ANSWER.exec(printed)?.[1] ?? null,
      silence:
        taggedCause(error)?._tag === "VcsProcessTimeoutError"
          ? "timed-out"
          : UNREACHABLE.test(printed)
            ? "unreachable"
            : null,
    });
  };

/** Keeps the newest entries, each until its time. */
function makeMemory<V>(max: number) {
  const entries = new Map<string, { readonly value: V; readonly until: number }>();
  return {
    get: (key: string, now: number): V | undefined => {
      const entry = entries.get(key);
      return entry !== undefined && entry.until > now ? entry.value : undefined;
    },
    set: (key: string, value: V, until = Number.POSITIVE_INFINITY) => {
      entries.delete(key);
      entries.set(key, { value, until });
      for (const oldest of entries.keys()) {
        if (entries.size <= max) break;
        entries.delete(oldest);
      }
    },
    clear: () => entries.clear(),
  };
}

type InvokeInput = Pick<
  AzureDevOpsInvokeInput,
  "area" | "resource" | "routeParameters" | "queryParameters" | "body" | "timeoutMs"
> & { readonly method?: AzureDevOpsInvokeInput["method"] };

export const make = Effect.fn("makeAzureDevOpsCiProvider")(function* () {
  const azure = yield* AzureDevOpsCli;
  const budget = yield* CiRequests;

  const repositories = makeMemory<AzureRepository>(64);
  /** Builds seen to be the repository's own. A build never moves to another one. */
  const ownBuilds = makeMemory<true>(5_000);
  /** For one list, what opens its second page, its third and so on. */
  const pageTokens = makeMemory<ReadonlyArray<string>>(50);
  /** Null for one Azure didn't find. */
  const commitTitles = makeMemory<string | null>(2_000);
  const pullRequests = makeMemory<{ readonly title: string; readonly branch: string } | null>(
    1_000,
  );
  const files = makeMemory<string | null>(200);
  const jobLogs = makeMemory<ReadonlyMap<string, AzureJob>>(200);

  const note = (repository: CiProviderRepository) =>
    Clock.currentTimeMillis.pipe(
      Effect.map((now) => budget.note(canonicalSourceControlHost(repository.host) ?? HOST, now)),
    );

  const refused = (operation: string, detail: string) =>
    new CiProviderError({ operation, reason: "not-found", detail });

  const checkIds = (operation: string, ids: ReadonlyArray<string>) =>
    ids.every((id) => ID_PATTERN.test(id))
      ? Effect.void
      : Effect.fail(
          refused(
            operation,
            "That isn't a valid Azure DevOps run or pipeline. Reload the page and try again.",
          ),
        );

  const decode = <S extends Schema.Codec<unknown, string>>(
    operation: string,
    schema: S,
    stdout: string,
  ) =>
    // `az` prints nothing at all for an answer without a body.
    Schema.decodeUnknownEffect(schema)(stdout.trim() || "null").pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Azure DevOps' CI answer could not be read", {
          operation,
          detail: formatSchemaError(cause),
        }).pipe(Effect.andThen(unreadableAnswer(operation, KIND, HOST))),
      ),
    );

  const call = Effect.fnUntraced(function* (
    operation: string,
    repository: CiProviderRepository,
    organization: string,
    input: InvokeInput,
  ) {
    // Branches, files and searches: whoever can push a branch picks its name.
    if (!Object.values(input.queryParameters ?? {}).every((value) => isSafeForAzCommand(value))) {
      return yield* new CiProviderError({
        operation,
        reason: "failed",
        detail:
          "The Azure CLI on Windows can't use a name with \" or % in it. Open this on Azure DevOps instead.",
      });
    }
    yield* note(repository);
    return yield* azure
      .invoke({
        operation: `ci.${operation}`,
        cwd: repository.cwd,
        organization,
        apiVersion: API_VERSION,
        method: "GET",
        maxOutputBytes: OUTPUT_MAX_BYTES,
        ...input,
      })
      .pipe(Effect.mapError(toError(operation)));
  });

  const read = <S extends Schema.Codec<unknown, string>>(
    operation: string,
    repository: CiProviderRepository,
    organization: string,
    schema: S,
    input: InvokeInput,
  ) =>
    call(operation, repository, organization, input).pipe(
      Effect.flatMap((output) => decode(operation, schema, output.stdout)),
    );

  /** A project recorded by its repository's name alone: the checkout's remote says the rest. */
  const readFullPath = Effect.fnUntraced(function* (
    operation: string,
    repository: CiProviderRepository,
    parts: ReadonlyArray<string>,
  ) {
    if (!isSafeForAzCommand(parts.at(-1) ?? "")) return [];
    yield* note(repository);
    const output = yield* azure
      .execute({
        cwd: repository.cwd,
        args: [
          "repos",
          "show",
          "--detect",
          "true",
          `--repository=${parts.at(-1)}`,
          "--only-show-errors",
          "--output",
          "json",
        ],
      })
      .pipe(Effect.mapError(toError(operation)));
    const found = decodeAzureDevOpsRepositoryIdentityJson(output.stdout.trim());
    if (Result.isFailure(found)) return yield* unreadableAnswer(operation, KIND, HOST);
    const { organization, project, repository: name } = found.success;
    const isSameProject =
      parts.length < 2 || project?.toLowerCase() === parts.at(-2)?.toLowerCase();
    return isSameProject ? [organization ?? "", project ?? "", name ?? ""] : [];
  });

  const resolve = Effect.fnUntraced(function* (
    operation: string,
    repository: CiProviderRepository,
    fresh = false,
  ) {
    const invalid = refused(
      operation,
      "That isn't a valid Azure DevOps repository. Reload the page and try again.",
    );
    const given = repository.repository.split("/").map((part) => decodeUrlPart(part).trim());
    if (given.length > 3 || !given.every((part) => NAME_PATTERN.test(part))) return yield* invalid;
    const isFull = given.length === 3;
    const key = [isFull ? "" : repository.cwd, ...given].join("/").toLowerCase();
    const known = repositories.get(key, yield* Clock.currentTimeMillis);
    if (known !== undefined && !fresh) return known;

    const parts = isFull ? given : yield* readFullPath(operation, repository, given);
    const [organization = "", project = "", name = ""] = parts;
    const organizationUrl = buildAzureDevOpsOrganizationUrl(organization);
    if (
      organizationUrl === null ||
      parts.length !== 3 ||
      !NAME_PATTERN.test(project) ||
      !NAME_PATTERN.test(name)
    ) {
      return yield* invalid;
    }
    const raw = yield* read(operation, repository, organizationUrl, RawRepositoryJson, {
      area: "git",
      resource: "repositories",
      // `az` puts these into the address as they are.
      routeParameters: {
        project: encodeURIComponent(project),
        repositoryId: encodeURIComponent(name),
      },
    });
    if (!GUID_PATTERN.test(raw.id) || !GUID_PATTERN.test(raw.project.id)) {
      return yield* unreadableAnswer(operation, KIND, HOST);
    }
    const target: AzureRepository = {
      id: raw.id,
      projectId: raw.project.id,
      projectName: raw.project.name,
      organization,
      organizationUrl,
      path: `${organization}/${raw.project.name}/${raw.name}`,
      defaultBranch: plainBranch(raw.defaultBranch?.trim() ?? "") || null,
    };
    repositories.set(key, target, (yield* Clock.currentTimeMillis) + REPOSITORY_KEEP_MS);
    return target;
  });

  const inRepository = (target: AzureRepository) => ({
    project: target.projectId,
    repositoryId: target.id,
  });

  /** Whether the account has a permission; null when Azure doesn't say, as with a token sign-in. */
  const readPermission = (
    repository: CiProviderRepository,
    target: AzureRepository,
    namespace: string,
    bit: number,
    token: string,
  ) =>
    // `az devops invoke` can't reach this API: Azure doesn't list its area.
    note(repository).pipe(
      Effect.andThen(
        azure.rest({
          operation: "ci.access",
          cwd: repository.cwd,
          method: "get",
          url: `${target.organizationUrl}/_apis/permissions/${namespace}/${bit}?tokens=${encodeURIComponent(token)}&api-version=${API_VERSION}`,
          timeoutMs: PERMISSION_TIMEOUT_MS,
        }),
      ),
      Effect.flatMap((output) => decodePermissions(output.stdout.trim())),
      Effect.map(({ value }) => value[0] ?? null),
      Effect.orElseSucceed(() => null),
    );

  const buildKey = (target: AzureRepository, runId: string) => `${target.id}/${runId}`;

  /** A build by its number, which counts for the whole project: only one of this repository. */
  const readBuild = Effect.fnUntraced(function* (
    operation: string,
    repository: CiProviderRepository,
    target: AzureRepository,
    runId: string,
  ) {
    const build = yield* read(operation, repository, target.organizationUrl, RawBuildJson, {
      area: "build",
      resource: "builds",
      routeParameters: { project: target.projectId, buildId: runId },
    });
    if (!belongsTo(build.repository, target)) {
      return yield* refused(
        operation,
        "That run belongs to another repository. Reload the page and try again.",
      );
    }
    ownBuilds.set(buildKey(target, runId), true);
    return build;
  });

  const checkBuild = Effect.fnUntraced(function* (
    operation: string,
    repository: CiProviderRepository,
    target: AzureRepository,
    runId: string,
  ) {
    const known = ownBuilds.get(buildKey(target, runId), yield* Clock.currentTimeMillis);
    if (known === undefined) yield* readBuild(operation, repository, target, runId);
  });

  /** A pipeline, numbered like the builds are: only one of this repository. */
  const readDefinition = Effect.fnUntraced(function* (
    operation: string,
    repository: CiProviderRepository,
    target: AzureRepository,
    workflowId: string,
  ) {
    const definition = yield* read(
      operation,
      repository,
      target.organizationUrl,
      RawDefinitionJson,
      {
        area: "build",
        resource: "definitions",
        routeParameters: { project: target.projectId, definitionId: workflowId },
      },
    );
    return belongsTo(definition.repository, target)
      ? definition
      : yield* refused(
          operation,
          "That pipeline belongs to another repository. Reload the page and try again.",
        );
  });

  /** The commit and pull request titles that some builds leave out, in one request for each kind. */
  const findTitles = Effect.fnUntraced(function* (
    repository: CiProviderRepository,
    target: AzureRepository,
    builds: ReadonlyArray<RawBuild>,
  ) {
    const now = yield* Clock.currentTimeMillis;
    const key = (name: string | number) => `${target.id}/${name}`;
    const missing = builds.flatMap((build) => missingTitle(build) ?? []);
    const commits = new Set(
      missing.flatMap((title) =>
        "commit" in title && commitTitles.get(key(title.commit), now) === undefined
          ? [title.commit]
          : [],
      ),
    );
    const numbers = new Set(
      missing.flatMap((title) =>
        "pullRequest" in title && pullRequests.get(key(title.pullRequest), now) === undefined
          ? [title.pullRequest]
          : [],
      ),
    );
    const readCommits = read("listRuns", repository, target.organizationUrl, RawListJson, {
      area: "git",
      resource: "commitsBatch",
      method: "POST",
      routeParameters: inRepository(target),
      body: { ids: [...commits] },
    }).pipe(
      Effect.map((list) => readEntries(RawCommit, list.value)),
      // A run still has its pipeline's name.
      Effect.orElseSucceed((): ReadonlyArray<typeof RawCommit.Type> => []),
      Effect.map((found) => {
        for (const sha of commits) commitTitles.set(key(sha), null, now + TITLE_KEEP_MS);
        for (const commit of found) commitTitles.set(key(commit.commitId), commit.comment);
      }),
    );
    const readPullRequests = read("listRuns", repository, target.organizationUrl, RawListJson, {
      area: "git",
      resource: "pullRequests",
      routeParameters: inRepository(target),
      queryParameters: {
        "searchCriteria.repositoryId": target.id,
        "searchCriteria.status": "all",
        $top: String(PULL_REQUESTS_READ),
      },
    }).pipe(
      Effect.map((list) => readEntries(RawPullRequest, list.value)),
      Effect.orElseSucceed((): ReadonlyArray<typeof RawPullRequest.Type> => []),
      Effect.map((found) => {
        const until = now + TITLE_KEEP_MS;
        for (const number of numbers) pullRequests.set(key(number), null, until);
        for (const { pullRequestId, title, sourceRefName } of found) {
          const branch = plainBranch(sourceRefName ?? "");
          pullRequests.set(key(pullRequestId), { title, branch }, until);
        }
      }),
    );
    yield* Effect.all(
      [
        commits.size === 0 ? Effect.void : readCommits,
        numbers.size === 0 ? Effect.void : readPullRequests,
      ],
      { concurrency: 2 },
    );
    return {
      commit: (sha) => commitTitles.get(key(sha), now) ?? null,
      pullRequest: (number) => pullRequests.get(key(number), now) ?? null,
    } satisfies FoundTitles;
  });

  const readJobs = Effect.fnUntraced(function* (
    operation: string,
    repository: CiProviderRepository,
    target: AzureRepository,
    runId: string,
  ) {
    yield* checkBuild(operation, repository, target, runId);
    const timeline = yield* read(operation, repository, target.organizationUrl, RawTimelineJson, {
      area: "build",
      resource: "timeline",
      routeParameters: { project: target.projectId, buildId: runId },
    });
    const jobs = toJobs(timeline?.records ?? [], runUrl(target, runId));
    jobLogs.set(buildKey(target, runId), new Map(jobs.map((entry) => [entry.job.id, entry])));
    return jobs;
  });

  /** The end of a log. Its lines can be asked for by number, so a huge one is not read whole. */
  const readLog = Effect.fnUntraced(function* (
    repository: CiProviderRepository,
    target: AzureRepository,
    runId: string,
    logId: number,
  ) {
    const lines = (from: number | null) =>
      note(repository).pipe(
        Effect.andThen(
          azure.invokeBinary({
            operation: "ci.jobLog",
            cwd: repository.cwd,
            organization: target.organizationUrl,
            area: "build",
            resource: "logs",
            method: "GET",
            apiVersion: API_VERSION,
            routeParameters: {
              project: target.projectId,
              buildId: runId,
              logId: String(logId),
            },
            ...(from === null ? {} : { queryParameters: { startLine: String(from) } }),
            acceptMediaType: "text/plain",
            timeoutMs: LOG_TIMEOUT_MS,
            maxBytes: LOG_READ_MAX_BYTES,
          }),
        ),
        Effect.map((bytes) => ({ bytes, cut: from !== null })),
      );
    const isTooLong = (error: AzureDevOpsCliError) =>
      error.detail.includes(AZURE_DEVOPS_BINARY_LIMIT_EXCEEDED_MARKER);
    const readTail = Effect.gen(function* () {
      const logs = yield* read("jobLog", repository, target.organizationUrl, RawListJson, {
        area: "build",
        resource: "logs",
        routeParameters: { project: target.projectId, buildId: runId },
      });
      const count =
        readEntries(RawLog, logs.value).find((entry) => entry.id === logId)?.lineCount ?? 0;
      for (const wanted of LOG_TAIL_LINES) {
        if (count <= wanted) continue;
        const tail = yield* lines(count - wanted).pipe(
          Effect.catchIf(isTooLong, () => Effect.succeed(null)),
          Effect.mapError(toError("jobLog")),
        );
        if (tail !== null) return tail;
      }
      return yield* new CiProviderError({
        operation: "jobLog",
        reason: "failed",
        detail: "This log is too long to read here. Open the run on Azure DevOps to see it.",
      });
    });
    const { bytes, cut } = yield* lines(null).pipe(
      Effect.catch((error) =>
        isTooLong(error) ? readTail : Effect.fail(toError("jobLog")(error)),
      ),
    );
    if (bytes.length <= LOG_MAX_BYTES) return { text: bytes.toString("utf8"), truncated: cut };
    const end = bytes.subarray(bytes.length - LOG_MAX_BYTES);
    return { text: end.subarray(end.indexOf(0x0a) + 1).toString("utf8"), truncated: true };
  });

  const readRefs = (
    operation: string,
    repository: CiProviderRepository,
    target: AzureRepository,
    filter: string,
    options: { readonly contains?: string; readonly top: number },
  ) =>
    read(operation, repository, target.organizationUrl, RawListJson, {
      area: "git",
      resource: "refs",
      routeParameters: inRepository(target),
      queryParameters: {
        filter,
        ...(options.contains ? { filterContains: options.contains } : {}),
        $top: String(options.top),
      },
    }).pipe(
      Effect.map((list) => ({
        names: readEntries(RawRef, list.value).map((ref) => ref.name),
        hasMore: Boolean(list.continuation_token),
      })),
    );

  /** The full name of the branch, or else the tag, that is called exactly this. */
  const findRef = Effect.fnUntraced(function* (
    operation: string,
    repository: CiProviderRepository,
    target: AzureRepository,
    ref: string,
  ) {
    const wanted = splitRef(ref);
    const { name } = wanted;
    for (const kind of wanted.kind === null ? ["heads", "tags"] : [wanted.kind]) {
      // The filter matches the start of a name, and the whole name sorts first.
      const { names } = yield* readRefs(operation, repository, target, `${kind}/${name}`, {
        top: MAX_BRANCHES,
      });
      const full = `refs/${kind}/${name}`;
      if (names.includes(full)) return full;
    }
    return null;
  });

  /** A file on the default branch; null when it isn't there. */
  const readFile = Effect.fnUntraced(function* (
    repository: CiProviderRepository,
    target: AzureRepository,
    branch: string,
    path: string,
  ) {
    // One pipeline's odd file name must not hide the others.
    if (!isSafeForAzCommand(path)) return null;
    const key = JSON.stringify([target.id, branch, path]);
    const known = files.get(key, yield* Clock.currentTimeMillis);
    if (known !== undefined) return known;
    const text = yield* read("listWorkflows", repository, target.organizationUrl, RawFileJson, {
      area: "git",
      resource: "items",
      routeParameters: inRepository(target),
      queryParameters: {
        path,
        includeContent: "true",
        $format: "json",
        "versionDescriptor.version": branch,
        "versionDescriptor.versionType": "branch",
      },
    }).pipe(
      Effect.map((file) => file.content ?? null),
      Effect.catchIf(
        (error) => error.reason === "not-found",
        () => Effect.succeed(null),
      ),
    );
    files.set(key, text, (yield* Clock.currentTimeMillis) + FILE_KEEP_MS);
    return text;
  });

  const noLog = (what: string) =>
    new CiProviderError({
      operation: "jobLog",
      reason: "log-not-ready",
      detail: `Azure DevOps has no log for this ${what}. It may not have run, or the log may have expired.`,
    });

  const provider: CiProviderShape = {
    kind: KIND,
    events: { pullRequests: ["pull_request"], releases: [] },
    logsPerStep: true,

    access: Effect.fn("AzureDevOpsCi.access")(function* (repository): Effect.fn.Return<
      CiAccess,
      CiProviderError
    > {
      const target = yield* resolve("access", repository, true);
      const [mayQueue, mayManage] = yield* Effect.all(
        [
          readPermission(repository, target, BUILD_PERMISSIONS, QUEUE_BUILDS, target.projectId),
          readPermission(
            repository,
            target,
            GIT_PERMISSIONS,
            MANAGE_PERMISSIONS,
            `repoV2/${target.projectId}/${target.id}`,
          ),
        ],
        { concurrency: 2 },
      );
      return {
        // Azure still decides on every call, so not knowing takes no buttons away.
        canWrite: mayQueue ?? true,
        canAdminister: mayManage ?? false,
        defaultBranch: target.defaultBranch ?? "main",
        runActions: ["cancel", "rerun-failed"],
      };
    }),

    listRuns: Effect.fn("AzureDevOpsCi.listRuns")(
      function* (repository, access, query): Effect.fn.Return<CiRunsPage, CiProviderError> {
        yield* checkIds("listRuns", query.workflowId === undefined ? [] : [query.workflowId]);
        const target = yield* resolve("listRuns", repository);
        // Azure refuses a start time beside a result, so failures are cut off here instead.
        const cutOff = query.failedOnly === true ? query.createdSince : undefined;
        const search = {
          repositoryId: target.id,
          repositoryType: "TfsGit",
          queryOrder: "queueTimeDescending",
          $top: String(query.perPage),
          ...(query.workflowId === undefined ? {} : { definitions: query.workflowId }),
          ...(query.branch === undefined ? {} : { branchName: `refs/heads/${query.branch}` }),
          ...(query.event === "pull_request" ? { reasonFilter: "pullRequest" } : {}),
          ...(query.failedOnly === true ? { resultFilter: "failed" } : {}),
          ...(query.createdSince === undefined || cutOff !== undefined
            ? {}
            : { minTime: query.createdSince }),
        };
        const key = JSON.stringify(search);
        const known = pageTokens.get(key, yield* Clock.currentTimeMillis) ?? [];
        // Azure opens a page only with what the one before it said, so a page nobody led to is walked to.
        let page = Math.min(query.page, known.length + 1);
        const tokens = known.slice(0, page - 1);
        while (true) {
          const token = tokens.at(-1);
          const list = yield* read("listRuns", repository, target.organizationUrl, RawListJson, {
            area: "build",
            resource: "builds",
            routeParameters: { project: target.projectId },
            queryParameters: {
              ...search,
              ...(token === undefined ? {} : { continuationToken: token }),
            },
          });
          const next = list.continuation_token || null;
          if (next !== null) tokens.push(next);
          pageTokens.set(key, tokens);
          if (page < query.page) {
            if (next === null) return { runs: [], hasMore: false };
            page += 1;
            continue;
          }
          const builds = readEntries(RawBuild, list.value).filter((build) =>
            belongsTo(build.repository, target),
          );
          for (const build of builds) ownBuilds.set(buildKey(target, String(build.id)), true);
          const titles = yield* findTitles(repository, target, builds);
          const { defaultBranch } = access;
          const runs = builds.map((build) =>
            toRun(build, { repository: target, defaultBranch, titles }),
          );
          return sinceCreated({ runs, hasMore: next !== null }, cutOff);
        }
      },
    ),

    getRun: Effect.fn("AzureDevOpsCi.getRun")(function* (
      repository,
      { defaultBranch },
      runId,
    ): Effect.fn.Return<CiRun, CiProviderError> {
      yield* checkIds("getRun", [runId]);
      const target = yield* resolve("getRun", repository);
      const build = yield* readBuild("getRun", repository, target, runId);
      const titles = yield* findTitles(repository, target, [build]);
      return toRun(build, { repository: target, defaultBranch, titles });
    }),

    listJobs: Effect.fn("AzureDevOpsCi.listJobs")(function* (repository, runId): Effect.fn.Return<
      ReadonlyArray<CiJob>,
      CiProviderError
    > {
      yield* checkIds("listJobs", [runId]);
      const target = yield* resolve("listJobs", repository);
      return (yield* readJobs("listJobs", repository, target, runId)).map(({ job }) => job);
    }),

    jobLog: Effect.fn("AzureDevOpsCi.jobLog")(function* (
      repository,
      { runId, job, stepNumber },
    ): Effect.fn.Return<CiRawLog, CiProviderError> {
      yield* checkIds("jobLog", [runId, job.id]);
      const target = yield* resolve("jobLog", repository);
      yield* checkBuild("jobLog", repository, target, runId);
      const isStep = stepNumber !== undefined;
      const what = isStep ? "step" : "job";
      const logIdOf = (entry: AzureJob | undefined) =>
        (isStep ? entry?.stepLogIds.get(stepNumber) : entry?.logId) ?? null;
      const known = jobLogs.get(buildKey(target, runId), yield* Clock.currentTimeMillis);
      const logId =
        logIdOf(known?.get(job.id)) ??
        logIdOf(
          (yield* readJobs("jobLog", repository, target, runId)).find(
            (entry) => entry.job.id === job.id,
          ),
        );
      if (logId === null) return yield* noLog(what);
      const log = yield* readLog(repository, target, runId, logId).pipe(
        Effect.mapError((error) => (error.reason === "not-found" ? noLog(what) : error)),
      );
      // Azure answers with nothing, not with an error, for a log it no longer has.
      return log.text.trim() === "" ? yield* noLog(what) : { ...log, isStep };
    }),

    listWorkflows: Effect.fn("AzureDevOpsCi.listWorkflows")(function* (
      repository,
      { defaultBranch },
    ): Effect.fn.Return<ReadonlyArray<CiWorkflow>, CiProviderError> {
      const target = yield* resolve("listWorkflows", repository);
      const list = yield* read("listWorkflows", repository, target.organizationUrl, RawListJson, {
        area: "build",
        resource: "definitions",
        routeParameters: { project: target.projectId },
        queryParameters: {
          repositoryId: target.id,
          repositoryType: "TfsGit",
          includeAllProperties: "true",
          queryOrder: "definitionNameAscending",
          $top: String(MAX_PIPELINES),
        },
      });
      const definitions = readEntries(RawDefinition, list.value).filter(
        (definition) => belongsTo(definition.repository, target) && canBeStarted(definition),
      );
      const found = yield* Effect.forEach(
        definitions,
        (definition) =>
          Effect.gen(function* () {
            const file = pipelineFile(definition);
            const text =
              file === null ? "" : yield* readFile(repository, target, defaultBranch, file);
            const parameters = text === null ? null : parsePipelineParameters(text);
            if (parameters === null) return [];
            const name = definition.name?.trim() || file || String(definition.id);
            const workflow: CiWorkflow = {
              id: String(definition.id),
              name,
              path: file ?? name,
              inputs: [...parameters, ...variableInputs(definition)],
            };
            return [workflow];
          }),
        { concurrency: 4 },
      );
      return found.flat();
    }),

    listRefs: Effect.fn("AzureDevOpsCi.listRefs")(function* (repository, query) {
      const target = yield* resolve("listRefs", repository);
      const [heads, tags] = yield* Effect.all(
        [
          readRefs("listRefs", repository, target, "heads/", {
            contains: query,
            top: MAX_BRANCHES,
          }),
          readRefs("listRefs", repository, target, "tags/", { contains: query, top: TAGS_READ }),
        ],
        { concurrency: 2 },
      );
      const hasMore = heads.hasMore || tags.hasMore || tags.names.length > MAX_TAGS;
      const isListed = [...heads.names, ...tags.names].some((name) => plainBranch(name) === query);
      const exact =
        query !== "" && hasMore && !isListed
          ? yield* findRef("listRefs", repository, target, query)
          : null;
      const plain = (prefix: string, found: ReadonlyArray<string>) =>
        (exact?.startsWith(prefix) ? [exact, ...found] : found).map(plainBranch);
      const leadWith = (first: ReadonlyArray<string | null>, names: ReadonlyArray<string>) => [
        ...new Set([
          ...first.flatMap((name) => names.find((other) => other === name) ?? []),
          ...names,
        ]),
      ];
      const newestFirst = tags.names.toSorted((left, right) =>
        right.localeCompare(left, "en", { numeric: true }),
      );
      return {
        // Azure lists by name and gives no dates.
        branches: leadWith([query, target.defaultBranch], plain("refs/heads/", heads.names)),
        tags: leadWith([query], plain("refs/tags/", newestFirst)).slice(0, MAX_TAGS),
        hasMore,
      };
    }),

    dispatch: Effect.fn("AzureDevOpsCi.dispatch")(function* (repository, input) {
      yield* checkIds("dispatch", [input.workflowId]);
      // Until the run is asked for, a timeout started nothing, so these reads go by another name.
      const target = yield* resolve("readWorkflow", repository);
      const definition = yield* readDefinition(
        "readWorkflow",
        repository,
        target,
        input.workflowId,
      );
      const refName = yield* findRef("readWorkflow", repository, target, input.ref);
      if (refName === null) {
        return yield* refused(
          "dispatch",
          `This repository has no branch or tag named ${input.ref}. Check the name and try again.`,
        );
      }
      const { parameters, variables } = splitInputs(input.inputs);
      const start: InvokeInput =
        pipelineFile(definition) === null
          ? {
              area: "build",
              resource: "builds",
              routeParameters: { project: target.projectId },
              body: {
                definition: { id: definition.id },
                sourceBranch: refName,
                parameters: JSON.stringify(variables),
              },
            }
          : {
              area: "pipelines",
              resource: "runs",
              routeParameters: { project: target.projectId, pipelineId: String(definition.id) },
              body: {
                resources: { repositories: { self: { refName } } },
                templateParameters: parameters,
                variables: Object.fromEntries(
                  Object.entries(variables).map(([name, value]) => [name, { value }]),
                ),
              },
            };
      const output = yield* call("dispatch", repository, target.organizationUrl, {
        ...start,
        method: "POST",
        timeoutMs: WRITE_TIMEOUT_MS,
      });
      // It has started by now, so an answer we can't read must not look like a failure.
      return yield* decode("dispatch", RawStartedJson, output.stdout).pipe(
        Effect.map(({ id }) => String(id)),
        Effect.orElseSucceed(() => null),
      );
    }),

    runAction: Effect.fn("AzureDevOpsCi.runAction")(function* (repository, runId, action) {
      yield* checkIds("runAction", [runId]);
      if (action === "rerun-all") {
        return yield* new CiProviderError({
          operation: "runAction",
          reason: "failed",
          detail:
            "Azure DevOps can't re-run all jobs. Re-run the failed jobs or start the pipeline again.",
        });
      }
      const target = yield* resolve("getRun", repository);
      yield* readBuild("getRun", repository, target, runId);
      yield* call("runAction", repository, target.organizationUrl, {
        area: "build",
        resource: "builds",
        method: "PATCH",
        routeParameters: { project: target.projectId, buildId: runId },
        ...(action === "cancel"
          ? { body: { status: "cancelling" } }
          : { queryParameters: { retry: "true" }, body: {} }),
        timeoutMs: WRITE_TIMEOUT_MS,
      });
    }),

    invalidateAuthCaches: Effect.sync(() => {
      repositories.clear();
      ownBuilds.clear();
      pageTokens.clear();
      commitTitles.clear();
      pullRequests.clear();
      files.clear();
      jobLogs.clear();
    }),
  };
  return provider;
});
