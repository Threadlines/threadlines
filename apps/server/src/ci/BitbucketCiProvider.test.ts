import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { TestClock } from "effect/testing";

import * as BitbucketApi from "../sourceControl/BitbucketApi.ts";
import { make } from "./BitbucketCiProvider.ts";
import { workflowIdOf } from "./bitbucketCi.ts";
import { ciIdFromUuid } from "./ciIds.ts";
import { CiProviderRegistry, fromProviders } from "./CiProvider.ts";
import { CiRequests, makeCiRequestBudget } from "./ciRequestBudget.ts";

const REPOSITORY = { cwd: "/work/app", host: "bitbucket.org", repository: "acme/app" };
const ACCESS = { canWrite: true, canAdminister: true, defaultBranch: "master" };
const RUN_UUID = "{6acb0f84-7e61-4719-ab8b-834d076e30ca}";

type Call = { readonly method: string; readonly path: string; readonly body?: string };

const isApiError = Schema.is(BitbucketApi.BitbucketApiError);
const NO_ANSWER = Symbol("no answer");

/** Answers each request by its path, and keeps what was asked. An object is sent as JSON. */
function fakeBitbucket(answer: (call: Call) => unknown) {
  const calls: Call[] = [];
  const reply = (call: Call) =>
    Effect.suspend(() => {
      calls.push(call);
      const result = answer({ ...call, path: decodeURIComponent(call.path) });
      if (result === NO_ANSWER) return Effect.never;
      return isApiError(result)
        ? Effect.fail(result)
        : Effect.succeed(typeof result === "string" ? result : JSON.stringify(result));
    });
  const provide = Layer.effect(
    CiProviderRegistry,
    Effect.map(make(), (provider) => fromProviders([provider])),
  ).pipe(
    Layer.provide(
      Layer.mock(BitbucketApi.BitbucketApi)({
        request: (input) => reply(input).pipe(Effect.map((body) => ({ status: 200, body }))),
        readText: ({ path }) =>
          reply({ method: "GET", path }).pipe(Effect.map((text) => ({ text, truncated: false }))),
      }),
    ),
    Layer.provide(Layer.succeed(CiRequests, makeCiRequestBudget())),
  );
  return { calls, provide };
}
const bitbucketProvider = Effect.map(CiProviderRegistry, (providers) =>
  providers.get("bitbucket")!,
);

const refused = (status: number, body: unknown = "") =>
  new BitbucketApi.BitbucketApiError({
    operation: "request",
    status,
    detail: `Bitbucket returned HTTP ${status}: ${typeof body === "string" ? body : JSON.stringify(body)}`,
  });

const run = ({ target, ...overrides }: Record<string, unknown> & { target?: object } = {}) => ({
  build_number: 8327,
  run_number: 1,
  state: { name: "COMPLETED", result: { name: "FAILED" } },
  creator: {
    display_name: "Ada Lovelace",
    nickname: "ada",
    links: { avatar: { href: "https://avatar.example/ada" } },
  },
  created_on: "2026-12-13T22:59:59.754285917Z",
  run_creation_date: "2026-12-13T22:59:59.761098209Z",
  completed_on: "2026-12-13T23:01:49.629810242Z",
  trigger: { name: "PUSH" },
  ...overrides,
  target: {
    type: "pipeline_ref_target",
    ref_name: "master",
    selector: { type: "branches", pattern: "master" },
    commit: {
      hash: "1014284f14fb13ee77020bbebfb208c40701c228",
      message: "Merged in bump-pipe-0.2.0 (pull request #929)\n\nUpdate pipe to 0.2.0\n",
    },
    ...target,
  },
});
const custom = (pattern: string) => ({ selector: { type: "custom", pattern } });

const step = (overrides: Record<string, unknown>) => ({
  uuid: "{9209e6f5-3cd7-47ba-a9e2-d738ffc776d4}",
  name: "Test and Build",
  pipeline: { uuid: RUN_UUID },
  state: { name: "COMPLETED", result: { name: "SUCCESSFUL" } },
  started_on: "2026-12-13T23:00:12.327166884Z",
  completed_on: "2026-12-13T23:01:22.592222948Z",
  ...overrides,
});

