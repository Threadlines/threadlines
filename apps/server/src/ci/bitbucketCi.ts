/** Turning Bitbucket Pipelines' answers into the CI page's own shapes. No calls here. */
import type {
  CiJob,
  CiRefsResult,
  CiRun,
  CiStatus,
  CiWorkflow,
  CiWorkflowInput,
} from "@threadlines/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { ciIdFromName, ciIdFromUuid } from "./ciIds.ts";
import { decodeYaml, firstText, isRecord, runKind, scalarText } from "./ciShared.ts";

export const PIPELINES_FILE = "bitbucket-pipelines.yml";

const Text = Schema.optional(Schema.NullOr(Schema.String));
const maybe = <F extends Schema.Struct.Fields>(fields: F) =>
  Schema.optional(Schema.NullOr(Schema.Struct(fields)));

/** The part of a run we use. Bitbucket leaves out the commit's message unless it is named. */
export const RUN_FIELDS = [
  "build_number",
  "run_number",
  "state.name",
  "state.stage.name",
  "state.result.name",
  "target.type",
  "target.ref_name",
  "target.source",
  "target.selector.type",
  "target.selector.pattern",
  "target.commit.hash",
  "target.commit.message",
  "target.pullrequest.id",
  "target.pullrequest.title",
  "trigger.name",
  "creator.display_name",
  "creator.nickname",
  "creator.links.avatar.href",
  "created_on",
  "run_creation_date",
  "completed_on",
];

const RawState = Schema.Struct({
  name: Schema.String,
  stage: maybe({ name: Text }),
  result: maybe({ name: Text, error: maybe({ message: Text }) }),
});
type RawState = typeof RawState.Type;

const RawSelector = maybe({ type: Text, pattern: Text });

const RawRun = Schema.Struct({
  build_number: Schema.Int.check(Schema.isGreaterThan(0)),
  run_number: Schema.optional(Schema.NullOr(Schema.Int)),
  state: RawState,
  target: Schema.Struct({
    type: Text,
    ref_name: Text,
    source: Text,
    selector: RawSelector,
    commit: Schema.Struct({ hash: Schema.String, message: Text }),
    pullrequest: maybe({ id: Schema.optional(Schema.NullOr(Schema.Int)), title: Text }),
  }),
  trigger: maybe({ name: Text }),
  creator: maybe({
    display_name: Text,
    nickname: Text,
    links: maybe({ avatar: maybe({ href: Text }) }),
  }),
  created_on: Schema.String,
  run_creation_date: Text,
  completed_on: Text,
});
type RawRun = typeof RawRun.Type;

export const RawRunJson = Schema.fromJsonString(RawRun);

/** `next` is the only sign of another page: a page can be short because Bitbucket hides runs in it. */
export const RawPageJson = Schema.fromJsonString(
  Schema.Struct({ values: Schema.Array(Schema.Unknown), next: Text }),
);

/** The entries of a page that can be read, so an odd one doesn't take the list with it. */
const entriesOf = <S extends Schema.Codec<unknown, unknown>>(schema: S) => {
  const decode = Schema.decodeUnknownOption(schema);
  return (values: ReadonlyArray<unknown>): ReadonlyArray<S["Type"]> =>
    values.flatMap((value) => Option.toArray(decode(value)));
};
export const runEntries = entriesOf(RawRun);

export const STEP_FIELDS = [
  "uuid",
  "name",
  "pipeline.uuid",
  "state.name",
  "state.stage.name",
  "state.result.name",
  "state.result.error.message",
  "started_on",
  "completed_on",
];
const RawStep = Schema.Struct({
  uuid: Schema.String,
  name: Text,
  pipeline: maybe({ uuid: Text }),
  state: RawState,
  started_on: Text,
  completed_on: Text,
});
export type RawStep = typeof RawStep.Type;
export const stepEntries = entriesOf(RawStep);

export const RawPipelineIdJson = Schema.fromJsonString(Schema.Struct({ uuid: Schema.String }));
export const RawRepositoryJson = Schema.fromJsonString(
  Schema.Struct({ mainbranch: maybe({ name: Text }) }),
);
export const RawStartedJson = Schema.fromJsonString(Schema.Struct({ build_number: Schema.Int }));

export const permissionEntries = entriesOf(
  Schema.Struct({
    permission: Schema.String,
    repository: Schema.Struct({ full_name: Schema.String }),
  }),
);
export const refEntries = entriesOf(Schema.Struct({ name: Schema.String, type: Text }));
export const branchHeadEntries = entriesOf(
  Schema.Struct({ target: Schema.Struct({ hash: Schema.String }) }),
);

