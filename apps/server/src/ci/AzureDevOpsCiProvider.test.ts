import { describe, expect, it } from "@effect/vitest";
import { VcsProcessExitError, VcsProcessTimeoutError } from "@threadlines/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { ChildProcessSpawner } from "effect/process";

import {
  AzureDevOpsCli,
  AzureDevOpsCliError,
  type AzureDevOpsCliShape,
  type AzureDevOpsInvokeInput,
} from "../sourceControl/AzureDevOpsCli.ts";
import { make } from "./AzureDevOpsCiProvider.ts";
import { CiProviderRegistry, fromProviders } from "./CiProvider.ts";
import { ciIdFromUuid } from "./ciIds.ts";
import { CiRequests, makeCiRequestBudget } from "./ciRequestBudget.ts";

const REPOSITORY = { cwd: "/work/app", host: "dev.azure.com", repository: "acme/My Platform/app" };
const ACCESS = { canWrite: true, canAdminister: true, defaultBranch: "main" };
const REPOSITORY_ID = "154cef56-88a3-482c-bc3e-b6066c83169e";
const PROJECT_ID = "be1b070f-be15-4154-aade-b1d3bfb17054";
const OTHER_ID = "b6d3bc6a-c8b9-4e27-8b52-34914f542547";

const RAW_REPOSITORY = {
  id: REPOSITORY_ID,
  name: "app",
  url: `https://dev.azure.com/acme/${PROJECT_ID}/_apis/git/repositories/${REPOSITORY_ID}`,
  project: { id: PROJECT_ID, name: "My Platform" },
  defaultBranch: "refs/heads/main",
  webUrl: "https://dev.azure.com/acme/My%20Platform/_git/app",
};

/** `GET build/builds`, by the way the API names things. */
type Call = Pick<
  AzureDevOpsInvokeInput,
  "organization" | "routeParameters" | "queryParameters" | "body"
> & { readonly to: string };

const output = (stdout: string) => ({
  exitCode: ChildProcessSpawner.ExitCode(0),
  stdout,
  stderr: "",
  stdoutTruncated: false,
  stderrTruncated: false,
});

const isCliError = Schema.is(AzureDevOpsCliError);

/** Answers each call by its name, and keeps what was asked, but for the repository itself. */
function fakeAzure(
  answer: (call: Call) => unknown,
  cli: Partial<Pick<AzureDevOpsCliShape, "execute" | "rest">> = {},
) {
  const calls: Call[] = [];
  const repositoryReads: Call[] = [];
  const respond = (input: AzureDevOpsInvokeInput) => {
    const call: Call = {
      to: `${input.method} ${input.area}/${input.resource}`,
      organization: input.organization,
      ...(input.routeParameters ? { routeParameters: input.routeParameters } : {}),
      ...(input.queryParameters ? { queryParameters: input.queryParameters } : {}),
      ...(input.body === undefined ? {} : { body: input.body }),
    };
    if (call.to === "GET git/repositories") {
      repositoryReads.push(call);
      return RAW_REPOSITORY;
    }
    calls.push(call);
    return answer(call);
  };
  const settle = <A>(result: unknown, wrap: (value: unknown) => A) =>
    isCliError(result) ? Effect.fail(result) : Effect.succeed(wrap(result));
  const service: Partial<AzureDevOpsCliShape> = {
    invoke: (input) =>
      Effect.suspend(() =>
        settle(respond(input), (value) =>
          output(value === undefined ? "" : JSON.stringify(value, null, 2)),
        ),
      ),
    invokeBinary: (input) =>
      Effect.suspend(() => settle(respond(input), (value) => Buffer.from(String(value)))),
    ...cli,
  };
  const provide = Layer.effect(
    CiProviderRegistry,
    Effect.map(make(), (provider) => fromProviders([provider])),
  ).pipe(
    Layer.provide(Layer.succeed(AzureDevOpsCli, service as AzureDevOpsCliShape)),
    Layer.provide(Layer.succeed(CiRequests, makeCiRequestBudget())),
  );
  return { calls, repositoryReads, provide };
}

