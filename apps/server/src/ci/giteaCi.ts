/** Turning Gitea's and Forgejo's Actions answers into the CI page's own shapes. No calls here. */
import type {
  CiAccess,
  CiJob,
  CiRefsResult,
  CiRun,
  CiRunAction,
  CiStatus,
  CiStep,
  CiWorkflow,
  CiWorkflowInput,
} from "@threadlines/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { ciIdFromName } from "./ciIds.ts";
import {
  decodeYaml,
  firstText,
  isRecord,
  parseDispatchInputs,
  runKind,
  scalarText,
} from "./ciShared.ts";
import { toStatus } from "./gitHubCi.ts";

const NullableString = Schema.optional(Schema.NullOr(Schema.String));
const NullableInt = Schema.optional(Schema.NullOr(Schema.Int));

/** What a server's release lets other apps do with its Actions. */
export interface GiteaAbilities {
  readonly forgejo: boolean;
  /** For messages, such as "Gitea 1.24.3". */
  readonly name: string;
  readonly runs: boolean;
  readonly jobs: boolean;
  /** Runs can be listed for one workflow. */
  readonly workflowRuns: boolean;
  /** Its steps have a status of their own, and not just the job's. */
  readonly stepStatus: boolean;
  /** Steps come with a job read by itself, and each step's log can be read. Only on Forgejo. */
  readonly stepLogs: boolean;
  readonly runActions: ReadonlyArray<CiRunAction>;
}

export const RawVersionJson = Schema.fromJsonString(Schema.Struct({ version: NullableString }));

/** From `GET /version`: "1.25.2", or "17.0.0-179-813be22+gitea-1.22.0" on Forgejo. */
export function abilitiesOf(version: string): GiteaAbilities {
  // Forgejo names the Gitea release its API began from; older ones name themselves.
  const forgejo = /\+(?:gitea-|forgejo)|forgejo/iu.test(version);
  const release = /^v?(\d+)\.(\d+)(?:\.(\d+))?/u.exec(version.trim());
  // A build that doesn't say its number is taken for a new one.
  const has = (...needed: readonly [number, number, number]) => {
    if (release === null) return true;
    const at = [1, 2, 3].findIndex((part) => Number(release[part] ?? 0) !== needed[part - 1]);
    return at === -1 || Number(release[at + 1] ?? 0) > needed[at]!;
  };
  const name = `${forgejo ? "Forgejo" : "Gitea"}${release === null ? "" : ` ${release[0].replace(/^v/u, "")}`}`;
  if (forgejo) {
    return {
      forgejo,
      name,
      runs: has(15, 0, 0),
      jobs: has(16, 0, 0),
      workflowRuns: true,
      stepStatus: true,
      stepLogs: has(17, 0, 0),
      runActions: [
        ...(has(16, 0, 0) ? (["cancel"] as const) : []),
        ...(has(17, 0, 0) ? (["rerun-all"] as const) : []),
      ],
    };
  }
  return {
    forgejo,
    name,
    runs: has(1, 25, 0),
    jobs: has(1, 25, 0),
    workflowRuns: has(1, 27, 0),
    stepStatus: has(1, 26, 2),
    stepLogs: false,
    runActions: [
      ...(has(28, 0, 0) ? (["cancel"] as const) : []),
      ...(has(1, 26, 0) ? (["rerun-failed", "rerun-all"] as const) : []),
    ],
  };
}

export const RawRepositoryJson = Schema.fromJsonString(
  Schema.Struct({
    default_branch: NullableString,
    has_actions: Schema.optional(Schema.NullOr(Schema.Boolean)),
    permissions: Schema.optional(
      Schema.NullOr(
        Schema.Struct({
          admin: Schema.optional(Schema.Boolean),
          push: Schema.optional(Schema.Boolean),
        }),
      ),
    ),
  }),
);