export function toStatus({ name, stage, result }: RawState): CiStatus {
  if (name !== "COMPLETED") {
    // PAUSED is before a step that is started by hand, HALTED behind another deployment.
    if (stage?.name === "PAUSED" || stage?.name === "HALTED") return "waiting";
    if (name !== "IN_PROGRESS" && name !== "BUILDING") return "queued";
    return stage?.name == null || stage.name === "RUNNING" ? "running" : "queued";
  }
  switch (result?.name) {
    case "SUCCESSFUL":
      return "success";
    case "FAILED":
    case "ERROR":
      return "failure";
    case "EXPIRED":
      return "timed-out";
    case "STOPPED":
      return "cancelled";
    case "NOT_RUN":
    case "SKIPPED":
      return "skipped";
    default:
      return "neutral";
  }
}

/** Which part of `bitbucket-pipelines.yml` ran. It is what the page calls a workflow. */
export interface PipelineSelector {
  readonly type: string;
  readonly pattern: string;
}

const DEFAULT_SELECTOR: PipelineSelector = { type: "default", pattern: "" };

export const workflowIdOf = ({ type, pattern }: PipelineSelector) =>
  ciIdFromName(`${type}:${pattern}`);

function workflowNameOf({ type, pattern }: PipelineSelector): string {
  switch (type) {
    case "default":
      return "Default pipeline";
    // The page adds "on main" itself, so only a pattern for several names is worth saying.
    case "branches":
    case "tags":
      return /[*{?]/u.test(pattern) ? `Pipeline ${pattern}` : "Pipeline";
    case "pull-requests":
      return pattern === "" || pattern === "**" ? "Pull requests" : `Pull requests ${pattern}`;
    default:
      return firstText(pattern, type);
  }
}

/** Bitbucket answers with one spelling of a type and filters by another. */
const FILTER_TYPES: Readonly<Record<string, string>> = {
  default: "DEFAULT",
  branches: "BRANCH",
  tags: "TAG",
  "pull-requests": "PULLREQUESTS",
  custom: "CUSTOM",
};

export function selectorFilter({ type, pattern }: PipelineSelector): ReadonlyArray<string> {
  const filterType = FILTER_TYPES[type];
  return [
    ...(filterType === undefined ? [] : [`target.selector.type=${filterType}`]),
    ...(pattern === "" ? [] : [`target.selector.pattern=${encodeURIComponent(pattern)}`]),
  ];
}

export const selectorOf = ({ target }: RawRun): PipelineSelector => {
  const type = target.selector?.type?.trim() ?? "";
  return type === ""
    ? DEFAULT_SELECTOR
    : { type, pattern: type === "default" ? "" : (target.selector?.pattern?.trim() ?? "") };
};

function eventOf({ target, trigger }: RawRun): string {
  // Also when somebody started it by hand: it is still about the pull request.
  if (target.type === "pipeline_pullrequest_target") return "pull_request";
  switch (trigger?.name) {
    case "PUSH":
      return "push";
    case "SCHEDULE":
      return "schedule";
    case "MANUAL":
      return "workflow_dispatch";
    case "PARENT_STEP":
      return "workflow_run";
    case "ON_DEMAND":
      return "repository_dispatch";
    default:
      return firstText(trigger?.name?.toLowerCase(), "unknown");
  }
}

/** The first line of a merge or a squash, as Bitbucket writes it. */
const MERGE_TITLE = /^Merged in .+ \(pull request #(\d{1,9})\)$/u;

export function toRun(
  raw: RawRun,
  context: { readonly repository: string; readonly defaultBranch: string },
): CiRun {
  const { target, creator } = raw;
  const event = eventOf(raw);
  const branch = (event === "pull_request" ? target.source : target.ref_name)?.trim() || null;
  const selector = selectorOf(raw);
  const workflowName = workflowNameOf(selector);
  const commitTitle = target.commit.message?.trim().split("\n")[0]?.trim() ?? "";
  const merged = event === "push" ? MERGE_TITLE.exec(commitTitle)?.[1] : undefined;
  const login = creator?.nickname?.trim() || creator?.display_name?.trim() || "";
  const startedAt = raw.run_creation_date ?? raw.created_on;
  return {
    id: String(raw.build_number),
    // Re-running failed steps goes on under the same number and is counted here.
    attempt: Math.max(1, raw.run_number ?? 1),
    number: raw.build_number,
    // Anything but a push or a pull request needs a title that is the same each time.
    title:
      event === "pull_request"
        ? firstText(target.pullrequest?.title, workflowName)
        : event === "push"
          ? firstText(commitTitle, workflowName)
          : workflowName,
    workflowId: workflowIdOf(selector),
    workflowName,
    // An on-demand pipeline comes with its own definition.
    workflowPath: raw.trigger?.name === "ON_DEMAND" ? null : PIPELINES_FILE,
    event,
    kind: runKind(event, branch, context.defaultBranch),
    status: toStatus(raw.state),
    branch,
    // Pull requests from a fork start no pipeline here, so the branch is always this repository's.
    headRepository: context.repository,
    commitSha: target.commit.hash,
    actor: login === "" ? null : { login, avatarUrl: creator?.links?.avatar?.href ?? null },
    pullRequestNumber:
      event === "pull_request"
        ? (target.pullrequest?.id ?? null)
        : merged === undefined
          ? null
          : Number(merged),
    createdAt: raw.created_on,
    startedAt,
    updatedAt: raw.completed_on ?? startedAt,
    ...(raw.state.name === "COMPLETED" && raw.completed_on ? { endedAt: raw.completed_on } : {}),
    // A step that fails ends the pipeline, so one that waits for a manual step has passed.
    ...(raw.state.name !== "COMPLETED" && raw.state.stage?.name === "PAUSED"
      ? { passedSoFar: true }
      : {}),
    url: runUrl(context.repository, String(raw.build_number)),
  };
}

const runUrl = (repository: string, runId: string) =>
  `https://bitbucket.org/${repository}/pipelines/results/${runId}`;

export function toJob(
  raw: RawStep,
  context: { readonly repository: string; readonly runId: string },
): ReadonlyArray<CiJob> {
  const id = ciIdFromUuid(raw.uuid);
  if (id === null) return [];
  const status = toStatus(raw.state);
  // Bitbucket dates a step it passed over too.
  const ran = status !== "queued" && status !== "waiting" && status !== "skipped";
  const startedAt = ran ? (raw.started_on ?? null) : null;
  const message = raw.state.result?.error?.message?.trim() ?? "";
  return [
    {
      id,
      name: firstText(raw.name, "Step"),
      status,
      startedAt,
      completedAt: ran ? (raw.completed_on ?? null) : null,
      url: `${runUrl(context.repository, context.runId)}/steps/${encodeURIComponent(raw.uuid)}`,
      // Bitbucket names the commands of a step, but not when each ran or how it ended.
      steps: [],
      ...(message === "" ? {} : { message }),
      ...(startedAt === null ? {} : { hasLog: true }),
    },
  ];
}

/** A pipe, and many a test runner, leads the line that says what went wrong with this. */
// oxlint-disable-next-line no-control-regex
const FAILURE_LINE = /^(?=(?:\u001B\[[\d;]*m)*\u2716 )/gmu;

export const markFailures = (log: string): string => log.replace(FAILURE_LINE, "##[error]");

function toInput(value: unknown): ReadonlyArray<CiWorkflowInput> {
  if (!isRecord(value)) return [];
  const name = scalarText(value["name"]).trim();
  if (name === "") return [];
  const allowed = value["allowed-values"];
  const options = Array.isArray(allowed) ? allowed.map(scalarText) : [];
  const description = scalarText(value["description"]).trim();
  return [
    {
      name,
      description: description === "" ? null : description,
      type: options.length > 0 ? "choice" : "string",
      // Bitbucket runs a pipeline whose variable was given no value, with an empty one.
      required: false,
      defaultValue: scalarText(value["default"]),
      options,
    },
  ];
}

const definitionsIn = (file: string): Record<string, unknown> => {
  const root = Option.getOrNull(decodeYaml(file));
  const pipelines = isRecord(root) ? root["pipelines"] : null;
  return isRecord(pipelines) ? pipelines : {};
};

/** Every pipeline the file defines. */
export function selectorsIn(file: string): ReadonlyArray<PipelineSelector> {
  return Object.entries(definitionsIn(file)).flatMap(([type, value]) =>
    type === "default"
      ? [DEFAULT_SELECTOR]
      : isRecord(value)
        ? Object.keys(value).map((pattern) => ({ type, pattern: pattern.trim() }))
        : [],
  );
}

/** The pipelines that can be started by hand, in file order, with the variables they ask for. */
export function customPipelines(file: string): ReadonlyArray<CiWorkflow> {
  const custom = definitionsIn(file)["custom"];
  if (!isRecord(custom)) return [];
  return Object.entries(custom).flatMap(([key, definition]): ReadonlyArray<CiWorkflow> => {
    const pattern = key.trim();
    if (pattern === "") return [];
    // The variables are an item of their own among the steps.
    const variables = (Array.isArray(definition) ? definition : [definition]).flatMap((item) =>
      isRecord(item) && Array.isArray(item["variables"]) ? item["variables"] : [],
    );
    return [
      {
        id: workflowIdOf({ type: "custom", pattern }),
        name: pattern,
        path: PIPELINES_FILE,
        inputs: variables.flatMap(toInput),
      },
    ];
  });
}

/** One kind of ref: those found, newest first, and whether Bitbucket has more. */
export interface FoundRefs {
  readonly names: ReadonlyArray<string>;
  readonly hasMore: boolean;
}

export function toRefs(query: string, branches: FoundRefs, tags: FoundRefs): CiRefsResult {
  const ordered = ({ names }: FoundRefs) => [
    ...new Set([...names.filter((name) => name === query), ...names]),
  ];
  return {
    branches: ordered(branches),
    tags: ordered(tags),
    hasMore: branches.hasMore || tags.hasMore,
  };
}
