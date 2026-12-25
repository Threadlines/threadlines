import * as NodeFs from "node:fs";
import * as NodePath from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it, afterEach, describe, expect, vi } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import { HttpClient, HttpClientResponse } from "effect/http";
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

/** What `az` does with its arguments first: `@file` and `flag=@file` become the file's text. */
const readAsAz = (args: ReadonlyArray<string>) =>
  args.map((arg) => {
    const valueStart = arg.indexOf("=") + 1;
    return arg.startsWith("@", valueStart)
      ? arg.slice(0, valueStart) +
          NodeFs.readFileSync(arg.slice(valueStart + 1), "utf8").replace(/\n+$/u, "")
      : arg;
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

  it.effect("creates pull requests with the title and the body file's text as written", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const bodyFile = yield* fileSystem.makeTempFileScoped({ prefix: "azure-body-" });
      yield* fileSystem.writeFileString(bodyFile, "- Generated body");
      let received: ReadonlyArray<string> = [];
      mockRun.mockImplementationOnce((input) => {
        received = readAsAz(input.args);
        return Effect.succeed(processOutput("{}"));
      });

      const az = yield* AzureDevOpsCli.AzureDevOpsCli;
      yield* az.createPullRequest({
        cwd: "/repo",
        baseBranch: "main",
        headSelector: "feature/provider",
        title: '@.env: 100% "done" & dusted',
        bodyFile,
      });

      expect(mockRun).toHaveBeenCalledWith(
        expect.objectContaining({ command: "az", cwd: "/repo" }),
      );
      expect(received).toContain('--title=@.env: 100% "done" & dusted');
      expect(received).toContain("--description=- Generated body");
      expect(received).not.toContain("--output");
    }).pipe(Effect.provide(layer)),
  );

  it.effect("hands az a name that looks like a file as a name, not as that file's contents", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const secret = yield* fileSystem.makeTempFileScoped({ prefix: "azure-secret-" });
      yield* fileSystem.writeFileString(secret, "TOKEN=abc");
      const args = [
        `--source-branch=@${secret}`,
        "--reviewers",
        `@${secret}`,
        "--query-parameters",
        `path=@${secret}`,
        "me@example.com",
      ];
      let received: ReadonlyArray<string> = [];
      mockRun.mockImplementationOnce((input) => {
        received = readAsAz(input.args);
        return Effect.succeed(processOutput("{}"));
      });

      const az = yield* AzureDevOpsCli.AzureDevOpsCli;
      yield* az.execute({ cwd: "/repo", args });
      expect(received).toEqual(args);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("keeps text for az private, and removes it when az fails or is cancelled", () =>
    Effect.gen(function* () {
      const folders: string[] = [];
      const az = yield* AzureDevOpsCli.AzureDevOpsCli;
      const run = (outcome: ReturnType<VcsProcess.VcsProcessShape["run"]>) => {
        mockRun.mockImplementationOnce((input) => {
          const files = input.args.slice(1).map((arg) => arg.replace(/^--\w+=@/u, ""));
          expect(files.map((file) => NodeFs.readFileSync(file, "utf8"))).toEqual([
            "One",
            "- Two\n",
          ]);
          const folder = NodePath.dirname(files[0]!);
          folders.push(folder);
          if (process.platform !== "win32") {
            const modes = [folder, ...files].map((path) => NodeFs.statSync(path).mode & 0o777);
            expect(modes).toEqual([0o700, 0o600, 0o600]);
          }
          return outcome;
        });
        return az.execute({
          cwd: "/repo",
          args: ["update"],
          textArgs: { "--title": "One", "--description": "- Two\n" },
        });
      };

      yield* run(
        Effect.fail(
          new VcsProcessExitError({
            operation: "test",
            command: "az",
            cwd: "/repo",
            exitCode: 1,
            detail: "refused",
          }),
        ),
      ).pipe(Effect.flip);
      const started = yield* Deferred.make<void>();
      const pending = Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never));
      const fiber = yield* run(pending).pipe(Effect.forkChild);
      yield* Deferred.await(started);
      yield* Fiber.interrupt(fiber);

      expect(folders.length).toBe(2);
      expect(folders.filter((folder) => NodeFs.existsSync(folder))).toEqual([]);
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
        const bodyArg = input.args.find((arg) => arg.startsWith("--body=@"));
        capturedBodyPath = bodyArg?.slice("--body=@".length) ?? null;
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

  it.effect(
    "validates organization host, stages --in-file bodies, and cleans up temp files in invoke",
    () =>
      Effect.gen(function* () {
        const az = yield* AzureDevOpsCli.AzureDevOpsCli;
        const untrusted = yield* Effect.result(
          az.invoke({
            operation: "test.untrustedOrg",
            cwd: "/repo",
            organization: "https://evil.example.com/acme",
            area: "git",
            resource: "pullRequestThreads",
            method: "GET",
          }),
        );
        assert.equal(untrusted._tag, "Failure");
        expect(mockRun).not.toHaveBeenCalled();

        let stagedInFile: string | null = null;
        mockRun.mockImplementationOnce((input) => {
          const idx = input.args.indexOf("--in-file");
          if (idx >= 0) {
            stagedInFile = input.args[idx + 1] ?? null;
          }
          return Effect.succeed(processOutput('{"id":99}'));
        });

        const ok = yield* az.invoke({
          operation: "test.invokePost",
          cwd: "/repo",
          organization: "https://dev.azure.com/acme",
          area: "git",
          resource: "pullRequestThreads",
          method: "POST",
          routeParameters: { project: "Platform", repositoryId: "tools", pullRequestId: "7" },
          queryParameters: { $iteration: "2", $baseIteration: "0" },
          body: { status: 1 },
        });
        assert.equal(ok.stdout, '{"id":99}');
        const args = mockRun.mock.calls[0]?.[0].args ?? [];
        expect(args.slice(0, 12)).toEqual([
          "devops",
          "invoke",
          "--detect",
          "false",
          "--org",
          "https://dev.azure.com/acme",
          "--area",
          "git",
          "--resource",
          "pullRequestThreads",
          "--http-method",
          "POST",
        ]);
        expect(args).toContain("--route-parameters");
        expect(args).toContain("project=Platform");
        expect(args).toContain("--query-parameters");
        expect(args).toContain("$iteration=2");
        expect(stagedInFile).not.toBeNull();
        const fs = yield* FileSystem.FileSystem;
        assert.equal(yield* fs.exists(stagedInFile!), false);
      }).pipe(Effect.provide(layer)),
  );

  it.effect(
    "downloads binary output via --out-file, enforces maxBytes, and cleans up temp files",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const az = yield* AzureDevOpsCli.AzureDevOpsCli;

        let outFilePath: string | null = null;
        mockRun.mockImplementationOnce((input) => {
          const outIdx = input.args.indexOf("--out-file");
          outFilePath = outIdx >= 0 ? (input.args[outIdx + 1] ?? null) : null;
          return fs
            .writeFile(outFilePath!, new Uint8Array([0x50, 0x4b, 0x05, 0x06]))
            .pipe(Effect.orDie, Effect.as(processOutput("")));
        });

        const bytes = yield* az.invokeBinary({
          operation: "test.blobs",
          cwd: "/repo",
          organization: "https://dev.azure.com/acme",
          area: "git",
          resource: "blobs",
          method: "POST",
          routeParameters: { project: "Platform", repositoryId: "tools" },
          body: ["aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"],
          acceptMediaType: "application/zip",
          maxBytes: 1024,
        });
        assert.deepStrictEqual([...bytes], [0x50, 0x4b, 0x05, 0x06]);
        expect(mockRun.mock.calls[0]?.[0].args).not.toContain("--output");
        assert.equal(yield* fs.exists(outFilePath!), false);

        let oversizedOutFile: string | null = null;
        mockRun.mockImplementationOnce((input) => {
          const outIdx = input.args.indexOf("--out-file");
          oversizedOutFile = outIdx >= 0 ? (input.args[outIdx + 1] ?? null) : null;
          return fs
            .writeFile(oversizedOutFile!, new Uint8Array(64))
            .pipe(Effect.orDie, Effect.as(processOutput("")));
        });

        const tooLarge = yield* az
          .invokeBinary({
            operation: "test.blobsTooLarge",
            cwd: "/repo",
            organization: "https://dev.azure.com/acme",
            area: "git",
            resource: "blobs",
            method: "POST",
            body: ["aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"],
            acceptMediaType: "application/zip",
            maxBytes: 16,
          })
          .pipe(Effect.flip);
        assert.include(tooLarge.detail, AzureDevOpsCli.AZURE_DEVOPS_BINARY_LIMIT_EXCEEDED_MARKER);
        assert.equal(yield* fs.exists(oversizedOutFile!), false);
      }).pipe(Effect.provide(layer)),
  );

  it.effect(
    "rejects sub-revision preview api versions in invoke and resolves checkout organization from git remotes",
    () =>
      Effect.gen(function* () {
        const az = yield* AzureDevOpsCli.AzureDevOpsCli;
        const badVersion = yield* az
          .invoke({
            operation: "test.badVersion",
            cwd: "/repo",
            organization: "https://dev.azure.com/acme",
            area: "Location",
            resource: "connectionData",
            apiVersion: "7.1-preview.1",
            method: "GET",
          })
          .pipe(Effect.flip);
        assert.include(badVersion.detail, "Invalid Azure DevOps invoke API version");
        expect(mockRun).not.toHaveBeenCalled();

        assert.equal(
          yield* az.getCheckoutOrganization({ cwd: "/repo", host: "contoso.visualstudio.com" }),
          "https://contoso.visualstudio.com",
        );

        mockRun.mockReturnValueOnce(
          Effect.succeed(processOutput("git@ssh.dev.azure.com:v3/acme/Platform/tools\n")),
        );
        assert.equal(
          yield* az.getCheckoutOrganization({ cwd: "/repo" }),
          "https://dev.azure.com/acme",
        );
      }).pipe(Effect.provide(layer)),
  );

  it.effect(
    "lists repositories directly with Basic auth when AZURE_DEVOPS_EXT_PAT is set and never uses az devops invoke",
    () =>
      Effect.gen(function* () {
        const prevPat = process.env.AZURE_DEVOPS_EXT_PAT;
        process.env.AZURE_DEVOPS_EXT_PAT = "env-pat-secret";
        try {
          const requests: Array<{ url: string; auth: string | undefined }> = [];
          let status = 200;
          let responseBody = JSON.stringify({
            value: [
              {
                name: "web",
                project: { name: "Platform" },
                remoteUrl: "https://dev.azure.com/contoso/Platform/_git/web",
                sshUrl: "git@ssh.dev.azure.com:v3/contoso/Platform/web",
                webUrl: "https://dev.azure.com/contoso/Platform/_git/web",
              },
            ],
          });

          const envPatLayer = AzureDevOpsCli.layer.pipe(
            Layer.provide(
              Layer.mergeAll(
                supportLayer,
                Layer.succeed(
                  HttpClient.HttpClient,
                  HttpClient.make((request) => {
                    requests.push({
                      url: request.url,
                      auth: request.headers["authorization"],
                    });
                    return Effect.succeed(
                      HttpClientResponse.fromWeb(request, new Response(responseBody, { status })),
                    );
                  }),
                ),
              ),
            ),
          );

          const az = yield* AzureDevOpsCli.AzureDevOpsCli.pipe(Effect.provide(envPatLayer));

          // 1. Valid env PAT fetches repos directly over HTTPS without calling `az devops invoke`.
          mockRun.mockReturnValueOnce(
            Effect.succeed(
              processOutput("[defaults]\norganization = https://dev.azure.com/contoso\n"),
            ),
          );
          const repos = yield* az.listRepositories({ cwd: "/repo" });
          assert.deepStrictEqual(repos, [
            {
              nameWithOwner: "contoso/Platform/web",
              url: "https://dev.azure.com/contoso/Platform/_git/web",
              sshUrl: "git@ssh.dev.azure.com:v3/contoso/Platform/web",
            },
          ]);
          assert.strictEqual(requests.length, 1);
          assert.strictEqual(
            requests[0]?.url,
            "https://dev.azure.com/contoso/_apis/git/repositories?api-version=7.1",
          );
          assert.strictEqual(
            requests[0]?.auth,
            `Basic ${Buffer.from(":env-pat-secret", "utf8").toString("base64")}`,
          );
          assert.isFalse(
            mockRun.mock.calls.some(
              (call) => call[0].args[0] === "devops" && call[0].args[1] === "invoke",
            ),
          );

          // 2. Rejected env PAT (HTTP 203 sign-in page) fails instead of falling back to Entra.
          status = 203;
          responseBody = "<html>Sign in</html>";
          mockRun.mockReturnValueOnce(
            Effect.succeed(
              processOutput("[defaults]\norganization = https://dev.azure.com/contoso\n"),
            ),
          );
          const failed = yield* az.listRepositories({ cwd: "/repo" }).pipe(Effect.flip);
          assert.include(failed.detail, "AZURE_DEVOPS_EXT_PAT");
        } finally {
          if (prevPat === undefined) {
            delete process.env.AZURE_DEVOPS_EXT_PAT;
          } else {
            process.env.AZURE_DEVOPS_EXT_PAT = prevPat;
          }
        }
      }),
  );
});
