/** Turning Azure DevOps' build answers into the CI page's own shapes. No calls here. */
import type { CiJob, CiRun, CiStatus, CiStep, CiWorkflowInput } from "@threadlines/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { ciIdFromUuid } from "./ciIds.ts";
import { decodeYaml, firstText, isRecord, runKind, scalarText } from "./ciShared.ts";

const MESSAGE_MAX_LENGTH = 1_000;

const Text = Schema.optional(Schema.NullOr(Schema.String));

/** A list whose entries are read one by one, so an odd one is left out rather than the list. */
export const RawListJson = Schema.fromJsonString(
  Schema.Struct({
    value: Schema.Array(Schema.Unknown),
    /** `az devops invoke` adds this from the response's headers. */
    continuation_token: Text,
  }),
);

export function readEntries<S extends Schema.Codec<unknown, unknown>>(
  schema: S,
  values: ReadonlyArray<unknown>,
): ReadonlyArray<S["Type"]> {
  const decode = Schema.decodeUnknownOption(schema);
  return values.flatMap((value) => Option.toArray(decode(value)));
}

export const RawRepositoryJson = Schema.fromJsonString(
  Schema.Struct({
    id: Schema.String,
    name: Schema.String,
    defaultBranch: Text,
    project: Schema.Struct({ id: Schema.String, name: Schema.String }),
  }),
);

/** The repository as Azure knows it. Everything after the first read goes by these ids. */
export interface AzureRepository {
  readonly id: string;
  readonly projectId: string;
  readonly projectName: string;
  readonly organization: string;
  /** `https://dev.azure.com/<organization>` */
  readonly organizationUrl: string;
  /** `organization/project/repository` */
  readonly path: string;
  /** Null while the repository is empty. */
  readonly defaultBranch: string | null;
}

const RawSource = Schema.optional(Schema.NullOr(Schema.Struct({ id: Text })));

/** Builds and pipelines are numbered for a whole project, so each one says whose it is. */
export const belongsTo = (source: typeof RawSource.Type, repository: AzureRepository): boolean =>
  source?.id?.toLowerCase() === repository.id.toLowerCase();

export const RawBuild = Schema.Struct({
  id: Schema.Int,
  status: Text,
  result: Text,
  reason: Text,
  queueTime: Text,
  startTime: Text,
  finishTime: Text,
  lastChangedDate: Text,
  sourceBranch: Text,
  sourceVersion: Text,
  triggerInfo: Schema.optional(Schema.NullOr(Schema.Record(Schema.String, Schema.Unknown))),
  /** JSON in a string. */
  parameters: Text,
  definition: Schema.Struct({ id: Schema.Int, name: Text }),
  repository: RawSource,
  requestedFor: Schema.optional(Schema.NullOr(Schema.Struct({ displayName: Text }))),
});
export type RawBuild = typeof RawBuild.Type;
export const RawBuildJson = Schema.fromJsonString(RawBuild);

export const RawStartedJson = Schema.fromJsonString(Schema.Struct({ id: Schema.Int }));

export const RawCommit = Schema.Struct({ commitId: Schema.String, comment: Schema.String });

export const RawPullRequest = Schema.Struct({
  pullRequestId: Schema.Int,
  title: Schema.String,
  sourceRefName: Text,
});

export const RawRef = Schema.Struct({ name: Schema.String });

export const RawLog = Schema.Struct({ id: Schema.Int, lineCount: Schema.Int });

export const RawPermissionsJson = Schema.fromJsonString(
  Schema.Struct({ value: Schema.Array(Schema.Boolean) }),
);

