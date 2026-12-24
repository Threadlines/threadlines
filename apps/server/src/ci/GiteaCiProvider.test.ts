import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { TestClock } from "effect/testing";

import * as GiteaApi from "../sourceControl/GiteaApi.ts";
import { ciIdFromName } from "./ciIds.ts";
import { CiProviderRegistry, fromProviders } from "./CiProvider.ts";
import { CiRequests, makeCiRequestBudget } from "./ciRequestBudget.ts";
import { make } from "./GiteaCiProvider.ts";

const REPOSITORY = { cwd: "/work/app", host: "git.example", repository: "acme/app" };
const ACCESS = { canWrite: true, canAdminister: true, defaultBranch: "main" };
const FORGEJO = "17.0.5+gitea-1.22.0";
const PAGE = { page: 1, perPage: 50 };

type Call = {
  readonly method: string;
  readonly path: string;
  readonly body?: string;
  readonly lastBytes?: number;
};

const isApiError = Schema.is(GiteaApi.GiteaApiError);
const NO_ANSWER = Symbol("no answer");

const refused = (status: number, message = "") =>
  new GiteaApi.GiteaApiError({
    operation: "request",
    status,
    detail: `Gitea host git.example returned HTTP ${status}${message === "" ? "" : `: ${message}`}.`,
  });

const CI_YML = `
name: CI
on:
  push:
  schedule: [{ cron: "0 3 * * *" }]
jobs: {}
`;
const DEPLOY_YML = `
name: Deploy
on:
  workflow_dispatch:
    inputs:
      region: { type: choice, options: [eu, us], default: eu, required: true }
      target: { type: environment }
jobs: {}
`;
const FOLDER = [
  { name: "ci.yml", path: ".gitea/workflows/ci.yml", sha: "a1", size: 90 },
  { name: "deploy.yaml", path: ".gitea/workflows/deploy.yaml", sha: "b2", size: 160 },
  { name: "README.md", path: ".gitea/workflows/README.md", sha: "c3", size: 10 },
];

