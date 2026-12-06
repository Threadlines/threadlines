import { assert, it, afterEach, describe, expect, vi } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { ChildProcessSpawner } from "effect/process";
import { VcsProcessExitError } from "@threadlines/contracts";

import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as GitHubCli from "./GitHubCli.ts";
import { THREADLINES_GITHUB_CLI_ENV } from "./GitHubCliEnvironment.ts";

const processOutput = (stdout: string): VcsProcess.VcsProcessOutput => ({
  exitCode: ChildProcessSpawner.ExitCode(0),
  stdout,
  stderr: "",
  stdoutTruncated: false,
  stderrTruncated: false,
});

const mockRun = vi.fn<VcsProcess.VcsProcessShape["run"]>();
const GITHUB_CLI_BACKGROUND_ENV = THREADLINES_GITHUB_CLI_ENV;

const layer = GitHubCli.layer.pipe(
  Layer.provide(
    Layer.mock(VcsProcess.VcsProcess)({
      run: mockRun,
    }),
  ),
);

afterEach(() => {
  mockRun.mockReset();
});

describe("GitHubCli.layer", () => {
  it.effect("includes merge queue membership in branch listings and PR summaries", () =>
    Effect.gen(function* () {
      mockRun.mockImplementation((input) => {
        const row = {
          id: "PR_42",
          number: 42,
          title: "Queued work",
          url: "https://github.com/Threadlines/threadlines/pull/42",
          baseRefName: "main",
          headRefName: "feature/queue",
          state: "OPEN",
          autoMergeRequest: null,
        };
        return Effect.succeed(
          processOutput(
            JSON.stringify(
              input.args[0] === "api"
                ? {
                    data: {
                      nodes: [{ id: "PR_42", isInMergeQueue: true, autoMergeRequest: null }],
                    },
                  }
                : input.args[1] === "list"
                  ? [row]
                  : row,
            ),
          ),
        );
      });
      const gh = yield* GitHubCli.GitHubCli;
      const rows = yield* gh.listOpenPullRequests({ cwd: "/repo", headSelector: "feature/queue" });
      assert.equal(rows[0]?.autoMergeEnabled, true);
      const pr = yield* gh.getPullRequest({ cwd: "/repo", reference: "42" });
      assert.equal(pr.autoMergeEnabled, true);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("parses pull request view output", () =>
    Effect.gen(function* () {
      mockRun.mockReturnValueOnce(
        Effect.succeed(
          processOutput(
            // @effect-diagnostics-next-line preferSchemaOverJson:off
            JSON.stringify({
              number: 42,
              title: "Add PR thread creation",
              url: "https://github.com/Threadlines/threadlines/pull/42",
              baseRefName: "main",
              headRefName: "feature/pr-threads",
              state: "OPEN",
              mergedAt: null,
              autoMergeRequest: { enabledAt: "2026-08-31T09:00:00Z" },
              isCrossRepository: true,
              headRepository: {
                nameWithOwner: "octocat/example-app",
              },
              headRepositoryOwner: {
                login: "octocat",
              },
            }),
          ),
        ),
      );

      const gh = yield* GitHubCli.GitHubCli;
      const result = yield* gh.getPullRequest({
        cwd: "/repo",
        reference: "#42",
      });

      assert.deepStrictEqual(result, {
        number: 42,
        title: "Add PR thread creation",
        url: "https://github.com/Threadlines/threadlines/pull/42",
        baseRefName: "main",
        headRefName: "feature/pr-threads",
        state: "open",
        autoMergeEnabled: true,
        isCrossRepository: true,
        headRepositoryNameWithOwner: "octocat/example-app",
        headRepositoryOwnerLogin: "octocat",
      });
      expect(mockRun).toHaveBeenCalledWith({
        operation: "GitHubCli.execute",
        command: "gh",
        args: [
          "pr",
          "view",
          "#42",
          "--json",
          "id,number,title,url,baseRefName,headRefName,state,mergedAt,autoMergeRequest,isCrossRepository,headRepository,headRepositoryOwner",
        ],
        cwd: "/repo",
        env: GITHUB_CLI_BACKGROUND_ENV,
        timeoutMs: 30_000,
      });
    }).pipe(Effect.provide(layer)),
  );

  it.effect("trims pull request fields decoded from gh json", () =>
    Effect.gen(function* () {
      mockRun.mockReturnValueOnce(
        Effect.succeed(
          processOutput(
            // @effect-diagnostics-next-line preferSchemaOverJson:off
            JSON.stringify({
              number: 42,
              title: "  Add PR thread creation  \n",
              url: " https://github.com/Threadlines/threadlines/pull/42 ",
              baseRefName: " main ",
              headRefName: "\tfeature/pr-threads\t",
              state: "OPEN",
              mergedAt: null,
              isCrossRepository: true,
              headRepository: {
                nameWithOwner: " octocat/example-app ",
              },
              headRepositoryOwner: {
                login: " octocat ",
              },
            }),
          ),
        ),
      );

      const gh = yield* GitHubCli.GitHubCli;
      const result = yield* gh.getPullRequest({
        cwd: "/repo",
        reference: "#42",
      });

      assert.deepStrictEqual(result, {
        number: 42,
        title: "Add PR thread creation",
        url: "https://github.com/Threadlines/threadlines/pull/42",
        baseRefName: "main",
        headRefName: "feature/pr-threads",
        state: "open",
        isCrossRepository: true,
        headRepositoryNameWithOwner: "octocat/example-app",
        headRepositoryOwnerLogin: "octocat",
      });
    }).pipe(Effect.provide(layer)),
  );

  it.effect("skips invalid entries when parsing pr lists", () =>
    Effect.gen(function* () {
      mockRun.mockReturnValueOnce(
        Effect.succeed(
          processOutput(
            // @effect-diagnostics-next-line preferSchemaOverJson:off
            JSON.stringify([
              {
                number: 0,
                title: "invalid",
                url: "https://github.com/Threadlines/threadlines/pull/0",
                baseRefName: "main",
                headRefName: "feature/invalid",
              },
              {
                number: 43,
                title: "  Valid PR  ",
                url: " https://github.com/Threadlines/threadlines/pull/43 ",
                baseRefName: " main ",
                headRefName: " feature/pr-list ",
                headRepository: {
                  nameWithOwner: "   ",
                },
                headRepositoryOwner: {
                  login: "   ",
                },
              },
            ]),
          ),
        ),
      );

      const gh = yield* GitHubCli.GitHubCli;
      const result = yield* gh.listOpenPullRequests({
        cwd: "/repo",
        headSelector: "feature/pr-list",
      });

      assert.deepStrictEqual(result, [
        {
          number: 43,
          title: "Valid PR",
          url: "https://github.com/Threadlines/threadlines/pull/43",
          baseRefName: "main",
          headRefName: "feature/pr-list",
          state: "open",
        },
      ]);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("reads repository clone URLs", () =>
    Effect.gen(function* () {
      mockRun.mockReturnValueOnce(
        Effect.succeed(
          processOutput(
            // @effect-diagnostics-next-line preferSchemaOverJson:off
            JSON.stringify({
              nameWithOwner: "octocat/example-app",
              url: "https://github.com/octocat/example-app",
              sshUrl: "git@github.com:octocat/example-app.git",
            }),
          ),
        ),
      );

      const gh = yield* GitHubCli.GitHubCli;
      const result = yield* gh.getRepositoryCloneUrls({
        cwd: "/repo",
        repository: "octocat/example-app",
      });

      assert.deepStrictEqual(result, {
        nameWithOwner: "octocat/example-app",
        url: "https://github.com/octocat/example-app",
        sshUrl: "git@github.com:octocat/example-app.git",
      });
    }).pipe(Effect.provide(layer)),
  );

  it.effect(
    "lists personal, organization, and collaborator repositories across archived entries",
    () =>
      Effect.gen(function* () {
        const repository = (nameWithOwner: string, archived = false) => ({
          nameWithOwner,
          url: `https://github.com/${nameWithOwner}`,
          sshUrl: `git@github.com:${nameWithOwner}.git`,
          archived,
        });
        mockRun.mockReturnValueOnce(
          Effect.succeed(
            processOutput(
              // @effect-diagnostics-next-line preferSchemaOverJson:off
              JSON.stringify([
                repository("octocat/example-app"),
                repository("octocat/archived", true),
                repository("example-org/team-app"),
              ]),
            ),
          ),
        );
        mockRun.mockReturnValueOnce(
          Effect.succeed(
            processOutput(
              // @effect-diagnostics-next-line preferSchemaOverJson:off
              JSON.stringify([
                repository("collaborator/shared-app"),
                repository("octocat/beyond-limit"),
              ]),
            ),
          ),
        );

        const gh = yield* GitHubCli.GitHubCli;
        const result = yield* gh.listRepositories({ cwd: "/repo", limit: 3 });

        assert.deepStrictEqual(result, [
          {
            nameWithOwner: "octocat/example-app",
            url: "https://github.com/octocat/example-app",
            sshUrl: "git@github.com:octocat/example-app.git",
          },
          {
            nameWithOwner: "example-org/team-app",
            url: "https://github.com/example-org/team-app",
            sshUrl: "git@github.com:example-org/team-app.git",
          },
          {
            nameWithOwner: "collaborator/shared-app",
            url: "https://github.com/collaborator/shared-app",
            sshUrl: "git@github.com:collaborator/shared-app.git",
          },
        ]);
        assert.deepStrictEqual(mockRun.mock.calls[0]?.[0], {
          operation: "GitHubCli.execute",
          command: "gh",
          args: [
            "api",
            "user/repos?affiliation=owner,collaborator,organization_member&sort=updated&direction=desc&per_page=3&page=1",
            "--jq",
            "map({nameWithOwner: .full_name, url: .html_url, sshUrl: .ssh_url, archived: .archived})",
          ],
          cwd: "/repo",
          env: GITHUB_CLI_BACKGROUND_ENV,
          timeoutMs: 30_000,
        });
        assert.match(mockRun.mock.calls[1]?.[0].args[1] ?? "", /per_page=3&page=2$/);
        assert.strictEqual(mockRun.mock.calls.length, 2);
      }).pipe(Effect.provide(layer)),
  );

  it.effect("stops listing when the accessible repositories run out", () =>
    Effect.gen(function* () {
      mockRun.mockReturnValueOnce(Effect.succeed(processOutput("[]")));

      const gh = yield* GitHubCli.GitHubCli;
      const result = yield* gh.listRepositories({ cwd: "/repo", limit: 150 });

      assert.deepStrictEqual(result, []);
      assert.strictEqual(mockRun.mock.calls.length, 1);
      assert.match(mockRun.mock.calls[0]?.[0].args[1] ?? "", /per_page=100&page=1$/);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("creates repositories and parses clone URLs from create output", () =>
    Effect.gen(function* () {
      mockRun
        .mockReturnValueOnce(
          Effect.succeed(
            processOutput(
              "✓ Created repository octocat/example-app on github.com\nhttps://github.com/octocat/example-app\n",
            ),
          ),
        )
        .mockReturnValueOnce(Effect.succeed(processOutput("main\n")));

      const gh = yield* GitHubCli.GitHubCli;
      const result = yield* gh.createRepository({
        cwd: "/repo",
        repository: "octocat/example-app",
        visibility: "internal",
        description: "Agent workspace",
        team: "platform",
      });

      assert.deepStrictEqual(result, {
        nameWithOwner: "octocat/example-app",
        url: "https://github.com/octocat/example-app",
        sshUrl: "git@github.com:octocat/example-app.git",
        defaultBranch: "main",
      });
      expect(mockRun).toHaveBeenCalledTimes(2);
      expect(mockRun).toHaveBeenNthCalledWith(1, {
        operation: "GitHubCli.execute",
        command: "gh",
        args: [
          "repo",
          "create",
          "octocat/example-app",
          "--internal",
          "--description",
          "Agent workspace",
          "--team",
          "platform",
        ],
        cwd: "/repo",
        env: GITHUB_CLI_BACKGROUND_ENV,
        timeoutMs: 30_000,
      });
      expect(mockRun).toHaveBeenNthCalledWith(2, {
        operation: "GitHubCli.execute",
        command: "gh",
        args: ["api", "repos/octocat/example-app", "--jq", ".default_branch"],
        cwd: "/repo",
        env: { ...GITHUB_CLI_BACKGROUND_ENV, GH_HOST: "github.com" },
        timeoutMs: 30_000,
      });
    }).pipe(Effect.provide(layer)),
  );

  it.effect("creates pull requests against an explicit repository", () =>
    Effect.gen(function* () {
      mockRun.mockReturnValueOnce(Effect.succeed(processOutput("")));

      const gh = yield* GitHubCli.GitHubCli;
      yield* gh.createPullRequest({
        cwd: "/repo",
        repository: "Threadlines/threadlines",
        baseBranch: "main",
        headSelector: "source-control-panel",
        title: "Source control panel",
        bodyFile: "/tmp/body.md",
      });

      expect(mockRun).toHaveBeenCalledWith({
        operation: "GitHubCli.execute",
        command: "gh",
        args: [
          "pr",
          "create",
          "--repo",
          "Threadlines/threadlines",
          "--base",
          "main",
          "--head",
          "source-control-panel",
          "--title",
          "Source control panel",
          "--body-file",
          "/tmp/body.md",
        ],
        cwd: "/repo",
        env: GITHUB_CLI_BACKGROUND_ENV,
        timeoutMs: 30_000,
      });
    }).pipe(Effect.provide(layer)),
  );

  it.effect("falls back to constructed URLs when create output omits a URL", () =>
    Effect.gen(function* () {
      mockRun
        .mockReturnValueOnce(Effect.succeed(processOutput("")))
        .mockReturnValueOnce(Effect.succeed(processOutput("")));

      const gh = yield* GitHubCli.GitHubCli;
      const result = yield* gh.createRepository({
        cwd: "/repo",
        repository: "octocat/example-app",
        visibility: "private",
      });

      assert.deepStrictEqual(result, {
        nameWithOwner: "octocat/example-app",
        url: "https://github.com/octocat/example-app",
        sshUrl: "git@github.com:octocat/example-app.git",
      });
    }).pipe(Effect.provide(layer)),
  );

  it.effect("surfaces a friendly error when the pull request is not found", () =>
    Effect.gen(function* () {
      mockRun.mockReturnValueOnce(
        Effect.fail(
          new VcsProcessExitError({
            operation: "GitHubCli.execute",
            command: "gh pr view",
            cwd: "/repo",
            exitCode: 1,
            detail:
              "GraphQL: Could not resolve to a PullRequest with the number of 4888. (repository.pullRequest)",
          }),
        ),
      );

      const gh = yield* GitHubCli.GitHubCli;
      const error = yield* gh
        .getPullRequest({
          cwd: "/repo",
          reference: "4888",
        })
        .pipe(Effect.flip);

      assert.equal(error.message.includes("Pull request not found"), true);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("passes --draft when creating a draft pull request", () =>
    Effect.gen(function* () {
      mockRun.mockReturnValueOnce(Effect.succeed(processOutput("")));

      const gh = yield* GitHubCli.GitHubCli;
      yield* gh.createPullRequest({
        cwd: "/repo",
        baseBranch: "main",
        headSelector: "feature/draft",
        title: "WIP feature",
        bodyFile: "/tmp/body.md",
        draft: true,
      });

      const args = mockRun.mock.calls[0]?.[0].args ?? [];
      expect(args).toContain("--draft");
      expect(args.slice(0, 2)).toEqual(["pr", "create"]);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("pins GH_HOST and passes --hostname for GHES API operations", () =>
    Effect.gen(function* () {
      mockRun
        .mockReturnValueOnce(Effect.succeed(processOutput("main\n")))
        .mockReturnValueOnce(Effect.succeed(processOutput("[]")));

      const gh = yield* GitHubCli.GitHubCli;
      const defaultBranch = yield* gh.getDefaultBranch({
        cwd: "/repo",
        host: "github.acme.internal",
        repository: "acme/app",
      });
      yield* gh.listRepositories({
        cwd: "/repo",
        host: "github.acme.internal",
        limit: 10,
      });

      assert.strictEqual(defaultBranch, "main");
      expect(mockRun).toHaveBeenNthCalledWith(1, {
        operation: "GitHubCli.execute",
        command: "gh",
        args: [
          "api",
          "--hostname",
          "github.acme.internal",
          "repos/acme/app",
          "--jq",
          ".default_branch",
        ],
        cwd: "/repo",
        env: { ...THREADLINES_GITHUB_CLI_ENV, GH_HOST: "github.acme.internal" },
        timeoutMs: 30_000,
      });
      expect(mockRun).toHaveBeenNthCalledWith(2, {
        operation: "GitHubCli.execute",
        command: "gh",
        args: [
          "api",
          "--hostname",
          "github.acme.internal",
          "user/repos?affiliation=owner,collaborator,organization_member&sort=updated&direction=desc&per_page=10&page=1",
          "--jq",
          "map({nameWithOwner: .full_name, url: .html_url, sshUrl: .ssh_url, archived: .archived})",
        ],
        cwd: "/repo",
        env: { ...THREADLINES_GITHUB_CLI_ENV, GH_HOST: "github.acme.internal" },
        timeoutMs: 30_000,
      });
    }).pipe(Effect.provide(layer)),
  );
});
