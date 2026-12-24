/** Turning GitLab's pipeline answers into the CI page's own shapes. No calls here. */
import type {
  CiAccess,
  CiJob,
  CiRefsResult,
  CiRun,
  CiStatus,
  CiWorkflowInput,
} from "@threadlines/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { firstText, isRecord, runKind, scalarText } from "./ciShared.ts";

/** GitLab has one pipeline definition for each project. */
export const WORKFLOW_ID = "1";
export const WORKFLOW_NAME = "Pipeline";

const NullableString = Schema.NullOr(Schema.String);
const OptionalString = Schema.optional(NullableString);

const PROJECT = "query($path: ID!";
const REPLY_HEAD = "currentUser { id }";

/*
 * A line that ends in "# Type.field" asks for something older servers may not
 * have. withoutFields leaves it out for them.
 */
const RUN_FIELDS = `
  id iid status createdAt startedAt finishedAt updatedAt duration path sha
  source # Pipeline.source
  name # Pipeline.name
  ref # Pipeline.ref
  commit {
    message
    webUrl
  }
  user { username avatarUrl }
  mergeRequest { # Pipeline.mergeRequest
    title # Pipeline.mergeRequest
    sourceBranch # Pipeline.mergeRequest
    sourceProject { fullPath } # Pipeline.mergeRequest
    targetProject { fullPath } # Pipeline.mergeRequest
  } # Pipeline.mergeRequest
  pipelineSchedule { description } # Pipeline.pipelineSchedule
`;

const runsQuery = (
  nodes: string,
) => `${PROJECT}, $first: Int, $after: String, $status: PipelineStatusEnum, $scope: PipelineScopeEnum, $source: String, $ref: String) {
  ${REPLY_HEAD}
  project(fullPath: $path) {
    fullPath
    pipelines(first: $first, after: $after, status: $status, scope: $scope, source: $source, ref: $ref) {
      ${nodes}
      pageInfo { hasNextPage endCursor }
    }
  }
}`;

export const RUNS_QUERY = runsQuery(`nodes { ${RUN_FIELDS} }`);
/** Only where the next page starts. */
export const RUNS_CURSOR_QUERY = runsQuery("");

export const RUN_QUERY = `${PROJECT}, $id: CiPipelineID!) {
  ${REPLY_HEAD}
  project(fullPath: $path) {
    fullPath
    pipeline(id: $id) { ${RUN_FIELDS} }
  }
}`;

/** Enough to find one that counts among those that are allowed to fail. */
export const FAILED_JOBS_READ = 20;

/** The failed jobs of each pipeline. With the run list this would triple its time. */
export const failedJobsQuery = (runIds: ReadonlyArray<string>) => `${PROJECT}) {
  ${REPLY_HEAD}
  project(fullPath: $path) {
    ${runIds
      .map(
        (id) =>
          `run${id}: pipeline(id: "gid://gitlab/Ci::Pipeline/${id}") {
      jobs(
        statuses: [FAILED]
        first: ${FAILED_JOBS_READ}
        retried: false # jobs(retried)
      ) {
        nodes {
          id
          allowFailure # CiJob.allowFailure
          retried # CiJob.retried
        }
      }
    }`,
      )
      .join("\n    ")}
  }
}`;

export const JOBS_QUERY = `${PROJECT}, $id: CiPipelineID!, $after: String) {
  ${REPLY_HEAD}
  project(fullPath: $path) {
    fullPath
    pipeline(id: $id) {
      status path
      commit { webUrl }
      stages(first: 100) { nodes { name } }
      jobs(
        first: 100
        after: $after
        retried: false # jobs(retried)
      ) {
        nodes {
          id name status startedAt finishedAt
          stage { name }
          allowFailure # CiJob.allowFailure
          retried # CiJob.retried
          failureMessage # CiJob.failureMessage
          downstreamPipeline { path } # CiJob.downstreamPipeline
        }
        pageInfo { hasNextPage endCursor }
      }
    }
  }
}`;