/** A server of that release with two workflows. `answer` says the rest; an object is sent as JSON. */
function fakeGitea(version: string, answer: (call: Call) => unknown) {
  const calls: Call[] = [];
  const reply = (call: Call): unknown => {
    if (call.path === "/version") return { version };
    if (call.path.endsWith("/contents/.gitea/workflows")) return FOLDER;
    if (call.path.includes("/contents/")) return refused(404, "Not Found");
    if (call.path.endsWith("/raw/.gitea/workflows/ci.yml")) return CI_YML;
    if (call.path.endsWith("/raw/.gitea/workflows/deploy.yaml")) return DEPLOY_YML;
    return answer({ ...call, path: decodeURIComponent(call.path) });
  };
  const provide = Layer.effect(
    CiProviderRegistry,
    Effect.map(make(), (provider) => fromProviders([provider])),
  ).pipe(
    Layer.provide(
      Layer.mock(GiteaApi.GiteaApi)({
        request: ({ method, path, body, lastBytes }) =>
          Effect.suspend(() => {
            const call: Call = {
              method,
              path: path.replace("/repos/acme/app", ""),
              ...(body === undefined ? {} : { body }),
              ...(lastBytes === undefined ? {} : { lastBytes }),
            };
            calls.push(call);
            const result = reply(call);
            if (result === NO_ANSWER) return Effect.never;
            if (isApiError(result)) return Effect.fail(result);
            const text = typeof result === "string" ? result : JSON.stringify(result);
            return Effect.succeed({
              status: 200,
              body: text,
              headers: {},
              ...(text.startsWith("cut") ? { truncated: true } : {}),
            });
          }),
      }),
    ),
    Layer.provide(Layer.succeed(CiRequests, makeCiRequestBudget())),
  );
  /** What was asked since the last look, without the version and the workflow files. */
  const asked = () =>
    calls
      .splice(0)
      .filter(({ path }) => !/^\/version$|\/contents\/|\/raw\//u.test(path))
      .map(({ method, path }) => `${method} ${decodeURIComponent(path)}`);
  return { calls, asked, provide };
}
const giteaProvider = Effect.map(CiProviderRegistry, (providers) => providers.get("gitea")!);

const forgejoRun = (overrides: Record<string, unknown> = {}) => ({
  id: 501,
  index_in_repo: 41,
  title: "Fix the build (#12)",
  workflow_id: "ci.yml",
  prettyref: "main",
  event: "push",
  trigger_event: "push",
  event_payload: JSON.stringify({ ref: "refs/heads/main" }),
  status: "success",
  commit_sha: "1014284f14fb13ee77020bbebfb208c40701c228",
  trigger_user: { login: "ada", avatar_url: "https://git.example/avatars/1" },
  created: "2026-12-20T09:00:00+01:00",
  updated: "2026-12-20T09:05:00+01:00",
  started: "2026-12-20T09:00:05+01:00",
  stopped: "2026-12-20T09:05:00+01:00",
  html_url: "https://git.example/acme/app/actions/runs/41",
  ...overrides,
});

const giteaRun = (overrides: Record<string, unknown> = {}) => ({
  id: 901,
  run_attempt: 2,
  run_number: 77,
  display_title: "Fix the build",
  path: "ci.yml@refs/heads/main",
  event: "push",
  status: "completed",
  conclusion: "failure",
  head_branch: "main",
  head_sha: "1014284f14fb13ee77020bbebfb208c40701c228",
  actor: { login: "ada", avatar_url: null },
  created_at: "2026-12-20T08:00:00Z",
  started_at: "2026-12-20T08:00:05Z",
  completed_at: "2026-12-20T08:05:00Z",
  html_url: "https://git.example/acme/app/actions/runs/77",
  ...overrides,
});

describe("GiteaCiProvider", () => {
  it.effect("says what each run on Forgejo is for, and keeps a schedule's title the same", () => {
    const gitea = fakeGitea(FORGEJO, ({ path }) =>
      path.includes("ref=main")
        ? {
            total_count: 1,
            // Listed as a push, titled after the last commit.
            workflow_runs: [
              forgejoRun({
                id: 502,
                trigger_event: "schedule",
                event_payload: "{}",
                status: "running",
                created: "2026-12-21T03:00:00Z",
                stopped: "1970-01-01T00:00:00Z",
              }),
            ],
          }
        : {
            total_count: 60,
            workflow_runs: [
              forgejoRun(),
              forgejoRun({
                id: 500,
                title: "Add a page",
                prettyref: "#12",
                event: "pull_request",
                trigger_event: "pull_request",
                event_payload: JSON.stringify({
                  number: 12,
                  pull_request: { head: { ref: "page", repo: { full_name: "bob/app" } } },
                }),
                status: "waiting",
                need_approval: true,
                created: "2026-12-19T09:00:00Z",
              }),
            ],
          },
    );
    return Effect.gen(function* () {
      const provider = yield* giteaProvider;
      const { runs, hasMore } = yield* provider.listRuns(REPOSITORY, ACCESS, {
        ...PAGE,
        branch: "main",
      });

      expect(hasMore).toBe(true);
      expect(runs.map((run) => run.id)).toEqual(["502", "501", "500"]);
      expect(runs[0]).toMatchObject({
        title: "CI",
        event: "schedule",
        kind: "main",
        status: "running",
      });
      expect(runs[0]).not.toHaveProperty("endedAt");
      expect(runs[1]).toMatchObject({
        title: "Fix the build (#12)",
        number: 41,
        workflowName: "CI",
        workflowPath: ".gitea/workflows/ci.yml",
        kind: "main",
        branch: "main",
        pullRequestNumber: 12,
        endedAt: "2026-12-20T08:05:00.000Z",
      });
      expect(runs[2]).toMatchObject({
        kind: "pull-request",
        status: "waiting",
        branch: "page",
        headRepository: "bob/app",
        pullRequestNumber: 12,
      });
      // A pushed run is kept under the full ref and a scheduled one under the plain name.
      expect(gitea.asked()).toEqual([
        "GET /actions/runs?limit=50&page=1&ref=refs/heads/main",
        "GET /actions/runs?limit=50&page=1&ref=main",
      ]);
    }).pipe(Effect.provide(gitea.provide));
  });

  it.effect("reads Gitea's runs, whose events have names of their own", () => {
    const gitea = fakeGitea("1.26.4", () => ({
      total_count: 2,
      workflow_runs: [
        giteaRun(),
        giteaRun({
          id: 900,
          path: "gone.yml@refs/pull/12/head",
          event: "pull_request_sync",
          status: "in_progress",
          conclusion: null,
          head_branch: "refs/pull/12/head",
          completed_at: "0001-01-01T00:00:00Z",
          pull_requests: [
            {
              number: 12,
              head: { ref: "page", repo: { url: "https://git.example/api/v1/repos/bob/app" } },
            },
          ],
        }),
      ],
    }));
    return Effect.gen(function* () {
      const provider = yield* giteaProvider;
      const { runs, hasMore } = yield* provider.listRuns(REPOSITORY, ACCESS, {
        ...PAGE,
        event: "pull_request",
        failedOnly: true,
      });
      expect(gitea.asked()).toEqual([
        "GET /actions/runs?limit=50&page=1&event=pull_request&status=failure",
      ]);
      expect(hasMore).toBe(false);
      expect(runs[0]).toMatchObject({
        attempt: 2,
        kind: "main",
        status: "failure",
        branch: "main",
        endedAt: "2026-12-20T08:05:00.000Z",
      });
      expect(runs[1]).toMatchObject({
        event: "pull_request",
        kind: "pull-request",
        status: "running",
        branch: "page",
        headRepository: "bob/app",
        pullRequestNumber: 12,
        // Its file is only on that branch.
        workflowName: "gone.yml",
        workflowPath: null,
      });
      expect(runs[1]).not.toHaveProperty("endedAt");
    }).pipe(Effect.provide(gitea.provide));
  });

  it.effect("picks one workflow's runs out of all of them before Gitea 1.27", () => {
    const answer = ({ path }: Call) => {
      const page = Number(/[?&]page=(\d+)/u.exec(path)?.[1]);
      return {
        total_count: 120,
        workflow_runs: [
          giteaRun({ id: page * 10, path: "deploy.yaml@refs/heads/main" }),
          giteaRun({ id: page * 10 + 1 }),
        ],
      };
    };
    const query = { ...PAGE, workflowId: ciIdFromName("deploy.yaml") };
    const list = Effect.gen(function* () {
      const provider = yield* giteaProvider;
      return yield* provider.listRuns(REPOSITORY, ACCESS, query);
    });
    const older = fakeGitea("1.26.4", answer);
    const newer = fakeGitea("28.5.0", answer);
    return Effect.gen(function* () {
      const scanned = yield* list.pipe(Effect.provide(older.provide));
      expect(scanned.runs.map((run) => run.id)).toEqual(["10", "20", "30"]);
      expect(scanned.hasMore).toBe(false);

      yield* list.pipe(Effect.provide(newer.provide));
      expect(newer.asked()).toEqual(["GET /actions/workflows/deploy.yaml/runs?limit=50&page=1"]);
    });
  });

  it.effect("reads a Forgejo job's steps once it is over, and each step's own log", () => {
    const steps = [
      {
        number: 0,
        name: "Set up job",
        status: "success",
        started: "2026-12-20T08:00:05Z",
        stopped: "2026-12-20T08:00:09Z",
      },
      {
        number: 1,
        name: "make test",
        status: "failure",
        started: "2026-12-20T08:00:09Z",
        stopped: "2026-12-20T08:05:00Z",
      },
    ];
    const test = { id: 31, name: "test", attempt: 1, task_id: 8, status: "failure" };
    const gitea = fakeGitea(FORGEJO, ({ path }) => {
      if (path.startsWith("/actions/jobs/31/logs")) return "cut line\nFAIL: 1 test\n";
      if (path === "/actions/jobs/31") return { ...test, steps };
      return [test, { id: 32, name: "publish", attempt: 0, task_id: 0, status: "blocked" }];
    });
    return Effect.gen(function* () {
      const provider = yield* giteaProvider;
      const jobs = yield* provider.listJobs(REPOSITORY, "501");
      expect(jobs).toEqual([
        {
          id: "31",
          name: "test",
          status: "failure",
          startedAt: "2026-12-20T08:00:05.000Z",
          completedAt: "2026-12-20T08:05:00.000Z",
          url: null,
          steps: [
            expect.objectContaining({ number: 1, name: "Set up job", status: "success" }),
            expect.objectContaining({ number: 2, name: "make test", status: "failure" }),
          ],
        },
        expect.objectContaining({ id: "32", status: "waiting", steps: [] }),
      ]);
      // The one that hasn't started has nothing more to tell.
      expect(gitea.asked()).toEqual(["GET /actions/runs/501/jobs", "GET /actions/jobs/31"]);
      yield* provider.listJobs(REPOSITORY, "501");
      expect(gitea.asked()).toEqual(["GET /actions/runs/501/jobs"]);

      const log = yield* provider.jobLog(REPOSITORY, {
        runId: "501",
        job: jobs[0]!,
        stepNumber: 2,
      });
      expect(log).toEqual({ text: "FAIL: 1 test\n", truncated: true, isStep: true });
      expect(gitea.calls.at(-1)).toMatchObject({
        path: "/actions/jobs/31/logs?step=1",
        lastBytes: 2_000_000,
      });
    }).pipe(Effect.provide(gitea.provide));
  });

  it.effect("works out which steps ran where Gitea gives each of them the job's status", () => {
    const failed = { status: "completed", conclusion: "failure" };
    const none = "0001-01-01T00:00:00Z";
    const jobs = {
      total_count: 1,
      jobs: [
        {
          id: 31,
          name: "test",
          ...failed,
          started_at: "2026-12-20T08:00:05Z",
          completed_at: "2026-12-20T08:05:00Z",
          steps: [
            {
              name: "make test",
              ...failed,
              started_at: "2026-12-20T08:00:09Z",
              completed_at: "2026-12-20T08:05:00Z",
            },
            { name: "make deploy", ...failed, started_at: none, completed_at: none },
          ],
        },
      ],
    };
    const stepsOn = (version: string) => {
      const gitea = fakeGitea(version, ({ path }) =>
        path.includes("/logs") ? refused(404, "not found") : jobs,
      );
      return Effect.gen(function* () {
        const provider = yield* giteaProvider;
        const [job] = yield* provider.listJobs(REPOSITORY, "901");
        const missing = yield* provider
          .jobLog(REPOSITORY, { runId: "901", job: job!, stepNumber: 2 })
          .pipe(Effect.flip);
        expect(missing.reason).toBe("log-not-ready");
        // Gitea has only the whole job's log.
        expect(gitea.calls.at(-1)?.path).toBe("/actions/jobs/31/logs");
        return job!.steps.map((step) => [step.number, step.name, step.status]);
      }).pipe(Effect.provide(gitea.provide));
    };
    return Effect.gen(function* () {
      expect(yield* stepsOn("1.26.1")).toEqual([
        [1, "Set up job", "success"],
        [2, "make test", "neutral"],
        [3, "make deploy", "skipped"],
      ]);
      expect((yield* stepsOn("1.26.2"))[1]).toEqual([2, "make test", "failure"]);
    });
  });

  it.effect("starts a workflow on a branch or a tag, with the form from its file", () => {
    let answer: unknown = { workflow_run_id: 903 };
    const gitea = fakeGitea("28.5.0", ({ method, path }) => {
      if (method === "POST") return answer;
      if (path === "/branches/main") return { name: "main" };
      if (/^\/(?:branches|tags)\?/u.test(path)) return [];
      return refused(404, "The target couldn't be found.");
    });
    return Effect.gen(function* () {
      const provider = yield* giteaProvider;
      const workflows = yield* provider.listWorkflows(REPOSITORY, ACCESS);
      expect(workflows).toEqual([
        {
          id: ciIdFromName("deploy.yaml"),
          name: "Deploy",
          path: ".gitea/workflows/deploy.yaml",
          inputs: [
            expect.objectContaining({ name: "region", type: "choice", options: ["eu", "us"] }),
            // There are no environments to choose from.
            expect.objectContaining({ name: "target", type: "string" }),
          ],
        },
      ]);
      const start = (ref: string) =>
        provider.dispatch(REPOSITORY, {
          workflowId: workflows[0]!.id,
          ref,
          inputs: { region: "us" },
        });

      expect(yield* start("main")).toBe("903");
      const sent = gitea.calls.at(-1)!;
      expect(sent.path).toBe("/actions/workflows/deploy.yaml/dispatches?return_run_details=true");
      expect(JSON.parse(sent.body!)).toEqual({
        ref: "refs/heads/main",
        inputs: { region: "us" },
        return_run_info: true,
      });

      // It has started, so an answer that says less is no failure.
      answer = "";
      expect(yield* start("v1.0.0")).toBeNull();
      expect(JSON.parse(gitea.calls.at(-1)!.body!).ref).toBe("refs/tags/v1.0.0");
      answer = "<html>";
      expect(yield* start("main")).toBeNull();
      // The page gives the full name when a branch and a tag share one.
      expect(yield* start("refs/tags/main")).toBeNull();
      expect(JSON.parse(gitea.calls.at(-1)!.body!).ref).toBe("refs/tags/main");

      // These would lead out of the address they are put into, to a tag or another repository.
      gitea.asked();
      for (const ref of ["../tags/v1.0.0", "../../other/repo/branches/main", "refs/heads/.."]) {
        expect((yield* start(ref).pipe(Effect.flip)).reason).toBe("not-found");
        yield* provider.listRefs(REPOSITORY, ref);
      }
      expect(gitea.asked().filter((asked) => /^POST|\.\.\//u.test(asked.split("?")[0]!))).toEqual(
        [],
      );

      answer = NO_ANSWER;
      const pending = yield* start("main").pipe(Effect.flip, Effect.forkChild);
      yield* TestClock.adjust("31 seconds");
      expect((yield* Fiber.join(pending)).detail).toContain("the workflow may have started");
    }).pipe(Effect.provide(gitea.provide));
  });

  it.effect("offers only what the server's release can do, and says what an old one lacks", () => {
    const on = (version: string) => {
      const gitea = fakeGitea(version, ({ method }) =>
        method === "POST" ? "" : { default_branch: "main", permissions: { push: true } },
      );
      return Effect.gen(function* () {
        const provider = yield* giteaProvider;
        const access = yield* provider.access(REPOSITORY);
        const list = provider.listRuns(REPOSITORY, access, PAGE).pipe(
          Effect.flip,
          Effect.map(({ detail }) => detail),
        );
        const cancel = provider.runAction(REPOSITORY, "901", "cancel");
        return { gitea, access, list, cancel };
      }).pipe(Effect.provide(gitea.provide));
    };
    return Effect.gen(function* () {
      const old = yield* on("1.24.3");
      expect(old.access.runActions).toEqual([]);
      expect(yield* old.list).toBe(
        "This server runs Gitea 1.24.3, which doesn't let other apps list runs. That needs Gitea 1.25 or later.",
      );
      old.gitea.asked();
      expect((yield* old.cancel.pipe(Effect.flip)).detail).toContain("Gitea 1.24.3 doesn't let");
      expect(old.gitea.asked()).toEqual([]);

      expect((yield* on("1.26.4")).access.runActions).toEqual(["rerun-failed", "rerun-all"]);
      expect((yield* on("15.0.1+gitea-1.22.0")).access.runActions).toEqual([]);
      expect((yield* on(FORGEJO)).access.runActions).toEqual(["cancel", "rerun-all"]);

      const current = yield* on("28.5.0");
      expect(current.access.runActions).toEqual(["cancel", "rerun-failed", "rerun-all"]);
      current.gitea.asked();
      yield* current.cancel;
      expect(current.gitea.asked()).toEqual(["POST /actions/runs/901/cancel"]);
    });
  });

  it.effect("asks nothing more of a repository with Actions turned off", () => {
    const gitea = fakeGitea(FORGEJO, () => ({ default_branch: "main", has_actions: false }));
    return Effect.gen(function* () {
      const provider = yield* giteaProvider;
      const access = yield* provider.access(REPOSITORY);
      expect(yield* provider.listRuns(REPOSITORY, access, PAGE)).toEqual({
        runs: [],
        hasMore: false,
      });
      expect(yield* provider.listWorkflows(REPOSITORY, access)).toEqual([]);
      expect(gitea.asked()).toEqual(["GET "]);
    }).pipe(Effect.provide(gitea.provide));
  });

  it.effect("sends nothing for a name that isn't a repository or an ID", () => {
    const gitea = fakeGitea(FORGEJO, () => ({}));
    return Effect.gen(function* () {
      const provider = yield* giteaProvider;
      const escaping = { ...REPOSITORY, repository: "acme/.." };
      const failures = yield* Effect.all([
        provider.access(escaping).pipe(Effect.flip),
        provider.runAction(REPOSITORY, "1/../../2", "cancel").pipe(Effect.flip),
      ]);
      expect(failures.map(({ reason }) => reason)).toEqual(["not-found", "not-found"]);
      expect(gitea.calls).toEqual([]);
    }).pipe(Effect.provide(gitea.provide));
  });
});
