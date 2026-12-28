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

afterEach(() => {
  mockExecute.mockReset();
});

describe("GitLabPullRequestProvider Phase 4C automation primitives", () => {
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

  it.effect("pages through a release's merge requests even when a row cannot be read", () =>
    Effect.gen(function* () {
      const mergeRequest = (iid: number) => ({
        iid,
        title: `Change ${iid}`,
        web_url: `https://gitlab.com/acme/platform/tools/-/merge_requests/${iid}`,
        source_branch: `feat/${iid}`,
        target_branch: "main",
        state: "merged",
        created_at: "2026-08-30T10:00:00Z",
        updated_at: "2026-08-31T10:00:00Z",
        merged_at: "2026-08-31T10:00:00Z",
      });
      const paths: string[] = [];
      mockExecute.mockImplementation((input) => {
        const path = input.args[1] ?? "";
        paths.push(path);
        // A full first page with one malformed row still has a second page.
        const rows = path.endsWith("page=1")
          ? [{ iid: "bad" }, ...Array.from({ length: 99 }, (_, index) => mergeRequest(index + 1))]
          : [mergeRequest(100)];
        return Effect.succeed(processOutput(JSON.stringify(rows)));
      });
      const provider = yield* GitLabPullRequestProvider.make();
      const read = (limit: number) =>
        provider.listMergedChangeRequests({
          ...repository,
          baseBranch: "main",
          mergedSince: "2026-08-30T00:00:00.000Z",
          mergedUntil: "2026-09-01T00:00:00.000Z",
          limit,
        });

      const all = yield* read(500);
      assert.equal(all.rows.length, 100);
      assert.isFalse(all.capped);
      assert.include(paths[0], "target_branch=main");
      assert.include(decodeURIComponent(paths[0]!), "merged_after=2026-08-30T00:00:00.000Z");
      assert.isTrue((yield* read(50)).capped);
    }).pipe(Effect.provide(layer)),
  );
});
