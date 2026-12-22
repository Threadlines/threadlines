// @effect-diagnostics preferSchemaOverJson:off
import { assert, afterEach, describe, it, vi } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { ChildProcessSpawner } from "effect/process";

import * as GitLabCli from "../sourceControl/GitLabCli.ts";
import type * as VcsProcess from "../vcs/VcsProcess.ts";
import * as GitLabPullRequestProvider from "./GitLabPullRequestProvider.ts";

const processOutput = (stdout: string): VcsProcess.VcsProcessOutput => ({
  exitCode: ChildProcessSpawner.ExitCode(0),
  stdout,
  stderr: "",
  stdoutTruncated: false,
  stderrTruncated: false,
});

const mockExecute = vi.fn<GitLabCli.GitLabCliShape["execute"]>();

const layer = Layer.mock(GitLabCli.GitLabCli)({ execute: mockExecute });

const repository = { cwd: "/workspaces/tools", repository: "acme/platform/tools" };
const mergeRequestPath = "projects/acme%2Fplatform%2Ftools/merge_requests/7";

const calls = () => mockExecute.mock.calls.map(([input]) => input);

afterEach(() => {
  mockExecute.mockReset();
});

describe("GitLabPullRequestProvider.runAction", () => {
  const cases = [
    {
      name: "merges now rather than letting glab arm the pipeline wait",
      input: { action: "merge", mergeMethod: "squash" },
      args: [
        "mr",
        "merge",
        "7",
        "--repo",
        "acme/platform/tools",
        "--auto-merge=false",
        "--yes",
        "--squash",
      ],
    },
    {
      name: "arms auto-merge with the strategy stored alongside it",
      input: { action: "enable-auto-merge", mergeMethod: "rebase" },
      args: [
        "mr",
        "merge",
        "7",
        "--repo",
        "acme/platform/tools",
        "--auto-merge=true",
        "--yes",
        "--rebase",
      ],
    },
    {
      name: "brings a stale branch up to date by rebasing, the only way GitLab has",
      input: { action: "update-branch", updateMethod: "rebase" },
      args: ["mr", "rebase", "7", "--repo", "acme/platform/tools"],
    },
    {
      name: "turns a merge request back into a draft",
      input: { action: "draft" },
      args: ["mr", "update", "7", "--repo", "acme/platform/tools", "--draft"],
    },
  ] as const;

  for (const testCase of cases) {
    it.effect(testCase.name, () =>
      Effect.gen(function* () {
        mockExecute.mockReturnValue(Effect.succeed(processOutput("")));
        const provider = yield* GitLabPullRequestProvider.make();

        yield* provider.runAction({ ...repository, number: 7, ...testCase.input });

        assert.deepStrictEqual(calls()[0]?.args, testCase.args);
      }).pipe(Effect.provide(layer)),
    );
  }

  it.effect("disarms auto-merge through the API, which is the one direction glab lacks", () =>
    Effect.gen(function* () {
      mockExecute.mockReturnValue(Effect.succeed(processOutput("")));
      const provider = yield* GitLabPullRequestProvider.make();

      yield* provider.runAction({ ...repository, number: 7, action: "disable-auto-merge" });

      assert.deepStrictEqual(calls()[0]?.args, [
        "api",
        `${mergeRequestPath}/cancel_merge_when_pipeline_succeeds`,
        "--method",
        "POST",
      ]);
    }).pipe(Effect.provide(layer)),
  );
});