export const ACCESS_QUERY = `${PROJECT}) {
  ${REPLY_HEAD}
  project(fullPath: $path) {
    repository { rootRef }
    userPermissions { createPipeline adminProject }
  }
}`;

export const START_QUERY = `${PROJECT}, $ref: String!, $files: [String!]!) {
  ${REPLY_HEAD}
  project(fullPath: $path) {
    ciConfigPathOrDefault # Project.ciConfigPathOrDefault
    repository { blobs(paths: $files, ref: $ref, first: 1) { nodes { path } } }
    ciConfigVariables(ref: $ref) { # Project.ciConfigVariables
      key description value # Project.ciConfigVariables
      valueOptions # CiConfigVariable.valueOptions # Project.ciConfigVariables
    } # Project.ciConfigVariables
    ciPipelineCreationInputs(ref: $ref) { # Project.ciPipelineCreationInputs
      name type description default options required # Project.ciPipelineCreationInputs
    } # Project.ciPipelineCreationInputs
  }
}`;

const marksOf = (line: string) =>
  line
    .split("#")
    .slice(1)
    .map((mark) => mark.trim());

/** The query without the fields a server said it doesn't have. */
export const withoutFields = (query: string, missing: ReadonlySet<string>): string =>
  query
    .split("\n")
    .filter((line) => !marksOf(line).some((mark) => missing.has(mark)))
    .join("\n");

/** Which of a query's optional fields the server says it doesn't have. */
export function missingFields(query: string, problems: ReadonlyArray<string>): string[] {
  const optional = new Set(query.split("\n").flatMap(marksOf));
  return problems
    .flatMap((problem) => {
      const field = /^Field '(\w+)' doesn't exist on type '(\w+)'/u.exec(problem);
      if (field) return [`${field[2]}.${field[1]}`];
      const argument = /^Field '(\w+)' doesn't accept argument '(\w+)'/u.exec(problem);
      return argument ? [`${argument[1]}(${argument[2]})`] : [];
    })
    .filter((field) => optional.has(field));
}

// ----- answers ----------------------------------------------------------------------

export const RawReply = Schema.fromJsonString(
  Schema.Struct({
    data: Schema.optional(Schema.NullOr(Schema.Unknown)),
    errors: Schema.optional(
      Schema.NullOr(Schema.Array(Schema.Struct({ message: OptionalString }))),
    ),
  }),
);

const replyOf = <P extends Schema.Top>(project: P) =>
  Schema.Struct({
    currentUser: Schema.optional(Schema.NullOr(Schema.Struct({ id: Schema.String }))),
    project: Schema.NullOr(project),
  });

const RawPage = Schema.Struct({
  nodes: Schema.optional(Schema.NullOr(Schema.Array(Schema.Unknown))),
  pageInfo: Schema.Struct({ hasNextPage: Schema.Boolean, endCursor: OptionalString }),
});

const RawProject = Schema.NullOr(Schema.Struct({ fullPath: Schema.String }));

const RawRun = Schema.Struct({
  id: Schema.String,
  iid: Schema.String,
  status: Schema.String,
  source: OptionalString,
  name: OptionalString,
  /** A branch, a tag, or "refs/merge-requests/12/head" ("merge" and "train" too). */
  ref: OptionalString,
  createdAt: Schema.String,
  startedAt: OptionalString,
  finishedAt: OptionalString,
  updatedAt: Schema.String,
  /** Seconds in which a job ran, without the time between a run and its retry. */
  duration: Schema.optional(Schema.NullOr(Schema.Number)),
  path: Schema.String,
  sha: Schema.String,
  commit: Schema.optional(
    Schema.NullOr(Schema.Struct({ message: OptionalString, webUrl: OptionalString })),
  ),
  user: Schema.optional(
    Schema.NullOr(Schema.Struct({ username: Schema.String, avatarUrl: OptionalString })),
  ),
  mergeRequest: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        title: OptionalString,
        sourceBranch: OptionalString,
        sourceProject: Schema.optional(RawProject),
        targetProject: Schema.optional(RawProject),
      }),
    ),
  ),
  pipelineSchedule: Schema.optional(Schema.NullOr(Schema.Struct({ description: OptionalString }))),
});
type RawRun = typeof RawRun.Type;