export const plainBranch = (ref: string) => ref.replace(/^refs\/(?:heads|tags)\//u, "");

const EVENTS: Readonly<Record<string, string>> = {
  individualCI: "push",
  batchedCI: "push",
  pullRequest: "pull_request",
  schedule: "schedule",
  scheduleForced: "schedule",
  manual: "workflow_dispatch",
  userCreated: "workflow_dispatch",
  buildCompletion: "workflow_run",
  resourceTrigger: "workflow_run",
};
const PULL_REQUEST_REF = /^refs\/pull\/(\d+)\//u;
const MERGED_PULL_REQUEST = /^Merged PR (\d+):/u;
const SERVICE_ACCOUNT = /^Microsoft\.VisualStudio\.Services/u;

const positive = (text: string | undefined): number | null => {
  const number = Number(text);
  return Number.isSafeInteger(number) && number > 0 ? number : null;
};

const firstLine = (text: string) => text.trim().split("\n")[0]?.trim() ?? "";

/** What a build says about where it came from, before anything is looked up for it. */
function originOf(raw: RawBuild) {
  const info = raw.triggerInfo ?? {};
  const settings = Option.getOrNull(decodeJson(raw.parameters ?? ""));
  const said = (trigger: string, setting: string) =>
    [scalarText(info[trigger]), isRecord(settings) ? scalarText(settings[setting]) : ""].find(
      (text) => text !== "",
    ) ?? "";
  const ref = raw.sourceBranch?.trim() ?? "";
  const pullRequest = PULL_REQUEST_REF.exec(ref)?.[1];
  // Someone can also start a pipeline by hand on a pull request's merge.
  const event =
    pullRequest === undefined
      ? (EVENTS[raw.reason ?? ""] ?? firstText(raw.reason, "unknown"))
      : "pull_request";
  if (event !== "pull_request") {
    // A run that only reports a broken pipeline file carries a sentence instead of the commit's.
    const message =
      scalarText(info["ci.isInformationalRun"]).toLowerCase() === "true"
        ? ""
        : scalarText(info["ci.message"]);
    return { event, branch: plainBranch(ref), sha: raw.sourceVersion, title: firstLine(message) };
  }
  return {
    event,
    pullRequest: positive(pullRequest ?? scalarText(info["pr.number"])),
    isFork: said("pr.isFork", "system.pullRequest.isFork").toLowerCase() === "true",
    branch: plainBranch(said("pr.sourceBranch", "system.pullRequest.sourceBranch")),
    // Azure builds a merge of its own making; the commit people know is the branch's last one.
    sha: said("pr.sourceSha", "system.pullRequest.sourceCommitId") || raw.sourceVersion,
    title: firstLine(scalarText(info["pr.title"])),
  };
}

const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

/** What has to be looked up for a run's title: Azure leaves it out of batched pushes, for one. */
export function missingTitle(
  raw: RawBuild,
): { readonly commit: string } | { readonly pullRequest: number } | null {
  const origin = originOf(raw);
  if (origin.event === "push") {
    return origin.title === "" && raw.sourceVersion ? { commit: raw.sourceVersion } : null;
  }
  return origin.pullRequest && (origin.title === "" || origin.branch === "")
    ? { pullRequest: origin.pullRequest }
    : null;
}

export interface FoundTitles {
  readonly commit: (sha: string) => string | null;
  readonly pullRequest: (
    number: number,
  ) => { readonly title: string; readonly branch: string } | null;
}

function toRunStatus(
  status: string | null | undefined,
  result: string | null | undefined,
): CiStatus {
  if (status === "inProgress" || status === "cancelling") return "running";
  if (status !== "completed") return "queued";
  switch (result) {
    case "succeeded":
      return "success";
    case "failed":
      return "failure";
    case "canceled":
      return "cancelled";
    default:
      return "neutral";
  }
}

export const runUrl = (repository: AzureRepository, runId: string) =>
  `${repository.organizationUrl}/${encodeURIComponent(repository.projectName)}/_build/results?buildId=${runId}`;

export function toRun(
  raw: RawBuild,
  context: {
    readonly repository: AzureRepository;
    readonly defaultBranch: string;
    readonly titles: FoundTitles;
  },
): CiRun {
  const { repository, titles } = context;
  const origin = originOf(raw);
  const { event } = origin;
  const id = String(raw.id);
  const pullRequest = origin.pullRequest ? titles.pullRequest(origin.pullRequest) : null;
  const branch = origin.branch || pullRequest?.branch || null;
  const pushed =
    event === "push" ? origin.title || firstLine(titles.commit(raw.sourceVersion ?? "") ?? "") : "";
  const createdAt = firstText(raw.queueTime, raw.startTime, raw.finishTime, raw.lastChangedDate);
  const finishedAt = raw.status === "completed" ? raw.finishTime?.trim() : undefined;
  const actor = raw.requestedFor?.displayName?.trim() ?? "";
  return {
    id,
    // Azure starts a failed stage again within the same build and doesn't count it here.
    attempt: 1,
    number: Math.max(1, raw.id),
    // Runs that aren't about a change are titled alike, so a failure finds the pass that fixes it.
    title:
      event === "pull_request"
        ? firstText(origin.title, pullRequest?.title, raw.definition.name)
        : firstText(pushed, raw.definition.name),
    workflowId: String(raw.definition.id),
    workflowName: firstText(raw.definition.name),
    // A build doesn't say which file its pipeline is in.
    workflowPath: null,
    event,
    kind: runKind(event, branch, context.defaultBranch),
    status: toRunStatus(raw.status, raw.result),
    branch,
    ...(origin.isFork === true ? {} : { headRepository: repository.path }),
    commitSha: firstText(origin.sha, `build-${id}`),
    actor: actor === "" || SERVICE_ACCOUNT.test(actor) ? null : { login: actor, avatarUrl: null },
    pullRequestNumber: origin.pullRequest ?? positive(MERGED_PULL_REQUEST.exec(pushed)?.[1]),
    createdAt,
    startedAt: firstText(raw.startTime, createdAt),
    updatedAt: firstText(finishedAt, raw.lastChangedDate, raw.startTime, createdAt),
    ...(finishedAt ? { endedAt: finishedAt } : {}),
    url: runUrl(repository, id),
  };
}

const RawRecord = Schema.Struct({
  id: Schema.String,
  parentId: Text,
  type: Schema.String,
  name: Text,
  state: Text,
  result: Text,
  startTime: Text,
  finishTime: Text,
  order: Schema.optional(Schema.NullOr(Schema.Number)),
  log: Schema.optional(Schema.NullOr(Schema.Struct({ id: Schema.Int }))),
  issues: Schema.optional(
    Schema.NullOr(Schema.Array(Schema.Struct({ type: Text, message: Text }))),
  ),
});
type RawRecord = typeof RawRecord.Type;

/** Null for a build that ended before Azure made a timeline for it. */
export const RawTimelineJson = Schema.fromJsonString(
  Schema.NullOr(Schema.Struct({ records: Schema.NullOr(Schema.Array(Schema.Unknown)) })),
);

const TIMED_OUT = /ran longer than the maximum time/iu;
const MAX_DEPTH = 10;

const errorsOf = (record: RawRecord): ReadonlyArray<string> =>
  (record.issues ?? []).flatMap((issue) => {
    const message = issue.type === "error" ? (issue.message?.trim() ?? "") : "";
    return message === "" ? [] : [message];
  });

function toRecordStatus(record: RawRecord): CiStatus {
  if (record.state === "inProgress") return "running";
  if (record.state !== "completed") return "queued";
  switch (record.result) {
    case "succeeded":
      return "success";
    case "failed":
      return "failure";
    case "canceled":
    case "abandoned":
      return "cancelled";
    case "skipped":
      return "skipped";
    default:
      return "neutral";
  }
}

function toJobStatus(record: RawRecord, waits: boolean): CiStatus {
  const status = toRecordStatus(record);
  if (status === "queued") return waits ? "waiting" : status;
  if (status !== "failure" && status !== "cancelled") return status;
  // Azure cancels a job that runs too long, and abandons one whose agent was lost.
  if (errorsOf(record).some((message) => TIMED_OUT.test(message))) return "timed-out";
  return record.result === "abandoned" ? "failure" : status;
}

const timesOf = (record: RawRecord) => ({
  startedAt: record.startTime?.trim() || null,
  completedAt: record.finishTime?.trim() || null,
});

export interface AzureJob {
  readonly job: CiJob;
  /** The numbers of its logs: its own, and each step's by the step's number. Null for none. */
  readonly logId: number | null;
  readonly stepLogIds: ReadonlyMap<number, number | null>;
}

/**
 * A build's jobs in the order of its stages. A phase becomes one or more jobs
 * only when it starts, and until then, or when it never does, it stands for them.
 */
export function toJobs(values: ReadonlyArray<unknown>, url: string): ReadonlyArray<AzureJob> {
  const records = readEntries(RawRecord, values);
  const byId = new Map(records.map((record) => [record.id, record]));
  const childrenOf = (id: string, type: string) =>
    records
      .filter((record) => record.parentId === id && record.type === type)
      .toSorted((left, right) => (left.order ?? 0) - (right.order ?? 0));
  const tasksOf = Map.groupBy(
    records.filter((record) => record.type === "Task"),
    (record) => record.parentId ?? "",
  );
  const pathOf = (record: RawRecord): ReadonlyArray<RawRecord> => {
    const path = [record];
    for (let depth = 0; depth < MAX_DEPTH; depth += 1) {
      const parent = byId.get(path[0]?.parentId ?? "");
      if (parent === undefined) break;
      path.unshift(parent);
    }
    return path;
  };
  const hasStages = records.filter((record) => record.type === "Stage").length > 1;
  const phasesWithJobs = new Set(
    records.filter((record) => record.type === "Job").map((record) => record.parentId),
  );
  return records
    .filter(
      (record) =>
        record.type === "Job" || (record.type === "Phase" && !phasesWithJobs.has(record.id)),
    )
    .map((record) => ({ record, path: pathOf(record) }))
    .toSorted((left, right) => {
      for (const [index, step] of left.path.entries()) {
        const order = (step.order ?? 0) - (right.path[index]?.order ?? 0);
        if (order !== 0) return order;
      }
      return left.path.length - right.path.length;
    })
    .flatMap(({ record, path }): ReadonlyArray<AzureJob> => {
      const id = ciIdFromUuid(record.id);
      if (id === null) return [];
      const stage = path.find((parent) => parent.type === "Stage");
      const waits =
        stage !== undefined &&
        childrenOf(stage.id, "Checkpoint").some((check) => check.state !== "completed");
      const status = toJobStatus(record, waits);
      const tasks = (tasksOf.get(record.id) ?? []).toSorted(
        (left, right) => (left.order ?? 0) - (right.order ?? 0),
      );
      const steps = tasks.map((task, index): CiStep => ({
        number: index + 1,
        name: firstText(task.name),
        status: toRecordStatus(task),
        ...timesOf(task),
      }));
      const failed = status === "failure" || status === "timed-out";
      const message =
        failed && !steps.some((step) => step.status === "failure")
          ? errorsOf(record).join("\n").slice(0, MESSAGE_MAX_LENGTH).trim()
          : "";
      const name = firstText(record.name);
      return [
        {
          job: {
            id,
            name: hasStages && stage !== undefined ? `${firstText(stage.name)} / ${name}` : name,
            status,
            ...timesOf(record),
            url:
              record.type === "Job" ? `${url}&view=logs&j=${encodeURIComponent(record.id)}` : url,
            steps,
            ...(message === "" ? {} : { message }),
          },
          logId: record.log?.id ?? null,
          stepLogIds: new Map(tasks.map((task, index) => [index + 1, task.log?.id ?? null])),
        },
      ];
    });
}

export const RawDefinition = Schema.Struct({
  id: Schema.Int,
  name: Text,
  path: Text,
  queueStatus: Text,
  quality: Text,
  repository: RawSource,
  process: Schema.optional(
    Schema.NullOr(
      Schema.Struct({ type: Schema.optional(Schema.NullOr(Schema.Int)), yamlFilename: Text }),
    ),
  ),
  variables: Schema.optional(Schema.NullOr(Schema.Record(Schema.String, Schema.Unknown))),
});
export type RawDefinition = typeof RawDefinition.Type;
export const RawDefinitionJson = Schema.fromJsonString(RawDefinition);

const CLASSIC_PROCESS = 1;

/** The pipeline's file, or null for a classic one, which is edited on the web and has none. */
export function pipelineFile(raw: RawDefinition): string | null {
  const file = raw.process?.yamlFilename?.trim() ?? "";
  return file === "" ? null : file;
}

/** Paused and switched off pipelines take no runs, and a draft is another one's copy. */
export const canBeStarted = (raw: RawDefinition): boolean =>
  (raw.queueStatus ?? "enabled") === "enabled" &&
  raw.quality !== "draft" &&
  (pipelineFile(raw) !== null || raw.process?.type === CLASSIC_PROCESS);

export const RawFileJson = Schema.fromJsonString(Schema.Struct({ content: Text }));

/**
 * The lines of the file's own `parameters`. The rest can hold template
 * expressions that aren't plain YAML, and the form needs none of it.
 */
function parametersBlock(file: string): string | null {
  const lines = file.split(/\r?\n/u);
  const start = lines.findIndex((line) => /^parameters\s*:/u.test(line));
  if (start === -1) return null;
  const length = lines.slice(start + 1).findIndex((line) => /^(?:[^\s#-]|---)/u.test(line));
  return lines.slice(start, length === -1 ? undefined : start + 1 + length).join("\n");
}

/** The form a pipeline's file asks for, in file order; null when it can't be filled in here. */
export function parsePipelineParameters(file: string): ReadonlyArray<CiWorkflowInput> | null {
  const block = parametersBlock(file);
  if (block === null) return [];
  const parsed = Option.getOrNull(decodeYaml(block));
  if (!isRecord(parsed)) return null;
  const { parameters } = parsed;
  if (!Array.isArray(parameters)) return [];
  const inputs: CiWorkflowInput[] = [];
  for (const parameter of parameters) {
    const name = isRecord(parameter) ? scalarText(parameter["name"]).trim() : "";
    if (!isRecord(parameter) || name === "") return null;
    const declared = scalarText(parameter["type"]).trim() || "string";
    const hasDefault = "default" in parameter;
    if (declared !== "string" && declared !== "number" && declared !== "boolean") {
      // A list or a whole step can't be typed into a field, so only its default will do.
      if (hasDefault) continue;
      return null;
    }
    const values = Array.isArray(parameter["values"]) ? parameter["values"].map(scalarText) : [];
    const type = declared !== "boolean" && values.length > 0 ? "choice" : declared;
    const declaredDefault = scalarText(parameter["default"]);
    inputs.push({
      name,
      description: scalarText(parameter["displayName"]).trim() || null,
      type,
      required: type !== "boolean" && !hasDefault,
      defaultValue:
        type === "boolean"
          ? String(declaredDefault.toLowerCase() === "true")
          : type === "choice" && !hasDefault
            ? (values[0] ?? "")
            : declaredDefault,
      options: type === "choice" ? values : [],
    });
  }
  return inputs;
}

/** A parameter's name can't hold a dot, so this tells a variable of the same name apart. */
const VARIABLE_PREFIX = "variables.";

/** The variables a person may set when starting a run. A secret has no place in a plain field. */
export function variableInputs(raw: RawDefinition): ReadonlyArray<CiWorkflowInput> {
  return Object.entries(raw.variables ?? {}).flatMap(([name, variable]) =>
    name.trim() === "" ||
    !isRecord(variable) ||
    variable["allowOverride"] !== true ||
    variable["isSecret"] === true
      ? []
      : [
          {
            name: `${VARIABLE_PREFIX}${name.trim()}`,
            description: `Variable ${name.trim()}`,
            type: "string" as const,
            required: false,
            defaultValue: scalarText(variable["value"]),
            options: [],
          },
        ],
  );
}

export function splitInputs(inputs: Readonly<Record<string, string>>): {
  readonly parameters: Readonly<Record<string, string>>;
  readonly variables: Readonly<Record<string, string>>;
} {
  const entries = Object.entries(inputs);
  return {
    parameters: Object.fromEntries(entries.filter(([name]) => !name.startsWith(VARIABLE_PREFIX))),
    variables: Object.fromEntries(
      entries.flatMap(([name, value]) =>
        name.startsWith(VARIABLE_PREFIX) ? [[name.slice(VARIABLE_PREFIX.length), value]] : [],
      ),
    ),
  };
}
