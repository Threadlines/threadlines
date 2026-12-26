import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import { ChildProcessSpawner } from "effect/process";
import * as TestClock from "effect/testing/TestClock";
import { VcsProcessSpawnError, VcsProcessTimeoutError } from "@threadlines/contracts";

import { GitLabCli, GitLabCliError, type GitLabCliShape } from "../sourceControl/GitLabCli.ts";
import { readStepLog } from "./ciLog.ts";
import { CiProviderRegistry, fromProviders } from "./CiProvider.ts";
import { CiRequests, makeCiRequestBudget } from "./ciRequestBudget.ts";
import { make } from "./GitLabCiProvider.ts";

const REPOSITORY = { cwd: "/work/app", host: "gitlab.com", repository: "acme/tools/app" };
const ACCESS = { canWrite: true, canAdminister: true, defaultBranch: "main" };
const PROJECT = "projects/acme%2Ftools%2Fapp";

type Call = {
  readonly path: string;
  readonly args: ReadonlyArray<string>;
  readonly query: string;
  readonly variables: Record<string, unknown>;
  readonly body: unknown;
};
type Answer =
  | string
  | GitLabCliError
  | { status: number; body: string; said?: string }
  | { cut: string };

/** Answers each `glab api` call by its path, and keeps what was asked. */
function fakeGitLab(answer: (call: Call) => Answer) {
  const calls: Call[] = [];
  const execute: GitLabCliShape["execute"] = (input) =>
    Effect.suspend(() => {
      expect(input.args.slice(0, 3)).toEqual(["api", "--hostname", "gitlab.com"]);
      const body = input.stdin === undefined ? undefined : JSON.parse(input.stdin);
      const call = {
        path: input.args[3] ?? "",
        args: input.args,
        query: body?.query ?? "",
        variables: body?.variables ?? {},
        body,
      };
      calls.push(call);
      const result = answer(call);
      if (result instanceof Error) return Effect.fail(result);
      const refusal = typeof result === "object" && "status" in result ? result : null;
      const cut = typeof result === "object" && "cut" in result ? result.cut : null;
      return Effect.succeed({
        exitCode: ChildProcessSpawner.ExitCode(refusal === null ? 0 : 1),
        stdout: typeof result === "string" ? result : (refusal?.body ?? cut ?? ""),
        stderr: refusal === null ? "" : (refusal.said ?? `glab: refused (HTTP ${refusal.status})`),
        stdoutTruncated: cut !== null,
        stderrTruncated: false,
      });
    });
  const provide = Layer.effect(
    CiProviderRegistry,
    Effect.map(make(), (provider) => fromProviders([provider])),
  ).pipe(
    Layer.provide(Layer.succeed(GitLabCli, { execute } as unknown as GitLabCliShape)),
    Layer.provide(Layer.succeed(CiRequests, makeCiRequestBudget())),
  );
  return { calls, provide };
}

const gitlab = Effect.map(CiProviderRegistry, (registry) => registry.get("gitlab")!);

const inProject = (project: Record<string, unknown> | null, currentUser: unknown = { id: "1" }) =>
  JSON.stringify({ data: { currentUser, project } });

const MERGE_MESSAGE = `Merge branch 'fix-proxy' into 'main'

feat(df): read the proxy variables

See merge request https://gitlab.com/acme/tools/app/-/merge_requests/4698

Approved-by: Ada <ada@example.com>
`;

/** As gitlab.com answers for a push to the default branch. */
const pipeline = (overrides: Record<string, unknown> = {}) => ({
  id: "gid://gitlab/Ci::Pipeline/3241985982",
  iid: "22532",
  status: "FAILED",
  source: "push",
  name: null,
  ref: "main",
  createdAt: "2026-12-24T02:44:04Z",
  startedAt: "2026-12-24T02:44:05Z",
  finishedAt: "2026-12-24T02:57:38Z",
  updatedAt: "2026-12-24T02:57:38Z",
  duration: 808,
  path: "/acme/tools/app/-/pipelines/3241985982",
  sha: "2aa6d748",
  commit: {
    message: MERGE_MESSAGE,
    webUrl: "https://gitlab.com/acme/tools/app/-/commit/2aa6d748",
  },
  user: { username: "ada", avatarUrl: "/uploads/-/system/user/avatar/1/avatar.png" },
  mergeRequest: null,
  pipelineSchedule: null,
  ...overrides,
});

