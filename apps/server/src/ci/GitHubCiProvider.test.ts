import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { ChildProcessSpawner } from "effect/process";

import { GitHubCli, GitHubCliError, type GitHubCliShape } from "../sourceControl/GitHubCli.ts";
import { CiProviderRegistry, fromProviders } from "./CiProvider.ts";
import { CiRequests, makeCiRequestBudget } from "./ciRequestBudget.ts";
import { make, splitLogResponse } from "./GitHubCiProvider.ts";

const REPOSITORY = { cwd: "/work/app", host: "github.com", repository: "acme/app" };
const ACCESS = { canWrite: true, canAdminister: true, defaultBranch: "main" };

type Call = {
  readonly path: string;
  readonly args: ReadonlyArray<string>;
  readonly stdin?: string;
};

/** Answers each `gh api` call by its path, and keeps what was asked. */
function fakeGitHub(answer: (call: Call) => string | GitHubCliError) {
  const calls: Call[] = [];
  const execute: GitHubCliShape["execute"] = (input) =>
    Effect.suspend(() => {
      const path = input.args.find((arg) => arg.startsWith("repos/") || arg === "graphql") ?? "";
      const call = {
        path,
        args: input.args,
        ...(input.stdin === undefined ? {} : { stdin: input.stdin }),
      };
      calls.push(call);
      const result = answer(call);
      return typeof result !== "string"
        ? Effect.fail(result)
        : Effect.succeed({
            exitCode: ChildProcessSpawner.ExitCode(0),
            stdout: result,
            stderr: "",
            stdoutTruncated: false,
            stderrTruncated: false,
          });
    });
  const provide = Layer.effect(
    CiProviderRegistry,
    Effect.map(make(), (provider) => fromProviders([provider])),
  ).pipe(
    Layer.provide(Layer.succeed(GitHubCli, { execute } as unknown as GitHubCliShape)),
    Layer.provide(Layer.succeed(CiRequests, makeCiRequestBudget())),
  );
  return { calls, provide };
}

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

const failed = (stderr: string) =>
  new GitHubCliError({
    operation: "execute",
    detail: `VcsProcessExitError\n${stderr}\nVCS process failed in GitHubCli.execute: gh api x (/work/app) exited with 1 - ${stderr}`,
  });

const run = (overrides: Record<string, unknown>) => ({
  id: 51303587173,
  run_attempt: 1,
  run_number: 12,
  display_title: "Desktop Release nightly / auto",
  name: "Desktop Release nightly / auto",
  workflow_id: 7,
  path: ".github/workflows/release.yml",
  event: "workflow_dispatch",
  status: "completed",
  conclusion: "failure",
  head_branch: "main",
  head_sha: "662b1d8d",
  commit: "feat: something",
  actor: { login: "octocat", avatar_url: null },
  pull_request: null,
  created_at: "2026-12-23T09:57:38Z",
  run_started_at: "2026-12-23T09:57:38Z",
  updated_at: "2026-12-23T10:12:00Z",
  html_url: "https://github.com/acme/app/actions/runs/51303587173",
  ...overrides,
});
const WORKFLOWS = JSON.stringify([
  { id: 7, name: "Desktop Release", path: ".github/workflows/release.yml", state: "active" },
  { id: 8, name: "Old", path: ".github/workflows/old.yml", state: "disabled_manually" },
  { id: 9, name: "CI", path: ".github/workflows/ci.yml", state: "active" },
]);