const COMMAND = "az devops invoke --org https://dev.azure.com/acme --in-file /tmp/ado-1/body.json";
const failed = (stderr: string) =>
  new AzureDevOpsCliError({
    operation: "execute",
    detail: "Azure DevOps CLI is not authenticated. Run az login and retry.",
    cause: new VcsProcessExitError({
      operation: "AzureDevOpsCli.execute",
      command: COMMAND,
      cwd: "/work/app",
      exitCode: 1,
      detail: stderr,
    }),
  });
const timedOut = new AzureDevOpsCliError({
  operation: "execute",
  detail: `VcsProcessTimeoutError\n${COMMAND}`,
  cause: new VcsProcessTimeoutError({
    operation: "AzureDevOpsCli.execute",
    command: COMMAND,
    cwd: "/work/app",
    timeoutMs: 60_000,
  }),
});

const build = (overrides: Record<string, unknown> = {}) => ({
  id: 1255467,
  buildNumber: "20261023.1",
  status: "completed",
  result: "succeeded",
  reason: "manual",
  queueTime: "2026-10-23T05:40:21.5883556Z",
  startTime: "2026-10-23T09:32:47.6091005Z",
  finishTime: "2026-10-23T09:48:39.2571809Z",
  lastChangedDate: "2026-10-23T09:48:39.49Z",
  sourceBranch: "refs/heads/main",
  sourceVersion: "9e35cc958a5c0bf20c0b1ae4e32c8b0dc399c873",
  triggerInfo: {},
  definition: { id: 3456, name: "Nightly" },
  repository: { id: REPOSITORY_ID, type: "TfsGit", name: "app" },
  requestedFor: { displayName: "Ada Lovelace" },
  ...overrides,
});

const provider = Effect.map(CiProviderRegistry, (registry) => registry.get("azure-devops")!);

