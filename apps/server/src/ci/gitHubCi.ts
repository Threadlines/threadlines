/** Turning GitHub's Actions answers into the CI page's own shapes. No calls here. */
import type {
  CiAccess,
  CiJob,
  CiRefsResult,
  CiRun,
  CiRunKind,
  CiStatus,
  CiStep,
  CiWorkflowInput,
  CiWorkflowInputType,
} from "@threadlines/contracts";
import { fromYaml } from "@threadlines/shared/schemaYaml";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

const NullableString = Schema.NullOr(Schema.String);

/** The part of a run we use. The whole object is over 13 KB, this is under 600 bytes. */
export const RUN_JQ = `{id, run_attempt, run_number, display_title, name, workflow_id, path, event, status, conclusion, head_branch, head_repository: (.head_repository.full_name // null), head_sha, commit: ((.head_commit.message // "") | split("\\n")[0]), actor: ((.triggering_actor // .actor) | if . then {login, avatar_url} else null end), pull_request: (.pull_requests[0].number // null), created_at, run_started_at, updated_at, html_url}`;

const RawRun = Schema.Struct({
  id: Schema.Int,
  run_attempt: Schema.optional(Schema.NullOr(Schema.Int)),
  run_number: Schema.Int,
  display_title: Schema.optional(NullableString),
  name: Schema.optional(NullableString),
  workflow_id: Schema.Int,
  path: Schema.optional(NullableString),
  event: Schema.String,
  status: NullableString,
  conclusion: NullableString,
  head_branch: NullableString,
  head_repository: Schema.optional(NullableString),
  head_sha: Schema.String,
  commit: Schema.optional(NullableString),
  actor: Schema.NullOr(Schema.Struct({ login: Schema.String, avatar_url: NullableString })),
  pull_request: Schema.NullOr(Schema.Int),
  created_at: Schema.String,
  run_started_at: Schema.optional(NullableString),
  updated_at: Schema.String,
  html_url: Schema.String,
});
type RawRun = typeof RawRun.Type;

export const RawRunJson = Schema.fromJsonString(RawRun);
export const RawRunsJson = Schema.fromJsonString(
  Schema.Struct({ total: Schema.Int, runs: Schema.Array(RawRun) }),
);

export const JOBS_JQ =
  "{total: .total_count, jobs: [.jobs[] | {id, name, status, conclusion, started_at, completed_at, html_url, steps: [(.steps // [])[] | {number, name, status, conclusion, started_at, completed_at}]}]}";

const RawTimed = {
  name: Schema.String,
  status: NullableString,
  conclusion: NullableString,
  started_at: Schema.optional(NullableString),
  completed_at: Schema.optional(NullableString),
};
const RawJob = Schema.Struct({
  id: Schema.Int,
  ...RawTimed,
  html_url: Schema.optional(NullableString),
  steps: Schema.Array(Schema.Struct({ number: Schema.Int, ...RawTimed })),
});
type RawJob = typeof RawJob.Type;

export const RawJobsJson = Schema.fromJsonString(
  Schema.Struct({ total: Schema.Int, jobs: Schema.Array(RawJob) }),
);