const pageOf = (nodes: ReadonlyArray<unknown>, endCursor: string | null = null) =>
  inProject({
    fullPath: "acme/tools/app",
    pipelines: { nodes, pageInfo: { hasNextPage: endCursor !== null, endCursor } },
  });

const logOf = (id: string) => ({
  runId: "1",
  job: {
    id,
    name: "Build",
    status: "failure" as const,
    startedAt: null,
    completedAt: null,
    url: null,
    steps: [],
  },
});

describe("GitLabCiProvider", () => {
  it.effect("says what each pipeline is for, and leaves out one it can't read", () => {
    const request = {
      title: "Read the proxy variables",
      sourceBranch: "fix-proxy",
      sourceProject: { fullPath: "ada/app" },
      targetProject: { fullPath: "acme/tools/app" },
    };
    const ofRequest = { source: "merge_request_event", mergeRequest: request };
    const glab = fakeGitLab(() =>
      pageOf([
        pipeline(),
        { id: "odd" },
        pipeline({ ...ofRequest, ref: "refs/merge-requests/12/merge", status: "RUNNING" }),
        pipeline({ ...ofRequest, ref: "refs/merge-requests/12/train", status: "SUCCESS" }),
        // A fork's own pipeline for a merge request of another project.
        pipeline({
          ...ofRequest,
          ref: "refs/merge-requests/12/head",
          mergeRequest: { ...request, targetProject: { fullPath: "other/app" } },
        }),
        pipeline({ ref: "v1.4.0" }),
        pipeline({ source: "schedule", pipelineSchedule: { description: "Nightly" } }),
        pipeline({ source: "web", name: "Deploy" }),
        pipeline({ source: "api", status: "MANUAL" }),
      ]),
    );
    return Effect.gen(function* () {
      const provider = yield* gitlab;
      const { runs } = yield* provider.listRuns(REPOSITORY, ACCESS, { page: 1, perPage: 100 });
      expect(
        runs.map((run) => [run.event, run.kind, run.status, run.title, run.pullRequestNumber]),
      ).toEqual([
        ["push", "main", "failure", "Merge branch 'fix-proxy' into 'main'", 4698],
        ["pull_request", "pull-request", "running", "Read the proxy variables", 12],
        ["merge_group", "merge-queue", "success", "Read the proxy variables", 12],
        ["pull_request", "pull-request", "failure", "Read the proxy variables", null],
        ["push", "release", "failure", "Merge branch 'fix-proxy' into 'main'", null],
        ["schedule", "main", "failure", "Nightly", null],
        ["workflow_dispatch", "main", "failure", "Deploy", null],
        ["repository_dispatch", "main", "waiting", "Pipeline", null],
      ]);
      expect(runs[0]).toMatchObject({
        id: "3241985982",
        number: 22532,
        workflowId: "1",
        workflowName: "Pipeline",
        url: "https://gitlab.com/acme/tools/app/-/pipelines/3241985982",
        actor: {
          login: "ada",
          avatarUrl: "https://gitlab.com/uploads/-/system/user/avatar/1/avatar.png",
        },
      });
      expect(runs[1]).toMatchObject({ branch: "fix-proxy", headRepository: "ada/app" });
    }).pipe(Effect.provide(glab.provide));
  });

  it.effect(
    "says a pipeline at a manual job passed only when nothing beside that job failed",
    () => {
      const manual = (id: number) =>
        pipeline({ id: `gid://gitlab/Ci::Pipeline/${id}`, status: "MANUAL", finishedAt: null });
      const failed = (...nodes: ReadonlyArray<unknown>) => ({ jobs: { nodes } });
      let hasFailedJobs = false;
      const glab = fakeGitLab(({ query }) => {
        if (!query.includes("run1:")) return pageOf([manual(1), manual(2), manual(3)]);
        if (!hasFailedJobs) return { status: 1, body: "Bad gateway" };
        return inProject({
          run1: failed(),
          run2: failed({ id: "9", allowFailure: false }),
          run3: failed({ id: "8", allowFailure: true }),
        });
      });
      return Effect.gen(function* () {
        const provider = yield* gitlab;
        const list = provider.listRuns(REPOSITORY, ACCESS, { page: 1, perPage: 100 });
        const passed = Effect.map(list, ({ runs }) => runs.map((run) => run.passedSoFar));
        // Without an answer nothing is known, and it is asked again.
        expect(yield* passed).toEqual([false, false, false]);
        hasFailedJobs = true;
        expect(yield* passed).toEqual([true, false, true]);
        yield* list;
        // What was asked about a pipeline is kept until it changes.
        expect(glab.calls).toHaveLength(5);
      }).pipe(Effect.provide(glab.provide));
    },
  );

  it.effect("finds the merge request a commit names, unless it is another project's", () => {
    const messages = [
      "Merge branch 'x' into 'main'\n\nSee merge request acme/tools/app!7",
      "Merge branch 'x' into 'main'\n\nSee merge request other/app!7",
      "Merge branch 'x' into 'main'\n\nSee merge request https://gitlab.com/x/acme/tools/app/-/merge_requests/7",
      "Read the proxy variables (!7)\n\nMore words",
      "Plain push",
    ];
    const glab = fakeGitLab(() =>
      pageOf(messages.map((message) => pipeline({ commit: { message, webUrl: null } }))),
    );
    return Effect.gen(function* () {
      const provider = yield* gitlab;
      const { runs } = yield* provider.listRuns(REPOSITORY, ACCESS, { page: 1, perPage: 100 });
      expect(runs.map((run) => run.pullRequestNumber)).toEqual([7, null, null, 7, null]);
    }).pipe(Effect.provide(glab.provide));
  });

  it.effect("tells a pipeline that was retried by its new end", () => {
    const answers = [
      pipeline({ status: "RUNNING", updatedAt: "2026-12-25T09:00:00Z" }),
      pipeline({
        status: "SUCCESS",
        finishedAt: "2026-12-25T09:05:00Z",
        updatedAt: "2026-12-25T09:05:01Z",
        duration: 1_108,
      }),
    ];
    const glab = fakeGitLab(() =>
      inProject({ fullPath: "acme/tools/app", pipeline: answers.shift() }),
    );
    return Effect.gen(function* () {
      const provider = yield* gitlab;
      const again = yield* provider.getRun(REPOSITORY, ACCESS, "3241985982");
      expect(again).toMatchObject({ status: "running", startedAt: "2026-12-25T09:00:00Z" });
      expect(again).not.toHaveProperty("endedAt");
      // The night between the two attempts is not part of how long it took.
      expect(yield* provider.getRun(REPOSITORY, ACCESS, "3241985982")).toMatchObject({
        attempt: 1,
        status: "success",
        startedAt: "2026-12-25T08:46:32.000Z",
        updatedAt: "2026-12-25T09:05:00Z",
        endedAt: "2026-12-25T09:05:00Z",
      });
    }).pipe(Effect.provide(glab.provide));
  });

  it.effect("reaches a later page by its cursor, and from the start without one", () => {
    const glab = fakeGitLab(({ variables }) =>
      variables["after"] === undefined
        ? pageOf([pipeline()], "one")
        : variables["after"] === "one"
          ? pageOf([pipeline()], "two")
          : pageOf([pipeline()]),
    );
    const asked = () => glab.calls.splice(0).map(({ variables }) => variables["after"]);
    return Effect.gen(function* () {
      const provider = yield* gitlab;
      const read = (page: number) =>
        provider.listRuns(REPOSITORY, ACCESS, { page, perPage: 100, failedOnly: true });
      expect((yield* read(3)).hasMore).toBe(false);
      expect(glab.calls[0]?.variables).toEqual({
        path: "acme/tools/app",
        first: 100,
        status: "FAILED",
      });
      expect(asked()).toEqual([undefined, "one", "two"]);
      expect((yield* read(2)).hasMore).toBe(true);
      expect(asked()).toEqual(["one"]);
    }).pipe(Effect.provide(glab.provide));
  });

  it.effect("stops at the time asked for, also when GitLab has older ones", () => {
    const glab = fakeGitLab(() =>
      pageOf([pipeline(), pipeline({ createdAt: "2026-12-23T00:00:00Z" })], "more"),
    );
    return Effect.gen(function* () {
      const provider = yield* gitlab;
      const found = yield* provider.listRuns(REPOSITORY, ACCESS, {
        page: 1,
        perPage: 100,
        createdSince: "2026-12-24T00:00:00Z",
      });
      expect(found.runs).toHaveLength(1);
      expect(found.hasMore).toBe(false);
    }).pipe(Effect.provide(glab.provide));
  });

  it.effect("asks an older server again without the fields it doesn't have, once", () => {
    const glab = fakeGitLab(({ query }) =>
      query.includes("pipelineSchedule")
        ? {
            status: 200,
            body: JSON.stringify({
              errors: [
                { message: "Field 'name' doesn't exist on type 'Pipeline' (Did you mean `ref`?)" },
                { message: "Field 'pipelineSchedule' doesn't exist on type 'Pipeline'" },
              ],
            }),
          }
        : pageOf([pipeline({ name: undefined, pipelineSchedule: undefined })]),
    );
    return Effect.gen(function* () {
      const provider = yield* gitlab;
      const read = provider.listRuns(REPOSITORY, ACCESS, { page: 1, perPage: 100 });
      expect((yield* read).runs).toHaveLength(1);
      expect((yield* read).runs).toHaveLength(1);
      expect(glab.calls).toHaveLength(3);
      expect(glab.calls[2]?.query).toContain("mergeRequest");
    }).pipe(Effect.provide(glab.provide));
  });

  it.effect("lists the latest jobs by stage, and says why one has no log or doesn't count", () => {
    const job = (
      id: number,
      stage: string,
      status: string,
      more: Record<string, unknown> = {},
    ) => ({
      id: `gid://gitlab/Ci::Build/${id}`,
      name: `job ${id}`,
      status,
      startedAt: "2026-12-24T02:44:05Z",
      finishedAt: "2026-12-24T02:45:00Z",
      stage: { name: stage },
      allowFailure: false,
      retried: false,
      failureMessage: null,
      downstreamPipeline: null,
      ...more,
    });
    const idle = { startedAt: null, finishedAt: null };
    const pages = [
      [
        // GitLab lists the newest first; 9 is a retry of 2.
        job(9, "test", "SUCCESS"),
        job(8, "deploy", "MANUAL", idle),
        job(7, "deploy", "MANUAL", { ...idle, allowFailure: true }),
        {
          ...job(6, "deploy", "FAILED"),
          id: "gid://gitlab/Ci::Bridge/6",
          downstreamPipeline: { path: "/acme/site/-/pipelines/5" },
        },
      ],
      [
        job(4, "test", "FAILED", { allowFailure: true }),
        job(3, "test", "FAILED", {
          startedAt: null,
          failureMessage: "There has been a timeout failure or the job got stuck",
        }),
        job(2, "test", "FAILED", { retried: true }),
        job(1, "build", "FAILED"),
      ],
    ];
    const glab = fakeGitLab(({ variables }) => {
      const isFirst = variables["after"] === undefined;
      return inProject({
        fullPath: "acme/tools/app",
        pipeline: {
          status: "MANUAL",
          path: "/acme/tools/app/-/pipelines/5",
          commit: { webUrl: "https://gitlab.com/acme/tools/app/-/commit/1" },
          stages: { nodes: [{ name: "build" }, { name: "test" }, { name: "deploy" }] },
          jobs: {
            nodes: pages[isFirst ? 0 : 1],
            pageInfo: { hasNextPage: isFirst, endCursor: isFirst ? "next" : null },
          },
        },
      });
    });
    return Effect.gen(function* () {
      const provider = yield* gitlab;
      const jobs = yield* provider.listJobs(REPOSITORY, "5");
      expect(jobs.map((found) => [found.id, found.status, found.hasLog, found.message])).toEqual([
        ["1", "failure", true, undefined],
        ["3", "failure", undefined, "There has been a timeout failure or the job got stuck"],
        ["4", "neutral", true, "This job is allowed to fail."],
        ["9", "success", true, undefined],
        ["6", "failure", undefined, "The pipeline this job started didn't pass."],
        ["7", "skipped", undefined, undefined],
        ["8", "waiting", undefined, undefined],
      ]);
      expect(jobs[0]?.url).toBe("https://gitlab.com/acme/tools/app/-/jobs/1");
      expect(jobs[4]?.url).toBe("https://gitlab.com/acme/site/-/pipelines/5");
    }).pipe(Effect.provide(glab.provide));
  });

  it.effect("reads a log without GitLab's own marks, with its errors marked", () => {
    const glab = fakeGitLab(({ path }) =>
      path.endsWith("/jobs/1/trace")
        ? [
            "2026-12-24T02:44:05.787421Z 00O \u001b[0K\u001b[36;1mResolving secrets\u001b[0;m",
            "2026-12-24T02:44:05.787583Z 00O section_start:1798080245:prepare_executor\r\u001b[0K",
            "2026-12-24T02:44:05.787586Z 00O+\u001b[0K\u001b[36;1mPreparing the executor\u001b[0;m",
            "2026-12-24T02:45:20.507684Z 01E make: *** [Makefile:192: test] Error 1",
            "2026-12-24T02:45:21.273191Z 00O section_end:1798080321:step_script\r\u001b[0K",
            "2026-12-24T02:45:23.204743Z 00O \u001b[31;1mERROR: Job failed: exit code 2\u001b[0;m",
          ].join("\n")
        : [
            "section_start:1560896352:build[collapsed=true]\r\u001b[0KBuilding",
            " 10%\r 100%",
            "section_end:1560896353:build\r\u001b[0K",
            "ERROR: Job failed: exit code 1",
            "",
          ].join("\n"),
    );
    return Effect.gen(function* () {
      const provider = yield* gitlab;
      const read = (id: string) =>
        provider
          .jobLog(REPOSITORY, logOf(id))
          .pipe(
            Effect.map(
              ({ text }) =>
                readStepLog({ text, steps: [], stepNumber: undefined, limit: 100 }).lines,
            ),
          );
      expect(yield* read("1")).toEqual([
        { text: "Resolving secrets" },
        { text: "Preparing the executor" },
        { text: "make: *** [Makefile:192: test] Error 1" },
        { text: "Job failed: exit code 2", level: "error" },
      ]);
      // Runners from before the times.
      expect(yield* read("2")).toEqual([
        { text: "Building" },
        { text: " 100%" },
        { text: "Job failed: exit code 1", level: "error" },
      ]);
    }).pipe(Effect.provide(glab.provide));
  });

  it.effect("reads the end of a log that is too long to read whole", () => {
    let knowsOffsets = true;
    const glab = fakeGitLab(({ path, args }) => {
      if (args.includes("HEAD")) return "HTTP/2.0 200 OK\nContent-Length: 5000000\r\n\r\n";
      if (path.endsWith("?byte_offset=3000000") && knowsOffsets) return "half a line\nthe failure";
      return !knowsOffsets && glab.calls.length === 7
        ? `${"noise\n".repeat(400_000)}the failure`
        : { cut: "the noisy start" };
    });
    return Effect.gen(function* () {
      const provider = yield* gitlab;
      const read = provider.jobLog(REPOSITORY, logOf("1"));
      expect(yield* read).toEqual({ text: "the failure", truncated: true });
      // An older server sends it from the beginning whatever it is asked.
      knowsOffsets = false;
      const whole = yield* read;
      expect(whole.truncated).toBe(true);
      expect(whole.text.length).toBeLessThanOrEqual(2_000_000);
      expect(whole.text.endsWith("noise\nthe failure")).toBe(true);
    }).pipe(Effect.provide(glab.provide));
  });

  it.effect("waits for the start form, then sends each value as what it is", () => {
    let forms = 0;
    const glab = fakeGitLab(({ path }) => {
      if (path !== "graphql") return JSON.stringify({ id: 77, status: "created" });
      forms += 1;
      return inProject({
        ciConfigPathOrDefault: ".gitlab-ci.yml",
        repository: { blobs: { nodes: [{ path: ".gitlab-ci.yml" }] } },
        ciConfigVariables:
          forms === 1
            ? null
            : [
                {
                  key: "TARGET",
                  description: "Where to deploy",
                  value: "staging",
                  valueOptions: ["staging", "production"],
                },
                { key: "INTERNAL", description: null, value: "1", valueOptions: null },
              ],
        ciPipelineCreationInputs: [
          { name: "TARGET", type: "STRING", description: null, default: null, required: true },
          { name: "dry_run", type: "BOOLEAN", default: true, options: null, required: false },
          { name: "count", type: "NUMBER", default: 2, options: [1, 2], required: false },
          { name: "suites", type: "ARRAY", default: ["unit"], options: null, required: false },
        ],
      });
    });
    return Effect.gen(function* () {
      const provider = yield* gitlab;
      const reading = yield* Effect.forkChild(provider.listWorkflows(REPOSITORY, ACCESS));
      yield* TestClock.adjust("2 seconds");
      const [workflow] = yield* Fiber.join(reading);
      expect(workflow).toMatchObject({ id: "1", name: "Pipeline", path: ".gitlab-ci.yml" });
      expect(
        workflow?.inputs.map((input) => [
          input.name,
          input.type,
          input.required,
          input.defaultValue,
          input.options,
        ]),
      ).toEqual([
        ["TARGET (input)", "string", true, "", []],
        ["dry_run", "boolean", false, "true", []],
        ["count", "choice", false, "2", ["1", "2"]],
        ["suites", "string", false, '["unit"]', []],
        ["TARGET", "choice", false, "staging", ["staging", "production"]],
      ]);

      const inputs = {
        "TARGET (input)": "eu",
        dry_run: "false",
        count: "1",
        suites: '["unit", "e2e"]',
        TARGET: "production",
      };
      const start = { workflowId: "1", ref: "main", inputs };
      expect(yield* provider.dispatch(REPOSITORY, start)).toBe("77");
      const sent = glab.calls.at(-1);
      expect(sent?.path).toBe(`${PROJECT}/pipeline`);
      expect(sent?.body).toEqual({
        ref: "main",
        variables: [{ key: "TARGET", value: "production" }],
        inputs: { TARGET: "eu", dry_run: false, count: 1, suites: ["unit", "e2e"] },
      });
      expect(sent?.args.join(" ")).not.toContain("production");

      const asked = glab.calls.length;
      const wrong = yield* provider
        .dispatch(REPOSITORY, { ...start, inputs: { suites: "unit" } })
        .pipe(Effect.flip);
      expect(wrong.detail).toBe('Enter suites as a JSON array, such as ["one", "two"].');
      expect(glab.calls).toHaveLength(asked);
    }).pipe(Effect.provide(glab.provide));
  });

  it.effect("offers nothing to start in a project without a pipeline file", () => {
    const glab = fakeGitLab(() =>
      inProject({ repository: { blobs: { nodes: [] } }, ciConfigVariables: null }),
    );
    return Effect.gen(function* () {
      const provider = yield* gitlab;
      expect(yield* provider.listWorkflows(REPOSITORY, ACCESS)).toEqual([]);
    }).pipe(Effect.provide(glab.provide));
  });

  it.effect("cancels and re-runs only inside the named project", () => {
    const glab = fakeGitLab(({ path }) =>
      path.includes("/pipelines/9/")
        ? { status: 404, body: '{"message":"404 Not found"}' }
        : JSON.stringify({ id: 5 }),
    );
    return Effect.gen(function* () {
      const provider = yield* gitlab;
      yield* provider.runAction(REPOSITORY, "5", "cancel");
      yield* provider.runAction(REPOSITORY, "5", "rerun-failed");
      expect(glab.calls.map(({ path }) => path)).toEqual([
        `${PROJECT}/pipelines/5/cancel`,
        `${PROJECT}/pipelines/5/retry`,
      ]);
      const elsewhere = yield* provider.runAction(REPOSITORY, "9", "cancel").pipe(Effect.flip);
      expect(elsewhere.reason).toBe("not-found");
      expect(elsewhere.detail).toBe(
        "Couldn't find that on GitLab. Check your access and try again.",
      );

      const asked = glab.calls.length;
      const refusals = yield* Effect.all([
        provider.runAction(REPOSITORY, "5", "rerun-all").pipe(Effect.flip),
        provider.runAction(REPOSITORY, "5/../9", "cancel").pipe(Effect.flip),
        provider
          .runAction({ ...REPOSITORY, repository: "acme/../user" }, "5", "cancel")
          .pipe(Effect.flip),
        provider.runAction({ ...REPOSITORY, repository: "acme" }, "5", "cancel").pipe(Effect.flip),
        provider
          .dispatch(REPOSITORY, { workflowId: "2", ref: "main", inputs: {} })
          .pipe(Effect.flip),
      ]);
      expect(refusals.map(({ reason }) => reason)).toEqual([
        "failed",
        "not-found",
        "not-found",
        "not-found",
        "not-found",
      ]);
      expect(glab.calls).toHaveLength(asked);
    }).pipe(Effect.provide(glab.provide));
  });

  it.effect("says what GitLab answered, and never a command, a folder or a token", () => {
    const place = {
      operation: "GitLabCli.execute",
      command: "glab api --hostname gitlab.com x",
      cwd: "/work/app",
    };
    const stopped = (cause: unknown, detail: string) =>
      new GitLabCliError({ operation: "execute", detail, cause });
    const answers: Answer[] = [
      { status: 400, body: '{"message":{"base":["Reference not found"]}}' },
      { status: 403, body: '{"message":"403 Forbidden"}' },
      { status: 401, body: '{"error":"invalid_token","error_description":"Token is expired."}' },
      { status: 429, body: "Retry later" },
      { status: 1, body: "failed to read /Users/ada/.config/glab-cli/config.yml: glpat-secret" },
      { status: 1, body: "", said: "read tcp 10.0.0.2:51234->172.65.251.78:443: i/o timeout" },
      stopped(
        new VcsProcessTimeoutError({ ...place, timeoutMs: 30_000 }),
        "GitLab CLI command failed: VCS process timed out: glab api (/work/app)",
      ),
      stopped(
        new VcsProcessSpawnError({ ...place, cause: new Error("ENOENT") }),
        "GitLab CLI (`glab`) is required but not available on PATH.",
      ),
      stopped(new Error("token glpat-secret in /work/app"), "GitLab CLI is not authenticated."),
    ];
    const glab = fakeGitLab(() => answers.shift()!);
    return Effect.gen(function* () {
      const provider = yield* gitlab;
      const start = provider
        .dispatch(REPOSITORY, { workflowId: "1", ref: "main", inputs: {} })
        .pipe(
          Effect.flip,
          Effect.map(({ reason, detail }) => [reason, detail]),
        );
      const lost = [
        "failed",
        "The GitLab CLI stopped before GitLab answered, so the workflow may have started. Check the run list before trying again.",
      ];
      expect(yield* start).toEqual(["failed", "Reference not found"]);
      expect(yield* start).toEqual(["forbidden", "Your GitLab account isn't allowed to do that."]);
      expect((yield* start)[0]).toBe("unauthenticated");
      expect((yield* start)[0]).toBe("rate-limited");
      expect(yield* start).toEqual(lost);
      expect(yield* start).toEqual(lost);
      expect(yield* start).toEqual([
        "failed",
        "GitLab didn't answer in time, so the workflow may have started. Check the run list before trying again.",
      ]);
      expect((yield* start)[0]).toBe("missing-tool");
      expect(yield* start).toEqual(lost);
      // Nothing was started twice.
      expect(answers).toEqual([]);
    }).pipe(Effect.provide(glab.provide));
  });

  it.effect("tells a project the account can't see from no account at all", () => {
    const answers = [inProject(null), inProject(null, null)];
    const glab = fakeGitLab(() => answers.shift()!);
    return Effect.gen(function* () {
      const provider = yield* gitlab;
      const read = provider.access(REPOSITORY).pipe(Effect.flip);
      expect((yield* read).reason).toBe("not-found");
      expect((yield* read).reason).toBe("unauthenticated");
    }).pipe(Effect.provide(glab.provide));
  });

  it.effect("lists branches by their last commit, and a name given in full first", () => {
    const branch = (name: string, committed_date: string) => ({ name, commit: { committed_date } });
    const glab = fakeGitLab(({ path }) =>
      path.includes("%5Ev1%24")
        ? JSON.stringify([{ name: "v1" }])
        : path.includes("/tags")
          ? JSON.stringify(Array.from({ length: 30 }, (_, index) => ({ name: `v1.${index}` })))
          : JSON.stringify([
              branch("feat/v1", "2026-12-01T09:00:00Z"),
              branch("fix/v1", "2026-12-24T13:21:12.000+05:30"),
            ]),
    );
    return Effect.gen(function* () {
      const provider = yield* gitlab;
      const refs = yield* provider.listRefs(REPOSITORY, "v1");
      expect(refs.branches).toEqual(["fix/v1", "feat/v1"]);
      expect(refs.tags.slice(0, 2)).toEqual(["v1", "v1.0"]);
      expect(refs.hasMore).toBe(true);
    }).pipe(Effect.provide(glab.provide));
  });
});