export const RawRuns = replyOf(
  Schema.Struct({ fullPath: Schema.String, pipelines: Schema.NullOr(RawPage) }),
);
export const RawRunReply = replyOf(
  Schema.Struct({ fullPath: Schema.String, pipeline: Schema.NullOr(Schema.Unknown) }),
);

/** By `run` and the pipeline's number. */
export const RawFailedJobs = replyOf(
  Schema.Record(
    Schema.String,
    Schema.NullOr(
      Schema.Struct({
        jobs: Schema.NullOr(
          Schema.Struct({
            nodes: Schema.NullOr(
              Schema.Array(
                Schema.NullOr(
                  Schema.Struct({
                    allowFailure: Schema.optional(Schema.NullOr(Schema.Boolean)),
                    retried: Schema.optional(Schema.NullOr(Schema.Boolean)),
                  }),
                ),
              ),
            ),
          }),
        ),
      }),
    ),
  ),
);

const RawJob = Schema.Struct({
  id: Schema.String,
  name: OptionalString,
  status: OptionalString,
  startedAt: OptionalString,
  finishedAt: OptionalString,
  stage: Schema.optional(Schema.NullOr(Schema.Struct({ name: OptionalString }))),
  allowFailure: Schema.optional(Schema.NullOr(Schema.Boolean)),
  retried: Schema.optional(Schema.NullOr(Schema.Boolean)),
  failureMessage: OptionalString,
  downstreamPipeline: Schema.optional(Schema.NullOr(Schema.Struct({ path: OptionalString }))),
});
type RawJob = typeof RawJob.Type;

export const RawJobs = replyOf(
  Schema.Struct({
    fullPath: Schema.String,
    pipeline: Schema.NullOr(
      Schema.Struct({
        status: Schema.String,
        path: Schema.String,
        commit: Schema.optional(Schema.NullOr(Schema.Struct({ webUrl: OptionalString }))),
        stages: Schema.optional(
          Schema.NullOr(
            Schema.Struct({
              nodes: Schema.optional(
                Schema.NullOr(Schema.Array(Schema.NullOr(Schema.Struct({ name: OptionalString })))),
              ),
            }),
          ),
        ),
        jobs: Schema.optional(Schema.NullOr(RawPage)),
      }),
    ),
  }),
);
export type RawJobsPipeline = NonNullable<
  NonNullable<(typeof RawJobs.Type)["project"]>["pipeline"]
>;

export const RawAccess = replyOf(
  Schema.Struct({
    repository: Schema.optional(Schema.NullOr(Schema.Struct({ rootRef: OptionalString }))),
    userPermissions: Schema.optional(
      Schema.NullOr(
        Schema.Struct({
          createPipeline: Schema.optional(Schema.Boolean),
          adminProject: Schema.optional(Schema.Boolean),
        }),
      ),
    ),
  }),
);

const RawVariable = Schema.Struct({
  key: OptionalString,
  description: OptionalString,
  value: OptionalString,
  valueOptions: Schema.optional(Schema.NullOr(Schema.Array(Schema.String))),
});
const RawInput = Schema.Struct({
  name: Schema.String,
  type: Schema.String,
  description: OptionalString,
  default: Schema.optional(Schema.Unknown),
  options: Schema.optional(Schema.Unknown),
  required: Schema.optional(Schema.NullOr(Schema.Boolean)),
});

export const RawStart = replyOf(
  Schema.Struct({
    ciConfigPathOrDefault: OptionalString,
    repository: Schema.optional(
      Schema.NullOr(
        Schema.Struct({
          blobs: Schema.optional(
            Schema.NullOr(
              Schema.Struct({
                nodes: Schema.optional(Schema.NullOr(Schema.Array(Schema.Unknown))),
              }),
            ),
          ),
        }),
      ),
    ),
    ciConfigVariables: Schema.optional(Schema.NullOr(Schema.Array(Schema.Unknown))),
    ciPipelineCreationInputs: Schema.optional(Schema.NullOr(Schema.Array(Schema.Unknown))),
  }),
);
export type RawStartProject = NonNullable<(typeof RawStart.Type)["project"]>;

