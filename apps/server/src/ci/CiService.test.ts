import {
  type CiAccess,
  type CiJob,
  type CiRun,
  type OrchestrationProjectShell,
  ProjectId,
} from "@threadlines/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";

import {
  ProjectionSnapshotQuery,
  type ProjectionSnapshotQueryShape,
} from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import {
  CiProviderError,
  CiProviderRegistry,
  type CiProviderShape,
  type CiRunsQuery,
  fromProviders,
} from "./CiProvider.ts";
import { type CiRequestBudget, CiRequests, makeCiRequestBudget } from "./ciRequestBudget.ts";
import { CiService, layer } from "./CiService.ts";

const ACCESS: CiAccess = { canWrite: true, canAdminister: true, defaultBranch: "main" };
const REF = { projectId: ProjectId.make("app"), host: "github.com", repository: "acme/app" };

const shell = (id: string, remote: string, provider = "github") =>
  ({
    id: ProjectId.make(id),
    title: id,
    kind: "workspace",
    workspaceRoot: `/work/${id}`,
    repositoryIdentity: {
      canonicalKey: remote,
      provider,
      owner: remote.split("/")[1],
      name: remote.split("/")[2],
      displayName: remote.split("/").slice(1).join("/"),
      locator: {
        source: "git-remote",
        remoteName: "origin",
        remoteUrl: `https://${remote}.git`,
      },
    },
  }) as unknown as OrchestrationProjectShell;

const SHELLS = [
  shell("app", "github.com/acme/app"),
  shell("app-worktree", "github.com/Acme/App"),
  shell("site", "gitlab.com/acme/site", "gitlab"),
  shell("api", "dev.azure.com/acme/my%20platform/_git/api", "azure-devops"),
];

const run = (overrides: Partial<CiRun> = {}): CiRun => ({
  id: "1",
  attempt: 1,
  number: 1,
  title: "feat: something",
  workflowId: "7",
  workflowName: "CI",
  workflowPath: ".github/workflows/ci.yml",
  event: "push",
  kind: "main",
  status: "success",
  branch: "main",
  commitSha: "abc",
  actor: null,
  pullRequestNumber: null,
  createdAt: "2026-12-23T09:00:00Z",
  startedAt: "2026-12-23T09:00:00Z",
  updatedAt: "2026-12-23T09:05:00Z",
  url: "https://github.com/acme/app/actions/runs/1",
  ...overrides,
});
const job = (overrides: Partial<CiJob> = {}): CiJob => ({
  id: "10",
  name: "Build",
  status: "success",
  startedAt: "2026-12-23T09:00:00Z",
  completedAt: "2026-12-23T09:05:00Z",
  url: null,
  steps: [],
  ...overrides,
});
const step = (number: number, name: string, status: CiJob["status"]) => ({
  number,
  name,
  status,
  startedAt: null,
  completedAt: null,
});

function setup(
  overrides: Partial<CiProviderShape>,
  budget: CiRequestBudget = makeCiRequestBudget(),
) {
  const unexpected = (name: string) => () => Effect.die(new Error(`unexpected ${name}`));
  const provider: CiProviderShape = {
    kind: "github",
    events: { pullRequests: ["pull_request", "merge_group"], releases: ["release"] },
    logsPerStep: false,
    history: { byTime: true, attempts: "readable", hasJobs: true },
    access: () => Effect.succeed(ACCESS),
    listRuns: unexpected("listRuns"),
    getRun: unexpected("getRun"),
    listJobs: unexpected("listJobs"),
    jobLog: unexpected("jobLog"),
    listWorkflows: unexpected("listWorkflows"),
    listRefs: unexpected("listRefs"),
    dispatch: unexpected("dispatch"),
    runAction: unexpected("runAction"),
    invalidateAuthCaches: Effect.void,
    ...overrides,
  };
  const projections = {
    listProjectShells: () => Effect.succeed(SHELLS),
    getProjectShellById: (id: ProjectId) =>
      Effect.succeed(Option.fromNullishOr(SHELLS.find((candidate) => candidate.id === id))),
  } as unknown as ProjectionSnapshotQueryShape;
  return layer.pipe(
    Layer.provide(
      Layer.succeed(
        CiProviderRegistry,
        fromProviders([
          provider,
          { ...provider, kind: "gitlab" },
          { ...provider, kind: "azure-devops" },
        ]),
      ),
    ),
    Layer.provide(Layer.succeed(ProjectionSnapshotQuery, projections)),
    Layer.provide(Layer.succeed(CiRequests, budget)),
  );
}

