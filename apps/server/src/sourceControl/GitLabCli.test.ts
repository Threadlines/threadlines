import { execFileSync } from "node:child_process";
import * as NodeFs from "node:fs";
import * as NodeOs from "node:os";
import * as NodePath from "node:path";
import { assert, it, afterEach, expect, vi } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { ChildProcessSpawner } from "effect/process";

import { VcsProcessExitError } from "@threadlines/contracts";

import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as GitLabCli from "./GitLabCli.ts";

const mockedRun = vi.fn<VcsProcess.VcsProcessShape["run"]>();
const layer = it.layer(
  GitLabCli.layer.pipe(
    Layer.provide(
      Layer.mock(VcsProcess.VcsProcess)({
        run: mockedRun,
      }),
    ),
  ),
);

function processOutput(stdout: string): VcsProcess.VcsProcessOutput {
  return {
    exitCode: ChildProcessSpawner.ExitCode(0),
    stdout,
    stderr: "",
    stdoutTruncated: false,
    stderrTruncated: false,
  };
}

afterEach(() => {
  mockedRun.mockReset();
});

layer("GitLabCli.layer", (it) => {
  it.effect("parses merge request view output", () =>
    Effect.gen(function* () {
      mockedRun.mockReturnValueOnce(
        Effect.succeed(
          processOutput(
            // @effect-diagnostics-next-line preferSchemaOverJson:off
            JSON.stringify({
              iid: 42,
              title: "Add MR thread creation",
              web_url: "https://gitlab.com/Threadlines/threadlines/-/merge_requests/42",
              target_branch: "main",
              source_branch: "feature/mr-threads",
              state: "opened",
              source_project_id: 101,
              target_project_id: 100,
              source_project: {
                path_with_namespace: "octocat/t3code",
              },
            }),
          ),
        ),
      );

      const result = yield* Effect.gen(function* () {
        const glab = yield* GitLabCli.GitLabCli;
        return yield* glab.getMergeRequest({
          cwd: "/repo",
          reference: "42",
        });
      });

      assert.deepStrictEqual(result, {
        number: 42,
        title: "Add MR thread creation",
        url: "https://gitlab.com/Threadlines/threadlines/-/merge_requests/42",
        baseRefName: "main",
        headRefName: "feature/mr-threads",
        state: "open",
        isCrossRepository: true,
        headRepositoryNameWithOwner: "octocat/t3code",
        headRepositoryOwnerLogin: "octocat",
      });
      expect(mockedRun).toHaveBeenCalledWith(
        expect.objectContaining({
          command: "glab",
          cwd: "/repo",
          args: ["mr", "view", "42", "--output", "json"],
        }),
      );
    }),
  );

  it.effect("skips invalid entries when parsing MR lists", () =>
    Effect.gen(function* () {
      mockedRun.mockReturnValueOnce(
        Effect.succeed(
          processOutput(
            // @effect-diagnostics-next-line preferSchemaOverJson:off
            JSON.stringify([
              {
                iid: 0,
                title: "invalid",
                web_url: "https://gitlab.com/Threadlines/threadlines/-/merge_requests/0",
                target_branch: "main",
                source_branch: "feature/invalid",
              },
              {
                iid: 43,
                title: "  Valid MR  ",
                web_url: " https://gitlab.com/Threadlines/threadlines/-/merge_requests/43 ",
                target_branch: " main ",
                source_branch: " feature/mr-list ",
                state: "merged",
              },
            ]),
          ),
        ),
      );

      const result = yield* Effect.gen(function* () {
        const glab = yield* GitLabCli.GitLabCli;
        return yield* glab.listMergeRequests({
          cwd: "/repo",
          headSelector: "feature/mr-list",
          state: "all",
        });
      });

      assert.deepStrictEqual(result, [
        {
          number: 43,
          title: "Valid MR",
          url: "https://gitlab.com/Threadlines/threadlines/-/merge_requests/43",
          baseRefName: "main",
          headRefName: "feature/mr-list",
          state: "merged",
        },
      ]);
      expect(mockedRun).toHaveBeenCalledWith(
        expect.objectContaining({
          command: "glab",
          cwd: "/repo",
          args: [
            "mr",
            "list",
            "--source-branch",
            "feature/mr-list",
            "--all",
            "--per-page",
            "20",
            "--output",
            "json",
          ],
        }),
      );
    }),
  );

  it.effect("reads repository clone URLs", () =>
    Effect.gen(function* () {
      mockedRun.mockReturnValueOnce(
        Effect.succeed(
          processOutput(
            // @effect-diagnostics-next-line preferSchemaOverJson:off
            JSON.stringify({
              path_with_namespace: "octocat/t3code",
              web_url: "https://gitlab.com/octocat/t3code",
              http_url_to_repo: "https://gitlab.com/octocat/t3code.git",
              ssh_url_to_repo: "git@gitlab.com:octocat/t3code.git",
            }),
          ),
        ),
      );

      const result = yield* Effect.gen(function* () {
        const glab = yield* GitLabCli.GitLabCli;
        return yield* glab.getRepositoryCloneUrls({
          cwd: "/repo",
          repository: "octocat/t3code",
        });
      });

      assert.deepStrictEqual(result, {
        nameWithOwner: "octocat/t3code",
        url: "https://gitlab.com/octocat/t3code",
        sshUrl: "git@gitlab.com:octocat/t3code.git",
      });
    }),
  );

  it.effect("creates merge requests through the GitLab API without placing the body in argv", () =>
    Effect.gen(function* () {
      mockedRun.mockReturnValueOnce(Effect.succeed(processOutput("{}")));

      const glab = yield* GitLabCli.GitLabCli;
      yield* glab.createMergeRequest({
        cwd: "/repo",
        baseBranch: "main",
        headSelector: "owner:feature/provider",
        title: "Provider MR",
        bodyFile: "/tmp/threadlines-mr-body.md",
      });

      expect(mockedRun).toHaveBeenCalledWith(
        expect.objectContaining({
          command: "glab",
          cwd: "/repo",
          args: [
            "api",
            "--method",
            "POST",
            "projects/:fullpath/merge_requests",
            "--raw-field",
            "source_branch=feature/provider",
            "--raw-field",
            "target_branch=main",
            "--raw-field",
            "title=Provider MR",
            "--field",
            "description=@/tmp/threadlines-mr-body.md",
          ],
        }),
      );
    }),
  );

  it.effect("creates repositories under an explicit namespace", () =>
    Effect.gen(function* () {
      mockedRun

        .mockReturnValueOnce(
          Effect.succeed(
            processOutput(
              // @effect-diagnostics-next-line preferSchemaOverJson:off
              JSON.stringify({ id: 1234 }),
            ),
          ),
        )
        .mockReturnValueOnce(
          Effect.succeed(
            processOutput(
              // @effect-diagnostics-next-line preferSchemaOverJson:off
              JSON.stringify({
                path_with_namespace: "octocat/t3code",
                web_url: "https://gitlab.com/octocat/t3code",
                http_url_to_repo: "https://gitlab.com/octocat/t3code.git",
                ssh_url_to_repo: "git@gitlab.com:octocat/t3code.git",
              }),
            ),
          ),
        );

      const glab = yield* GitLabCli.GitLabCli;
      const result = yield* glab.createRepository({
        cwd: "/repo",
        repository: "octocat/t3code",
        visibility: "public",
        description: "Agent workspace",
      });

      assert.deepStrictEqual(result, {
        nameWithOwner: "octocat/t3code",
        url: "https://gitlab.com/octocat/t3code",
        sshUrl: "git@gitlab.com:octocat/t3code.git",
      });
      expect(mockedRun).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({
          command: "glab",
          cwd: "/repo",
          args: ["api", "namespaces/octocat"],
        }),
      );
      expect(mockedRun).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({
          command: "glab",
          cwd: "/repo",
          args: [
            "api",
            "--method",
            "POST",
            "projects",
            "--raw-field",
            "path=t3code",
            "--raw-field",
            "name=t3code",
            "--raw-field",
            "visibility=public",
            "--raw-field",
            "description=Agent workspace",
            "--raw-field",
            "namespace_id=1234",
          ],
        }),
      );
    }),
  );

  it.effect("does not pass unsupported force flags when checking out merge requests", () =>
    Effect.gen(function* () {
      mockedRun.mockReturnValueOnce(Effect.succeed(processOutput("")));

      const glab = yield* GitLabCli.GitLabCli;
      yield* glab.checkoutMergeRequest({
        cwd: "/repo",
        reference: "42",
        force: true,
      });

      expect(mockedRun).toHaveBeenCalledWith(
        expect.objectContaining({
          command: "glab",
          cwd: "/repo",
          args: ["mr", "checkout", "42"],
        }),
      );
    }),
  );

  it.effect("surfaces a friendly error when the merge request is not found", () =>
    Effect.gen(function* () {
      mockedRun.mockReturnValueOnce(
        Effect.fail(
          new VcsProcessExitError({
            operation: "GitLabCli.execute",
            command: "glab mr view 4888",
            cwd: "/repo",
            exitCode: 1,
            detail: "GET 404 merge request not found",
          }),
        ),
      );

      const error = yield* Effect.gen(function* () {
        const glab = yield* GitLabCli.GitLabCli;
        return yield* glab.getMergeRequest({
          cwd: "/repo",
          reference: "4888",
        });
      }).pipe(Effect.flip);

      assert.equal(error.message.includes("Merge request not found"), true);
    }),
  );

  it.effect("prefixes Draft: on GitLab draft MRs without double-prefixing", () =>
    Effect.gen(function* () {
      mockedRun.mockReturnValue(Effect.succeed(processOutput("{}")));

      const glab = yield* GitLabCli.GitLabCli;
      yield* glab.createMergeRequest({
        cwd: "/repo",
        baseBranch: "main",
        headSelector: "feature/draft",
        title: "Add feature",
        bodyFile: "/tmp/body.md",
        draft: true,
      });
      yield* glab.createMergeRequest({
        cwd: "/repo",
        baseBranch: "main",
        headSelector: "feature/draft",
        title: "Draft: Already marked",
        bodyFile: "/tmp/body.md",
        draft: true,
      });

      const firstArgs = mockedRun.mock.calls[0]?.[0].args ?? [];
      const secondArgs = mockedRun.mock.calls[1]?.[0].args ?? [];
      expect(firstArgs).toContain("title=Draft: Add feature");
      expect(secondArgs).toContain("title=Draft: Already marked");
    }),
  );

  it.effect(
    "lists repositories with optional self-hosted --hostname and skips archived entries",
    () =>
      Effect.gen(function* () {
        mockedRun.mockReturnValueOnce(
          Effect.succeed(
            processOutput(
              // @effect-diagnostics-next-line preferSchemaOverJson:off
              JSON.stringify([
                {
                  path_with_namespace: "team/sub/app",
                  web_url: "https://gitlab.acme.internal/team/sub/app",
                  http_url_to_repo: "https://gitlab.acme.internal/team/sub/app.git",
                  ssh_url_to_repo: "git@gitlab.acme.internal:team/sub/app.git",
                  archived: false,
                },
                {
                  path_with_namespace: "team/archived",
                  web_url: "https://gitlab.acme.internal/team/archived",
                  http_url_to_repo: "https://gitlab.acme.internal/team/archived.git",
                  ssh_url_to_repo: "git@gitlab.acme.internal:team/archived.git",
                  archived: true,
                },
              ]),
            ),
          ),
        );

        const glab = yield* GitLabCli.GitLabCli;
        const result = yield* glab.listRepositories({
          cwd: "/repo",
          host: "gitlab.acme.internal",
          limit: 10,
        });

        assert.deepStrictEqual(result, [
          {
            nameWithOwner: "team/sub/app",
            url: "https://gitlab.acme.internal/team/sub/app",
            sshUrl: "git@gitlab.acme.internal:team/sub/app.git",
          },
        ]);
        expect(mockedRun).toHaveBeenCalledWith(
          expect.objectContaining({
            command: "glab",
            cwd: "/repo",
            args: [
              "api",
              "--hostname",
              "gitlab.acme.internal",
              "projects?membership=true&archived=false&order_by=last_activity_at&sort=desc&per_page=10&page=1",
            ],
          }),
        );
      }),
  );

  it.effect(
    "passes explicit --hostname gitlab.com when host is provided so GITLAB_HOST cannot redirect it",
    () =>
      Effect.gen(function* () {
        mockedRun.mockReturnValueOnce(Effect.succeed(processOutput("[]"))).mockReturnValueOnce(
          Effect.succeed(
            processOutput(
              // @effect-diagnostics-next-line preferSchemaOverJson:off
              JSON.stringify({
                path_with_namespace: "octocat/t3code",
                web_url: "https://gitlab.com/octocat/t3code",
                http_url_to_repo: "https://gitlab.com/octocat/t3code.git",
                ssh_url_to_repo: "git@gitlab.com:octocat/t3code.git",
              }),
            ),
          ),
        );

        const glab = yield* GitLabCli.GitLabCli;
        yield* glab.listRepositories({ cwd: "/repo", host: "gitlab.com", limit: 5 });
        yield* glab.getRepositoryCloneUrls({
          cwd: "/repo",
          host: "gitlab.com",
          repository: "octocat/t3code",
        });

        expect(mockedRun).toHaveBeenNthCalledWith(
          1,
          expect.objectContaining({
            args: [
              "api",
              "--hostname",
              "gitlab.com",
              "projects?membership=true&archived=false&order_by=last_activity_at&sort=desc&per_page=5&page=1",
            ],
          }),
        );
        expect(mockedRun).toHaveBeenNthCalledWith(
          2,
          expect.objectContaining({
            args: ["api", "--hostname", "gitlab.com", "projects/octocat%2Ft3code"],
          }),
        );
      }),
  );

  it.effect(
    "creates fork merge requests on the source project endpoint with numeric target_project_id and sets GIT_DIR in pure .jj workspaces",
    () =>
      Effect.gen(function* () {
        const jjRoot = NodeFs.mkdtempSync(NodePath.join(NodeOs.tmpdir(), "glab-pure-jj-"));
        try {
          const backingGit = NodePath.join(jjRoot, ".jj", "repo", "store", "git");
          NodeFs.mkdirSync(backingGit, { recursive: true });
          NodeFs.mkdirSync(NodePath.join(jjRoot, ".jj", "repo", "op_heads"), { recursive: true });
          execFileSync("git", ["init", "--bare", "--quiet"], { cwd: backingGit });
          NodeFs.writeFileSync(NodePath.join(jjRoot, ".jj", "repo", "store", "git_target"), "git");
          const realBackingGit = NodeFs.realpathSync.native(backingGit);

          mockedRun
            .mockReturnValueOnce(
              Effect.succeed(
                processOutput(
                  // @effect-diagnostics-next-line preferSchemaOverJson:off
                  JSON.stringify({ id: 9001 }),
                ),
              ),
            )
            .mockReturnValueOnce(Effect.succeed(processOutput("{}")));

          const glab = yield* GitLabCli.GitLabCli;
          yield* glab.createMergeRequest({
            cwd: jjRoot,
            host: "gitlab.acme.internal",
            targetProject: "upstream-org/app",
            baseBranch: "main",
            headSelector: "fork-user:feat/fork-mr",
            source: {
              refName: "feat/fork-mr",
              repository: "fork-user/app",
              owner: "fork-user",
            },
            title: "Fork MR",
            bodyFile: "/tmp/fork-mr.md",
          });

          expect(mockedRun).toHaveBeenNthCalledWith(
            1,
            expect.objectContaining({
              command: "glab",
              cwd: jjRoot,
              env: { GIT_DIR: realBackingGit },
              args: ["api", "--hostname", "gitlab.acme.internal", "projects/upstream-org%2Fapp"],
            }),
          );
          expect(mockedRun).toHaveBeenNthCalledWith(
            2,
            expect.objectContaining({
              command: "glab",
              cwd: jjRoot,
              env: { GIT_DIR: realBackingGit },
              args: [
                "api",
                "--hostname",
                "gitlab.acme.internal",
                "--method",
                "POST",
                "projects/fork-user%2Fapp/merge_requests",
                "--raw-field",
                "source_branch=feat/fork-mr",
                "--raw-field",
                "target_branch=main",
                "--raw-field",
                "target_project_id=9001",
                "--raw-field",
                "title=Fork MR",
                "--field",
                "description=@/tmp/fork-mr.md",
              ],
            }),
          );
        } finally {
          NodeFs.rmSync(jjRoot, { recursive: true, force: true });
        }
      }),
  );
});