export const RawBranchesJson = Schema.fromJsonString(
  Schema.Array(
    Schema.Struct({
      name: Schema.String,
      commit: Schema.optional(Schema.NullOr(Schema.Struct({ committed_date: OptionalString }))),
    }),
  ),
);
export const RawTagsJson = Schema.fromJsonString(
  Schema.Array(Schema.Struct({ name: Schema.String })),
);
export const RawStartedJson = Schema.fromJsonString(Schema.Struct({ id: Schema.Int }));

// ----- refusals ---------------------------------------------------------------------

const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

const sentences = (value: unknown): ReadonlyArray<string> =>
  typeof value === "string"
    ? [value]
    : Array.isArray(value)
      ? value.flatMap(sentences)
      : isRecord(value)
        ? Object.entries(value).flatMap(([field, problems]) =>
            // "base" holds what is about no field in particular.
            sentences(problems).map((text) => (field === "base" ? text : `${field} ${text}`)),
          )
        : [];

/** "404 Project Not Found", unlike "Reference not found", says no more than its number. */
const STATUS_IN_WORDS =
  /^(?:(?:\d{3} )?(?:not found|forbidden|unauthorized|bad request)|\d{3} .*not found)?$/iu;

/** What GitLab's own answer says about a refused call; null when it is only a status in words. */
export function hostAnswer(body: string): string | null {
  const answer = Option.getOrNull(decodeJson(body.trim()));
  if (!isRecord(answer)) return null;
  const errors = Array.isArray(answer["errors"])
    ? answer["errors"].map((error) => (isRecord(error) ? error["message"] : error))
    : [];
  const text = sentences([
    answer["message"] ?? answer["error_description"] ?? answer["error"] ?? errors,
  ])
    .filter((sentence) => !STATUS_IN_WORDS.test(sentence.trim()))
    .map((sentence) => sentence.replace(/^\d{3} /u, "").trim())
    .join(" ");
  return text === "" ? null : text;
}

// ----- access -----------------------------------------------------------------------

export function toAccess(project: NonNullable<(typeof RawAccess.Type)["project"]>): CiAccess {
  return {
    canWrite: project.userPermissions?.createPipeline === true,
    canAdminister: project.userPermissions?.adminProject === true,
    // Null in a repository without a commit, which has no runs either.
    defaultBranch: project.repository?.rootRef?.trim() || "main",
    runActions: ["cancel", "rerun-failed"],
  };
}

// ----- runs -------------------------------------------------------------------------

const STATUSES: Readonly<Record<string, CiStatus>> = {
  CREATED: "queued",
  PREPARING: "queued",
  PENDING: "queued",
  WAITING_FOR_RESOURCE: "waiting",
  WAITING_FOR_CALLBACK: "waiting",
  MANUAL: "waiting",
  SCHEDULED: "waiting",
  RUNNING: "running",
  CANCELING: "running",
  SUCCESS: "success",
  FAILED: "failure",
  CANCELED: "cancelled",
  SKIPPED: "skipped",
};

export const toStatus = (
  status: string | null | undefined,
  finishedAt: string | null | undefined,
): CiStatus => STATUSES[status?.toUpperCase() ?? ""] ?? (finishedAt ? "neutral" : "queued");

const isLive = (status: CiStatus) =>
  status === "queued" || status === "waiting" || status === "running";

/** GitHub's name for each source. One that isn't here keeps its own, which never alerts. */
const EVENTS: Readonly<Record<string, string>> = {
  push: "push",
  merge_request_event: "pull_request",
  external_pull_request_event: "pull_request",
  schedule: "schedule",
  security_orchestration_policy: "schedule",
  pipeline_execution_policy_schedule: "schedule",
  web: "workflow_dispatch",
  webide: "workflow_dispatch",
  chat: "workflow_dispatch",
  ondemand_dast_scan: "workflow_dispatch",
  ondemand_dast_validation: "workflow_dispatch",
  api: "repository_dispatch",
  trigger: "repository_dispatch",
  external: "repository_dispatch",
  container_registry_push: "repository_dispatch",
  pipeline: "workflow_run",
  parent_pipeline: "workflow_run",
};