describe("GitLabPullRequestProvider.submitReview", () => {
  it.effect("posts the line comments, then the summary, then the approval", () =>
    Effect.gen(function* () {
      mockExecute.mockImplementation((input) =>
        Effect.succeed(
          processOutput(
            input.args[1]?.includes("include_diverged_commits_count") === true
              ? JSON.stringify({
                  iid: 7,
                  title: "Tidy the toolbox",
                  web_url: "https://gitlab.com/acme/platform/tools/-/merge_requests/7",
                  source_branch: "feature/tidy",
                  target_branch: "main",
                  created_at: "2026-08-30T10:00:00Z",
                  updated_at: "2026-08-31T10:00:00Z",
                  diff_refs: { base_sha: "base", head_sha: "head", start_sha: "start" },
                })
              : "",
          ),
        ),
      );
      const provider = yield* GitLabPullRequestProvider.make();

      yield* provider.submitReview({
        ...repository,
        number: 7,
        verdict: "approve",
        body: "Looks right.",
        comments: [
          { path: "a.ts", position: { kind: "added", newLine: 12 }, body: "New line" },
          {
            path: "now.ts",
            oldPath: "was.ts",
            position: { kind: "deleted", oldLine: 7 },
            body: "Old line",
          },
        ],
      });

      const written = calls().filter((call) => call.args[2] === "--method");
      assert.deepStrictEqual(
        written.map((call) => [call.args[1], call.args[3]]),
        [
          [`${mergeRequestPath}/discussions`, "POST"],
          [`${mergeRequestPath}/discussions`, "POST"],
          [`${mergeRequestPath}/notes`, "POST"],
          [`${mergeRequestPath}/approve`, "POST"],
        ],
      );
      assert.deepStrictEqual(JSON.parse(written[0]?.stdin ?? "{}"), {
        body: "New line",
        position: {
          base_sha: "base",
          head_sha: "head",
          start_sha: "start",
          position_type: "text",
          old_path: "a.ts",
          new_path: "a.ts",
          new_line: 12,
        },
      });
      assert.deepStrictEqual(JSON.parse(written[1]?.stdin ?? "{}"), {
        body: "Old line",
        position: {
          base_sha: "base",
          head_sha: "head",
          start_sha: "start",
          position_type: "text",
          old_path: "was.ts",
          new_path: "now.ts",
          old_line: 7,
        },
      });
      assert.deepStrictEqual(JSON.parse(written[2]?.stdin ?? "{}"), { body: "Looks right." });
    }).pipe(Effect.provide(layer)),
  );

  it.effect("does not advertise or fake a blocking request-changes verdict", () =>
    Effect.gen(function* () {
      const provider = yield* GitLabPullRequestProvider.make();

      assert.deepStrictEqual(provider.capabilities.review.verdicts, ["comment", "approve"]);

      const error = yield* provider
        .submitReview({
          ...repository,
          number: 7,
          verdict: "request-changes",
          body: "Please split this.",
          comments: [],
        })
        .pipe(Effect.flip);

      assert.match(error.detail, /does not support requesting changes/i);
      assert.deepStrictEqual(calls(), []);
    }).pipe(Effect.provide(layer)),
  );
});

describe("GitLabPullRequestProvider.setReviewerRequest", () => {
  it.effect("writes the whole reviewer set back, since GitLab replaces rather than adds", () =>
    Effect.gen(function* () {
      mockExecute.mockImplementation((input) =>
        Effect.succeed(
          processOutput(
            input.args[2] === "--method"
              ? ""
              : JSON.stringify({
                  iid: 7,
                  title: "Tidy the toolbox",
                  web_url: "https://gitlab.com/acme/platform/tools/-/merge_requests/7",
                  source_branch: "feature/tidy",
                  target_branch: "main",
                  created_at: "2026-08-30T10:00:00Z",
                  updated_at: "2026-08-31T10:00:00Z",
                  reviewers: [
                    { id: 9, username: "hubot" },
                    { id: 10, username: "monalisa" },
                  ],
                }),
          ),
        ),
      );
      const provider = yield* GitLabPullRequestProvider.make();

      yield* provider.setReviewerRequest({
        ...repository,
        number: 7,
        reviewers: [{ id: "10", kind: "user" }],
        requested: false,
      });

      const write = calls().at(-1);
      assert.deepStrictEqual(write?.args, [
        "api",
        mergeRequestPath,
        "--method",
        "PUT",
        "--input",
        "-",
        "--header",
        "Content-Type: application/json",
      ]);
      assert.deepStrictEqual(JSON.parse(write?.stdin ?? "{}"), { reviewer_ids: [9] });
    }).pipe(Effect.provide(layer)),
  );
});

describe("GitLabPullRequestProvider host scoping", () => {
  it.effect(
    "passes --hostname on glab api and host-qualified --repo on glab mr for self-hosted GitLab",
    () =>
      Effect.gen(function* () {
        mockExecute.mockReturnValue(Effect.succeed(processOutput("[]")));
        const provider = yield* GitLabPullRequestProvider.make();

        yield* provider.listChangeRequests({
          ...repository,
          host: "gitlab.corp.internal",
          state: "open",
          limit: 10,
        });
        yield* provider.runAction({
          ...repository,
          host: "gitlab.corp.internal",
          number: 7,
          action: "close",
        });

        assert.deepStrictEqual(calls()[0]?.args.slice(0, 3), [
          "api",
          "--hostname",
          "gitlab.corp.internal",
        ]);
        assert.deepStrictEqual(calls()[1]?.args, [
          "mr",
          "close",
          "7",
          "--repo",
          "gitlab.corp.internal/acme/platform/tools",
        ]);
      }).pipe(Effect.provide(layer)),
  );
});

