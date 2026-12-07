import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it, afterEach, describe, expect, vi } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { ChildProcessSpawner } from "effect/process";

import { VcsProcessExitError, VcsProcessSpawnError } from "@threadlines/contracts";

import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as AzureDevOpsCli from "./AzureDevOpsCli.ts";

const processOutput = (stdout: string): VcsProcess.VcsProcessOutput => ({
  exitCode: ChildProcessSpawner.ExitCode(0),
  stdout,
  stderr: "",
  stdoutTruncated: false,
  stderrTruncated: false,
});

const mockRun = vi.fn<VcsProcess.VcsProcessShape["run"]>();

const supportLayer = Layer.mergeAll(
  Layer.mock(VcsProcess.VcsProcess)({
    run: mockRun,
  }),
  NodeServices.layer,
);
const layer = Layer.mergeAll(AzureDevOpsCli.layer.pipe(Layer.provide(supportLayer)), supportLayer);

afterEach(() => {
  mockRun.mockReset();
});

describe("AzureDevOpsCli.layer", () => {
  it.effect("parses pull request view output", () =>
    Effect.gen(function* () {
      mockRun.mockReturnValueOnce(
        Effect.succeed(
          processOutput(
            // @effect-diagnostics-next-line preferSchemaOverJson:off
            JSON.stringify({
              pullRequestId: 42,
              title: "Add Azure provider",
              sourceRefName: "refs/heads/feature/source-control",
              targetRefName: "refs/heads/main",
              status: "active",
              creationDate: "2026-01-02T00:00:00.000Z",
              closedDate: null,
              _links: {
                web: {
                  href: "https://dev.azure.com/acme/project/_git/repo/pullrequest/42",
                },
              },
            }),
          ),
        ),
      );

      const az = yield* AzureDevOpsCli.AzureDevOpsCli;
      const result = yield* az.getPullRequest({
        cwd: "/repo",
        reference: "#42",
      });

      assert.strictEqual(result.number, 42);
      assert.strictEqual(result.title, "Add Azure provider");
      assert.strictEqual(result.url, "https://dev.azure.com/acme/project/_git/repo/pullrequest/42");
      assert.strictEqual(result.baseRefName, "main");
      assert.strictEqual(result.headRefName, "feature/source-control");
      assert.strictEqual(result.state, "open");
      assert.deepStrictEqual(result.updatedAt._tag, Option.some(1)._tag);
      assert.deepStrictEqual(mockRun.mock.calls.at(-1)?.[0], {
        operation: "AzureDevOpsCli.execute",
        command: "az",
        args: [
          "repos",
          "pr",
          "show",
          "--detect",
          "true",
          "--id",
          "42",
          "--only-show-errors",
          "--output",
          "json",
        ],
        cwd: "/repo",
        timeoutMs: 30_000,
      });
    }).pipe(Effect.provide(layer)),
  );

  it.effect("builds a web URL when Azure returns only the pull request REST URL", () =>
    Effect.gen(function* () {
      mockRun.mockReturnValueOnce(
        Effect.succeed(
          processOutput(
            // @effect-diagnostics-next-line preferSchemaOverJson:off
            JSON.stringify({
              pullRequestId: 863,
              title: "Fix Azure link",
              url: "https://dev.azure.com/saplyai/a8fe4088-ad76-4eda-aaaa-e3329713a097/_apis/git/repositories/16108a25-93a3-4eff-b77d-85e894ee0fe4/pullRequests/863",
              repository: {
                name: "CV-engine",
                project: {
                  name: "CV-engine",
                },
              },
              sourceRefName: "refs/heads/feature/azure-pr-link",
              targetRefName: "refs/heads/main",
              status: "active",
            }),
          ),
        ),
      );

      const az = yield* AzureDevOpsCli.AzureDevOpsCli;
      const result = yield* az.getPullRequest({
        cwd: "/repo",
        reference: "863",
      });

      assert.strictEqual(
        result.url,
        "https://dev.azure.com/saplyai/CV-engine/_git/CV-engine/pullrequest/863",
      );
    }).pipe(Effect.provide(layer)),
  );

  it.effect("lists pull requests with Azure status and source branch arguments", () =>
    Effect.gen(function* () {
      mockRun.mockReturnValueOnce(
        Effect.succeed(
          processOutput(
            // @effect-diagnostics-next-line preferSchemaOverJson:off
            JSON.stringify([
              {
                pullRequestId: 7,
                title: "Merged work",
                sourceRefName: "refs/heads/feature/merged",
                targetRefName: "refs/heads/main",
                status: "completed",
                closedDate: "2026-01-03T00:00:00.000Z",
                _links: {
                  web: {
                    href: "https://dev.azure.com/acme/project/_git/repo/pullrequest/7",
                  },
                },
              },
            ]),
          ),
        ),
      );

      const az = yield* AzureDevOpsCli.AzureDevOpsCli;
      const result = yield* az.listPullRequests({
        cwd: "/repo",
        headSelector: "origin:feature/merged",
        state: "merged",
        limit: 10,
      });

      assert.strictEqual(result[0]?.state, "merged");
      expect(mockRun).toHaveBeenCalledWith({
        operation: "AzureDevOpsCli.execute",
        command: "az",
        args: [
          "repos",
          "pr",
          "list",
          "--detect",
          "true",
          "--source-branch",
          "feature/merged",
          "--status",
          "completed",
          "--top",
          "10",
          "--only-show-errors",
          "--output",
          "json",
        ],
        cwd: "/repo",
        timeoutMs: 30_000,
      });
    }).pipe(Effect.provide(layer)),
  );

  it.effect("reads repository clone URLs", () =>
    Effect.gen(function* () {
      mockRun.mockReturnValueOnce(
        Effect.succeed(
          processOutput(
            // @effect-diagnostics-next-line preferSchemaOverJson:off
            JSON.stringify({
              name: "repo",
              webUrl: "https://dev.azure.com/acme/project/_git/repo",
              remoteUrl: "https://dev.azure.com/acme/project/_git/repo",
              sshUrl: "git@ssh.dev.azure.com:v3/acme/project/repo",
              project: {
                name: "project",
              },
            }),
          ),
        ),
      );

      const az = yield* AzureDevOpsCli.AzureDevOpsCli;
      const result = yield* az.getRepositoryCloneUrls({
        cwd: "/repo",
        repository: "repo",
      });

      assert.deepStrictEqual(result, {
        nameWithOwner: "project/repo",
        url: "https://dev.azure.com/acme/project/_git/repo",
        sshUrl: "git@ssh.dev.azure.com:v3/acme/project/repo",
      });
    }).pipe(Effect.provide(layer)),
  );

  it.effect("creates repositories through Azure Repos", () =>
    Effect.gen(function* () {
      mockRun.mockReturnValueOnce(
        Effect.succeed(
          processOutput(
            // @effect-diagnostics-next-line preferSchemaOverJson:off
            JSON.stringify({
              name: "repo",
              webUrl: "https://dev.azure.com/acme/project/_git/repo",
              remoteUrl: "https://dev.azure.com/acme/project/_git/repo",
              sshUrl: "git@ssh.dev.azure.com:v3/acme/project/repo",
              project: {
                name: "project",
              },
            }),
          ),
        ),
      );

      const az = yield* AzureDevOpsCli.AzureDevOpsCli;
      const result = yield* az.createRepository({
        cwd: "/repo",
        repository: "project/repo",
        visibility: "private",
      });

      assert.deepStrictEqual(result, {
        nameWithOwner: "project/repo",
        url: "https://dev.azure.com/acme/project/_git/repo",
        sshUrl: "git@ssh.dev.azure.com:v3/acme/project/repo",
      });
      expect(mockRun).toHaveBeenCalledWith({
        operation: "AzureDevOpsCli.execute",
        command: "az",
        args: [
          "repos",
          "create",
          "--detect",
          "true",
          "--name",
          "repo",
          "--project",
          "project",
          "--only-show-errors",
          "--output",
          "json",
        ],
        cwd: "/repo",
        timeoutMs: 30_000,
      });
    }).pipe(Effect.provide(layer)),
  );

  it.effect("creates pull requests using the body file as the Azure description", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const bodyFile = `/tmp/threadlines-azure-devops-cli-.md`;
      yield* fileSystem.writeFileString(bodyFile, "Generated body");
      mockRun.mockReturnValueOnce(Effect.succeed(processOutput("{}")));

      const az = yield* AzureDevOpsCli.AzureDevOpsCli;
      yield* az.createPullRequest({
        cwd: "/repo",
        baseBranch: "main",
        headSelector: "feature/provider",
        title: "Provider PR",
        bodyFile,
      });

      expect(mockRun).toHaveBeenCalledWith(
        expect.objectContaining({
          command: "az",
          cwd: "/repo",
          args: expect.arrayContaining(["--description", `@${bodyFile}`]),
        }),
      );
      expect(mockRun.mock.calls[0]?.[0].args).not.toContain("--output");
    }).pipe(Effect.provide(layer)),
  );

  it.effect("does not force JSON output on checkout side-effect commands", () =>
    Effect.gen(function* () {
      mockRun.mockReturnValueOnce(Effect.succeed(processOutput("")));

      const az = yield* AzureDevOpsCli.AzureDevOpsCli;
      yield* az.checkoutPullRequest({
        cwd: "/repo",
        reference: "42",
      });

      expect(mockRun).toHaveBeenCalledWith({
        operation: "AzureDevOpsCli.execute",
        command: "az",
        args: [
          "repos",
          "pr",
          "checkout",
          "--only-show-errors",
          "--detect",
          "true",
          "--id",
          "42",
          "--remote-name",
          "origin",
        ],
        cwd: "/repo",
        timeoutMs: 30_000,
      });
    }).pipe(Effect.provide(layer)),
  );

  it.effect("passes --draft true when creating a draft pull request", () =>
    Effect.gen(function* () {
      mockRun.mockReturnValueOnce(Effect.succeed(processOutput("")));
      const fileSystem = yield* FileSystem.FileSystem;
      const bodyFile = yield* fileSystem.makeTempFileScoped({ prefix: "azure-draft-body-" });
      yield* fileSystem.writeFileString(bodyFile, "Body text");

      const az = yield* AzureDevOpsCli.AzureDevOpsCli;
      yield* az.createPullRequest({
        cwd: "/repo",
        baseBranch: "main",
        headSelector: "feature/draft",
        title: "WIP Azure PR",
        bodyFile,
        draft: true,
      });

      const args = mockRun.mock.calls[0]?.[0].args ?? [];
      const draftIndex = args.indexOf("--draft");
      expect(draftIndex).toBeGreaterThan(-1);
      expect(args[draftIndex + 1]).toBe("true");
    }).pipe(Effect.provide(layer)),
  );

  it.effect("refuses az rest against untrusted hosts and stages JSON bodies via temp file", () =>
    Effect.gen(function* () {
      const az = yield* AzureDevOpsCli.AzureDevOpsCli;
      const rejected = yield* Effect.result(
        az.rest({
          operation: "test.untrusted",
          cwd: "/repo",
          method: "get",
          url: "https://evil.example.com/_apis/git/repositories?api-version=7.1",
        }),
      );
      assert.equal(rejected._tag, "Failure");
      expect(mockRun).not.toHaveBeenCalled();

      let capturedBodyPath: string | null = null;
      mockRun.mockImplementationOnce((input) => {
        const bodyFlagIndex = input.args.indexOf("--body");
        if (bodyFlagIndex >= 0) {
          capturedBodyPath = input.args[bodyFlagIndex + 1]?.replace(/^@/, "") ?? null;
        }
        return Effect.succeed(processOutput('{"id":7}'));
      });

      const ok = yield* az.rest({
        operation: "test.post",
        cwd: "/repo",
        method: "post",
        url: "https://dev.azure.com/acme/proj/_apis/git/repositories/repo/pullRequests/1/threads?api-version=7.1",
        body: { status: 1, comments: [{ content: "Looks good" }] },
      });
      assert.equal(ok.stdout, '{"id":7}');
      const args = mockRun.mock.calls[0]?.[0].args ?? [];
      expect(args).toContain("--resource");
      expect(args).toContain(AzureDevOpsCli.AZURE_DEVOPS_RESOURCE_ID);
      expect(capturedBodyPath).not.toBeNull();
      // Temp file is cleaned up after rest() settles.
      const fs = yield* FileSystem.FileSystem;
      assert.equal(yield* fs.exists(capturedBodyPath!), false);
    }).pipe(Effect.provide(layer)),
  );

  it.effect(
    "lists repositories across Azure organizations and resolves org/project/repo without --detect",
    () =>
      Effect.gen(function* () {
        mockRun
          .mockReturnValueOnce(Effect.succeed(processOutput('{"id":"member-1"}')))
          .mockReturnValueOnce(Effect.succeed(processOutput('{"value":[{"accountName":"acme"}]}')))
          .mockReturnValueOnce(
            Effect.succeed(
              processOutput(
                // @effect-diagnostics-next-line preferSchemaOverJson:off
                JSON.stringify({
                  value: [
                    {
                      name: "tools",
                      webUrl: "https://dev.azure.com/acme/proj/_git/tools",
                      remoteUrl: "https://dev.azure.com/acme/proj/_git/tools",
                      sshUrl: "git@ssh.dev.azure.com:v3/acme/proj/tools",
                      isDisabled: false,
                      project: { name: "proj" },
                    },
                    {
                      name: "disabled-repo",
                      webUrl: "https://dev.azure.com/acme/proj/_git/disabled-repo",
                      remoteUrl: "https://dev.azure.com/acme/proj/_git/disabled-repo",
                      sshUrl: "git@ssh.dev.azure.com:v3/acme/proj/disabled-repo",
                      isDisabled: true,
                      project: { name: "proj" },
                    },
                  ],
                }),
              ),
            ),
          )
          .mockReturnValueOnce(
            Effect.succeed(
              processOutput(
                // @effect-diagnostics-next-line preferSchemaOverJson:off
                JSON.stringify({
                  name: "tools",
                  webUrl: "https://dev.azure.com/acme/proj/_git/tools",
                  remoteUrl: "https://dev.azure.com/acme/proj/_git/tools",
                  sshUrl: "git@ssh.dev.azure.com:v3/acme/proj/tools",
                  project: { name: "proj" },
                }),
              ),
            ),
          );

        const az = yield* AzureDevOpsCli.AzureDevOpsCli;
        const repos = yield* az.listRepositories({ cwd: "/workspace", limit: 10 });
        assert.deepStrictEqual(repos, [
          {
            nameWithOwner: "acme/proj/tools",
            url: "https://dev.azure.com/acme/proj/_git/tools",
            sshUrl: "git@ssh.dev.azure.com:v3/acme/proj/tools",
          },
        ]);

        const urls = yield* az.getRepositoryCloneUrls({
          cwd: "/workspace",
          repository: "acme/proj/tools",
        });
        assert.equal(urls.nameWithOwner, "acme/proj/tools");
        const lookupArgs = mockRun.mock.calls[3]?.[0].args ?? [];
        expect(lookupArgs).toContain("--organization");
        expect(lookupArgs).toContain("https://dev.azure.com/acme");
        expect(lookupArgs).toContain("--project");
        expect(lookupArgs).toContain("proj");
        expect(lookupArgs).not.toContain("--detect");
      }).pipe(Effect.provide(layer)),
  );

  it.effect(
    "samples recent completed pull requests honoring remote context and skipping container authors",
    () =>
      Effect.gen(function* () {
        mockRun.mockReturnValueOnce(
          Effect.succeed(
            processOutput(
              // @effect-diagnostics-next-line preferSchemaOverJson:off
              JSON.stringify([
                { title: "Auto merge", description: "bot", createdBy: { isContainer: true } },
                {
                  title: "feat: azure pr",
                  description: "Details",
                  createdBy: { isContainer: false },
                },
              ]),
            ),
          ),
        );
        const az = yield* AzureDevOpsCli.AzureDevOpsCli;
        const samples = yield* az.listRecentCompletedPullRequests({
          cwd: "/repo",
          context: {
            provider: {
              kind: "azure-devops",
              name: "Azure DevOps",
              baseUrl: "https://dev.azure.com",
            },
            remoteName: "upstream",
            remoteUrl: "git@ssh.dev.azure.com:v3/acme/proj/tools",
          },
          limit: 4,
        });
        assert.deepStrictEqual(samples, [{ title: "feat: azure pr", body: "Details" }]);
        const args = mockRun.mock.calls[0]?.[0].args ?? [];
        expect(args).toContain("--organization");
        expect(args).toContain("https://dev.azure.com/acme");
        expect(args).toContain("--project");
        expect(args).toContain("proj");
        expect(args).toContain("--repository");
        expect(args).toContain("tools");
        expect(args).toContain("--status");
        expect(args).toContain("completed");
      }).pipe(Effect.provide(layer)),
  );

  it.effect(
    "decodes percent-encoded project and repository segments when sampling completed pull requests",
    () =>
      Effect.gen(function* () {
        mockRun.mockReturnValueOnce(Effect.succeed(processOutput("[]")));
        const az = yield* AzureDevOpsCli.AzureDevOpsCli;
        yield* az.listRecentCompletedPullRequests({
          cwd: "/repo",
          context: {
            provider: {
              kind: "azure-devops",
              name: "Azure DevOps",
              baseUrl: "https://dev.azure.com",
            },
            remoteName: "origin",
            remoteUrl: "https://dev.azure.com/acme/My%20Project/_git/My%20Repo",
          },
          limit: 3,
        });
        const args = mockRun.mock.calls[0]?.[0].args ?? [];
        const projectIndex = args.indexOf("--project");
        const repoIndex = args.indexOf("--repository");
        assert.equal(args[projectIndex + 1], "My Project");
        assert.equal(args[repoIndex + 1], "My Repo");
      }).pipe(Effect.provide(layer)),
  );

  it.effect("propagates errors from listRepositories when all Azure organization reads fail", () =>
    Effect.gen(function* () {
      mockRun
        .mockReturnValueOnce(Effect.succeed(processOutput('{"id":"member-1"}')))
        .mockReturnValueOnce(Effect.succeed(processOutput('{"value":[{"accountName":"acme"}]}')))
        .mockReturnValueOnce(
          Effect.fail(
            new VcsProcessExitError({
              operation: "AzureDevOpsCli.rest",
              command: "az rest",
              cwd: "/workspace",
              exitCode: 1,
              detail: "HTTP 503 Service Unavailable",
            }),
          ),
        );
      const az = yield* AzureDevOpsCli.AzureDevOpsCli;
      const error = yield* az.listRepositories({ cwd: "/workspace", limit: 10 }).pipe(Effect.flip);
      assert.include(error.detail, "503");
    }).pipe(Effect.provide(layer)),
  );

  it.effect("normalizes VcsProcessSpawnError to missing-tool PATH guidance", () =>
    Effect.gen(function* () {
      mockRun.mockReturnValueOnce(
        Effect.fail(
          new VcsProcessSpawnError({
            operation: "AzureDevOpsCli.execute",
            command: "az rest",
            cwd: "/workspace",
            cause: new Error("spawn az ENOENT"),
          }),
        ),
      );
      const az = yield* AzureDevOpsCli.AzureDevOpsCli;
      const error = yield* az
        .execute({ cwd: "/workspace", args: ["rest", "--method", "get"] })
        .pipe(Effect.flip);
      assert.include(error.detail, "not available on PATH");
    }).pipe(Effect.provide(layer)),
  );
});