const MERGE_REQUEST_REF = /^refs\/merge-requests\/([1-9]\d{0,8})\/(\w+)$/u;

/** "gid://gitlab/Ci::Pipeline/42" is pipeline 42. */
const idOf = (gid: string): string | null => /\/([0-9]{1,20})$/u.exec(gid)?.[1] ?? null;

const samePath = (left: string, right: string) => left.toLowerCase() === right.toLowerCase();

/**
 * The merge request a commit merged. GitLab names it below the title: "See merge
 * request group/project!12", or its address on newer servers. It can be another project's.
 */
function mergedRequestNumber(message: string, project: string, webPath: string): number | null {
  const named = [...message.matchAll(/^See merge request (\S+)\s*$/gmu)].at(-1)?.[1];
  if (named !== undefined) {
    const parts = /^(.*?)(?:!|\/-\/merge_requests\/)([1-9]\d{0,8})$/u.exec(named);
    if (parts === null) return null;
    const place = parts[1]!;
    const address = /^https?:\/\/[^/]+(\/.*)$/u.exec(place)?.[1];
    const isOwn =
      address === undefined ? place === "" || samePath(place, project) : samePath(address, webPath);
    return isOwn ? Number(parts[2]) : null;
  }
  const squashed = / \(!([1-9]\d{0,8})\)$/u.exec(message.split("\n")[0]!.trim());
  return squashed === null ? null : Number(squashed[1]);
}

/** The project's own path in an address. A server can live below a path, which then leads it. */
const projectWebPath = (pipelinePath: string) => pipelinePath.split("/-/")[0]!;

/** Where the server's own paths start. Only a full address says whether it speaks https. */
function originOf(address: string | null | undefined, host: string): string {
  const origin = /^https?:\/\/[^/]+/u.exec(address ?? "")?.[0];
  return origin ?? `https://${host}`;
}

const RETRY_GAP_MS = 60_000;

/** When this attempt started: GitLab keeps the first start of a pipeline that was retried. */
function startOf(raw: RawRun, live: boolean): string {
  const started = raw.startedAt ?? raw.createdAt;
  if (!raw.finishedAt) return started;
  if (live) return raw.updatedAt;
  if (raw.duration === null || raw.duration === undefined) return started;
  const worked = Date.parse(raw.finishedAt) - raw.duration * 1_000;
  // Short waits between jobs are left out of the duration as well.
  return worked - Date.parse(started) > RETRY_GAP_MS ? new Date(worked).toISOString() : started;
}

const decodeRun = Schema.decodeUnknownOption(RawRun);

