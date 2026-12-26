/** Bitbucket Pipelines over HTTP, with the token saved under Source Control settings. */
import type { CiJob } from "@threadlines/contracts";
import { formatSchemaError } from "@threadlines/shared/schemaJson";
import { canonicalSourceControlHost } from "@threadlines/shared/sourceControl";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as BitbucketApi from "../sourceControl/BitbucketApi.ts";
import {
  branchHeadEntries,
  customPipelines,
  type FoundRefs,
  markFailures,
  permissionEntries,
  PIPELINES_FILE,
  type PipelineSelector,
  RawPageJson,
  RawPipelineIdJson,
  RawRepositoryJson,
  RawRunJson,
  RawStartedJson,
  type RawStep,
  refEntries,
  RUN_FIELDS,
  runEntries,
  selectorFilter,
  selectorOf,
  selectorsIn,
  STEP_FIELDS,
  stepEntries,
  toJob,
  toRefs,
  toRun,
  workflowIdOf,
} from "./bitbucketCi.ts";
import { ciIdFromUuid } from "./ciIds.ts";
import {
  CiProviderError,
  type CiProviderErrorReason,
  type CiProviderRepository,
  type CiProviderShape,
  type CiRunsPage,
  sinceCreated,
} from "./CiProvider.ts";
import { CiRequests } from "./ciRequestBudget.ts";
import { hostFailure, httpSilence, splitRef, unreadableAnswer } from "./ciShared.ts";

const HOST = "bitbucket.org";
/** How many requests Bitbucket allows an account in an hour. */
const HOURLY_REQUESTS = 1_000;
const MAX_PAGE_SIZE = 100;
/** 1,000 steps. */
const MAX_STEP_PAGES = 10;
const TAGS_SHOWN = 30;
const LOG_MAX_BYTES = 2_000_000;
const FILE_MAX_BYTES = 2_000_000;
const TIMEOUT_MS = 30_000;
const LOG_TIMEOUT_MS = 60_000;
/** The workflows whose selector is remembered, over all repositories. */
const MAX_SELECTORS = 2_000;

const WORKSPACE_PATTERN = /^[A-Za-z0-9_-]+$/u;
const NAME_PATTERN = /^[A-Za-z0-9._-]+$/u;
const ID_PATTERN = /^[0-9]{1,20}$/u;

const ACTIONS = ["cancel"] as const;
/** When it is unknown the buttons stay, and Bitbucket decides. */
const MAY_WRITE: ReadonlySet<string> = new Set(["admin", "write", "unknown"]);

function failureReason(status: number | undefined): CiProviderErrorReason {
  switch (status) {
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

const decodeRefusal = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({ error: Schema.Struct({ message: Schema.String, detail: Schema.Unknown }) }),
  ),
);
const decodeRefusalMessage = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ error: Schema.Struct({ message: Schema.String }) })),
);

/** Bitbucket's own sentence, when its answer has one. An error page or plain text is not. */
function hostAnswer({ detail }: BitbucketApi.BitbucketApiError): string | null {
  const body = /^Bitbucket returned HTTP \d{3}: ([\s\S]*)$/u.exec(detail)?.[1] ?? "";
  const full = Option.getOrNull(decodeRefusal(body));
  // The message is often no more than "Bad request", with the reason beside it.
  if (typeof full?.error.detail === "string" && full.error.detail.trim() !== "") {
    return full.error.detail;
  }
  const message = Option.getOrNull(decodeRefusalMessage(body))?.error.message.trim() ?? "";
  return message === "" || message === "Not found" || message === "Bad request" ? null : message;
}

const LACKS_SCOPE = /privilege scopes/iu;
const NEEDS_SCOPES =
  "Your Bitbucket token is missing a pipeline scope. Create one that also has read:pipeline:bitbucket and write:pipeline:bitbucket, and save it under Source Control settings.";

const toError =
  (operation: string, isWrite = false) =>
  (error: BitbucketApi.BitbucketApiError): CiProviderError => {
    const answer = hostAnswer(error);
    const silence = httpSilence(error, isWrite);
    return hostFailure({
      operation,
      kind: "bitbucket",
      host: HOST,
      reason: failureReason(error.status),
      answer:
        error.status === 403 && answer !== null && LACKS_SCOPE.test(answer)
          ? NEEDS_SCOPES
          : silence === null
            ? answer
            : null,
      silence,
    });
  };

const timedOut = (operation: string) =>
  hostFailure({ operation, kind: "bitbucket", host: HOST, reason: "failed", silence: "timed-out" });