describe("GitLabPullRequestProvider Phase 4C automation primitives", () => {
  it.effect("uses SHA-guarded REST PUT /merge when expectedHeadSha is provided", () =>
    Effect.gen(function* () {
      mockExecute.mockReturnValue(
        Effect.succeed(processOutput(JSON.stringify({ state: "merged" }))),
      );
      const provider = yield* GitLabPullRequestProvider.make();

      yield* provider.runAction({
        ...repository,
        number: 7,
        action: "merge",
        mergeMethod: "squash",
        deleteBranch: true,
        expectedHeadSha: "deadbeef1234",
      });

      assert.deepStrictEqual(calls()[0]?.args, [
        "api",
        `${mergeRequestPath}/merge`,
        "--method",
        "PUT",
        "--input",
        "-",
        "--header",
        "Content-Type: application/json",
      ]);
      assert.deepStrictEqual(JSON.parse(calls()[0]?.stdin ?? "{}"), {
        sha: "deadbeef1234",
        squash: true,
        should_remove_source_branch: true,
      });
    }).pipe(Effect.provide(layer)),
  );

  it.effect("fetches pipeline jobs on getChangeRequest and retains pipeline failure fallback", () =>
    Effect.gen(function* () {
      mockExecute.mockImplementation((input) => {
        const path = input.args[1] ?? "";
        if (path.includes("include_diverged_commits_count")) {
          return Effect.succeed(
            processOutput(
              JSON.stringify({
                iid: 7,
                title: "Add GitLab automation",
                web_url: "https://gitlab.com/acme/platform/tools/-/merge_requests/7",
                source_branch: "feat/gl",
                target_branch: "main",
                created_at: "2026-08-30T10:00:00Z",
                updated_at: "2026-08-31T10:00:00Z",
                detailed_merge_status: "mergeable",
                sha: "head-sha-1",
                head_pipeline: {
                  id: 500,
                  status: "failed",
                  web_url: "https://gitlab.com/acme/platform/tools/-/pipelines/500",
                },
              }),
            ),
          );
        }
        if (path.endsWith("/approvals")) {
          return Effect.succeed(processOutput(JSON.stringify({ approved_by: [] })));
        }
        if (path.includes("/pipelines/500/jobs")) {
          return Effect.succeed(
            processOutput(
              JSON.stringify([
                {
                  id: 10,
                  name: "build",
                  stage: "build",
                  status: "success",
                  web_url: "https://gitlab.com/acme/platform/tools/-/jobs/10",
                },
                {
                  id: 11,
                  name: "optional-check",
                  stage: "test",
                  status: "failed",
                  allow_failure: true,
                  web_url: "https://gitlab.com/acme/platform/tools/-/jobs/11",
                },
              ]),
            ),
          );
        }
        return Effect.succeed(processOutput("[]"));
      });

      const provider = yield* GitLabPullRequestProvider.make();
      const detail = yield* provider.getChangeRequest({ ...repository, number: 7 });

      assert.equal(detail.headSha, "head-sha-1");
      assert.equal(detail.mergeGate, "clear");
      assert.deepStrictEqual(
        detail.checks.map((check) => [check.name, check.status]),
        [
          ["build", "success"],
          ["optional-check", "skipped"],
          ["Pipeline", "failure"],
        ],
      );
    }).pipe(Effect.provide(layer)),
  );

  it.effect("reads notes newest-first across pages and propagates viewer lookup failure", () =>
    Effect.gen(function* () {
      mockExecute.mockImplementation((input) => {
        const path = input.args[1] ?? "";
        if (path === "user") {
          return Effect.succeed(processOutput(JSON.stringify({ username: "alice" })));
        }
        if (path.includes("/notes?")) {
          assert.include(path, "sort=desc");
          return Effect.succeed(
            processOutput(
              JSON.stringify([
                {
                  id: 20,
                  body: "Latest comment",
                  created_at: "2026-08-31T12:00:00Z",
                  author: { username: "bob" },
                },
                {
                  id: 10,
                  body: "Earlier own comment",
                  created_at: "2026-08-31T11:00:00Z",
                  author: { username: "alice" },
                },
              ]),
            ),
          );
        }
        if (path === "graphql") {
          return Effect.succeed(processOutput(JSON.stringify({ data: { project: null } })));
        }
        return Effect.succeed(processOutput("[]"));
      });

      const provider = yield* GitLabPullRequestProvider.make();
      const activity = yield* provider.getChangeRequestActivity({ ...repository, number: 7 });
      assert.deepStrictEqual(
        activity.comments.map((comment) => [comment.id, comment.viewerIsAuthor]),
        [
          ["10", true],
          ["20", false],
        ],
      );
      assert.isUndefined(activity.truncated);

      // Says so when there are more notes than it reads.
      const fullPage = Array.from({ length: 100 }, (_, index) => ({
        id: index + 1,
        body: "Note",
        created_at: "2026-08-31T12:00:00Z",
        author: { username: "bob" },
      }));
      mockExecute.mockImplementation((input) => {
        const path = input.args[1] ?? "";
        if (path === "user") {
          return Effect.succeed(processOutput(JSON.stringify({ username: "alice" })));
        }
        return Effect.succeed(
          processOutput(path.includes("/notes?") ? JSON.stringify(fullPage) : "[]"),
        );
      });
      const cutShort = yield* provider.getChangeRequestActivity({ ...repository, number: 7 });
      assert.isTrue(cutShort.truncated);

      // Viewer lookup failure must propagate instead of silently marking own comments as external.
      mockExecute.mockReset();
      mockExecute.mockReturnValue(
        Effect.fail(
          new GitLabCli.GitLabCliError({
            operation: "execute",
            detail: "503 Service Unavailable",
          }),
        ),
      );
      const error = yield* provider
        .getChangeRequestActivity({ ...repository, number: 7 })
        .pipe(Effect.flip);
      assert.include(error.detail, "503");
    }).pipe(Effect.provide(layer)),
  );

  it.effect("looks up merge requests by iid and branch while respecting defaultBranch", () =>
    Effect.gen(function* () {
      mockExecute.mockImplementation((input) => {
        const path = input.args[1] ?? "";
        if (path === "projects/acme%2Fplatform%2Ftools") {
          return Effect.succeed(processOutput(JSON.stringify({ default_branch: "main" })));
        }
        if (path.includes("iids[]")) {
          return Effect.succeed(
            processOutput(
              JSON.stringify([
                {
                  iid: 7,
                  title: "Merged work",
                  web_url: "https://gitlab.com/acme/platform/tools/-/merge_requests/7",
                  source_branch: "feat/a",
                  target_branch: "main",
                  state: "merged",
                  created_at: "2026-08-30T10:00:00Z",
                  updated_at: "2026-08-31T10:00:00Z",
                  merged_at: "2026-08-31T09:55:00Z",
                },
              ]),
            ),
          );
        }
        if (path.includes("source_branch=main")) {
          if (path.includes("state=opened")) {
            return Effect.succeed(processOutput("[]"));
          }
          return Effect.succeed(
            processOutput(
              JSON.stringify([
                {
                  iid: 3,
                  title: "Old release",
                  web_url: "https://gitlab.com/acme/platform/tools/-/merge_requests/3",
                  source_branch: "main",
                  target_branch: "prod",
                  state: "merged",
                  created_at: "2026-08-01T10:00:00Z",
                  updated_at: "2026-08-02T10:00:00Z",
                },
              ]),
            ),
          );
        }
        if (path.includes("source_branch=feat%2Fb")) {
          return Effect.succeed(
            processOutput(
              JSON.stringify([
                {
                  iid: 9,
                  title: "Open feature",
                  web_url: "https://gitlab.com/acme/platform/tools/-/merge_requests/9",
                  source_branch: "feat/b",
                  target_branch: "main",
                  state: "opened",
                  source_project_id: 1,
                  target_project_id: 1,
                  created_at: "2026-08-30T10:00:00Z",
                  updated_at: "2026-08-31T10:00:00Z",
                  auto_merge_enabled: true,
                },
              ]),
            ),
          );
        }
        return Effect.succeed(processOutput("[]"));
      });

      const provider = yield* GitLabPullRequestProvider.make();
      assert.ok(provider.lookupChangeRequests);
      const lookup = yield* provider.lookupChangeRequests({
        ...repository,
        numbers: [7, 99],
        branches: ["main", "feat/b"],
      });

      assert.equal(lookup.numbers.get(7)?.state, "merged");
      assert.equal(lookup.numbers.get(7)?.settledAt, "2026-08-31T09:55:00Z");
      assert.equal(lookup.numbers.get(99), null);
      assert.equal(lookup.branches.get("main"), null);
      assert.equal(lookup.branches.get("feat/b")?.number, 9);
      assert.equal(lookup.branches.get("feat/b")?.autoMergeEnabled, true);
    }).pipe(Effect.provide(layer)),
  );

  it.effect(
    "propagates transient pipeline-jobs errors on fresh reads while falling back on 403 or non-fresh reads",
    () =>
      Effect.gen(function* () {
        const mrDetailJson = JSON.stringify({
          iid: 7,
          title: "Pipeline check",
          web_url: "https://gitlab.com/acme/platform/tools/-/merge_requests/7",
          source_branch: "feat/a",
          target_branch: "main",
          state: "opened",
          created_at: "2026-08-30T10:00:00Z",
          updated_at: "2026-08-31T10:00:00Z",
          diff_refs: { head_sha: "sha-1" },
          head_pipeline: {
            id: 501,
            sha: "sha-1",
            status: "failed",
            web_url: "https://gitlab.com/p/501",
          },
        });
        let jobsError = "HTTP 503 Service Unavailable";
        mockExecute.mockImplementation((input) => {
          const path = input.args[1] ?? "";
          if (path.endsWith("/merge_requests/7") || path.includes("/merge_requests/7?")) {
            return Effect.succeed(processOutput(mrDetailJson));
          }
          if (path.includes("/approvals")) {
            return Effect.succeed(processOutput(JSON.stringify({ approved_by: [] })));
          }
          if (path.includes("/pipelines/501/jobs")) {
            return Effect.fail(
              new GitLabCli.GitLabCliError({ operation: "execute", detail: jobsError }),
            );
          }
          return Effect.succeed(processOutput("[]"));
        });

        const provider = yield* GitLabPullRequestProvider.make();
        // Fresh read propagates transient 503 so automation does not flap check names.
        const freshErr = yield* provider
          .getChangeRequest({ ...repository, number: 7, fresh: true })
          .pipe(Effect.flip);
        assert.include(freshErr.detail, "503");

        // Non-fresh UI read still degrades to the summary pipeline check.
        const uiDetail = yield* provider.getChangeRequest({ ...repository, number: 7 });
        assert.deepStrictEqual(
          uiDetail.checks.map((c) => c.name),
          ["Pipeline"],
        );

        // Permanent 403 access error falls back even on fresh reads.
        jobsError = "HTTP 403 Forbidden";
        const freshForbidden = yield* provider.getChangeRequest({
          ...repository,
          number: 7,
          fresh: true,
        });
        assert.deepStrictEqual(
          freshForbidden.checks.map((c) => c.name),
          ["Pipeline"],
        );
      }).pipe(Effect.provide(layer)),
  );

  it.effect(
    "fails getChangeRequestActivity when /user returns an empty username instead of misclassifying own notes",
    () =>
      Effect.gen(function* () {
        mockExecute.mockImplementation((input) => {
          const path = input.args[1] ?? "";
          if (path === "user") {
            return Effect.succeed(processOutput(JSON.stringify({ username: "" })));
          }
          return Effect.succeed(processOutput("[]"));
        });

        const provider = yield* GitLabPullRequestProvider.make();
        const error = yield* provider
          .getChangeRequestActivity({ ...repository, number: 7 })
          .pipe(Effect.flip);
        assert.equal(error.reason, "unauthenticated");
      }).pipe(Effect.provide(layer)),
  );

  it.effect("leaves settled branch lookup omitted when defaultBranch read fails", () =>
    Effect.gen(function* () {
      mockExecute.mockImplementation((input) => {
        const path = input.args[1] ?? "";
        if (path === "projects/acme%2Fplatform%2Ftools") {
          return Effect.fail(
            new GitLabCli.GitLabCliError({
              operation: "execute",
              detail: "HTTP 503 Service Unavailable",
            }),
          );
        }
        if (path.includes("source_branch=main") && path.includes("state=opened")) {
          return Effect.succeed(processOutput("[]"));
        }
        if (path.includes("source_branch=main") && path.includes("state=all")) {
          return Effect.succeed(
            processOutput(
              JSON.stringify([
                {
                  iid: 3,
                  title: "Old release",
                  web_url: "https://gitlab.com/acme/platform/tools/-/merge_requests/3",
                  source_branch: "main",
                  target_branch: "prod",
                  state: "merged",
                  source_project_id: 1,
                  target_project_id: 1,
                  created_at: "2026-08-01T10:00:00Z",
                  updated_at: "2026-08-02T10:00:00Z",
                },
              ]),
            ),
          );
        }
        return Effect.succeed(processOutput("[]"));
      });

      const provider = yield* GitLabPullRequestProvider.make();
      assert.ok(provider.lookupChangeRequests);
      const lookup = yield* provider.lookupChangeRequests({
        ...repository,
        numbers: [],
        branches: ["main"],
      });
      assert.equal(lookup.branches.has("main"), false);
    }).pipe(Effect.provide(layer)),
  );
});