/** Null for an entry that can't be read, so it doesn't take the list with it. */
export function toRun(
  node: unknown,
  context: { readonly host: string; readonly project: string; readonly defaultBranch: string },
): CiRun | null {
  const raw = Option.getOrNull(decodeRun(node));
  const id = raw === null ? null : idOf(raw.id);
  if (raw === null || id === null) return null;
  const ref = raw.ref?.trim() || null;
  const ofRequest = MERGE_REQUEST_REF.exec(ref ?? "");
  const source =
    raw.source?.trim().toLowerCase() || (ofRequest ? "merge_request_event" : "unknown");
  const event = ofRequest?.[2] === "train" ? "merge_group" : (EVENTS[source] ?? source);
  const isPullRequest = event === "pull_request" || event === "merge_group";
  const request = raw.mergeRequest;
  const branch = ofRequest ? request?.sourceBranch?.trim() || null : ref;
  const kind = runKind(event, branch, context.defaultBranch);
  const status = toStatus(raw.status, raw.finishedAt);
  const live = isLive(status);
  const endedAt = live ? null : raw.finishedAt;
  const message = raw.commit?.message ?? "";
  const commitTitle = message.trim().split("\n")[0];
  const origin = originOf(raw.commit?.webUrl, context.host);
  // A fork runs the pipelines of its merge requests, whose numbers are the other project's.
  const target = request?.targetProject?.fullPath;
  const requestNumber =
    ofRequest && (target === undefined || samePath(target, context.project))
      ? Number(ofRequest[1])
      : null;
  const headRepository = request ? request.sourceProject?.fullPath : context.project;
  const avatar = raw.user?.avatarUrl?.trim() || null;
  return {
    id,
    attempt: 1,
    number: Math.max(1, Number.parseInt(raw.iid, 10) || 1),
    title: isPullRequest
      ? firstText(request?.title, commitTitle, raw.name, WORKFLOW_NAME)
      : event === "push"
        ? firstText(commitTitle, raw.name, WORKFLOW_NAME)
        : // A failure is paired with a later pass by this, so nothing of the commit may be in it.
          firstText(raw.name, raw.pipelineSchedule?.description, WORKFLOW_NAME),
    workflowId: WORKFLOW_ID,
    workflowName: firstText(raw.name, WORKFLOW_NAME),
    workflowPath: null,
    event,
    kind,
    status,
    branch,
    ...(headRepository?.trim() ? { headRepository: headRepository.trim() } : {}),
    commitSha: raw.sha,
    actor: raw.user?.username.trim()
      ? {
          login: raw.user.username.trim(),
          avatarUrl: avatar?.startsWith("/") ? `${origin}${avatar}` : avatar,
        }
      : null,
    pullRequestNumber:
      event !== "push"
        ? requestNumber
        : // A release holds more than the merge request its tag happens to sit on.
          kind === "release"
          ? null
          : mergedRequestNumber(message, context.project, projectWebPath(raw.path)),
    createdAt: raw.createdAt,
    startedAt: startOf(raw, live),
    updatedAt: endedAt ?? raw.updatedAt,
    ...(endedAt ? { endedAt } : {}),
    // Whether it is true has to be asked for: see failedJobsQuery.
    ...(raw.status === "MANUAL" ? { passedSoFar: false } : {}),
    url: `${origin}${raw.path}`,
  };
}

// ----- jobs -------------------------------------------------------------------------

const decodeJob = Schema.decodeUnknownOption(RawJob);

function toJob(
  raw: RawJob,
  context: { readonly origin: string; readonly webPath: string; readonly live: boolean },
): CiJob | null {
  const id = idOf(raw.id);
  if (id === null) return null;
  // It starts another pipeline and has neither a page nor a log of its own.
  const isTrigger = raw.id.includes("Ci::Bridge");
  const failed = raw.status === "FAILED";
  const optional = raw.allowFailure === true;
  const status =
    failed && optional
      ? "neutral"
      : raw.status === "MANUAL" && (optional || !context.live)
        ? "skipped"
        : toStatus(raw.status, raw.finishedAt);
  const startedAt = status === "queued" || status === "waiting" ? null : (raw.startedAt ?? null);
  const hasLog = !isTrigger && startedAt !== null;
  const downstream = raw.downstreamPipeline?.path?.trim() || null;
  const reason = hasLog
    ? null
    : isTrigger && downstream !== null
      ? "The pipeline this job started didn't pass."
      : firstText(raw.failureMessage, "The job failed before it could start.");
  const message = failed
    ? [optional ? "This job is allowed to fail." : null, reason].filter(Boolean).join(" ")
    : "";
  return {
    id,
    name: firstText(raw.name),
    status,
    startedAt,
    completedAt: raw.finishedAt ?? null,
    url: isTrigger
      ? downstream && `${context.origin}${downstream}`
      : `${context.origin}${context.webPath}/-/jobs/${id}`,
    steps: [],
    ...(message === "" ? {} : { message }),
    ...(hasLog ? { hasLog: true } : {}),
  };
}