/** A name inside one of Bitbucket's query strings. */
const quoted = (text: string) => `"${text.replace(/["\\]/gu, "\\$&")}"`;

const fieldsOf = (fields: ReadonlyArray<string>) =>
  `fields=next,${fields.map((field) => `values.${field}`).join(",")}`;

interface Target {
  readonly workspace: string;
  /** `workspace/name` */
  readonly name: string;
  readonly path: string;
}

export const make = Effect.fn("makeBitbucketCiProvider")(function* () {
  const bitbucket = yield* BitbucketApi.BitbucketApi;
  const budget = yield* CiRequests;
  /** Bitbucket filters by a pipeline's own name, which can't be read back from its id. */
  const selectors = new Map<string, PipelineSelector>();

  const checked = (
    operation: string,
    repository: CiProviderRepository,
    ids: ReadonlyArray<string>,
  ) =>
    Effect.suspend((): Effect.Effect<Target, CiProviderError> => {
      const [workspace = "", name = "", ...rest] = repository.repository.trim().split("/");
      const valid =
        canonicalSourceControlHost(repository.host) === HOST &&
        rest.length === 0 &&
        WORKSPACE_PATTERN.test(workspace) &&
        NAME_PATTERN.test(name) &&
        name !== "." &&
        name !== ".." &&
        ids.every((id) => ID_PATTERN.test(id));
      return valid
        ? Effect.succeed({
            workspace,
            name: `${workspace}/${name}`,
            path: `/repositories/${workspace}/${name}`,
          })
        : Effect.fail(
            new CiProviderError({
              operation,
              reason: "not-found",
              detail:
                "That isn't a valid Bitbucket repository or ID. Reload the page and try again.",
            }),
          );
    });

  const counted = Clock.currentTimeMillis.pipe(
    Effect.map((now) => budget.note(HOST, now, HOURLY_REQUESTS)),
  );

  const send = (operation: string, input: Parameters<typeof bitbucket.request>[0]) =>
    counted.pipe(
      Effect.andThen(bitbucket.request(input)),
      Effect.catchIf(
        // It was accepted, only the answer's text was lost.
        (error) =>
          input.method !== "GET" &&
          error.status !== undefined &&
          error.status >= 200 &&
          error.status < 300,
        ({ status }) => Effect.succeed({ status: status!, body: "" }),
      ),
      Effect.mapError(toError(operation, input.method !== "GET")),
      Effect.timeoutOrElse({
        duration: TIMEOUT_MS,
        orElse: () => Effect.fail(timedOut(operation)),
      }),
    );

  const decode = <S extends Schema.Codec<unknown, string>>(
    operation: string,
    schema: S,
    body: string,
  ) =>
    Schema.decodeUnknownEffect(schema)(body).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Bitbucket's CI answer could not be read", {
          operation,
          detail: formatSchemaError(cause),
        }).pipe(Effect.andThen(unreadableAnswer(operation, "bitbucket", HOST))),
      ),
    );

  const read = <S extends Schema.Codec<unknown, string>>(
    operation: string,
    path: string,
    schema: S,
  ) =>
    send(operation, { method: "GET", path }).pipe(
      Effect.flatMap(({ body }) => decode(operation, schema, body)),
    );

  const readText = (operation: string, path: string, maxBytes: number, timeoutMs: number) =>
    counted.pipe(
      Effect.andThen(bitbucket.readText({ path, maxBytes })),
      Effect.mapError(toError(operation)),
      Effect.timeoutOrElse({
        duration: timeoutMs,
        orElse: () => Effect.fail(timedOut(operation)),
      }),
    );

  const readDefaultBranch = (operation: string, { path }: Target) =>
    read(operation, `${path}?fields=mainbranch.name`, RawRepositoryJson).pipe(
      // An empty repository has none yet.
      Effect.map(({ mainbranch }) => mainbranch?.name?.trim() || "main"),
    );

  /** `bitbucket-pipelines.yml` on a branch; empty when there is none. */
  const readPipelinesFile = (operation: string, { path }: Target, branch: string) =>
    Effect.gen(function* () {
      // A branch with a slash in its name can't be part of the file's address.
      const [head] = branch.includes("/")
        ? branchHeadEntries(
            (yield* read(
              operation,
              `${path}/refs/branches?q=${encodeURIComponent(`name = ${quoted(branch)}`)}&fields=values.target.hash`,
              RawPageJson,
            )).values,
          )
        : [];
      const file = yield* readText(
        operation,
        `${path}/src/${encodeURIComponent(head?.target.hash ?? branch)}/${PIPELINES_FILE}`,
        FILE_MAX_BYTES,
        TIMEOUT_MS,
      ).pipe(
        Effect.catchIf(
          (error) => error.reason === "not-found",
          () => Effect.succeed({ text: "", truncated: false }),
        ),
      );
      return file.truncated ? yield* unreadableAnswer(operation, "bitbucket", HOST) : file.text;
    });

  const selectorKey = ({ name }: Target, workflowId: string) =>
    `${name.toLowerCase()}#${workflowId}`;
  const remember = (target: Target, found: ReadonlyArray<PipelineSelector>) => {
    for (const selector of found) {
      const key = selectorKey(target, workflowIdOf(selector));
      selectors.delete(key);
      selectors.set(key, selector);
    }
    for (const oldest of selectors.keys()) {
      if (selectors.size <= MAX_SELECTORS) break;
      selectors.delete(oldest);
    }
  };

  const readRuns = (target: Target, defaultBranch: string, search: ReadonlyArray<string>) =>
    read(
      "listRuns",
      `${target.path}/pipelines/?${["sort=-created_on", ...search, fieldsOf(RUN_FIELDS)].join("&")}`,
      RawPageJson,
    ).pipe(
      Effect.map(({ values, next }): CiRunsPage => {
        const entries = runEntries(values);
        remember(target, entries.map(selectorOf));
        return {
          runs: entries.map((run) => toRun(run, { repository: target.name, defaultBranch })),
          hasMore: Boolean(next),
        };
      }),
    );

  /** Known from an earlier list, or else looked for in the file and among the newest runs. */
  const findSelector = (target: Target, defaultBranch: string, workflowId: string) =>
    Effect.gen(function* () {
      const key = selectorKey(target, workflowId);
      if (!selectors.has(key)) {
        remember(target, selectorsIn(yield* readPipelinesFile("listRuns", target, defaultBranch)));
      }
      if (!selectors.has(key)) {
        yield* readRuns(target, defaultBranch, [`pagelen=${MAX_PAGE_SIZE}`]);
      }
      const selector = selectors.get(key);
      return (
        selector ??
        (yield* missing("listRuns", "Bitbucket no longer has this pipeline. Reload the page."))
      );
    });

  const missing = (operation: string, detail: string) =>
    new CiProviderError({ operation, reason: "not-found", detail });

  const readSteps = (operation: string, { path }: Target, runId: string) =>
    Effect.gen(function* () {
      const steps: RawStep[] = [];
      for (let page = 1; page <= MAX_STEP_PAGES; page += 1) {
        const { values, next } = yield* read(
          operation,
          `${path}/pipelines/${runId}/steps/?pagelen=${MAX_PAGE_SIZE}&page=${page}&${fieldsOf(STEP_FIELDS)}`,
          RawPageJson,
        );
        steps.push(...stepEntries(values));
        if (!next) break;
      }
      return steps;
    });

  /** Whether the account may push, and administer. A token that stands for no person can't say. */
  const readPermission = ({ workspace, name }: Target) =>
    read(
      "access",
      `/user/workspaces/${workspace}/permissions/repositories?q=${encodeURIComponent(`repository.full_name = ${quoted(name)}`)}`,
      RawPageJson,
    ).pipe(
      Effect.map(({ values }) => {
        const own = permissionEntries(values).find(
          ({ repository }) => repository.full_name.toLowerCase() === name.toLowerCase(),
        );
        return own?.permission ?? "none";
      }),
      Effect.catchIf(
        (error) => error.reason === "forbidden" || error.reason === "not-found",
        () => Effect.succeed("none"),
      ),
      Effect.catchIf(
        (error) => error.reason === "unauthenticated",
        () => Effect.succeed("signed-out"),
      ),
      // A workspace's or a repository's own token is refused here: what it may do is not known.
      Effect.flatMap((permission) =>
        permission !== "none"
          ? Effect.succeed(permission)
          : send("access", { method: "GET", path: "/user" }).pipe(
              Effect.as("none"),
              Effect.catchIf(
                (error) => error.reason === "forbidden",
                () => Effect.succeed("unknown"),
              ),
            ),
      ),
    );

  const findRefs = (
    { path }: Target,
    kind: "branches" | "tags",
    query: string,
    limit: number,
  ): Effect.Effect<FoundRefs, CiProviderError> =>
    Effect.gen(function* () {
      const list = (search: ReadonlyArray<string>) =>
        read(
          "listRefs",
          `${path}/refs/${kind}?${[...search, "fields=next,values.name"].join("&")}`,
          RawPageJson,
        );
      const { values, next } = yield* list([
        ...(query === "" ? [] : [`q=${encodeURIComponent(`name ~ ${quoted(query)}`)}`]),
        "sort=-target.date",
        `pagelen=${limit}`,
      ]);
      const names = refEntries(values).map(({ name }) => name);
      const hasMore = Boolean(next);
      if (query === "" || !hasMore || names.includes(query)) return { names, hasMore };
      // Newer names that only contain it can fill the page.
      const exact = yield* list([`q=${encodeURIComponent(`name = ${quoted(query)}`)}`]);
      return { names: [...refEntries(exact.values).map(({ name }) => name), ...names], hasMore };
    });

  const provider: CiProviderShape = {
    kind: "bitbucket",
    // Bitbucket can list the pipelines under `pull-requests`, but others run for a pull request too.
    events: { pullRequests: [], releases: [] },
    logsPerStep: false,
    history: { byTime: false, attempts: "counted", hasJobs: true },

    access: Effect.fn("BitbucketCi.access")(function* (repository) {
      const target = yield* checked("access", repository, []);
      const [defaultBranch, permission] = yield* Effect.all(
        [
          readDefaultBranch("access", target).pipe(Effect.result),
          readPermission(target).pipe(Effect.result),
        ],
        { concurrency: 2 },
      );
      if (defaultBranch._tag === "Failure") {
        // Without a token a private repository only looks as if it were gone.
        return yield* defaultBranch.failure.reason === "not-found" &&
        permission._tag === "Success" &&
        permission.success === "signed-out"
          ? hostFailure({
              operation: "access",
              kind: "bitbucket",
              host: HOST,
              reason: "unauthenticated",
            })
          : defaultBranch.failure;
      }
      if (permission._tag === "Failure") return yield* permission.failure;
      return {
        canWrite: MAY_WRITE.has(permission.success),
        canAdminister: permission.success === "admin",
        defaultBranch: defaultBranch.success,
        runActions: ACTIONS,
      };
    }),

    listRuns: Effect.fn("BitbucketCi.listRuns")(function* (repository, access, query) {
      const { workflowId } = query;
      const target = yield* checked(
        "listRuns",
        repository,
        workflowId === undefined ? [] : [workflowId],
      );
      const selector =
        workflowId === undefined
          ? null
          : yield* findSelector(target, access.defaultBranch, workflowId);
      const page = yield* readRuns(target, access.defaultBranch, [
        `pagelen=${Math.min(query.perPage, MAX_PAGE_SIZE)}`,
        `page=${query.page}`,
        ...(selector === null ? [] : selectorFilter(selector)),
        ...(query.branch === undefined
          ? []
          : [`target.branch=${encodeURIComponent(query.branch)}`]),
        ...(query.failedOnly === true ? ["status=FAILED", "status=ERROR"] : []),
      ]);
      const listed = sinceCreated(page, query.createdSince);
      return workflowId === undefined
        ? listed
        : { ...listed, runs: listed.runs.filter((run) => run.workflowId === workflowId) };
    }),

    getRun: Effect.fn("BitbucketCi.getRun")(function* (repository, access, runId) {
      const target = yield* checked("getRun", repository, [runId]);
      const raw = yield* read(
        "getRun",
        `${target.path}/pipelines/${runId}?fields=${RUN_FIELDS.join(",")}`,
        RawRunJson,
      );
      remember(target, [selectorOf(raw)]);
      return toRun(raw, { repository: target.name, defaultBranch: access.defaultBranch });
    }),

    listJobs: Effect.fn("BitbucketCi.listJobs")(function* (repository, runId) {
      const target = yield* checked("listJobs", repository, [runId]);
      const steps = yield* readSteps("listJobs", target, runId);
      return steps.flatMap((step): ReadonlyArray<CiJob> =>
        toJob(step, { repository: target.name, runId }),
      );
    }),

    jobLog: Effect.fn("BitbucketCi.jobLog")(function* (repository, { runId, job }) {
      const target = yield* checked("jobLog", repository, [runId, job.id]);
      const steps = yield* readSteps("jobLog", target, runId);
      const step = steps.find(({ uuid }) => ciIdFromUuid(uuid) === job.id);
      const run = step?.pipeline?.uuid;
      if (step === undefined || !run) {
        return yield* missing("jobLog", "Bitbucket no longer has this step. Reload the page.");
      }
      // Unlike the other addresses, this one takes no build number.
      const log = yield* readText(
        "jobLog",
        `${target.path}/pipelines/${encodeURIComponent(run)}/steps/${encodeURIComponent(step.uuid)}/log`,
        LOG_MAX_BYTES,
        LOG_TIMEOUT_MS,
      ).pipe(
        Effect.mapError((error) =>
          error.reason === "not-found"
            ? new CiProviderError({
                operation: "jobLog",
                reason: "log-not-ready",
                detail:
                  "Bitbucket has no log for this step. It may have expired, or this computer may not be signed in to Bitbucket.",
              })
            : error,
        ),
      );
      return {
        text: markFailures(log.truncated ? log.text.slice(log.text.indexOf("\n") + 1) : log.text),
        truncated: log.truncated,
      };
    }),

    listWorkflows: Effect.fn("BitbucketCi.listWorkflows")(function* (repository, access) {
      const target = yield* checked("listWorkflows", repository, []);
      const file = yield* readPipelinesFile("listWorkflows", target, access.defaultBranch);
      remember(target, selectorsIn(file));
      return customPipelines(file);
    }),

    listRefs: Effect.fn("BitbucketCi.listRefs")(function* (repository, query) {
      const target = yield* checked("listRefs", repository, []);
      const [branches, tags] = yield* Effect.all(
        [
          findRefs(target, "branches", query, MAX_PAGE_SIZE),
          findRefs(target, "tags", query, TAGS_SHOWN),
        ],
        { concurrency: 2 },
      );
      return toRefs(query, branches, tags);
    }),

    dispatch: Effect.fn("BitbucketCi.dispatch")(function* (repository, input) {
      const target = yield* checked("dispatch", repository, [input.workflowId]);
      const wanted = splitRef(input.ref);
      // Asked for again rather than remembered: only what the file offers now is started. A
      // read that gets no answer has started nothing, so these go by another name.
      const branch = yield* readDefaultBranch("readWorkflow", target);
      const [file, refs] = yield* Effect.all(
        [
          readPipelinesFile("readWorkflow", target, branch),
          read(
            "readWorkflow",
            `${target.path}/refs?q=${encodeURIComponent(`name = ${quoted(wanted.name)}`)}&fields=values.name,values.type`,
            RawPageJson,
          ).pipe(Effect.map(({ values }) => refEntries(values))),
        ],
        { concurrency: 2 },
      );
      const pipeline = customPipelines(file).find(({ id }) => id === input.workflowId);
      if (pipeline === undefined) {
        return yield* missing(
          "dispatch",
          `This pipeline isn't in ${PIPELINES_FILE} on ${branch} any more. Reload the page.`,
        );
      }
      const types = new Set(
        refs.filter(({ name }) => name === wanted.name).map(({ type }) => type),
      );
      const refType = (["branch", "tag"] as const).find(
        (type) => types.has(type) && wanted.kind !== (type === "branch" ? "tags" : "heads"),
      );
      if (refType === undefined) {
        return yield* missing(
          "dispatch",
          "Bitbucket has no branch or tag with that name. Check it and try again.",
        );
      }
      const { body } = yield* send("dispatch", {
        method: "POST",
        path: `${target.path}/pipelines/`,
        body: JSON.stringify({
          target: {
            type: "pipeline_ref_target",
            ref_type: refType,
            ref_name: wanted.name,
            selector: { type: "custom", pattern: pipeline.name },
          },
          variables: Object.entries(input.inputs).map(([key, value]) => ({ key, value })),
        }),
      });
      // It has started by now, so an answer we can't read must not look like a failure.
      return yield* decode("dispatch", RawStartedJson, body).pipe(
        Effect.map(({ build_number }) => String(build_number)),
        Effect.orElseSucceed(() => null),
      );
    }),

    runAction: Effect.fn("BitbucketCi.runAction")(function* (repository, runId, action) {
      const { path } = yield* checked("runAction", repository, [runId]);
      if (action !== "cancel") {
        return yield* new CiProviderError({
          operation: "runAction",
          reason: "failed",
          detail:
            "Bitbucket doesn't let other apps re-run pipelines. Open the pipeline on Bitbucket instead.",
        });
      }
      // The build number is this repository's; the pipeline's own id is what the call is given.
      // Reading it cancels nothing, so it goes by another name.
      const { uuid } = yield* read(
        "getRun",
        `${path}/pipelines/${runId}?fields=uuid`,
        RawPipelineIdJson,
      );
      yield* send("runAction", {
        method: "POST",
        path: `${path}/pipelines/${encodeURIComponent(uuid)}/stopPipeline`,
      });
    }),

    invalidateAuthCaches: Effect.sync(() => selectors.clear()),
  };
  return provider;
});