export const toAccess = (
  raw: typeof RawRepositoryJson.Type,
  abilities: GiteaAbilities,
): CiAccess => ({
  canWrite: raw.permissions?.push === true,
  canAdminister: raw.permissions?.admin === true,
  // Empty until the first push.
  defaultBranch: raw.default_branch?.trim() || "main",
  runActions: abilities.runActions,
});

/** Where each looks for workflows. The first folder that exists is the only one it reads. */
export const workflowFolders = (abilities: GiteaAbilities): ReadonlyArray<string> => [
  ...(abilities.forgejo ? [".forgejo/workflows"] : []),
  ".gitea/workflows",
  ".github/workflows",
];

export const RawFolderJson = Schema.fromJsonString(
  Schema.Array(
    Schema.Struct({
      name: Schema.String,
      path: Schema.String,
      sha: NullableString,
      size: NullableInt,
    }),
  ),
);

/** What a workflow's file says. Neither host tells it in its API. */
export interface WorkflowFile {
  readonly file: string;
  readonly path: string;
  readonly name: string;
  /** It names its runs itself, with `run-name`. */
  readonly namesRuns: boolean;
  /** Null when it can't be started by hand. */
  readonly inputs: ReadonlyArray<CiWorkflowInput> | null;
}

export function readWorkflowFile(
  entry: { readonly name: string; readonly path: string },
  text: string,
): WorkflowFile {
  const workflow = Option.getOrNull(decodeYaml(text));
  const read = (key: string) => (isRecord(workflow) ? scalarText(workflow[key]).trim() : "");
  const inputs = parseDispatchInputs(text, []);
  return {
    file: entry.name,
    path: entry.path,
    name: read("name") || entry.name,
    namesRuns: read("run-name") !== "",
    // Neither host has environments, so there is nothing to choose one from.
    inputs:
      inputs?.map((input) =>
        input.type === "environment" ? { ...input, type: "string" as const } : input,
      ) ?? null,
  };
}

export const toWorkflow = (file: WorkflowFile): CiWorkflow | null =>
  file.inputs === null
    ? null
    : { id: ciIdFromName(file.file), name: file.name, path: file.path, inputs: file.inputs };

/** Null when unset, which Gitea writes as year 1 or 1970. */
function timeOf(value: string | null | undefined): string | null {
  const time = Date.parse(value ?? "");
  return Number.isNaN(time) || time < Date.UTC(2000, 0, 1) ? null : new Date(time).toISOString();
}

/** Gitea's own names for what happened to a pull request, which 1.25 and 1.26 give as the event. */
function eventName(event: string): string {
  if (/^pull_request_(?:sync|assign|label|milestone|review_request)$/u.test(event)) {
    return "pull_request";
  }
  if (/^pull_request_review_(?:approved|rejected|comment)$/u.test(event)) {
    return "pull_request_review";
  }
  return event === "pull_request_comment" ? "issue_comment" : event;
}