/** The latest of each job, by stage. GitLab lists the newest first and keeps retried ones. */
export function toJobs(
  nodes: ReadonlyArray<unknown>,
  pipeline: Pick<RawJobsPipeline, "status" | "path" | "commit" | "stages">,
  host: string,
): ReadonlyArray<CiJob> {
  const stages = (pipeline.stages?.nodes ?? []).map((stage) => stage?.name ?? "");
  const stageOf = (raw: RawJob) => {
    const index = stages.indexOf(raw.stage?.name ?? "");
    return index === -1 ? stages.length : index;
  };
  const number = (raw: RawJob) => Number(idOf(raw.id) ?? 0);
  const place = {
    origin: originOf(pipeline.commit?.webUrl, host),
    webPath: projectWebPath(pipeline.path),
    live: isLive(toStatus(pipeline.status, null)),
  };
  return nodes
    .flatMap((node) => Option.toArray(decodeJob(node)))
    .filter((raw) => raw.retried !== true)
    .toSorted((left, right) => stageOf(left) - stageOf(right) || number(left) - number(right))
    .flatMap((raw) => toJob(raw, place) ?? []);
}

// ----- the start form ---------------------------------------------------------------

/** One field of the form, and what its value goes to GitLab as. */
export interface StartField {
  readonly input: CiWorkflowInput;
  readonly sendAs:
    | { readonly kind: "variable"; readonly key: string }
    | { readonly kind: "input"; readonly name: string; readonly type: string };
}

const decodeVariable = Schema.decodeUnknownOption(RawVariable);
const decodeInput = Schema.decodeUnknownOption(RawInput);

const valueText = (value: unknown): string =>
  Array.isArray(value) || isRecord(value) ? JSON.stringify(value) : scalarText(value);

const INPUT_TYPES: Readonly<Record<string, CiWorkflowInput["type"]>> = {
  BOOLEAN: "boolean",
  NUMBER: "number",
};

export function toStartFields(
  project: Pick<RawStartProject, "ciConfigVariables" | "ciPipelineCreationInputs">,
): ReadonlyArray<StartField> {
  const variables = (project.ciConfigVariables ?? []).flatMap((node): StartField[] => {
    const raw = Option.getOrNull(decodeVariable(node));
    const key = raw?.key?.trim() ?? "";
    const description = raw?.description?.trim() ?? "";
    // One without a description is the file's own business. GitLab's page leaves it out too.
    if (raw === null || key === "" || description === "") return [];
    const options = raw.valueOptions ?? [];
    return [
      {
        input: {
          name: key,
          description,
          type: options.length > 0 ? "choice" : "string",
          required: false,
          defaultValue: raw.value ?? "",
          options,
        },
        sendAs: { kind: "variable", key },
      },
    ];
  });
  const keys = new Set(variables.map(({ input }) => input.name));
  const inputs = (project.ciPipelineCreationInputs ?? []).flatMap((node): StartField[] => {
    const raw = Option.getOrNull(decodeInput(node));
    const name = raw?.name.trim() ?? "";
    if (raw === null || name === "") return [];
    const options = Array.isArray(raw.options) ? raw.options.map(valueText) : [];
    const type = options.length > 0 ? "choice" : (INPUT_TYPES[raw.type] ?? "string");
    const defaultValue = valueText(raw.default);
    return [
      {
        input: {
          name: keys.has(name) ? `${name} (input)` : name,
          description: raw.description?.trim() || null,
          type,
          required: raw.required === true,
          defaultValue: type === "boolean" ? String(defaultValue === "true") : defaultValue,
          options,
        },
        sendAs: { kind: "input", name, type: raw.type },
      },
    ];
  });
  return [...inputs, ...variables];
}

/** GitLab refuses an input whose value isn't of the type its file declares. Undefined: it can't be. */
function typedValue(type: string, value: string): unknown {
  switch (type) {
    case "BOOLEAN":
      return value === "true";
    case "NUMBER": {
      const number = Number(value);
      return Number.isFinite(number) ? number : undefined;
    }
    case "ARRAY": {
      const list = Option.getOrUndefined(decodeJson(value));
      return Array.isArray(list) ? list : undefined;
    }
    default:
      return value;
  }
}

export type StartRequest =
  | { readonly body: Readonly<Record<string, unknown>> }
  | { readonly problem: string };