describe("GitHubCiProvider", () => {
  it.effect("says what each run is for, by its workflow's own name", () => {
    const github = fakeGitHub(({ path }) =>
      path.includes("/actions/workflows")
        ? WORKFLOWS
        : JSON.stringify({
            total: 5,
            runs: [
              run({}),
              run({
                id: 2,
                event: "merge_group",
                display_title: "CI",
                workflow_id: 9,
                commit: "fix(onboarding): start on a ready agent (#1666)",
                head_branch:
                  "gh-readonly-queue/main/pr-1666-662b1d8dbb19541dc046b176d95d4ec86dd0f1ef",
              }),
              run({
                id: 3,
                event: "push",
                head_branch: "v1.4.0",
                status: "in_progress",
                conclusion: null,
              }),
              run({
                id: 4,
                event: "pull_request",
                head_branch: "fix/x",
                head_repository: "ada/app",
                pull_request: 12,
              }),
              // GitHub cuts a long commit title, and the number goes with its end.
              run({
                id: 5,
                event: "push",
                display_title: "feat(onboarding): next steps after the first…",
                commit: "feat(onboarding): next steps after the first answer (#1678)",
              }),
            ],
          }),
    );
    return Effect.gen(function* () {
      const provider = (yield* CiProviderRegistry).get("github")!;
      const { runs } = yield* provider.listRuns(REPOSITORY, ACCESS, { page: 1, perPage: 100 });
      expect(
        runs.map(({ kind, status, title, workflowName, pullRequestNumber, headRepository }) => ({
          kind,
          status,
          title,
          workflowName,
          pullRequestNumber,
          headRepository,
        })),
      ).toEqual([
        {
          kind: "main",
          status: "failure",
          title: "Desktop Release nightly / auto",
          workflowName: "Desktop Release",
          pullRequestNumber: null,
        },
        {
          kind: "merge-queue",
          status: "failure",
          title: "fix(onboarding): start on a ready agent (#1666)",
          workflowName: "CI",
          pullRequestNumber: 1666,
        },
        expect.objectContaining({ kind: "release", status: "running" }),
        expect.objectContaining({
          kind: "pull-request",
          pullRequestNumber: 12,
          headRepository: "ada/app",
        }),
        expect.objectContaining({
          title: "feat(onboarding): next steps after the first answer (#1678)",
        }),
      ]);
    }).pipe(Effect.provide(github.provide));
  });

  it.effect("asks for the runs of one stretch of time, and for the jobs of one attempt", () => {
    const github = fakeGitHub(({ path }) =>
      path.includes("/actions/workflows")
        ? WORKFLOWS
        : path.includes("/jobs")
          ? JSON.stringify({
              total: 1,
              jobs: [
                {
                  id: 1,
                  name: "Build",
                  status: "completed",
                  conclusion: "failure",
                  created_at: "2026-12-23T10:00:00Z",
                  started_at: "2026-12-23T10:00:07Z",
                  completed_at: "2026-12-23T10:03:00Z",
                  steps: [],
                },
              ],
            })
          : JSON.stringify({ total: 250, runs: [run({})] }),
    );
    return Effect.gen(function* () {
      const provider = (yield* CiProviderRegistry).get("github")!;
      const listed = yield* provider.listRuns(REPOSITORY, ACCESS, {
        page: 1,
        perPage: 100,
        createdSince: "2026-12-22T00:00:00Z",
        createdUntil: "2026-12-23T00:00:00Z",
      });
      expect(listed.total).toBe(250);
      const [job] = yield* provider.listJobs(REPOSITORY, "51", { attempt: 2, brief: true });
      expect(job).toMatchObject({
        queuedAt: "2026-12-23T10:00:00Z",
        startedAt: "2026-12-23T10:00:07Z",
      });
      const paths = github.calls.map(({ path }) => decodeURIComponent(path));
      expect(paths).toContainEqual(
        expect.stringContaining("created=2026-12-22T00:00:00Z..2026-12-23T00:00:00Z"),
      );
      expect(paths).toContainEqual(expect.stringContaining("/actions/runs/51/attempts/2/jobs?"));
      // Why a job never started is one more request for each.
      expect(paths.filter((path) => path.includes("/annotations"))).toEqual([]);
    }).pipe(Effect.provide(github.provide));
  });

  it.effect("offers only workflows that can be started, with the choices from their file", () => {
    const release = `
name: Desktop Release
on:
  push:
    tags: ["v*"]
  workflow_dispatch:
    inputs:
      channel:
        description: Release channel.
        required: true
        type: choice
        options: [nightly, stable]
      dry_run:
        type: boolean
        default: true
      version:
        description: Optional version
      target:
        type: environment
`;
    const github = fakeGitHub(({ path }) =>
      path === "graphql"
        ? JSON.stringify({
            data: {
              repository: {
                object: {
                  entries: [
                    { name: "release.yml", object: { text: release, isTruncated: false } },
                    {
                      name: "old.yml",
                      object: { text: "on: workflow_dispatch", isTruncated: false },
                    },
                    {
                      name: "ci.yml",
                      object: { text: "on: [push, pull_request]", isTruncated: false },
                    },
                  ],
                },
                environments: { nodes: [{ name: "production" }] },
              },
            },
          })
        : WORKFLOWS,
    );
    return Effect.gen(function* () {
      const provider = (yield* CiProviderRegistry).get("github")!;
      expect(yield* provider.listWorkflows(REPOSITORY, ACCESS)).toEqual([
        {
          id: "7",
          name: "Desktop Release",
          path: ".github/workflows/release.yml",
          inputs: [
            {
              name: "channel",
              description: "Release channel.",
              type: "choice",
              required: true,
              defaultValue: "nightly",
              options: ["nightly", "stable"],
            },
            {
              name: "dry_run",
              description: null,
              type: "boolean",
              required: false,
              defaultValue: "true",
              options: [],
            },
            {
              name: "version",
              description: "Optional version",
              type: "string",
              required: false,
              defaultValue: "",
              options: [],
            },
            {
              name: "target",
              description: null,
              type: "environment",
              required: false,
              defaultValue: "",
              options: ["production"],
            },
          ],
        },
      ]);
    }).pipe(Effect.provide(github.provide));
  });

  it.effect("lists branches by their last commit, and a name given in full first", () => {
    const branch = (name: string, committedDate: string) => ({ name, target: { committedDate } });
    const github = fakeGitHub(() =>
      JSON.stringify({
        data: {
          repository: {
            branch: null,
            tag: { name: "v1" },
            branches: {
              nodes: [
                branch("feat/a", "2026-12-01T09:00:00Z"),
                branch("gh-readonly-queue/main/pr-1-abc", "2026-12-23T09:00:00Z"),
                branch("main", "2026-12-22T09:00:00Z"),
              ],
              pageInfo: { hasNextPage: false },
            },
            tags: {
              nodes: [{ name: "v1.30" }, { name: "v1.29" }],
              pageInfo: { hasNextPage: true },
            },
          },
        },
      }),
    );
    return Effect.gen(function* () {
      const provider = (yield* CiProviderRegistry).get("github")!;
      expect(yield* provider.listRefs(REPOSITORY, "v1")).toEqual({
        branches: ["main", "feat/a"],
        tags: ["v1", "v1.30", "v1.29"],
        hasMore: true,
      });
      expect(JSON.parse(github.calls[0]?.stdin ?? "").variables).toEqual({
        owner: "acme",
        name: "app",
        query: "v1",
        branch: "refs/heads/v1",
        tag: "refs/tags/v1",
      });
    }).pipe(Effect.provide(github.provide));
  });

  it.effect(
    "starts a workflow once, and again only when an older server refused the option",
    () => {
      const github = fakeGitHub(({ stdin }) =>
        stdin?.includes("return_run_details")
          ? failed('gh: Invalid request. "return_run_details" is not a permitted key. (HTTP 422)')
          : "",
      );
      return Effect.gen(function* () {
        const provider = (yield* CiProviderRegistry).get("github")!;
        const input = { workflowId: "7", ref: "main", inputs: { channel: "nightly" } };
        expect(yield* provider.dispatch(REPOSITORY, input)).toBeNull();
        expect(github.calls.map((call) => JSON.parse(call.stdin ?? ""))).toEqual([
          { ref: "main", inputs: { channel: "nightly" }, return_run_details: true },
          { ref: "main", inputs: { channel: "nightly" } },
        ]);
      }).pipe(Effect.provide(github.provide));
    },
  );

  it.effect("does not start a workflow twice when GitHub's answer is unclear", () => {
    const github = fakeGitHub(
      () =>
        new GitHubCliError({
          operation: "execute",
          detail:
            "VcsProcessTimeoutError\nVCS process timed out in GitHubCli.execute: gh api (/work/app)",
        }),
    );
    return Effect.gen(function* () {
      const provider = (yield* CiProviderRegistry).get("github")!;
      const error = yield* provider
        .dispatch(REPOSITORY, { workflowId: "7", ref: "main", inputs: {} })
        .pipe(Effect.flip);
      expect(error.detail).toBe(
        "GitHub didn't answer in time, so the workflow may have started. Check the run list before trying again.",
      );
      expect(github.calls).toHaveLength(1);
    }).pipe(Effect.provide(github.provide));
  });

  it.effect("never puts a command, a folder or what gh itself said on screen", () => {
    const wrapped = (tag: string, line: string) =>
      new GitHubCliError({ operation: "execute", detail: `${tag}\n${line}` });
    const command = "GitHubCli.execute: gh api x (/work/app)";
    const answers = [
      wrapped("VcsOutputDecodeError", `VCS output decode failed in ${command} - failed to write`),
      wrapped("VcsProcessSpawnError", `VCS process failed to spawn in ${command}`),
      failed("gh api x exited with code 1."),
      failed("failed to read /Users/ada/.config/gh/hosts.yml: token gho_secret"),
      failed("read tcp 10.0.0.2:51234->140.82.112.6:443: i/o timeout"),
      failed("error connecting to api.github.com\ncheck your internet connection"),
    ];
    const github = fakeGitHub(() => answers.shift()!);
    return Effect.gen(function* () {
      const provider = (yield* CiProviderRegistry).get("github")!;
      const cancel = provider.runAction(REPOSITORY, "1", "cancel").pipe(
        Effect.flip,
        Effect.map(({ detail }) => detail),
      );
      const stopped =
        "The GitHub CLI stopped before GitHub answered, so this may have worked. Check the run before trying again.";
      for (let index = 0; index < 5; index += 1) expect(yield* cancel).toBe(stopped);
      expect(yield* cancel).toBe(
        "This computer can't reach GitHub. Check its connection and try again.",
      );
    }).pipe(Effect.provide(github.provide));
  });

  it.effect("never asks about a path that leaves the repository", () => {
    const github = fakeGitHub(() => "");
    return Effect.gen(function* () {
      const provider = (yield* CiProviderRegistry).get("github")!;
      for (const repository of [
        "acme/..",
        "acme/app/../../user",
        "acme/app?x=1",
        "-x/app",
        "acme",
      ]) {
        const error = yield* provider
          .runAction({ ...REPOSITORY, repository }, "1", "cancel")
          .pipe(Effect.flip);
        expect(error.reason).toBe("not-found");
      }
      const error = yield* provider.jobLog(REPOSITORY, logOf("1/../2")).pipe(Effect.flip);
      expect(error.reason).toBe("not-found");
      expect(github.calls).toEqual([]);
    }).pipe(Effect.provide(github.provide));
  });

  it.effect("reads the end of a log that is too long to read whole", () => {
    const response = (body: string, range: string) =>
      `HTTP/1.1 206 Partial Content\nContent-Type: text/plain\r\nContent-Range: bytes ${range}\r\n\r\n${body}`;
    const github = fakeGitHub(({ args }) =>
      args.includes("Range: bytes=0-1999999")
        ? response("the noisy start", "0-1999999/5000000")
        : args.includes("Range: bytes=3000000-4999999")
          ? response("half a line\nthe failure", "3000000-4999999/5000000")
          : failed("gh: unexpected range (HTTP 416)"),
    );
    return Effect.gen(function* () {
      const provider = (yield* CiProviderRegistry).get("github")!;
      expect(yield* provider.jobLog(REPOSITORY, logOf("158470788154"))).toEqual({
        text: "the failure",
        truncated: true,
      });
    }).pipe(Effect.provide(github.provide));
  });

  it.effect("reads a log with an older gh that has no escape code flag", () => {
    const github = fakeGitHub(({ args }) =>
      args.includes("--allow-escape-sequences")
        ? failed("unknown flag: --allow-escape-sequences")
        : "HTTP/2.0 200 OK\r\n\r\nhello",
    );
    return Effect.gen(function* () {
      const provider = (yield* CiProviderRegistry).get("github")!;
      expect((yield* provider.jobLog(REPOSITORY, logOf("1"))).text).toBe("hello");
      yield* provider.jobLog(REPOSITORY, logOf("2"));
      // Remembered, so the second log costs one call.
      expect(github.calls).toHaveLength(3);
    }).pipe(Effect.provide(github.provide));
  });

  it.effect(
    "tells a missing log from a missing sign-in, without naming the folder it ran in",
    () => {
      const answers = [
        failed("gh: Not Found (HTTP 404)"),
        failed("gh: Bad credentials (HTTP 401)"),
        failed("gh: API rate limit exceeded for user ID 1. (HTTP 403)"),
        failed("gh: Resource not accessible by personal access token (HTTP 403)"),
      ];
      const github = fakeGitHub(() => answers.shift()!);
      return Effect.gen(function* () {
        const provider = (yield* CiProviderRegistry).get("github")!;
        const read = provider.jobLog(REPOSITORY, logOf("1")).pipe(Effect.flip);
        expect((yield* read).reason).toBe("log-not-ready");
        expect((yield* read).reason).toBe("unauthenticated");
        expect((yield* read).reason).toBe("rate-limited");
        const forbidden = yield* read;
        expect(forbidden.reason).toBe("forbidden");
        expect(forbidden.detail).toBe("Resource not accessible by personal access token");
      }).pipe(Effect.provide(github.provide));
    },
  );

  it("leaves a log alone when there are no headers in front of it", () => {
    expect(splitLogResponse("plain\n\ntext")).toEqual({ body: "plain\n\ntext", total: null });
  });
});