describe("AzureDevOpsCiProvider", () => {
  it.effect("says what each build is for, and looks up the titles Azure leaves out", () => {
    const azure = fakeAzure(({ to }) => {
      switch (to) {
        case "POST git/commitsBatch":
          return {
            value: [{ commitId: "aa11", comment: "Merged PR 41: Fix sign-in\n\nRelated: #7" }],
          };
        case "GET git/pullRequests":
          return {
            value: [{ pullRequestId: 42, title: "Add search", sourceRefName: "refs/heads/search" }],
          };
        default:
          return {
            value: [
              build({
                id: 9,
                reason: "individualCI",
                status: "inProgress",
                result: undefined,
                finishTime: undefined,
                triggerInfo: { "ci.message": "Tidy up\n\nMore words" },
                sourceBranch: "refs/tags/v1.4.0",
              }),
              build({ id: 8, reason: "batchedCI", sourceVersion: "aa11", result: "failed" }),
              build({
                id: 7,
                reason: "pullRequest",
                sourceBranch: "refs/pull/42/merge",
                triggerInfo: { "pr.number": "42", "pr.isFork": "False" },
                parameters: '{"system.pullRequest.sourceCommitId":"bb22"}',
              }),
              build({
                id: 6,
                reason: "schedule",
                result: "partiallySucceeded",
                triggerInfo: { scheduleName: null },
                requestedFor: { displayName: "Microsoft.VisualStudio.Services.TFS" },
              }),
              { id: "odd" },
              build({ id: 5, repository: { id: OTHER_ID, type: "TfsGit" } }),
              build({ id: 4, status: "somethingNew", result: undefined, finishTime: undefined }),
            ],
          };
      }
    });
    return Effect.gen(function* () {
      const ci = yield* provider;
      const read = ci.listRuns(REPOSITORY, ACCESS, { page: 1, perPage: 100 });
      const { runs } = yield* read;
      expect(
        runs.map((run) => [run.id, run.event, run.kind, run.status, run.branch, run.title]),
      ).toEqual([
        ["9", "push", "release", "running", "v1.4.0", "Tidy up"],
        ["8", "push", "main", "failure", "main", "Merged PR 41: Fix sign-in"],
        ["7", "pull_request", "pull-request", "success", "search", "Add search"],
        ["6", "schedule", "main", "neutral", "main", "Nightly"],
        ["4", "workflow_dispatch", "main", "queued", "main", "Nightly"],
      ]);
      expect(runs.map((run) => run.pullRequestNumber)).toEqual([null, 41, 42, null, null]);
      expect(runs.map((run) => run.actor?.login)).toEqual([
        "Ada Lovelace",
        "Ada Lovelace",
        "Ada Lovelace",
        undefined,
        "Ada Lovelace",
      ]);
      expect(runs[2]).toMatchObject({
        commitSha: "bb22",
        url: "https://dev.azure.com/acme/My%20Platform/_build/results?buildId=7",
      });
      // The titles are remembered, so the next look costs one call.
      const asked = azure.calls.length;
      yield* read;
      expect(azure.calls).toHaveLength(asked + 1);
    }).pipe(Effect.provide(azure.provide));
  });

  it.effect("walks to a page nobody led to, and remembers the way", () => {
    const next: Record<string, string> = { "": "t2", t2: "t3" };
    const azure = fakeAzure(({ queryParameters }) => {
      const token = queryParameters?.["continuationToken"] ?? "";
      const page = ["", "t2", "t3"].indexOf(token);
      return { value: [build({ id: 100 - page })], continuation_token: next[token] ?? null };
    });
    return Effect.gen(function* () {
      const ci = yield* provider;
      const createdSince = "2026-10-20T00:00:00.000Z";
      const read = (page: number) =>
        ci
          .listRuns(REPOSITORY, ACCESS, { page, perPage: 50, branch: "main", createdSince })
          .pipe(Effect.map(({ runs, hasMore }) => [runs[0]?.id, hasMore]));
      expect(yield* read(3)).toEqual(["98", false]);
      expect(azure.calls).toHaveLength(3);
      expect(yield* read(2)).toEqual(["99", true]);
      expect(azure.calls).toHaveLength(4);
      expect(azure.calls[3]).toMatchObject({
        organization: "https://dev.azure.com/acme",
        routeParameters: { project: PROJECT_ID },
        queryParameters: {
          repositoryId: REPOSITORY_ID,
          repositoryType: "TfsGit",
          queryOrder: "queueTimeDescending",
          branchName: "refs/heads/main",
          minTime: createdSince,
          $top: "50",
          continuationToken: "t2",
        },
      });
    }).pipe(Effect.provide(azure.provide));
  });

  it.effect(
    "cuts failures off by itself, because Azure takes no start time beside a result",
    () => {
      const azure = fakeAzure(() => ({
        value: [
          build({ id: 3, result: "failed", queueTime: "2026-10-23T05:00:00.1234567Z" }),
          build({ id: 2, result: "failed", queueTime: "2026-10-21T05:00:00.1234567Z" }),
        ],
        continuation_token: "2026-10-20T05:00:00.1234567Z",
      }));
      return Effect.gen(function* () {
        const ci = yield* provider;
        const page = yield* ci.listRuns(REPOSITORY, ACCESS, {
          failedOnly: true,
          createdSince: "2026-10-22T00:00:00Z",
          page: 1,
          perPage: 50,
        });
        expect(page.runs.map((run) => run.id)).toEqual(["3"]);
        expect(page.hasMore).toBe(false);
        expect(azure.calls[0]?.queryParameters).toMatchObject({ resultFilter: "failed" });
        expect(azure.calls[0]?.queryParameters).not.toHaveProperty("minTime");
      }).pipe(Effect.provide(azure.provide));
    },
  );

  it.effect("tells a build that ran again from its first end, though the id is the same", () => {
    const answers = [
      build({ result: "failed" }),
      build({ status: "inProgress", result: undefined }),
      build({ finishTime: "2026-10-23T11:00:00Z" }),
    ];
    const azure = fakeAzure(() => answers.shift());
    return Effect.gen(function* () {
      const ci = yield* provider;
      const read = ci
        .getRun(REPOSITORY, ACCESS, "1255467")
        .pipe(Effect.map(({ status, attempt, endedAt }) => [status, attempt, endedAt]));
      expect(yield* read).toEqual(["failure", 1, "2026-10-23T09:48:39.2571809Z"]);
      expect(yield* read).toEqual(["running", 1, undefined]);
      expect(yield* read).toEqual(["success", 1, "2026-10-23T11:00:00Z"]);
    }).pipe(Effect.provide(azure.provide));
  });

  describe("jobs", () => {
    const uuid = (last: number) => `5d852f12-6d16-5a7f-74ff-${String(last).padStart(12, "0")}`;
    const record = (
      id: number,
      parent: number | null,
      type: string,
      name: string,
      more: Record<string, unknown> = {},
    ) => ({
      id: uuid(id),
      parentId: parent === null ? null : uuid(parent),
      type,
      name,
      state: "completed",
      result: "succeeded",
      startTime: "2026-10-23T09:32:55.3466667Z",
      finishTime: "2026-10-23T09:48:32.03Z",
      order: 1,
      log: null,
      ...more,
    });
    const pending = { state: "pending", result: null, startTime: null, finishTime: null };
    const issue = (message: string) => ({ issues: [{ type: "error", message }] });
    const LOST = "We stopped hearing from agent Azure Pipelines 20.";
    const LATE = "The job running on agent a1 ran longer than the maximum time of 60 minutes.";
    // Azure gives them in no order at all.
    const RECORDS = [
      record(9, 7, "Task", "Run tests", { order: 2, result: "failed", log: { id: 8 } }),
      record(20, null, "Stage", "Deploy", { order: 2, ...pending }),
      record(21, 20, "Checkpoint", "Checkpoint", {
        state: "inProgress",
        result: null,
        order: null,
      }),
      record(22, 20, "Phase", "Production", pending),
      record(1, null, "Stage", "Build"),
      record(2, 1, "Checkpoint", "Checkpoint", { order: null }),
      record(12, 11, "Job", "macOS", { result: "canceled", ...issue(LATE) }),
      record(11, 1, "Phase", "macOS", { order: 3, result: "canceled" }),
      record(8, 7, "Task", "Initialize job", { log: { id: 4 } }),
      record(7, 6, "Job", "Linux", { result: "failed", log: { id: 12 } }),
      record(6, 1, "Phase", "Linux", { result: "failed" }),
      record(3, 1, "Phase", "Windows", { order: 2, result: "failed" }),
      record(4, 3, "Job", "Windows", { result: "abandoned", ...issue(LOST) }),
      record(5, 4, "Task", "Build", { result: "abandoned" }),
      { type: "Job" },
    ];
    const answerWith = (log: (call: Call) => unknown) => (call: Call) => {
      if (call.to === "GET build/builds") return build({ result: "failed" });
      return call.to === "GET build/timeline" ? { records: RECORDS } : log(call);
    };
    const linux = (id: string) => ({
      runId: "1255467",
      job: {
        id,
        name: "Linux",
        status: "failure" as const,
        startedAt: null,
        completedAt: null,
        url: null,
        steps: [],
      },
    });

    it.effect(
      "lists them by stage, with one that waits, one that was lost and one too late",
      () => {
        const azure = fakeAzure(answerWith(() => ""));
        return Effect.gen(function* () {
          const ci = yield* provider;
          const jobs = yield* ci.listJobs(REPOSITORY, "1255467");
          expect(jobs.map(({ name, status, message }) => [name, status, message])).toEqual([
            ["Build / Linux", "failure", undefined],
            ["Build / Windows", "failure", LOST],
            ["Build / macOS", "timed-out", LATE],
            ["Deploy / Production", "waiting", undefined],
          ]);
          expect(jobs[0]).toMatchObject({
            id: ciIdFromUuid(uuid(7)),
            url: `https://dev.azure.com/acme/My%20Platform/_build/results?buildId=1255467&view=logs&j=${uuid(7)}`,
            steps: [
              { number: 1, name: "Initialize job", status: "success" },
              { number: 2, name: "Run tests", status: "failure" },
            ],
          });
        }).pipe(Effect.provide(azure.provide));
      },
    );

    it.effect("has no jobs for a build that ended before Azure planned any", () => {
      const azure = fakeAzure(({ to }) => (to === "GET build/builds" ? build() : undefined));
      return Effect.gen(function* () {
        const ci = yield* provider;
        expect(yield* ci.listJobs(REPOSITORY, "1255467")).toEqual([]);
      }).pipe(Effect.provide(azure.provide));
    });

    it.effect("reads the log of a step, of the job, and only the end of a huge one", () => {
      const azure = fakeAzure(
        answerWith(({ routeParameters, queryParameters }) => {
          if (routeParameters?.["logId"] === "8") return "2026-10-23T09:48:25.6Z ##[error]Boom\r\n";
          if (routeParameters?.["logId"] === undefined) {
            return { value: [{ id: 12, lineCount: 900_000 }] };
          }
          return queryParameters?.["startLine"] === "880000"
            ? `${"x".repeat(2_000_000)}\nthe failure`
            : new AzureDevOpsCliError({
                operation: "ci.jobLog",
                detail: "Azure DevOps binary response exceeded the 8000000-byte limit.",
              });
        }),
      );
      return Effect.gen(function* () {
        const ci = yield* provider;
        const job = linux(ciIdFromUuid(uuid(7))!);
        expect(yield* ci.jobLog(REPOSITORY, { ...job, stepNumber: 2 })).toEqual({
          text: "2026-10-23T09:48:25.6Z ##[error]Boom\r\n",
          truncated: false,
          isStep: true,
        });
        expect(yield* ci.jobLog(REPOSITORY, job)).toEqual({
          text: "the failure",
          truncated: true,
          isStep: false,
        });
        const none = yield* ci.jobLog(REPOSITORY, linux(ciIdFromUuid(uuid(4))!)).pipe(Effect.flip);
        expect(none.reason).toBe("log-not-ready");
      }).pipe(Effect.provide(azure.provide));
    });
  });

  it.effect("never touches another repository's run or pipeline, whose numbers are shared", () => {
    const azure = fakeAzure(({ to }) =>
      to === "GET build/builds"
        ? build({ repository: { id: OTHER_ID, type: "TfsGit" } })
        : { id: 3456, name: "Other", repository: { id: OTHER_ID }, process: { type: 1 } },
    );
    return Effect.gen(function* () {
      const ci = yield* provider;
      const attempts = [
        ci.runAction(REPOSITORY, "1255467", "cancel"),
        ci.runAction(REPOSITORY, "1255467", "rerun-failed"),
        ci.getRun(REPOSITORY, ACCESS, "1255467").pipe(Effect.asVoid),
        ci.listJobs(REPOSITORY, "1255467").pipe(Effect.asVoid),
        ci
          .dispatch(REPOSITORY, { workflowId: "3456", ref: "main", inputs: {} })
          .pipe(Effect.asVoid),
      ];
      for (const attempt of attempts) {
        const error = yield* Effect.flip(attempt);
        expect(error.reason).toBe("not-found");
      }
      expect(new Set(azure.calls.map((call) => call.to))).toEqual(
        new Set(["GET build/builds", "GET build/definitions"]),
      );
    }).pipe(Effect.provide(azure.provide));
  });

  it.effect("never asks about a path that leaves the repository", () => {
    const azure = fakeAzure(() => "");
    return Effect.gen(function* () {
      const ci = yield* provider;
      for (const repository of [
        "acme/../app",
        "acme/a/b/c",
        "acme/a/b?x=1",
        "a b/c/d",
        "acme//d",
      ]) {
        const error = yield* ci
          .runAction({ ...REPOSITORY, repository }, "1", "cancel")
          .pipe(Effect.flip);
        expect(error.reason).toBe("not-found");
      }
      const error = yield* ci.runAction(REPOSITORY, "1/../2", "cancel").pipe(Effect.flip);
      expect(error.reason).toBe("not-found");
      expect(azure.calls).toEqual([]);
    }).pipe(Effect.provide(azure.provide));
  });

  it.effect("cancels a run and re-runs its failed jobs, but not a whole run", () => {
    const azure = fakeAzure(() => build());
    return Effect.gen(function* () {
      const ci = yield* provider;
      yield* ci.runAction(REPOSITORY, "1255467", "cancel");
      yield* ci.runAction(REPOSITORY, "1255467", "rerun-failed");
      const routeParameters = { project: PROJECT_ID, buildId: "1255467" };
      expect(azure.calls.filter((call) => call.to.startsWith("PATCH"))).toEqual([
        expect.objectContaining({ routeParameters, body: { status: "cancelling" } }),
        expect.objectContaining({ routeParameters, queryParameters: { retry: "true" }, body: {} }),
      ]);
      const asked = azure.calls.length;
      const error = yield* ci.runAction(REPOSITORY, "1255467", "rerun-all").pipe(Effect.flip);
      expect(error.reason).toBe("failed");
      expect(azure.calls).toHaveLength(asked);
    }).pipe(Effect.provide(azure.provide));
  });

  it.effect("makes a form from the pipeline's file and its variables", () => {
    const file = `trigger: none
parameters:
- name: channel
  displayName: Release channel
  values: [nightly, stable]
- name: dryRun
  type: boolean
  default: true
- name: version
  type: string
- name: hooks
  type: stepList
  default: []
steps:
- \${{ if eq(parameters.dryRun, true) }}:
  - script: a
- \${{ if eq(parameters.dryRun, true) }}:
  - script: b
`;
    const definition = (id: number, name: string, yamlFilename: string | null) => ({
      id,
      name,
      queueStatus: "enabled",
      quality: "definition",
      repository: { id: REPOSITORY_ID },
      process: yamlFilename === null ? { type: 1 } : { type: 2, yamlFilename },
    });
    const azure = fakeAzure(({ to, queryParameters }) => {
      if (to === "GET build/definitions") {
        return {
          value: [
            {
              ...definition(1, "Release", "/ci/release.yml"),
              variables: {
                channel: { value: "beta", allowOverride: true },
                apiKey: { value: null, allowOverride: true, isSecret: true },
                fixed: { value: "1" },
              },
            },
            definition(2, "Gone", "/gone.yml"),
            definition(3, "Needs steps", "/steps.yml"),
            definition(4, "Classic", null),
            { ...definition(5, "Off", "/ci/release.yml"), queueStatus: "disabled" },
            { ...definition(6, "Other", "/ci/release.yml"), repository: { id: OTHER_ID } },
          ],
        };
      }
      switch (queryParameters?.["path"]) {
        case "/ci/release.yml":
          return { content: file };
        case "/steps.yml":
          return { content: "parameters:\n- name: hooks\n  type: stepList\n" };
        default:
          return failed(
            "ERROR: TF401174: The item 'gone.yml' could not be found in the repository",
          );
      }
    });
    return Effect.gen(function* () {
      const ci = yield* provider;
      const field = { description: null, required: false, options: [] };
      expect(yield* ci.listWorkflows(REPOSITORY, ACCESS)).toEqual([
        {
          id: "1",
          name: "Release",
          path: "/ci/release.yml",
          inputs: [
            {
              name: "channel",
              description: "Release channel",
              type: "choice",
              required: true,
              defaultValue: "nightly",
              options: ["nightly", "stable"],
            },
            { ...field, name: "dryRun", type: "boolean", defaultValue: "true" },
            { ...field, name: "version", type: "string", required: true, defaultValue: "" },
            {
              ...field,
              name: "variables.channel",
              description: "Variable channel",
              type: "string",
              defaultValue: "beta",
            },
          ],
        },
        { id: "4", name: "Classic", path: "Classic", inputs: [] },
      ]);
    }).pipe(Effect.provide(azure.provide));
  });

  it.effect("on Windows, never asks az for a name cmd.exe could run, and lists the rest", () => {
    const definition = (id: number, yamlFilename: string) => ({
      id,
      name: `Pipeline ${id}`,
      queueStatus: "enabled",
      quality: "definition",
      repository: { id: REPOSITORY_ID },
      process: { type: 2, yamlFilename },
    });
    const azure = fakeAzure(({ to, routeParameters }) => {
      if (to === "GET git/items") return { content: "steps: []" };
      return routeParameters?.["definitionId"] === undefined
        ? { value: [definition(1, '/ci/x"&calc&.yml'), definition(2, "/ci/a.yml")] }
        : definition(2, "/ci/a.yml");
    });
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
    return Effect.gen(function* () {
      Object.defineProperty(process, "platform", { ...platform, value: "win32" });
      const ci = yield* provider;
      const workflows = yield* ci.listWorkflows(REPOSITORY, ACCESS);
      expect(workflows.map(({ id }) => id)).toEqual(["2"]);
      const start = { workflowId: "2", ref: "%AZURE_DEVOPS_EXT_PAT%", inputs: {} };
      const error = yield* ci.dispatch(REPOSITORY, start).pipe(Effect.flip);
      expect(error.detail).toContain("on Windows can't use a name with");
      expect(JSON.stringify(azure.calls)).not.toMatch(/calc|EXT_PAT/u);
    }).pipe(
      Effect.ensuring(Effect.sync(() => Object.defineProperty(process, "platform", platform))),
      Effect.provide(azure.provide),
    );
  });

  it.effect("starts a pipeline on a tag, a parameter and a variable of one name kept apart", () => {
    const azure = fakeAzure(({ to, routeParameters, queryParameters }) => {
      switch (to) {
        case "GET build/definitions":
          return {
            id: Number(routeParameters?.["definitionId"]),
            repository: { id: REPOSITORY_ID },
            process:
              routeParameters?.["definitionId"] === "4" ? { type: 1 } : { yamlFilename: "a" },
          };
        case "GET git/refs":
          return {
            value:
              queryParameters?.["filter"] === "tags/v1"
                ? [{ name: "refs/tags/v1" }]
                : [{ name: "refs/heads/v1-fixes" }],
          };
        default:
          return { id: 77 };
      }
    });
    return Effect.gen(function* () {
      const ci = yield* provider;
      const inputs = { channel: "stable", "variables.channel": "beta" };
      expect(yield* ci.dispatch(REPOSITORY, { workflowId: "3", ref: "v1", inputs })).toBe("77");
      expect(azure.calls.at(-1)).toMatchObject({
        to: "POST pipelines/runs",
        routeParameters: { project: PROJECT_ID, pipelineId: "3" },
        body: {
          resources: { repositories: { self: { refName: "refs/tags/v1" } } },
          templateParameters: { channel: "stable" },
          variables: { channel: { value: "beta" } },
        },
      });
      yield* ci.dispatch(REPOSITORY, {
        workflowId: "4",
        ref: "v1",
        inputs: { "variables.channel": "beta" },
      });
      expect(azure.calls.at(-1)).toMatchObject({
        to: "POST build/builds",
        body: {
          definition: { id: 4 },
          sourceBranch: "refs/tags/v1",
          parameters: '{"channel":"beta"}',
        },
      });
      const error = yield* ci
        .dispatch(REPOSITORY, { workflowId: "3", ref: "v2", inputs: {} })
        .pipe(Effect.flip);
      expect(error.detail).toBe(
        "This repository has no branch or tag named v2. Check the name and try again.",
      );
      // The page gives the full name when a branch and a tag share one.
      yield* ci.dispatch(REPOSITORY, { workflowId: "4", ref: "refs/tags/v1", inputs: {} });
      expect(azure.calls.at(-1)).toMatchObject({ body: { sourceBranch: "refs/tags/v1" } });
      expect(azure.calls.filter((call) => call.to.startsWith("POST"))).toHaveLength(3);
    }).pipe(Effect.provide(azure.provide));
  });

  it.effect("puts the default branch, the newest version and a name given in full first", () => {
    const azure = fakeAzure(({ queryParameters }) => {
      const refs = (names: ReadonlyArray<string>, token: string | null = null) => ({
        value: names.map((name) => ({ name })),
        continuation_token: token,
      });
      switch (queryParameters?.["filter"]) {
        case "heads/":
          return refs(["refs/heads/a", "refs/heads/main"], "more");
        case "tags/":
          return refs(["refs/tags/v1.10", "refs/tags/v1.9"]);
        case "heads/v1":
          return refs(["refs/heads/v1", "refs/heads/v1-fixes"]);
        default:
          return refs([]);
      }
    });
    return Effect.gen(function* () {
      const ci = yield* provider;
      const tags = ["v1.10", "v1.9"];
      expect(yield* ci.listRefs(REPOSITORY, "")).toEqual({
        branches: ["main", "a"],
        tags,
        hasMore: true,
      });
      expect(yield* ci.listRefs(REPOSITORY, "v1")).toEqual({
        branches: ["v1", "main", "a"],
        tags,
        hasMore: true,
      });
    }).pipe(Effect.provide(azure.provide));
  });

  it.effect("finds a repository recorded by name alone, and leaves alerts off when unsure", () => {
    let mayRead = false;
    const azure = fakeAzure(() => RAW_REPOSITORY, {
      execute: () => Effect.succeed(output(JSON.stringify(RAW_REPOSITORY))),
      rest: ({ url }) =>
        mayRead
          ? Effect.succeed(output(JSON.stringify({ count: 1, value: [url.includes("repoV2")] })))
          : Effect.fail(failed("ERROR: Please run 'az login' to setup account.")),
    });
    return Effect.gen(function* () {
      const ci = yield* provider;
      const read = (repository: string) => ci.access({ ...REPOSITORY, repository });
      const known = { defaultBranch: "main", runActions: ["cancel", "rerun-failed"] };
      expect(yield* read("app")).toEqual({ canWrite: true, canAdminister: false, ...known });
      expect((yield* read("Elsewhere/app").pipe(Effect.flip)).reason).toBe("not-found");
      mayRead = true;
      // As a remote's address has it.
      yield* read("acme/My%20Platform/app");
      expect(azure.repositoryReads.at(-1)?.routeParameters?.["project"]).toBe("My%20Platform");
      expect(yield* read("acme/My Platform/app")).toEqual({
        canWrite: false,
        canAdminister: true,
        ...known,
      });
    }).pipe(Effect.provide(azure.provide));
  });

  it.effect("shows Azure's own words, and never a command, a folder or what az itself said", () => {
    const answers = [
      failed("ERROR: TF215106: Access denied. Ada needs Queue builds permissions for pipeline 3."),
      failed("ERROR: The requested build 1255467 could not be found."),
      failed(
        "ERROR: The requested resource requires user authentication: https://dev.azure.com/a?t=1",
      ),
      failed("ERROR: Operation returned a 429 status code.\nTraceback (most recent call last):"),
      failed("ERROR: [Errno 13] Permission denied: '/Users/ada/.azure/azuredevops/token'"),
      failed("ERROR: HTTPSConnectionPool(host='dev.azure.com'): Max retries exceeded with url: /a"),
      new AzureDevOpsCliError({
        operation: "ci.runAction",
        detail: "Could not stage Azure DevOps request body in /tmp/ado-1.",
      }),
    ];
    const azure = fakeAzure(() => answers.shift());
    return Effect.gen(function* () {
      const ci = yield* provider;
      const read = ci.listRuns(REPOSITORY, ACCESS, { page: 1, perPage: 1 }).pipe(
        Effect.flip,
        Effect.map(({ reason, detail }) => [reason, detail]),
      );
      const stopped = "The Azure CLI stopped before Azure DevOps answered. Try again.";
      expect(yield* read).toEqual([
        "forbidden",
        "TF215106: Access denied. Ada needs Queue builds permissions for pipeline 3.",
      ]);
      expect(yield* read).toEqual(["not-found", "The requested build 1255467 could not be found."]);
      expect(yield* read).toEqual([
        "unauthenticated",
        "This computer isn't signed in to Azure DevOps. Sign in under Source Control settings.",
      ]);
      expect((yield* read)[0]).toBe("rate-limited");
      expect(yield* read).toEqual(["failed", stopped]);
      expect(yield* read).toEqual([
        "failed",
        "This computer can't reach Azure DevOps. Check its connection and try again.",
      ]);
      expect(yield* read).toEqual(["failed", stopped]);
    }).pipe(Effect.provide(azure.provide));
  });

  it.effect("says a cancel may have worked only once it was sent", () => {
    const cutOff = failed(
      "ERROR: ('Connection aborted.', ConnectionResetError(54, 'Connection reset by peer'))",
    );
    const answers = [timedOut, build(), timedOut, build(), cutOff];
    const azure = fakeAzure(() => answers.shift());
    return Effect.gen(function* () {
      const ci = yield* provider;
      const cancel = ci.runAction(REPOSITORY, "1255467", "cancel").pipe(Effect.flip);
      expect((yield* cancel).detail).toBe("Azure DevOps didn't answer in time. Try again.");
      expect((yield* cancel).detail).toBe(
        "Azure DevOps didn't answer in time, so this may have worked. Check the run before trying again.",
      );
      expect((yield* cancel).detail).toBe(
        "The Azure CLI stopped before Azure DevOps answered, so this may have worked. Check the run before trying again.",
      );
    }).pipe(Effect.provide(azure.provide));
  });
});