/** Every value in `values` has its field in `fields`. */
export function toStartRequest(
  ref: string,
  fields: ReadonlyArray<StartField>,
  values: Readonly<Record<string, string>>,
): StartRequest {
  const variables: Array<{ readonly key: string; readonly value: string }> = [];
  const inputs: Array<readonly [string, unknown]> = [];
  for (const { input, sendAs } of fields) {
    const value = values[input.name];
    if (value === undefined) continue;
    if (sendAs.kind === "variable") {
      variables.push({ key: sendAs.key, value });
      continue;
    }
    // Emptied, which only text can be: GitLab uses the default.
    if (value.trim() === "" && sendAs.type !== "STRING") continue;
    const typed = typedValue(sendAs.type, value);
    if (typed === undefined) {
      return {
        problem:
          sendAs.type === "ARRAY"
            ? `Enter ${input.name} as a JSON array, such as ["one", "two"].`
            : `Enter a number for ${input.name}.`,
      };
    }
    inputs.push([sendAs.name, typed]);
  }
  return {
    body: {
      ref,
      ...(variables.length === 0 ? {} : { variables }),
      ...(inputs.length === 0 ? {} : { inputs: Object.fromEntries(inputs) }),
    },
  };
}

// ----- branches and tags ------------------------------------------------------------

/** `query` leads its list when it is a name in full. */
export function toRefs(
  query: string,
  found: {
    readonly branches: typeof RawBranchesJson.Type;
    readonly tags: typeof RawTagsJson.Type;
    readonly hasMore: boolean;
  },
): CiRefsResult {
  const exactFirst = (names: ReadonlyArray<string>) => [
    ...names.filter((name) => name === query),
    ...names.filter((name) => name !== query),
  ];
  const committedAt = (branch: (typeof RawBranchesJson.Type)[number]) =>
    Date.parse(branch.commit?.committed_date ?? "") || 0;
  return {
    branches: exactFirst(
      found.branches
        .toSorted((left, right) => committedAt(right) - committedAt(left))
        .map(({ name }) => name),
    ),
    tags: exactFirst(found.tags.map(({ name }) => name)),
    hasMore: found.hasMore,
  };
}

// ----- logs -------------------------------------------------------------------------

/** Newer runners lead each line with its time, its stream, and "+" when it goes on from the last. */
const TIMED_LINE = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d+Z) [0-9a-f]{2}[EO]([ +])(.*)$/su;
/* oxlint-disable no-control-regex */
const SECTION_MARK =
  /section_(?:start|end):\d+:[^\r\n[]+(?:\[[^\]\r\n]*\])?(?:\r|$)(?:\u001B\[0K)?/gu;
const COLORS = /\u001B\[[0-9;]*[A-Za-z]/gu;
const PROBLEM = /^((?:\u001B\[[0-9;]*[A-Za-z])*)(ERROR|WARNING): /u;
/* oxlint-enable no-control-regex */

/** A job's log as ciLog reads it: one time at most, no section marks, and errors marked as such. */
export function toLogText(trace: string): string {
  const lines: Array<{ readonly time: string; text: string }> = [];
  for (const line of trace.split("\n")) {
    const timed = TIMED_LINE.exec(line);
    const last = lines.at(-1);
    if (timed?.[2] === "+" && last !== undefined) last.text += timed[3]!;
    else lines.push(timed ? { time: `${timed[1]} `, text: timed[3]! } : { time: "", text: line });
  }
  return lines
    .flatMap(({ time, text }) => {
      const unmarked = text.replace(SECTION_MARK, "");
      if (unmarked !== text && unmarked.replace(COLORS, "").trim() === "") return [];
      // Only the last version of a progress line was left on screen.
      const shown = unmarked.replace(/\r+$/u, "").split("\r").at(-1)!;
      return [
        time +
          shown.replace(PROBLEM, (_, colors: string, level: string) =>
            level === "ERROR" ? `##[error]${colors}` : `##[warning]${colors}`,
          ),
      ];
    })
    .join("\n");
}