const PIPELINES_YML = `
regions: &regions [eu, us]
pipelines:
  default:
    - step: { script: [make] }
  branches:
    master:
      - step: { script: [make] }
  custom:
    nightly:
      - step: { script: [make nightly] }
    Deploy to production:
      - variables:
          - name: REGION
            default: eu
            allowed-values: *regions
            description: Where to deploy
          - name: VERSION
      - step: { script: [make deploy] }
`;
const DEPLOY = workflowIdOf({ type: "custom", pattern: "Deploy to production" });

describe("BitbucketCiProvider", () => {
  it.effect("says what each run is for, under a title its workflow keeps", () => {
    const bitbucket = fakeBitbucket(() => ({
      values: [
        run(),
        // Its failed steps were run again under the same number, and it goes on.
        run({
          build_number: 8326,
          run_number: 2,
          run_creation_date: "2026-12-14T08:00:00Z",
          completed_on: undefined,
          state: { name: "IN_PROGRESS", stage: { name: "PAUSED" } },
          trigger: { name: "SCHEDULE" },
          target: custom("nightly"),
        }),
        run({
          build_number: 8325,
          state: { name: "IN_PROGRESS", stage: { name: "RUNNING" } },
          target: {
            type: "pipeline_pullrequest_target",
            ref_name: undefined,
            source: "fix/node",
            pullrequest: { id: 263, title: "Update Node.js" },
            selector: { type: "pull-requests", pattern: "**" },
          },
        }),
        run({
          build_number: 8324,
          state: { name: "COMPLETED", result: { name: "SOMETHING_NEW" } },
          trigger: { name: "MANUAL" },
          target: { ref_name: "v1.4.0", ...custom("Deploy to production") },
        }),
        { build_number: "odd" },
      ],
      next: "https://api.bitbucket.org/2.0/next",
    }));
    return Effect.gen(function* () {
      const provider = yield* bitbucketProvider;
      const { runs, hasMore } = yield* provider.listRuns(REPOSITORY, ACCESS, {
        page: 1,
        perPage: 100,
      });
      expect(hasMore).toBe(true);
      expect(runs[0]).toEqual({
        id: "8327",
        attempt: 1,
        number: 8327,
        title: "Merged in bump-pipe-0.2.0 (pull request #929)",
        workflowId: workflowIdOf({ type: "branches", pattern: "master" }),
        workflowName: "Pipeline",
        workflowPath: "bitbucket-pipelines.yml",
        event: "push",
        kind: "main",
        status: "failure",
        branch: "master",
        headRepository: "acme/app",
        commitSha: "1014284f14fb13ee77020bbebfb208c40701c228",
        actor: { login: "ada", avatarUrl: "https://avatar.example/ada" },
        pullRequestNumber: 929,
        createdAt: "2026-12-13T22:59:59.754285917Z",
        startedAt: "2026-12-13T22:59:59.761098209Z",
        updatedAt: "2026-12-13T23:01:49.629810242Z",
        endedAt: "2026-12-13T23:01:49.629810242Z",
        url: "https://bitbucket.org/acme/app/pipelines/results/8327",
      });
      expect(runs.slice(1)).toEqual([
        expect.objectContaining({
          attempt: 2,
          title: "nightly",
          event: "schedule",
          kind: "main",
          status: "waiting",
          passedSoFar: true,
          pullRequestNumber: null,
          createdAt: "2026-12-13T22:59:59.754285917Z",
          startedAt: "2026-12-14T08:00:00Z",
        }),
        expect.objectContaining({
          title: "Update Node.js",
          workflowName: "Pull requests",
          event: "pull_request",
          kind: "pull-request",
          status: "running",
          branch: "fix/node",
          pullRequestNumber: 263,
        }),
        expect.objectContaining({
          title: "Deploy to production",
          event: "workflow_dispatch",
          kind: "release",
          status: "neutral",
        }),
      ]);
    }).pipe(Effect.provide(bitbucket.provide));
  });

  it.effect("stops at the time asked for, and lets Bitbucket pick out the failures", () => {
    const bitbucket = fakeBitbucket(() => ({
      values: [run(), run({ build_number: 8326, created_on: "2026-12-12T08:00:00Z" })],
      next: "https://api.bitbucket.org/2.0/next",
    }));
    return Effect.gen(function* () {
      const provider = yield* bitbucketProvider;
      const page = yield* provider.listRuns(REPOSITORY, ACCESS, {
        createdSince: "2026-12-13T00:00:00Z",
        failedOnly: true,
        branch: "release/1",
        page: 2,
        perPage: 50,
      });
      expect(page.runs.map(({ id }) => id)).toEqual(["8327"]);
      expect(page.hasMore).toBe(false);
      const { path } = bitbucket.calls[0]!;
      for (const part of [
        "sort=-created_on",
        "pagelen=50",
        "page=2",
        "status=FAILED&status=ERROR",
        "target.branch=release%2F1",
      ]) {
        expect(path).toContain(part);
      }
    }).pipe(Effect.provide(bitbucket.provide));
  });

  it.effect("finds a workflow's name again to ask for its runs alone", () => {
    const bitbucket = fakeBitbucket(({ path }) =>
      path.includes("/src/")
        ? PIPELINES_YML
        : { values: [run({ target: custom("nightly") }), run({ build_number: 1 })] },
    );
    return Effect.gen(function* () {
      const provider = yield* bitbucketProvider;
      const query = { page: 1, perPage: 50 };
      const nightly = workflowIdOf({ type: "custom", pattern: "nightly" });
      const { runs } = yield* provider.listRuns(REPOSITORY, ACCESS, {
        ...query,
        workflowId: nightly,
      });
      expect(runs.map(({ id }) => id)).toEqual(["8327"]);
      expect(bitbucket.calls[1]?.path).toContain(
        "target.selector.type=CUSTOM&target.selector.pattern=nightly",
      );
      yield* provider.listRuns(REPOSITORY, ACCESS, { ...query, workflowId: nightly });
      expect(bitbucket.calls).toHaveLength(3);
      const gone = yield* provider
        .listRuns(REPOSITORY, ACCESS, { ...query, workflowId: "12345" })
        .pipe(Effect.flip);
      expect(gone.reason).toBe("not-found");
    }).pipe(Effect.provide(bitbucket.provide));
  });

  it.effect("lists every page of steps, and reads the log of the one asked for", () => {
    const failed = "{af8ce8ef-5eb4-4654-9d57-04083786d30e}";
    const bitbucket = fakeBitbucket(({ path }) =>
      path.endsWith("/log")
        ? "+ make\n\u001b[31m\u2716 Failed to deploy\u001b[0m\n"
        : path.includes("&page=1&")
          ? { values: [step({})], next: "https://api.bitbucket.org/2.0/next" }
          : {
              values: [
                step({
                  uuid: failed,
                  name: "Deploy",
                  state: { name: "COMPLETED", result: { name: "FAILED" } },
                }),
                step({
                  uuid: "{4bf59361-b00b-434b-934f-a30b41de38ef}",
                  state: { name: "COMPLETED", result: { name: "NOT_RUN" } },
                }),
                step({
                  uuid: "{34a5539d-b0dc-4dad-869f-ceeb21707819}",
                  state: { name: "PENDING", stage: { name: "PAUSED" } },
                  started_on: undefined,
                  completed_on: undefined,
                }),
              ],
            },
    );
    return Effect.gen(function* () {
      const provider = yield* bitbucketProvider;
      const jobs = yield* provider.listJobs(REPOSITORY, "8327");
      expect(jobs.map(({ status, hasLog, startedAt }) => [status, hasLog, startedAt])).toEqual([
        ["success", true, "2026-12-13T23:00:12.327166884Z"],
        ["failure", true, "2026-12-13T23:00:12.327166884Z"],
        ["skipped", undefined, null],
        ["waiting", undefined, null],
      ]);
      expect(jobs[1]).toMatchObject({
        id: ciIdFromUuid(failed),
        name: "Deploy",
        url: `https://bitbucket.org/acme/app/pipelines/results/8327/steps/${encodeURIComponent(failed)}`,
      });
      const log = yield* provider.jobLog(REPOSITORY, { runId: "8327", job: jobs[1]! });
      expect(log.text).toBe("+ make\n##[error]\u001b[31m\u2716 Failed to deploy\u001b[0m\n");
      expect(bitbucket.calls.at(-1)?.path).toBe(
        `/repositories/acme/app/pipelines/${encodeURIComponent(RUN_UUID)}/steps/${encodeURIComponent(failed)}/log`,
      );
    }).pipe(Effect.provide(bitbucket.provide));
  });

  it.effect("starts a custom pipeline with the variables its form asked for", () => {
    const bitbucket = fakeBitbucket(({ method, path }) => {
      if (method === "POST") return { build_number: 8341 };
      if (path.includes("/src/")) return PIPELINES_YML;
      if (path.includes("/refs?")) {
        const both = ["branch", "tag"].map((type) => ({ name: "v2", type }));
        return { values: [{ name: "v1.4.0", type: "tag" }, ...both] };
      }
      return { mainbranch: { name: "master" } };
    });
    return Effect.gen(function* () {
      const provider = yield* bitbucketProvider;
      const workflows = yield* provider.listWorkflows(REPOSITORY, ACCESS);
      expect(workflows.map(({ name }) => name)).toEqual(["nightly", "Deploy to production"]);
      expect(workflows[1]?.inputs).toEqual([
        {
          name: "REGION",
          description: "Where to deploy",
          type: "choice",
          required: false,
          defaultValue: "eu",
          options: ["eu", "us"],
        },
        {
          name: "VERSION",
          description: null,
          type: "string",
          required: false,
          defaultValue: "",
          options: [],
        },
      ]);
      const input = { workflowId: DEPLOY, ref: "v1.4.0", inputs: { REGION: "us" } };
      expect(yield* provider.dispatch(REPOSITORY, input)).toBe("8341");
      expect(JSON.parse(bitbucket.calls.at(-1)?.body ?? "")).toEqual({
        target: {
          type: "pipeline_ref_target",
          ref_type: "tag",
          ref_name: "v1.4.0",
          selector: { type: "custom", pattern: "Deploy to production" },
        },
        variables: [{ key: "REGION", value: "us" }],
      });

      // The page gives the full name when a branch and a tag share one.
      yield* provider.dispatch(REPOSITORY, { ...input, ref: "refs/tags/v2" });
      expect(JSON.parse(bitbucket.calls.at(-1)?.body ?? "").target).toMatchObject({
        ref_type: "tag",
        ref_name: "v2",
      });

      // Only what the file offers can be started, on a branch or tag that is there.
      const elsewhere = [
        { ...input, workflowId: workflowIdOf({ type: "branches", pattern: "master" }) },
        { ...input, ref: "nowhere" },
      ];
      for (const wrong of elsewhere) {
        const error = yield* provider.dispatch(REPOSITORY, wrong).pipe(Effect.flip);
        expect(error.reason).toBe("not-found");
      }
      expect(bitbucket.calls.filter(({ method }) => method === "POST")).toHaveLength(2);
    }).pipe(Effect.provide(bitbucket.provide));
  });

  it.effect("cancels only a pipeline that is in the repository", () => {
    const bitbucket = fakeBitbucket(({ method, path }) =>
      method === "POST" ? "" : path.includes("/8327?") ? { uuid: RUN_UUID } : refused(404),
    );
    return Effect.gen(function* () {
      const provider = yield* bitbucketProvider;
      const act = (runId: string, action: "cancel" | "rerun-all", repository = "acme/app") =>
        provider.runAction({ ...REPOSITORY, repository }, runId, action);
      expect((yield* act("99", "cancel").pipe(Effect.flip)).reason).toBe("not-found");
      expect((yield* act("8327", "rerun-all").pipe(Effect.flip)).reason).toBe("failed");
      expect(bitbucket.calls).toHaveLength(1);
      for (const repository of ["acme/..", "acme/app/../../user", "acme/app?x=1", "acme"]) {
        expect((yield* act("8327", "cancel", repository).pipe(Effect.flip)).reason).toBe(
          "not-found",
        );
      }
      expect((yield* act("1/../2", "cancel").pipe(Effect.flip)).reason).toBe("not-found");
      expect(bitbucket.calls).toHaveLength(1);

      yield* act("8327", "cancel");
      expect(bitbucket.calls.at(-1)).toEqual({
        method: "POST",
        path: `/repositories/acme/app/pipelines/${encodeURIComponent(RUN_UUID)}/stopPipeline`,
      });
    }).pipe(Effect.provide(bitbucket.provide));
  });

  it.effect("puts a name given in full first, also when newer ones fill the page", () => {
    const bitbucket = fakeBitbucket(({ path }) =>
      path.includes("/refs/branches")
        ? { values: [] }
        : path.includes("name = ")
          ? { values: [{ name: "v1" }] }
          : { values: [{ name: "v1.30" }], next: "https://api.bitbucket.org/2.0/next" },
    );
    return Effect.gen(function* () {
      const provider = yield* bitbucketProvider;
      expect(yield* provider.listRefs(REPOSITORY, "v1")).toEqual({
        branches: [],
        tags: ["v1", "v1.30"],
        hasMore: true,
      });
    }).pipe(Effect.provide(bitbucket.provide));
  });

  it.effect("reads what the account may do, and leaves it to Bitbucket for a bare token", () => {
    const answers: Record<string, unknown> = {};
    const bitbucket = fakeBitbucket(({ path }) =>
      path === "/user"
        ? answers["user"]
        : path.startsWith("/user/")
          ? answers["permissions"]
          : { mainbranch: { name: "develop" } },
    );
    const permission = (value: string) => ({
      values: [{ permission: value, repository: { full_name: "Acme/app" } }],
    });
    return Effect.gen(function* () {
      const provider = yield* bitbucketProvider;
      const access = (permissions: unknown, user: unknown = {}) => {
        Object.assign(answers, { permissions, user });
        return provider
          .access(REPOSITORY)
          .pipe(Effect.map(({ canWrite, canAdminister }) => [canWrite, canAdminister]));
      };
      expect(yield* access(permission("admin"))).toEqual([true, true]);
      expect(yield* access(permission("read"))).toEqual([false, false]);
      // Somebody else's public repository.
      expect(yield* access(refused(404))).toEqual([false, false]);
      // A repository's own token stands for no person.
      expect(yield* access(refused(403), refused(403))).toEqual([true, false]);
      expect(yield* access(refused(401))).toEqual([false, false]);
      expect((yield* provider.access(REPOSITORY)).runActions).toEqual(["cancel"]);
    }).pipe(Effect.provide(bitbucket.provide));
  });

  it.effect("passes on Bitbucket's own words and nothing else", () => {
    const answers = [
      refused(400, {
        error: { message: "Bad request", detail: "The pipeline has already completed." },
      }),
      refused(403, {
        type: "error",
        error: {
          message: "Your credentials lack one or more required privilege scopes.",
          detail: { granted: ["repository"], required: ["pipeline"] },
        },
      }),
      refused(429, "Rate limit for this resource has been exceeded"),
      refused(502, "<html>upstream 10.0.0.1</html>"),
      new BitbucketApi.BitbucketApiError({
        operation: "request",
        detail: "Transport error (GET https://ada:secret@api.bitbucket.org/2.0/user)",
      }),
    ];
    const bitbucket = fakeBitbucket(() => answers.shift());
    return Effect.gen(function* () {
      const provider = yield* bitbucketProvider;
      const failure = provider.getRun(REPOSITORY, ACCESS, "1").pipe(
        Effect.flip,
        Effect.map(({ reason, detail }) => [reason, detail]),
      );
      expect(yield* failure).toEqual(["failed", "The pipeline has already completed."]);
      expect(yield* failure).toEqual([
        "forbidden",
        expect.stringContaining("read:pipeline:bitbucket"),
      ]);
      expect((yield* failure)[0]).toBe("rate-limited");
      const stopped = "The request to Bitbucket failed. Try again.";
      expect(yield* failure).toEqual(["failed", stopped]);
      expect(yield* failure).toEqual(["failed", stopped]);
    }).pipe(Effect.provide(bitbucket.provide));
  });

  it.effect("warns that a pipeline may have started when Bitbucket never answers", () => {
    const bitbucket = fakeBitbucket(({ method, path }) => {
      if (method === "POST" || path.includes("/8327?")) return NO_ANSWER;
      if (path.includes("/src/")) return PIPELINES_YML;
      if (path.includes("/refs?")) return { values: [{ name: "master", type: "branch" }] };
      return { mainbranch: { name: "master" } };
    });
    return Effect.gen(function* () {
      const provider = yield* bitbucketProvider;
      const pending = yield* provider
        .dispatch(REPOSITORY, { workflowId: DEPLOY, ref: "master", inputs: {} })
        .pipe(Effect.flip, Effect.forkChild);
      yield* TestClock.adjust("31 seconds");
      expect((yield* Fiber.join(pending)).detail).toBe(
        "Bitbucket didn't answer in time, so the workflow may have started. Check the run list before trying again.",
      );

      // Here only the pipeline was looked up, and nothing sent.
      const cancel = yield* provider
        .runAction(REPOSITORY, "8327", "cancel")
        .pipe(Effect.flip, Effect.forkChild);
      yield* TestClock.adjust("31 seconds");
      expect((yield* Fiber.join(cancel)).detail).toBe(
        "Bitbucket didn't answer in time. Try again.",
      );
    }).pipe(Effect.provide(bitbucket.provide));
  });
});