/** How both title a merge: "Fix the build (#12)" or "Merge pull request 'Fix' (#12) from x into main". */
const MERGED = /\(#(\d{1,9})\)(?: from .+)?$/u;

interface RunFacts {
  readonly id: number;
  readonly attempt: number;
  readonly number: number;
  readonly title: string | null | undefined;
  readonly file: string;
  readonly event: string;
  readonly status: CiStatus;
  readonly branch: string | null;
  readonly headRepository: string | null;
  readonly commitSha: string;
  readonly actor: typeof RawUser.Type | null | undefined;
  readonly pullRequestNumber: number | null;
  readonly createdAt: string;
  readonly startedAt: string | null;
  readonly updatedAt: string | null;
  readonly endedAt: string | null;
  readonly url: string;
}

export interface RunContext {
  readonly defaultBranch: string;
  /** By file name. */
  readonly workflows: ReadonlyMap<string, WorkflowFile>;
  /** For a run that hasn't started, on a server that doesn't say when it was created. */
  readonly now: string;
}

const isFinished = (status: CiStatus) =>
  status !== "queued" && status !== "waiting" && status !== "running";

function toRun(facts: RunFacts, context: RunContext): CiRun {
  const workflow = context.workflows.get(facts.file);
  const workflowName = firstText(workflow?.name, facts.file);
  const kind = runKind(facts.event, facts.branch, context.defaultBranch);
  // Both title a scheduled run after the last commit, which says nothing about it.
  const ownTitle =
    facts.event === "push" || kind === "pull-request" || workflow?.namesRuns === true;
  const login = facts.actor?.login?.trim() ?? "";
  const merged = facts.event === "push" ? MERGED.exec(facts.title?.trim() ?? "")?.[1] : undefined;
  return {
    id: String(facts.id),
    attempt: Math.max(1, facts.attempt),
    number: Math.max(1, facts.number),
    title: ownTitle ? firstText(facts.title, workflowName) : workflowName,
    workflowId: ciIdFromName(facts.file),
    workflowName,
    workflowPath: workflow?.path ?? null,
    event: facts.event,
    kind,
    status: facts.status,
    branch: facts.branch,
    ...(facts.headRepository === null ? {} : { headRepository: facts.headRepository }),
    commitSha: facts.commitSha,
    actor: login === "" ? null : { login, avatarUrl: facts.actor?.avatar_url ?? null },
    pullRequestNumber: facts.pullRequestNumber ?? (merged === undefined ? null : Number(merged)),
    createdAt: facts.createdAt,
    startedAt: facts.startedAt ?? facts.createdAt,
    updatedAt: facts.updatedAt ?? facts.endedAt ?? facts.startedAt ?? facts.createdAt,
    ...(isFinished(facts.status) && facts.endedAt !== null ? { endedAt: facts.endedAt } : {}),
    url: facts.url,
  };
}

/** A branch, a tag, or neither for a pull request's own ref. */
function readRef(ref: string): {
  readonly branch: string | null;
  readonly pullRequest: number | null;
} {
  const pull = /^refs\/pull\/(\d{1,9})\//u.exec(ref)?.[1] ?? /^#(\d{1,9})$/u.exec(ref)?.[1];
  if (pull !== undefined) return { branch: null, pullRequest: Number(pull) };
  return { branch: ref.replace(/^refs\/(?:heads|tags)\//u, "").trim() || null, pullRequest: null };
}

const RawUser = Schema.Struct({ login: NullableString, avatar_url: NullableString });

const RawGiteaRun = Schema.Struct({
  id: Schema.Int,
  run_attempt: NullableInt,
  run_number: NullableInt,
  display_title: NullableString,
  /** The workflow's file and the ref it ran on: "ci.yml@refs/heads/main". */
  path: Schema.String,
  event: Schema.String,
  status: NullableString,
  conclusion: NullableString,
  head_branch: NullableString,
  head_sha: Schema.String,
  trigger_actor: Schema.optional(Schema.NullOr(RawUser)),
  actor: Schema.optional(Schema.NullOr(RawUser)),
  pull_requests: Schema.optional(
    Schema.NullOr(
      Schema.Array(
        Schema.Struct({
          number: Schema.Int,
          head: Schema.optional(
            Schema.NullOr(
              Schema.Struct({
                ref: NullableString,
                repo: Schema.optional(Schema.NullOr(Schema.Struct({ url: NullableString }))),
              }),
            ),
          ),
        }),
      ),
    ),
  ),
  created_at: NullableString,
  updated_at: NullableString,
  started_at: NullableString,
  completed_at: NullableString,
  html_url: Schema.String,
});

export const RawGiteaRunJson = Schema.fromJsonString(RawGiteaRun);
export const RawGiteaRunsJson = Schema.fromJsonString(
  Schema.Struct({
    workflow_runs: Schema.NullOr(Schema.Array(RawGiteaRun)),
    total_count: Schema.Int,
  }),
);

export function toGiteaRun(raw: typeof RawGiteaRun.Type, context: RunContext): CiRun {
  const at = raw.path.includes("@refs/") ? raw.path.indexOf("@refs/") : raw.path.lastIndexOf("@");
  const ref = readRef(at === -1 ? (raw.head_branch ?? "") : raw.path.slice(at + 1));
  const event = eventName(raw.event);
  const pullRequest = raw.pull_requests?.[0];
  const isPullRequest = runKind(event, null, "") === "pull-request";
  const headRepository = /\/repos\/([^/]+\/[^/]+)\/?$/u.exec(
    pullRequest?.head?.repo?.url ?? "",
  )?.[1];
  const startedAt = timeOf(raw.started_at);
  return toRun(
    {
      id: raw.id,
      attempt: raw.run_attempt ?? 1,
      number: raw.run_number ?? 1,
      title: raw.display_title,
      file: at === -1 ? raw.path : raw.path.slice(0, at),
      event,
      status: toStatus(raw.status ?? null, raw.conclusion ?? null),
      branch: isPullRequest ? pullRequest?.head?.ref?.trim() || ref.branch : ref.branch,
      headRepository: isPullRequest ? (headRepository ?? null) : null,
      commitSha: raw.head_sha,
      actor: raw.trigger_actor ?? raw.actor,
      pullRequestNumber: ref.pullRequest ?? pullRequest?.number ?? null,
      createdAt: timeOf(raw.created_at) ?? startedAt ?? timeOf(raw.completed_at) ?? context.now,
      startedAt,
      updatedAt: timeOf(raw.updated_at),
      endedAt: timeOf(raw.completed_at),
      url: raw.html_url,
    },
    context,
  );
}

const RawForgejoRun = Schema.Struct({
  id: Schema.Int,
  index_in_repo: NullableInt,
  title: NullableString,
  /** The workflow's file. */
  workflow_id: Schema.String,
  /** A branch or a tag by its name, or "#12" for a pull request. */
  prettyref: NullableString,
  event: Schema.String,
  /** What the workflow's file calls it: `event` says "push" for a schedule. */
  trigger_event: NullableString,
  /** The webhook's body, as text. */
  event_payload: NullableString,
  status: Schema.String,
  need_approval: Schema.optional(Schema.NullOr(Schema.Boolean)),
  commit_sha: Schema.String,
  trigger_user: Schema.optional(Schema.NullOr(RawUser)),
  created: NullableString,
  updated: NullableString,
  started: NullableString,
  stopped: NullableString,
  html_url: Schema.String,
});

export const RawForgejoRunJson = Schema.fromJsonString(RawForgejoRun);
export const RawForgejoRunsJson = Schema.fromJsonString(
  Schema.Struct({
    workflow_runs: Schema.NullOr(Schema.Array(RawForgejoRun)),
    total_count: Schema.Int,
  }),
);

const FORGEJO_STATUS: Readonly<Record<string, CiStatus>> = {
  waiting: "queued",
  blocked: "waiting",
  running: "running",
  success: "success",
  failure: "failure",
  cancelled: "cancelled",
  skipped: "skipped",
};
const forgejoStatus = (status: string): CiStatus => FORGEJO_STATUS[status] ?? "neutral";

const decodePayload = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));
const at = (value: unknown, ...keys: ReadonlyArray<string>): string =>
  scalarText(
    keys.reduce<unknown>((from, key) => (isRecord(from) ? from[key] : null), value),
  ).trim();

export function toForgejoRun(raw: typeof RawForgejoRun.Type, context: RunContext): CiRun {
  const payload = Option.getOrNull(decodePayload(raw.event_payload ?? ""));
  const event = eventName(firstText(raw.trigger_event, raw.event));
  const ref = readRef(raw.prettyref?.trim() ?? "");
  const isPullRequest = runKind(event, null, "") === "pull-request";
  const pushedRef = event === "push" ? at(payload, "ref") : "";
  const status = forgejoStatus(raw.status);
  const createdAt = timeOf(raw.created) ?? timeOf(raw.started) ?? context.now;
  const number = Number(at(payload, "number") || at(payload, "pull_request", "number"));
  return toRun(
    {
      id: raw.id,
      attempt: 1,
      number: raw.index_in_repo ?? 1,
      title: raw.title,
      file: raw.workflow_id,
      event,
      status: raw.need_approval === true && !isFinished(status) ? "waiting" : status,
      branch: isPullRequest
        ? at(payload, "pull_request", "head", "ref") || ref.branch
        : pushedRef === ""
          ? ref.branch
          : readRef(pushedRef).branch,
      headRepository: isPullRequest
        ? at(payload, "pull_request", "head", "repo", "full_name") || null
        : null,
      commitSha: raw.commit_sha,
      actor: raw.trigger_user,
      pullRequestNumber:
        ref.pullRequest ??
        (isPullRequest && Number.isSafeInteger(number) && number > 0 ? number : null),
      createdAt,
      startedAt: timeOf(raw.started),
      updatedAt: timeOf(raw.updated),
      endedAt: timeOf(raw.stopped),
      url: raw.html_url,
    },
    context,
  );
}

const RawGiteaJob = Schema.Struct({
  id: Schema.Int,
  name: Schema.String,
  status: NullableString,
  conclusion: NullableString,
  started_at: NullableString,
  completed_at: NullableString,
  html_url: NullableString,
  steps: Schema.optional(
    Schema.NullOr(
      Schema.Array(
        Schema.Struct({
          name: NullableString,
          status: NullableString,
          conclusion: NullableString,
          started_at: NullableString,
          completed_at: NullableString,
        }),
      ),
    ),
  ),
});

export const RawGiteaJobsJson = Schema.fromJsonString(
  Schema.Struct({ jobs: Schema.NullOr(Schema.Array(RawGiteaJob)), total_count: Schema.Int }),
);

/** From its times alone, for a server that gives every step the job's status. */
function statusByTime(
  job: CiStatus,
  startedAt: string | null,
  completedAt: string | null,
): CiStatus {
  if (startedAt === null) return isFinished(job) ? "skipped" : "queued";
  if (completedAt === null && !isFinished(job)) return "running";
  return job === "success" ? "success" : "neutral";
}

export function toGiteaJob(raw: typeof RawGiteaJob.Type, abilities: GiteaAbilities): CiJob {
  const status = toStatus(raw.status ?? null, raw.conclusion ?? null);
  const startedAt = timeOf(raw.started_at);
  const completedAt = timeOf(raw.completed_at);
  const listed = (raw.steps ?? []).map((step, index): CiStep => {
    const times = { startedAt: timeOf(step.started_at), completedAt: timeOf(step.completed_at) };
    return {
      // 1 is the set up, which Gitea shows on its page and leaves out here.
      number: index + 2,
      name: firstText(step.name),
      status: abilities.stepStatus
        ? toStatus(step.status ?? null, step.conclusion ?? null)
        : statusByTime(status, times.startedAt, times.completedAt),
      ...times,
    };
  });
  const firstStart = listed.find((step) => step.startedAt !== null)?.startedAt ?? null;
  // An action that can't be fetched or an image that can't be pulled fails here.
  const setUp: CiStep = {
    number: 1,
    name: "Set up job",
    status: firstStart !== null ? "success" : isFinished(status) ? status : "running",
    startedAt,
    completedAt: firstStart ?? completedAt,
  };
  const steps = startedAt === null || listed.length === 0 ? [] : [setUp, ...listed];
  return {
    id: String(raw.id),
    name: firstText(raw.name),
    status,
    startedAt,
    completedAt,
    url: raw.html_url?.trim() || null,
    steps,
    ...(steps.length === 0 && startedAt !== null ? { hasLog: true } : {}),
  };
}

const RawForgejoJob = Schema.Struct({
  id: Schema.Int,
  name: Schema.String,
  attempt: NullableInt,
  /** 0 until a runner has taken it. */
  task_id: NullableInt,
  status: Schema.String,
  html_url: NullableString,
  /** Only when the job is read by itself, from Forgejo 17. */
  steps: Schema.optional(
    Schema.NullOr(
      Schema.Array(
        Schema.Struct({
          number: Schema.Int,
          name: NullableString,
          status: Schema.String,
          started: NullableString,
          stopped: NullableString,
        }),
      ),
    ),
  ),
});
export type RawForgejoJob = typeof RawForgejoJob.Type;

export const RawForgejoJobJson = Schema.fromJsonString(RawForgejoJob);
export const RawForgejoJobsJson = Schema.fromJsonString(Schema.NullOr(Schema.Array(RawForgejoJob)));

export function toForgejoJob(raw: RawForgejoJob): CiJob {
  const status = forgejoStatus(raw.status);
  const steps = (raw.steps ?? []).map((step): CiStep => ({
    number: step.number + 1,
    name: firstText(step.name),
    status: forgejoStatus(step.status),
    startedAt: timeOf(step.started),
    completedAt: timeOf(step.stopped),
  }));
  // A job has no times of its own. Its first and last steps are the set up and the clean up.
  const started = steps.flatMap((step) => step.startedAt ?? []);
  const ended = steps.flatMap((step) => step.completedAt ?? []);
  return {
    id: String(raw.id),
    name: firstText(raw.name),
    status,
    startedAt: started[0] ?? null,
    completedAt: isFinished(status) ? (ended.at(-1) ?? null) : null,
    url: raw.html_url?.trim() || null,
    steps,
    ...(steps.length === 0 && (raw.task_id ?? 0) > 0 ? { hasLog: true } : {}),
  };
}

export const RawBranchesJson = Schema.fromJsonString(
  Schema.NullOr(
    Schema.Array(
      Schema.Struct({
        name: Schema.String,
        commit: Schema.optional(Schema.NullOr(Schema.Struct({ timestamp: NullableString }))),
      }),
    ),
  ),
);
export const RawTagsJson = Schema.fromJsonString(
  Schema.NullOr(Schema.Array(Schema.Struct({ name: Schema.String }))),
);

/** Neither can search on every release, so what was read is searched here. */
export function toRefs(input: {
  readonly query: string;
  readonly branches: NonNullable<typeof RawBranchesJson.Type>;
  readonly tags: NonNullable<typeof RawTagsJson.Type>;
  /** Whether the query is itself the name of one. */
  readonly exact: { readonly branch: boolean; readonly tag: boolean };
  readonly hasMore: boolean;
}): CiRefsResult {
  const wanted = input.query.toLowerCase();
  const names = (exact: boolean, found: ReadonlyArray<{ readonly name: string }>) => [
    ...new Set([
      ...(exact ? [input.query] : []),
      ...found.flatMap(({ name }) =>
        name.trim() !== "" && name.toLowerCase().includes(wanted) ? [name] : [],
      ),
    ]),
  ];
  const time = (branch: (typeof input.branches)[number]) =>
    Date.parse(branch.commit?.timestamp ?? "") || 0;
  return {
    branches: names(
      input.exact.branch,
      input.branches.toSorted((left, right) => time(right) - time(left)),
    ),
    tags: names(input.exact.tag, input.tags),
    hasMore: input.hasMore,
  };
}

/** Gitea answers with `workflow_run_id`, Forgejo with the run's own `id`. */
export const RawDispatchJson = Schema.fromJsonString(
  Schema.Struct({ workflow_run_id: NullableInt, id: NullableInt }),
);