export const RawAccessJson = Schema.fromJsonString(
  Schema.Struct({
    default_branch: Schema.String,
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

export const RawWorkflowsJson = Schema.fromJsonString(
  Schema.Array(
    Schema.Struct({
      id: Schema.Int,
      name: Schema.String,
      path: Schema.String,
      state: Schema.String,
    }),
  ),
);
export type GitHubWorkflowEntry = (typeof RawWorkflowsJson.Type)[number];

export const WORKFLOW_FILES_QUERY = `query($owner: String!, $name: String!) {
  repository(owner: $owner, name: $name) {
    object(expression: "HEAD:.github/workflows") {
      ... on Tree { entries { name object { ... on Blob { text isTruncated } } } }
    }
    environments(first: 100) { nodes { name } }
  }
}`;

export const RawWorkflowFilesJson = Schema.fromJsonString(
  Schema.Struct({
    data: Schema.Struct({
      repository: Schema.NullOr(
        Schema.Struct({
          object: Schema.NullOr(
            Schema.Struct({
              entries: Schema.optional(
                Schema.NullOr(
                  Schema.Array(
                    Schema.Struct({
                      name: Schema.String,
                      object: Schema.NullOr(
                        Schema.Struct({
                          text: Schema.optional(NullableString),
                          isTruncated: Schema.optional(Schema.NullOr(Schema.Boolean)),
                        }),
                      ),
                    }),
                  ),
                ),
              ),
            }),
          ),
          environments: Schema.optional(
            Schema.NullOr(
              Schema.Struct({
                nodes: Schema.NullOr(
                  Schema.Array(Schema.NullOr(Schema.Struct({ name: Schema.String }))),
                ),
              }),
            ),
          ),
        }),
      ),
    }),
  }),
);

/**
 * GitHub sorts tags by date and branches only by name, so the branches' dates
 * are read too. A name given in full is looked up by itself: a search for `v1`
 * can fill its page with `v1.30` and the like.
 */
export const REFS_QUERY = `query($owner: String!, $name: String!, $query: String!, $branch: String!, $tag: String!) {
  repository(owner: $owner, name: $name) {
    branch: ref(qualifiedName: $branch) { name }
    tag: ref(qualifiedName: $tag) { name }
    branches: refs(refPrefix: "refs/heads/", query: $query, first: 100) {
      nodes { name target { ... on Commit { committedDate } } }
      pageInfo { hasNextPage }
    }
    tags: refs(
      refPrefix: "refs/tags/", query: $query, first: 30
      orderBy: { field: TAG_COMMIT_DATE, direction: DESC }
    ) {
      nodes { name }
      pageInfo { hasNextPage }
    }
  }
}`;

const RawRef = Schema.optional(Schema.NullOr(Schema.Struct({ name: Schema.String })));

const RawRefs = Schema.NullOr(
  Schema.Struct({
    nodes: Schema.NullOr(
      Schema.Array(
        Schema.NullOr(
          Schema.Struct({
            name: Schema.String,
            target: Schema.optional(
              Schema.NullOr(Schema.Struct({ committedDate: Schema.optional(NullableString) })),
            ),
          }),
        ),
      ),
    ),
    pageInfo: Schema.Struct({ hasNextPage: Schema.Boolean }),
  }),
);

export const RawRefsJson = Schema.fromJsonString(
  Schema.Struct({
    data: Schema.Struct({
      repository: Schema.NullOr(
        Schema.Struct({ branch: RawRef, tag: RawRef, branches: RawRefs, tags: RawRefs }),
      ),
    }),
  }),
);

export function toRefs({ data: { repository } }: typeof RawRefsJson.Type): CiRefsResult {
  const branches = (repository?.branches?.nodes ?? [])
    .flatMap((node) =>
      // The merge queue's own, gone within minutes.
      node === null || node.name.startsWith("gh-readonly-queue/")
        ? []
        : [{ name: node.name, committedAt: node.target?.committedDate ?? "" }],
    )
    .toSorted((left, right) => right.committedAt.localeCompare(left.committedAt));
  const tags = (repository?.tags?.nodes ?? []).flatMap((node) => node ?? []);
  const names = (exact: typeof RawRef.Type, found: ReadonlyArray<{ readonly name: string }>) => [
    ...new Set([...(exact ? [exact] : []), ...found].map(({ name }) => name)),
  ];
  return {
    branches: names(repository?.branch, branches),
    tags: names(repository?.tag, tags),
    hasMore:
      repository?.branches?.pageInfo.hasNextPage === true ||
      repository?.tags?.pageInfo.hasNextPage === true,
  };
}

export const RawDispatchJson = Schema.fromJsonString(
  Schema.Struct({ workflow_run_id: Schema.optional(Schema.NullOr(Schema.Int)) }),
);

export const RawAnnotationsJson = Schema.fromJsonString(Schema.Array(Schema.String));

export function toAccess(raw: typeof RawAccessJson.Type): CiAccess {
  return {
    canWrite: raw.permissions?.push === true,
    canAdminister: raw.permissions?.admin === true,
    defaultBranch: raw.default_branch,
  };
}

export function toStatus(status: string | null, conclusion: string | null): CiStatus {
  if (status !== "completed") {
    if (status === "in_progress") return "running";
    return status === "waiting" || status === "action_required" ? "waiting" : "queued";
  }
  switch (conclusion) {
    case "success":
      return "success";
    case "failure":
    case "startup_failure":
      return "failure";
    case "timed_out":
      return "timed-out";
    case "cancelled":
    case "stale":
      return "cancelled";
    case "skipped":
      return "skipped";
    case "action_required":
      return "waiting";
    default:
      return "neutral";
  }
}

/** `v1.2.3`, `1.2`, `desktop-v2.0.0-beta.1`: how release tags and branches are named. */
const VERSION_NAME = /(?:^|[/@_-])v?\d+\.\d+(?:\.\d+)?(?:[-+.][0-9A-Za-z.-]+)?$/u;
const RELEASE_BRANCH = /^(?:releases?|hotfix(?:es)?)[/-]/iu;
const PULL_REQUEST_EVENTS = new Set([
  "pull_request",
  "pull_request_target",
  "pull_request_review",
  "pull_request_review_comment",
]);
const QUEUE_BRANCH = /^gh-readonly-queue\/.*\/pr-(\d+)-[0-9a-f]+$/u;

export function runKind(event: string, branch: string | null, defaultBranch: string): CiRunKind {
  if (event === "merge_group" || branch?.startsWith("gh-readonly-queue/")) return "merge-queue";
  if (PULL_REQUEST_EVENTS.has(event)) return "pull-request";
  if (event === "release") return "release";
  if (branch === null) return "other";
  if (branch === defaultBranch) return "main";
  return RELEASE_BRANCH.test(branch) || VERSION_NAME.test(branch) ? "release" : "other";
}

const firstText = (...values: ReadonlyArray<string | null | undefined>): string =>
  values.find((value) => value !== null && value !== undefined && value.trim() !== "")?.trim() ??
  "Untitled";

/** GitHub cuts a push's long title, and the pull request's number goes with the end of it. */
function isCutShort({ event, display_title: title, commit }: RawRun): boolean {
  return (
    event === "push" &&
    title?.endsWith("…") === true &&
    commit?.startsWith(title.slice(0, -1)) === true
  );
}

export function toRun(
  raw: RawRun,
  context: {
    readonly defaultBranch: string;
    /** A workflow's own name by id: a run reports its title there when the file sets `run-name`. */
    readonly workflowNames: ReadonlyMap<string, string>;
  },
): CiRun {
  const branch = raw.head_branch?.trim() ? raw.head_branch.trim() : null;
  const queued = branch === null ? null : QUEUE_BRANCH.exec(branch);
  const kind = runKind(raw.event, branch, context.defaultBranch);
  const workflowId = String(raw.workflow_id);
  return {
    id: String(raw.id),
    attempt: Math.max(1, raw.run_attempt ?? 1),
    number: Math.max(1, raw.run_number),
    // A merge queue run is titled after its workflow; its commit names the pull request.
    title:
      kind === "merge-queue" || isCutShort(raw)
        ? firstText(raw.commit, raw.display_title, raw.name)
        : firstText(raw.display_title, raw.name),
    workflowId,
    workflowName: firstText(context.workflowNames.get(workflowId), raw.name, raw.display_title),
    // GitHub's own runs (Dependabot, CodeQL default setup) have no file in the repository.
    workflowPath: raw.path?.startsWith(".github/") ? (raw.path.split("@")[0] ?? raw.path) : null,
    event: raw.event,
    kind,
    status: toStatus(raw.status, raw.conclusion),
    branch,
    ...(raw.head_repository?.trim() ? { headRepository: raw.head_repository.trim() } : {}),
    commitSha: raw.head_sha,
    actor:
      raw.actor === null || raw.actor.login.trim() === ""
        ? null
        : { login: raw.actor.login, avatarUrl: raw.actor.avatar_url },
    pullRequestNumber: raw.pull_request ?? (queued === null ? null : Number(queued[1])),
    createdAt: raw.created_at,
    startedAt: raw.run_started_at ?? raw.created_at,
    updatedAt: raw.updated_at,
    url: raw.html_url,
  };
}

export function toJob(raw: RawJob): CiJob {
  const status = toStatus(raw.status, raw.conclusion);
  return {
    id: String(raw.id),
    name: firstText(raw.name),
    status,
    // GitHub fills in a start time for a job that is still queued.
    startedAt: status === "queued" || status === "waiting" ? null : (raw.started_at ?? null),
    completedAt: raw.completed_at ?? null,
    url: raw.html_url?.trim() ? raw.html_url : null,
    steps: raw.steps.flatMap((step): ReadonlyArray<CiStep> =>
      step.number < 1
        ? []
        : [
            {
              number: step.number,
              name: firstText(step.name),
              status: toStatus(step.status, step.conclusion),
              startedAt: step.started_at ?? null,
              completedAt: step.completed_at ?? null,
            },
          ],
    ),
  };
}

const decodeYaml = Schema.decodeUnknownOption(fromYaml(Schema.Unknown));

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const scalarText = (value: unknown): string =>
  typeof value === "string" || typeof value === "number" || typeof value === "boolean"
    ? String(value)
    : "";

const INPUT_TYPES: ReadonlySet<string> = new Set<CiWorkflowInputType>([
  "string",
  "number",
  "boolean",
  "choice",
  "environment",
]);

/**
 * The inputs of a workflow's `workflow_dispatch` trigger, in file order; null
 * when it can't be started by hand or the file doesn't parse.
 */
export function parseDispatchInputs(
  file: string,
  environments: ReadonlyArray<string>,
): ReadonlyArray<CiWorkflowInput> | null {
  const workflow = Option.getOrNull(decodeYaml(file));
  if (!isRecord(workflow)) return null;
  const triggers = workflow["on"];
  if (triggers === "workflow_dispatch") return [];
  if (Array.isArray(triggers)) return triggers.includes("workflow_dispatch") ? [] : null;
  if (!isRecord(triggers) || !("workflow_dispatch" in triggers)) return null;
  const dispatch = triggers["workflow_dispatch"];
  const inputs = isRecord(dispatch) ? dispatch["inputs"] : null;
  if (!isRecord(inputs)) return [];
  return Object.entries(inputs).flatMap(([name, value]): ReadonlyArray<CiWorkflowInput> => {
    if (name.trim() === "") return [];
    const input = isRecord(value) ? value : {};
    const declared = scalarText(input["type"]);
    const type = (INPUT_TYPES.has(declared) ? declared : "string") as CiWorkflowInputType;
    const options =
      type === "environment"
        ? environments
        : type === "choice" && Array.isArray(input["options"])
          ? input["options"].map(scalarText)
          : [];
    const description = scalarText(input["description"]).trim();
    const declaredDefault = scalarText(input["default"]);
    return [
      {
        name: name.trim(),
        description: description === "" ? null : description,
        type,
        required: input["required"] === true || input["required"] === "true",
        defaultValue:
          type === "boolean"
            ? String(declaredDefault === "true")
            : // GitHub preselects the first option of a choice that names no default.
              type === "choice" && declaredDefault === ""
              ? (options[0] ?? "")
              : declaredDefault,
        options,
      },
    ];
  });
}