describe("CiService", () => {
  it.effect("lists a repository once however many projects share it", () =>
    Effect.gen(function* () {
      const service = yield* CiService;
      const app = {
        projectId: "app",
        projectTitle: "app",
        provider: "github",
        host: "github.com",
        repository: "acme/app",
      };
      const site = {
        projectId: "site",
        projectTitle: "site",
        provider: "gitlab",
        host: "gitlab.com",
        repository: "acme/site",
      };
      const api = {
        projectId: "api",
        projectTitle: "api",
        provider: "azure-devops",
        host: "dev.azure.com",
        repository: "acme/my platform/api",
      };
      expect((yield* service.repositories({ allHosts: true })).repositories).toEqual([
        app,
        site,
        api,
      ]);
      // An app from before there were other hosts would draw them all as GitHub.
      expect((yield* service.repositories({})).repositories).toEqual([app]);
    }).pipe(Effect.provide(setup({}))),
  );

  it.effect("says how far live runs are and what failed ones stopped at", () => {
    const jobs: Record<string, ReadonlyArray<CiJob>> = {
      "1": [
        job(),
        job({
          status: "running",
          steps: [step(1, "Checkout", "success"), step(2, "Test", "running")],
        }),
      ],
      "2": [job(), job({ name: "Lint", status: "failure", steps: [step(3, "Lint", "failure")] })],
    };
    return Effect.gen(function* () {
      const service = yield* CiService;
      const { runs } = yield* service.runs({ ...REF, filter: "all" });
      expect(runs.map(({ id, progress, failure }) => ({ id, progress, failure }))).toEqual([
        {
          id: "1",
          progress: { done: 1, total: 2, step: "Test", failed: 0, running: 1 },
          failure: undefined,
        },
        { id: "2", progress: undefined, failure: { job: "Lint", step: "Lint" } },
        { id: "3", progress: undefined, failure: undefined },
      ]);
    }).pipe(
      Effect.provide(
        setup({
          listRuns: () =>
            Effect.succeed({
              runs: [
                run({ id: "1", status: "running" }),
                run({ id: "2", status: "failure" }),
                run({ id: "3" }),
              ],
              hasMore: false,
            }),
          listJobs: (_repository, runId) => Effect.succeed(jobs[runId]!),
        }),
      ),
    );
  });

  it.effect("says when the last job of a run ended, and nothing for a run without jobs", () =>
    Effect.gen(function* () {
      const service = yield* CiService;
      const endOf = (id: string) => service.jobsEndedAt(REF, { id, attempt: 1 });
      expect(yield* endOf("1")).toBe("2026-12-23T09:20:00Z");
      expect(yield* endOf("2")).toBeNull();
    }).pipe(
      Effect.provide(
        setup({
          listJobs: (_repository, runId) =>
            Effect.succeed(
              runId === "1"
                ? [
                    job(),
                    job({ id: "11", completedAt: "2026-12-23T09:20:00Z" }),
                    job({ id: "12", completedAt: "2026-12-23T09:10:00Z" }),
                  ]
                : [],
            ),
        }),
      ),
    ),
  );

  it.effect("reads the jobs again while a run goes on, though all of them are done", () => {
    const jobs = [job()];
    return Effect.gen(function* () {
      const service = yield* CiService;
      const names = service
        .run({ ...REF, runId: "1" })
        .pipe(Effect.map((detail) => detail.jobs.map(({ name }) => name)));
      expect(yield* names).toEqual(["Build"]);
      // GitHub lists a job once the jobs it needs are done.
      jobs.push(job({ id: "11", name: "Publish", status: "running" }));
      yield* TestClock.adjust("10 seconds");
      expect(yield* names).toEqual(["Build", "Publish"]);
    }).pipe(
      Effect.provide(
        setup({
          getRun: () => Effect.succeed(run({ status: "running" })),
          listJobs: () => Effect.sync(() => [...jobs]),
        }),
      ),
    );
  });

  it.effect("keeps every run that belongs on a tab, also those GitHub can't filter by", () => {
    const release = run({ id: "2", kind: "release", branch: "v2.0.0" });
    const target = run({ id: "3", kind: "pull-request", event: "pull_request_target" });
    return Effect.gen(function* () {
      const service = yield* CiService;
      const ids = (filter: "main" | "pull-requests") =>
        service
          .runs({ ...REF, filter })
          .pipe(Effect.map(({ runs }) => runs.map(({ id }) => id).toSorted()));
      expect(yield* ids("main")).toEqual(["1", "2"]);
      expect(yield* ids("pull-requests")).toEqual(["3"]);
    }).pipe(
      Effect.provide(
        setup({
          listRuns: (_repository, _access, { branch, event }: CiRunsQuery) =>
            Effect.succeed({
              runs: [run(), release, target].filter(
                (entry) =>
                  (branch === undefined || entry.branch === branch) &&
                  (event === undefined || entry.event === event),
              ),
              hasMore: false,
            }),
        }),
      ),
    );
  });

  it.effect("reads one workflow's history on main, and by tag when main has little", () => {
    const asked: CiRunsQuery[] = [];
    return Effect.gen(function* () {
      const service = yield* CiService;
      const history = (workflowId: string) =>
        service
          .runs({ ...REF, filter: "main", workflowId })
          .pipe(Effect.map(({ runs }) => runs.map(({ id }) => id)));
      expect(yield* history("7")).toEqual(["1"]);
      expect(yield* history("8")).toEqual(["2"]);
      expect(asked.map(({ workflowId, branch }) => [workflowId, branch])).toEqual([
        ["7", "main"],
        ["8", "main"],
        ["8", undefined],
      ]);
    }).pipe(
      Effect.provide(
        setup({
          listRuns: (_repository, _access, query: CiRunsQuery) => {
            asked.push(query);
            if (query.workflowId === "7") {
              return Effect.succeed({ runs: [run({ status: "failure" })], hasMore: true });
            }
            return Effect.succeed({
              runs:
                query.branch === undefined
                  ? [
                      run({ id: "2", kind: "release", branch: "v2.0.0" }),
                      run({ id: "3", kind: "pull-request", event: "pull_request" }),
                    ]
                  : [],
              hasMore: false,
            });
          },
        }),
      ),
    );
  });

  it.effect("writes only to the project's own repository", () => {
    const started: string[] = [];
    const cancelled: string[] = [];
    return Effect.gen(function* () {
      const service = yield* CiService;
      const input = { workflowId: "7", ref: "main", inputs: { channel: "stable" } };
      const refused = yield* service
        .dispatch({ ...REF, repository: "upstream/app", ...input })
        .pipe(Effect.flip);
      expect(refused.reason).toBe("unsupported");
      const otherHost = yield* service
        .dispatch({ ...REF, host: "github.acme.internal", ...input })
        .pipe(Effect.flip);
      expect(otherHost.reason).toBe("unsupported");
      const cancel = { runId: "1", action: "cancel" } as const;
      const elsewhere = yield* service
        .runAction({ ...REF, repository: "upstream/app", ...cancel })
        .pipe(Effect.flip);
      expect(elsewhere.reason).toBe("unsupported");
      expect([...started, ...cancelled]).toEqual([]);
      yield* service.runAction({ ...REF, ...cancel });
      expect(cancelled).toEqual(["acme/app"]);
      expect(yield* service.dispatch({ ...REF, ...input })).toEqual({ runId: "99" });
      expect(started).toEqual(["acme/app"]);
    }).pipe(
      Effect.provide(
        setup({
          dispatch: (repository) =>
            Effect.sync(() => {
              started.push(repository.repository);
              return "99";
            }),
          runAction: (repository) =>
            Effect.sync(() => {
              cancelled.push(repository.repository);
            }),
        }),
      ),
    );
  });

  it.effect("reads the list again after a write, instead of what it kept", () => {
    let reads = 0;
    return Effect.gen(function* () {
      const service = yield* CiService;
      const read = service.runs({ ...REF, filter: "all" });
      yield* read;
      yield* read;
      expect(reads).toBe(1);
      yield* service.runAction({ ...REF, runId: "1", action: "cancel" });
      yield* read;
      expect(reads).toBe(2);
    }).pipe(
      Effect.provide(
        setup({
          listRuns: () =>
            Effect.sync(() => {
              reads += 1;
              return { runs: [run()], hasMore: false };
            }),
          runAction: () => Effect.void,
        }),
      ),
    );
  });

  it.effect("reads a log again after a host re-ran the job under its old id", () => {
    // An older Forgejo: the job has no times of its own, and the attempt isn't counted.
    let endedAt = "2026-12-23T09:05:00Z";
    return Effect.gen(function* () {
      const service = yield* CiService;
      const input = { ...REF, runId: "1", jobId: "10", lines: 10 };
      expect((yield* service.jobLog(input)).lines).toEqual([{ text: `ended ${endedAt}` }]);
      endedAt = "2026-12-23T10:05:00Z";
      yield* TestClock.adjust("10 seconds");
      expect((yield* service.jobLog(input)).lines).toEqual([{ text: `ended ${endedAt}` }]);
    }).pipe(
      Effect.provide(
        setup({
          getRun: () => Effect.succeed(run({ endedAt })),
          listJobs: () => Effect.succeed([job({ completedAt: null })]),
          jobLog: () => Effect.sync(() => ({ text: `ended ${endedAt}`, truncated: false })),
        }),
      ),
    );
  });

  it.effect("refuses a job's log unless the job belongs to that run and has finished", () =>
    Effect.gen(function* () {
      const service = yield* CiService;
      const read = (jobId: string) =>
        service.jobLog({ ...REF, runId: "1", jobId, lines: 10 }).pipe(Effect.flip);
      expect((yield* read("11")).reason).toBe("log-not-ready");
      expect((yield* read("999")).reason).toBe("not-found");
    }).pipe(
      Effect.provide(
        setup({
          getRun: () => Effect.succeed(run({ status: "running" })),
          listJobs: () => Effect.succeed([job(), job({ id: "11", status: "running" })]),
        }),
      ),
    ),
  );

  it.effect("never hands the previous account's log to the next one", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const gate = yield* Deferred.make<void>();
      let account = "first";
      yield* Effect.gen(function* () {
        const service = yield* CiService;
        const input = { ...REF, runId: "1", jobId: "10", lines: 10 };
        const reading = yield* Effect.forkChild(service.jobLog(input));
        yield* Deferred.await(started);
        account = "second";
        yield* service.invalidateAuthCaches;
        yield* Deferred.succeed(gate, undefined);
        expect((yield* Fiber.join(reading)).lines).toEqual([{ text: "log of second" }]);
        expect((yield* service.jobLog(input)).lines).toEqual([{ text: "log of second" }]);
      }).pipe(
        Effect.provide(
          setup({
            getRun: () => Effect.succeed(run()),
            listJobs: () => Effect.succeed([job()]),
            jobLog: () =>
              Effect.suspend(() => {
                const text = `log of ${account}`;
                return Deferred.succeed(started, undefined).pipe(
                  Effect.andThen(Deferred.await(gate)),
                  Effect.as({ text, truncated: false }),
                );
              }),
          }),
        ),
      );
    }),
  );

  it.effect("never puts one account's jobs under another's run", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const gate = yield* Deferred.make<void>();
      let account = "first";
      yield* Effect.gen(function* () {
        const service = yield* CiService;
        const reading = yield* Effect.forkChild(service.run({ ...REF, runId: "1" }));
        yield* Deferred.await(started);
        account = "second";
        yield* service.invalidateAuthCaches;
        yield* Deferred.succeed(gate, undefined);
        const detail = yield* Fiber.join(reading);
        expect(detail.access.canWrite).toBe(false);
        expect(detail.run.title).toBe("run of second");
        expect(detail.jobs[0]?.name).toBe("job of second");
      }).pipe(
        Effect.provide(
          setup({
            access: () => Effect.sync(() => ({ ...ACCESS, canWrite: account === "first" })),
            getRun: () => Effect.sync(() => run({ title: `run of ${account}` })),
            listJobs: () =>
              Effect.suspend(() => {
                const name = `job of ${account}`;
                return Deferred.succeed(started, undefined).pipe(
                  Effect.andThen(Deferred.await(gate)),
                  Effect.as([job({ name })]),
                );
              }),
          }),
        ),
      );
    }),
  );

  it.effect("stops asking for a while once GitHub says the limit is used up", () => {
    let asked = 0;
    return Effect.gen(function* () {
      const service = yield* CiService;
      const read = service.runs({ ...REF, filter: "all" }).pipe(Effect.flip);
      expect((yield* read).reason).toBe("rate-limited");
      expect((yield* read).reason).toBe("rate-limited");
      expect(asked).toBe(1);
      expect(yield* service.holdingBack("github.com")).toBe(true);
      expect(yield* service.holdingBack("github.acme.internal")).toBe(false);
      yield* TestClock.adjust("6 minutes");
      expect(yield* service.holdingBack("github.com")).toBe(false);
      yield* read;
      expect(asked).toBe(2);
    }).pipe(
      Effect.provide(
        setup({
          listRuns: () =>
            Effect.suspend(() => {
              asked += 1;
              return Effect.fail(
                new CiProviderError({
                  operation: "listRuns",
                  reason: "rate-limited",
                  detail: "API rate limit exceeded",
                }),
              );
            }),
        }),
      ),
    );
  });

  it.effect("asks less once a lot has been asked this hour", () => {
    let reads = 0;
    const budget = makeCiRequestBudget();
    const use = (requests: number) => {
      for (let index = 0; index < requests; index += 1) budget.note("github.com", 0);
    };
    return Effect.gen(function* () {
      const service = yield* CiService;
      use(1_010);
      const read = service.runs({ ...REF, filter: "all" });
      yield* read;
      yield* TestClock.adjust("20 seconds");
      yield* read;
      expect(reads).toBe(1);
      yield* TestClock.adjust("15 seconds");
      yield* read;
      expect(reads).toBe(2);
      // Far over it, the list still loads but no longer asks for the jobs of its rows.
      use(1_500);
      yield* TestClock.adjust("2 minutes");
      expect((yield* read).runs).toHaveLength(1);
      expect(reads).toBe(3);
    }).pipe(
      Effect.provide(
        setup(
          {
            listRuns: () =>
              Effect.sync(() => {
                reads += 1;
                return { runs: [run({ status: "running" })], hasMore: false };
              }),
            listJobs: () =>
              budget.isHoldingBack("github.com", 0)
                ? Effect.die(new Error("asked for jobs over budget"))
                : Effect.succeed([job({ status: "running" })]),
          },
          budget,
        ),
      ),
    );
  });
});
