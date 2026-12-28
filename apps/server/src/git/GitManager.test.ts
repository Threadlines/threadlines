// @effect-diagnostics nodeBuiltinImport:off
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as PlatformError from "effect/PlatformError";
import * as TestClock from "effect/testing/TestClock";
import * as Scope from "effect/Scope";
import { ChildProcessSpawner } from "effect/process";
import { expect } from "vite-plus/test";
import {
  GitCommandError,
  ProjectId,
  TextGenerationError,
  type GitActionProgressEvent,
  type GitPreparePullRequestThreadInput,
  type ModelSelection,
  type ThreadId,
} from "@threadlines/contracts";
import { type GitManagerShape } from "./GitManager.ts";
import {
  GitHubCliError,
  type GitHubCliShape,
  type GitHubPullRequestSummary,
  GitHubCli,
} from "../sourceControl/GitHubCli.ts";
import { type TextGenerationShape, TextGeneration } from "../textGeneration/TextGeneration.ts";
import type { TextGenerationPolicy } from "../textGeneration/TextGenerationPolicy.ts";
import { GitWorkflowService } from "./GitWorkflowService.ts";
import * as VcsStatusBroadcaster from "../vcs/VcsStatusBroadcaster.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as GitHubSourceControlProvider from "../sourceControl/GitHubSourceControlProvider.ts";
import * as SourceControlProviderRegistry from "../sourceControl/SourceControlProviderRegistry.ts";
import { makeGitManager } from "./GitManager.ts";
import * as PullRequestObservations from "../pullRequest/PullRequestObservations.ts";
import { ServerConfig } from "../config.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import {
  ProjectSetupScriptRunner,
  ProjectSetupScriptRunnerError,
  type ProjectSetupScriptRunnerInput,
  type ProjectSetupScriptRunnerShape,
} from "../project/Services/ProjectSetupScriptRunner.ts";

interface FakeGhScenario {
  prListSequence?: Array<string | GitHubCliError>;
  /** JSON for the repository-wide merged PR sample; defaults to no samples. */
  mergedPrSamples?: string;
  prListByHeadSelector?: Record<string, string>;
  prListSequenceByHeadSelector?: Record<string, string[]>;
  createdPrUrl?: string;
  defaultBranch?: string;
  pullRequest?: {
    number: number;
    title: string;
    url: string;
    baseRefName: string;
    headRefName: string;
    state?: "open" | "closed" | "merged";
    isCrossRepository?: boolean;
    headRepositoryNameWithOwner?: string | null;
    headRepositoryOwnerLogin?: string | null;
  };
  repositoryCloneUrls?: Record<string, { nameWithOwner?: string; url: string; sshUrl: string }>;
  failWith?: GitHubCliError;
}

function fakeGhOutput(stdout: string): VcsProcess.VcsProcessOutput {
  return {
    exitCode: ChildProcessSpawner.ExitCode(0),
    stdout,
    stderr: "",
    stdoutTruncated: false,
    stderrTruncated: false,
  };
}

interface FakeGitTextGeneration {
  generateCommitMessage: (input: {
    cwd: string;
    branch: string | null;
    stagedSummary: string;
    stagedPatch: string;
    includeBranch?: boolean;
    modelSelection: ModelSelection;
    policy?: TextGenerationPolicy | undefined;
  }) => Effect.Effect<
    { subject: string; body: string; branch?: string | undefined },
    TextGenerationError
  >;
  generatePrContent: (input: {
    cwd: string;
    baseBranch: string;
    headBranch: string;
    commitSummary: string;
    diffSummary: string;
    diffPatch: string;
    modelSelection: ModelSelection;
    policy?: TextGenerationPolicy | undefined;
    prTemplate?: string | undefined;
  }) => Effect.Effect<{ title: string; body: string }, TextGenerationError>;
  generateBranchName: (input: {
    cwd: string;
    message: string;
    modelSelection: ModelSelection;
  }) => Effect.Effect<{ branch: string }, TextGenerationError>;
  generateThreadTitle: (input: {
    cwd: string;
    message: string;
    modelSelection: ModelSelection;
  }) => Effect.Effect<{ title: string }, TextGenerationError>;
}

type FakePullRequest = NonNullable<FakeGhScenario["pullRequest"]>;

function normalizeFakePullRequestSummary(raw: unknown): GitHubPullRequestSummary | null {
  if (!raw || typeof raw !== "object") {
    return null;
  }

  const record = raw as Record<string, unknown>;
  const number = record.number;
  const title = record.title;
  const url = record.url;
  const baseRefName = record.baseRefName;
  const headRefName = record.headRefName;
  const headRepository =
    typeof record.headRepository === "object" && record.headRepository !== null
      ? (record.headRepository as Record<string, unknown>)
      : null;
  const headRepositoryOwner =
    typeof record.headRepositoryOwner === "object" && record.headRepositoryOwner !== null
      ? (record.headRepositoryOwner as Record<string, unknown>)
      : null;

  if (
    typeof number !== "number" ||
    typeof title !== "string" ||
    typeof url !== "string" ||
    typeof baseRefName !== "string" ||
    typeof headRefName !== "string"
  ) {
    return null;
  }

  const state =
    typeof record.state === "string"
      ? record.state === "OPEN" || record.state === "open"
        ? "open"
        : record.state === "CLOSED" || record.state === "closed"
          ? "closed"
          : "merged"
      : undefined;
  const isCrossRepository =
    typeof record.isCrossRepository === "boolean" ? record.isCrossRepository : undefined;
  const headRepositoryNameWithOwner =
    typeof record.headRepositoryNameWithOwner === "string"
      ? record.headRepositoryNameWithOwner
      : typeof headRepository?.nameWithOwner === "string"
        ? headRepository.nameWithOwner
        : undefined;
  const headRepositoryOwnerLogin =
    typeof record.headRepositoryOwnerLogin === "string"
      ? record.headRepositoryOwnerLogin
      : typeof headRepositoryOwner?.login === "string"
        ? headRepositoryOwner.login
        : undefined;

  return {
    number,
    title,
    url,
    baseRefName,
    headRefName,
    ...(state ? { state } : {}),
    ...(isCrossRepository !== undefined ? { isCrossRepository } : {}),
    ...(headRepositoryNameWithOwner ? { headRepositoryNameWithOwner } : {}),
    ...(headRepositoryOwnerLogin ? { headRepositoryOwnerLogin } : {}),
  };
}

function runGitSyncForFakeGh(cwd: string, args: readonly string[]): void {
  const result = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
  });
  if (result.status === 0) {
    return;
  }
  throw new GitHubCliError({
    operation: "execute",
    detail: `Failed to simulate gh checkout with git ${args.join(" ")}: ${result.stderr?.trim() || "unknown error"}`,
  });
}

function isGitHubCliError(error: unknown): error is GitHubCliError {
  return (
    typeof error === "object" &&
    error !== null &&
    "_tag" in error &&
    (error as { _tag?: unknown })._tag === "GitHubCliError"
  );
}

/**
 * A temp folder removed when the test ends. A status read starts a best-effort
 * `git fetch` in the shared driver's background, which can still be running
 * in the folder then, and Windows can't remove a folder a running process
 * works in. Node retries the removal for about three seconds; a folder still
 * held after that fails the test.
 */
function makeTempDir(
  prefix: string,
): Effect.Effect<string, PlatformError.PlatformError, FileSystem.FileSystem | Scope.Scope> {
  return Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const directory = yield* fileSystem.makeTempDirectory({ prefix });
    yield* Effect.addFinalizer(() =>
      Effect.promise(() =>
        fs.promises.rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }),
      ),
    );
    return directory;
  });
}

function removePath(
  targetPath: string,
): Effect.Effect<void, PlatformError.PlatformError, FileSystem.FileSystem> {
  return Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    yield* fileSystem.remove(targetPath, { recursive: true, force: true });
  });
}

function makeDirectory(
  dirPath: string,
): Effect.Effect<void, PlatformError.PlatformError, FileSystem.FileSystem> {
  return Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    yield* fileSystem.makeDirectory(dirPath, { recursive: true });
  });
}

function runGit(
  cwd: string,
  args: readonly string[],
  allowNonZeroExit = false,
): Effect.Effect<
  {
    readonly exitCode: GitVcsDriver.ExecuteGitResult["exitCode"];
    readonly stdout: string;
    readonly stderr: string;
  },
  GitCommandError,
  GitVcsDriver.GitVcsDriver
> {
  return Effect.gen(function* () {
    const git = yield* GitVcsDriver.GitVcsDriver;
    const result = yield* git.execute({
      operation: "GitManager.test.runGit",
      cwd,
      args,
      allowNonZeroExit,
    });
    return {
      exitCode: result.exitCode,
      stdout: result.stdout,
      stderr: result.stderr,
    };
  });
}

function initRepo(
  cwd: string,
): Effect.Effect<
  void,
  PlatformError.PlatformError | GitCommandError,
  FileSystem.FileSystem | Scope.Scope | GitVcsDriver.GitVcsDriver
> {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    yield* runGit(cwd, ["init", "--initial-branch=main"]);
    // Set the author in one write while the new repo belongs only to this fixture.
    yield* fs.writeFileString(
      path.join(cwd, ".git", "config"),
      "\n[user]\n\temail = test@example.com\n\tname = Test User\n",
      { flag: "a" },
    );
    yield* fs.writeFileString(path.join(cwd, "README.md"), "hello\n");
    yield* runGit(cwd, ["add", "README.md"]);
    yield* runGit(cwd, ["commit", "-m", "Initial commit"]);
  });
}

function createBareRemote(): Effect.Effect<
  string,
  PlatformError.PlatformError | GitCommandError,
  FileSystem.FileSystem | Scope.Scope | GitVcsDriver.GitVcsDriver
> {
  return Effect.gen(function* () {
    const remoteDir = yield* makeTempDir("threadlines-git-remote-");
    yield* runGit(remoteDir, ["init", "--bare"]);
    return remoteDir;
  });
}

function configureRemote(
  cwd: string,
  remoteName: string,
  remotePath: string,
  fetchNamespace: string,
): Effect.Effect<void, GitCommandError, GitVcsDriver.GitVcsDriver> {
  return Effect.gen(function* () {
    yield* runGit(cwd, ["config", `remote.${remoteName}.url`, remotePath]);
    yield* runGit(cwd, [
      "config",
      "--replace-all",
      `remote.${remoteName}.fetch`,
      `+refs/heads/*:refs/remotes/${fetchNamespace}/*`,
    ]);
  });
}

function configureVisibleRemoteUrlWithLocalRewrite(
  cwd: string,
  remoteName: string,
  visibleUrl: string,
  localRemotePath: string,
): Effect.Effect<void, GitCommandError, GitVcsDriver.GitVcsDriver> {
  return Effect.gen(function* () {
    yield* runGit(cwd, ["config", `remote.${remoteName}.url`, visibleUrl]);
    yield* runGit(cwd, ["config", `url.${localRemotePath}.insteadOf`, visibleUrl]);
  });
}

function createTextGeneration(overrides: Partial<FakeGitTextGeneration> = {}): TextGenerationShape {
  const implementation: FakeGitTextGeneration = {
    generateCommitMessage: (input) =>
      Effect.succeed({
        subject: "Implement stacked git actions",
        body: "",
        ...(input.includeBranch ? { branch: "feature/implement-stacked-git-actions" } : {}),
      }),
    generatePrContent: () =>
      Effect.succeed({
        title: "Add stacked git actions",
        body: "## Summary\n- Add stacked git workflow\n\n## Testing\n- Not run",
      }),
    generateBranchName: () =>
      Effect.succeed({
        branch: "update-workflow",
      }),
    generateThreadTitle: () =>
      Effect.succeed({
        title: "Update workflow",
      }),
    ...overrides,
  };

  return {
    generateCommitMessage: (input) =>
      implementation.generateCommitMessage(input).pipe(
        Effect.mapError(
          (cause) =>
            new TextGenerationError({
              operation: "generateCommitMessage",
              detail: "fake text generation failed",
              ...(cause !== undefined ? { cause } : {}),
            }),
        ),
      ),
    generatePrContent: (input) =>
      implementation.generatePrContent(input).pipe(
        Effect.mapError(
          (cause) =>
            new TextGenerationError({
              operation: "generatePrContent",
              detail: "fake text generation failed",
              ...(cause !== undefined ? { cause } : {}),
            }),
        ),
      ),
    generateBranchName: (input) =>
      implementation.generateBranchName(input).pipe(
        Effect.mapError(
          (cause) =>
            new TextGenerationError({
              operation: "generateBranchName",
              detail: "fake text generation failed",
              ...(cause !== undefined ? { cause } : {}),
            }),
        ),
      ),
    generateThreadTitle: (input) =>
      implementation.generateThreadTitle(input).pipe(
        Effect.mapError(
          (cause) =>
            new TextGenerationError({
              operation: "generateThreadTitle",
              detail: "fake text generation failed",
              ...(cause !== undefined ? { cause } : {}),
            }),
        ),
      ),
  };
}

function createGitHubCliWithFakeGh(scenario: FakeGhScenario = {}): {
  service: GitHubCliShape;
  ghCalls: string[];
  createdPrRepositories: Array<string | undefined>;
  createdPrInputs: Array<{
    readonly title: string;
    readonly body: string;
    readonly draft: boolean;
    readonly baseBranch: string;
    readonly headSelector: string;
  }>;
  listedOpenPrRepositories: Array<string | undefined>;
} {
  const prListQueue = [...(scenario.prListSequence ?? [])];
  const prListQueueByHeadSelector = new Map(
    Object.entries(scenario.prListSequenceByHeadSelector ?? {}).map(([headSelector, values]) => [
      headSelector,
      [...values],
    ]),
  );
  const ghCalls: string[] = [];
  const createdPrRepositories: Array<string | undefined> = [];
  const createdPrInputs: Array<{
    readonly title: string;
    readonly body: string;
    readonly draft: boolean;
    readonly baseBranch: string;
    readonly headSelector: string;
  }> = [];
  const listedOpenPrRepositories: Array<string | undefined> = [];

  const execute: GitHubCliShape["execute"] = (input) => {
    const args = [...input.args];
    ghCalls.push(args.join(" "));

    if (scenario.failWith) {
      return Effect.fail(scenario.failWith);
    }

    if (args[0] === "pr" && args[1] === "list") {
      const headSelectorIndex = args.findIndex((value) => value === "--head");
      if (headSelectorIndex < 0 && args[args.indexOf("--state") + 1] === "merged") {
        return Effect.succeed(fakeGhOutput((scenario.mergedPrSamples ?? "[]") + "\n"));
      }
      const headSelector =
        headSelectorIndex >= 0 && headSelectorIndex < args.length - 1
          ? args[headSelectorIndex + 1]
          : undefined;
      const mappedQueue =
        typeof headSelector === "string"
          ? prListQueueByHeadSelector.get(headSelector)?.shift()
          : undefined;
      const mappedStdout =
        typeof headSelector === "string"
          ? scenario.prListByHeadSelector?.[headSelector]
          : undefined;
      const queued = mappedQueue ?? mappedStdout ?? prListQueue.shift() ?? "[]";
      if (isGitHubCliError(queued)) {
        return Effect.fail(queued);
      }
      const stdout = queued + "\n";
      return Effect.succeed(fakeGhOutput(stdout));
    }

    if (args[0] === "pr" && args[1] === "create") {
      return Effect.succeed(
        fakeGhOutput(
          (scenario.createdPrUrl ?? "https://github.com/pingdotgg/codething-mvp/pull/101") + "\n",
        ),
      );
    }

    if (args[0] === "pr" && args[1] === "view") {
      const pullRequest: FakePullRequest = scenario.pullRequest ?? {
        number: 101,
        title: "Pull request",
        url: "https://github.com/pingdotgg/codething-mvp/pull/101",
        baseRefName: "main",
        headRefName: "feature/pull-request",
        state: "open",
      };
      return Effect.succeed(
        fakeGhOutput(
          JSON.stringify({
            ...pullRequest,
            ...(pullRequest.headRepositoryNameWithOwner
              ? {
                  headRepository: {
                    nameWithOwner: pullRequest.headRepositoryNameWithOwner,
                  },
                }
              : {}),
            ...(pullRequest.headRepositoryOwnerLogin
              ? {
                  headRepositoryOwner: {
                    login: pullRequest.headRepositoryOwnerLogin,
                  },
                }
              : {}),
          }) + "\n",
        ),
      );
    }

    if (args[0] === "pr" && args[1] === "checkout") {
      return Effect.try({
        try: () => {
          const headBranch = scenario.pullRequest?.headRefName;
          if (headBranch) {
            const existingBranch = spawnSync(
              "git",
              ["show-ref", "--verify", "--quiet", `refs/heads/${headBranch}`],
              {
                cwd: input.cwd,
                encoding: "utf8",
              },
            );
            if (existingBranch.status === 0) {
              runGitSyncForFakeGh(input.cwd, ["checkout", headBranch]);
            } else {
              runGitSyncForFakeGh(input.cwd, ["checkout", "-b", headBranch]);
            }
          }
          return fakeGhOutput("");
        },
        catch: (error) =>
          isGitHubCliError(error)
            ? error
            : new GitHubCliError({
                operation: "execute",
                detail:
                  error instanceof Error
                    ? `Failed to simulate gh checkout: ${error.message}`
                    : "Failed to simulate gh checkout.",
              }),
      });
    }

    if (args[0] === "repo" && args[1] === "view") {
      const repository = args[2];
      if (typeof repository === "string" && args.includes("nameWithOwner,url,sshUrl")) {
        const cloneUrls = scenario.repositoryCloneUrls?.[repository];
        if (!cloneUrls) {
          return Effect.fail(
            new GitHubCliError({
              operation: "execute",
              detail: `Unexpected repository lookup: ${repository}`,
            }),
          );
        }
        return Effect.succeed(
          fakeGhOutput(
            JSON.stringify({
              nameWithOwner: cloneUrls.nameWithOwner ?? repository,
              url: cloneUrls.url,
              sshUrl: cloneUrls.sshUrl,
            }) + "\n",
          ),
        );
      }
      return Effect.succeed(fakeGhOutput(`${scenario.defaultBranch ?? "main"}\n`));
    }

    return Effect.fail(
      new GitHubCliError({
        operation: "execute",
        detail: `Unexpected gh command: ${args.join(" ")}`,
      }),
    );
  };

  return {
    service: {
      execute,
      listOpenPullRequests: (input) => {
        listedOpenPrRepositories.push(input.repository);
        return execute({
          cwd: input.cwd,
          args: [
            "pr",
            "list",
            "--head",
            input.headSelector,
            "--state",
            "open",
            "--limit",
            String(input.limit ?? 1),
            "--json",
            "id,number,title,url,baseRefName,headRefName,state,mergedAt,updatedAt,autoMergeRequest,isCrossRepository,headRepository,headRepositoryOwner",
          ],
        }).pipe(
          Effect.map((result) => JSON.parse(result.stdout) as unknown[]),
          Effect.map((raw) =>
            raw
              .map((entry) => normalizeFakePullRequestSummary(entry))
              .filter((entry): entry is GitHubPullRequestSummary => entry !== null),
          ),
        );
      },
      createPullRequest: (input) => {
        createdPrRepositories.push(input.repository);
        const bodyContent = fs.existsSync(input.bodyFile)
          ? fs.readFileSync(input.bodyFile, "utf8")
          : "";
        createdPrInputs.push({
          title: input.title,
          body: bodyContent,
          draft: input.draft === true,
          baseBranch: input.baseBranch,
          headSelector: input.headSelector,
        });
        return execute({
          cwd: input.cwd,
          args: [
            "pr",
            "create",
            "--base",
            input.baseBranch,
            "--head",
            input.headSelector,
            "--title",
            input.title,
            "--body-file",
            input.bodyFile,
            ...(input.draft ? ["--draft"] : []),
          ],
        }).pipe(Effect.asVoid);
      },
      getDefaultBranch: (input) =>
        execute({
          cwd: input.cwd,
          args: ["repo", "view", "--json", "defaultBranchRef", "--jq", ".defaultBranchRef.name"],
        }).pipe(
          Effect.map((result) => {
            const value = result.stdout.trim();
            return value.length > 0 ? value : null;
          }),
        ),
      getPullRequest: (input) =>
        execute({
          cwd: input.cwd,
          args: [
            "pr",
            "view",
            input.reference,
            "--json",
            "id,number,title,url,baseRefName,headRefName,state,mergedAt,autoMergeRequest,isCrossRepository,headRepository,headRepositoryOwner",
          ],
        }).pipe(Effect.map((result) => JSON.parse(result.stdout) as GitHubPullRequestSummary)),
      getRepositoryCloneUrls: (input) =>
        execute({
          cwd: input.cwd,
          args: ["repo", "view", input.repository, "--json", "nameWithOwner,url,sshUrl"],
        }).pipe(Effect.map((result) => JSON.parse(result.stdout))),
      listRepositories: () => Effect.succeed([]),
      createRepository: (input) =>
        Effect.fail(
          new GitHubCliError({
            operation: "createRepository",
            detail: `Unexpected repository create: ${input.repository}`,
          }),
        ),
      checkoutPullRequest: (input) =>
        execute({
          cwd: input.cwd,
          args: ["pr", "checkout", input.reference, ...(input.force ? ["--force"] : [])],
        }).pipe(Effect.asVoid),
    },
    ghCalls,
    createdPrRepositories,
    createdPrInputs,
    listedOpenPrRepositories,
  };
}

function runStackedAction(
  manager: GitManagerShape,
  input: Omit<Parameters<GitManagerShape["runStackedAction"]>[0], "actionId"> & {
    actionId?: string;
  },
  options?: Parameters<GitManagerShape["runStackedAction"]>[1],
) {
  return manager.runStackedAction(
    {
      ...input,
      actionId: input.actionId ?? "test-action-id",
    },
    options,
  );
}

function resolvePullRequest(manager: GitManagerShape, input: { cwd: string; reference: string }) {
  return manager.resolvePullRequest(input);
}

function preparePullRequestThread(
  manager: GitManagerShape,
  input: GitPreparePullRequestThreadInput,
) {
  return manager.preparePullRequestThread(input);
}

/** Real processes, each one's command line recorded as it starts. */
function recordingSpawnerLayer(started: Array<ReadonlyArray<string>>) {
  return Layer.effect(
    ChildProcessSpawner.ChildProcessSpawner,
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      return ChildProcessSpawner.make((command) => {
        const { command: executable, args } = command as unknown as {
          readonly command: string;
          readonly args: ReadonlyArray<string>;
        };
        started.push([executable, ...args]);
        return spawner.spawn(command);
      });
    }),
  ).pipe(Layer.provide(NodeServices.layer));
}

function makeManager(input?: {
  githubOrigin?: string;
  ghScenario?: FakeGhScenario;
  textGeneration?: Partial<FakeGitTextGeneration>;
  setupScriptRunner?: ProjectSetupScriptRunnerShape;
  settings?: Parameters<typeof ServerSettingsService.layerTest>[0];
  providerKind?: "github" | "gitlab" | "bitbucket" | "azure-devops" | "gitea";
  /** Records every process the git driver starts. */
  startedProcesses?: Array<ReadonlyArray<string>>;
}) {
  const {
    service: gitHubCli,
    ghCalls,
    createdPrRepositories,
    createdPrInputs,
    listedOpenPrRepositories,
  } = createGitHubCliWithFakeGh(input?.ghScenario);
  const textGeneration = createTextGeneration(input?.textGeneration);
  const ServerConfigLayer = ServerConfig.layerTest(process.cwd(), {
    prefix: "t3-git-manager-test-",
  });

  const serverSettingsLayer = ServerSettingsService.layerTest(input?.settings ?? {});

  const startedProcesses = input?.startedProcesses;
  const vcsDriverLayer =
    startedProcesses === undefined
      ? GitVcsDriver.layer.pipe(
          Layer.provideMerge(VcsProcess.layer),
          Layer.provideMerge(NodeServices.layer),
          Layer.provideMerge(ServerConfigLayer),
        )
      : // Fresh copies: the suite's shared driver would otherwise be reused
        // with the plain spawner.
        Layer.fresh(GitVcsDriver.layer).pipe(
          Layer.provideMerge(Layer.fresh(VcsProcess.layer)),
          Layer.provide(recordingSpawnerLayer(startedProcesses)),
          Layer.provideMerge(NodeServices.layer),
          Layer.provideMerge(ServerConfigLayer),
        );
  const sourceControlRegistryLayer = Layer.effect(
    SourceControlProviderRegistry.SourceControlProviderRegistry,
    GitHubSourceControlProvider.make().pipe(
      Effect.map((baseProvider) => {
        const provider = input?.providerKind
          ? { ...baseProvider, kind: input.providerKind }
          : baseProvider;
        return SourceControlProviderRegistry.SourceControlProviderRegistry.of({
          get: () => Effect.succeed(provider),
          resolveHandle: () =>
            Effect.succeed({
              provider,
              context: input?.githubOrigin
                ? {
                    provider: {
                      kind: "github" as const,
                      name: "GitHub",
                      baseUrl: "https://github.com",
                    },
                    remoteName: "origin",
                    remoteUrl: input.githubOrigin,
                  }
                : null,
            }),
          resolve: () => Effect.succeed(provider),
          discover: Effect.succeed([]),
        });
      }),
      Effect.provide(Layer.succeed(GitHubCli, gitHubCli)),
    ),
  );

  const managerLayer = Layer.mergeAll(
    Layer.succeed(TextGeneration, textGeneration),
    Layer.succeed(
      ProjectSetupScriptRunner,
      input?.setupScriptRunner ?? {
        runForThread: () => Effect.succeed({ status: "no-script" as const }),
      },
    ),
    vcsDriverLayer,
    serverSettingsLayer,
  ).pipe(
    Layer.provideMerge(sourceControlRegistryLayer),
    Layer.provideMerge(PullRequestObservations.layer),
    Layer.provideMerge(NodeServices.layer),
  );

  return Effect.all([makeGitManager(), PullRequestObservations.PullRequestObservations]).pipe(
    Effect.provide(managerLayer),
    Effect.map(([manager, observations]) => ({
      manager,
      observations,
      ghCalls,
      createdPrRepositories,
      createdPrInputs,
      listedOpenPrRepositories,
    })),
  );
}

const asThreadId = (threadId: string) => threadId as ThreadId;

const GitManagerTestLayer = GitVcsDriver.layer.pipe(
  Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-git-manager-test-" })),
  Layer.provideMerge(VcsProcess.layer),
  Layer.provideMerge(NodeServices.layer),
);

it.layer(GitManagerTestLayer)("GitManager", (it) => {
  it.effect("status includes PR metadata when branch already has an open PR", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("threadlines-git-manager-");
      yield* initRepo(repoDir);
      yield* runGit(repoDir, ["checkout", "-b", "feature/status-open-pr"]);
      const remoteDir = yield* createBareRemote();
      yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
      yield* runGit(repoDir, ["push", "-u", "origin", "feature/status-open-pr"]);

      const { manager } = yield* makeManager({
        ghScenario: {
          prListSequence: [
            // @effect-diagnostics-next-line preferSchemaOverJson:off
            JSON.stringify([
              {
                number: 13,
                title: "Existing PR",
                url: "https://github.com/pingdotgg/codething-mvp/pull/13",
                baseRefName: "main",
                headRefName: "feature/status-open-pr",
              },
            ]),
          ],
        },
      });

      const status = yield* manager.status({ cwd: repoDir });
      expect(status.isRepo).toBe(true);
      expect(status.hasPrimaryRemote).toBe(true);
      expect(status.isDefaultRef).toBe(false);
      expect(status.refName).toBe("feature/status-open-pr");
      expect(status.pr).toEqual({
        number: 13,
        title: "Existing PR",
        url: "https://github.com/pingdotgg/codething-mvp/pull/13",
        baseRef: "main",
        headRef: "feature/status-open-pr",
        state: "open",
      });
    }),
  );

  it.effect("status trims PR metadata returned by gh before publishing it", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("threadlines-git-manager-");
      yield* initRepo(repoDir);
      yield* runGit(repoDir, ["checkout", "-b", "feature/status-trimmed-pr"]);
      const remoteDir = yield* createBareRemote();
      yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
      yield* runGit(repoDir, ["push", "-u", "origin", "feature/status-trimmed-pr"]);

      const { manager } = yield* makeManager({
        ghScenario: {
          prListSequence: [
            // @effect-diagnostics-next-line preferSchemaOverJson:off
            JSON.stringify([
              {
                number: 14,
                title: "  Existing PR title  \n",
                url: " https://github.com/pingdotgg/codething-mvp/pull/14 ",
                baseRefName: " main ",
                headRefName: "\tfeature/status-trimmed-pr\t",
              },
            ]),
          ],
        },
      });

      const status = yield* manager.status({ cwd: repoDir });

      expect(status.pr).toEqual({
        number: 14,
        title: "Existing PR title",
        url: "https://github.com/pingdotgg/codething-mvp/pull/14",
        baseRef: "main",
        headRef: "feature/status-trimmed-pr",
        state: "open",
      });
    }),
  );

  it.effect(
    "status matches PRs against GitHub's canonical remote repository",
    () =>
      Effect.gen(function* () {
        const repoDir = yield* makeTempDir("t3code-git-manager-");
        yield* initRepo(repoDir);
        yield* runGit(repoDir, ["checkout", "-b", "feature/cloudflare-relay"]);
        const remoteDir = yield* createBareRemote();
        yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
        yield* runGit(repoDir, ["push", "-u", "origin", "feature/cloudflare-relay"]);
        yield* configureVisibleRemoteUrlWithLocalRewrite(
          repoDir,
          "origin",
          "https://github.com/badcuban/badcode.git",
          remoteDir,
        );
        yield* runGit(repoDir, ["config", "remote.origin.gh-resolved", "base"]);

        const { manager, ghCalls } = yield* makeManager({
          ghScenario: {
            repositoryCloneUrls: {
              "badcuban/badcode": {
                nameWithOwner: "Threadlines/threadlines",
                url: "https://github.com/Threadlines/threadlines",
                sshUrl: "git@github.com:Threadlines/threadlines.git",
              },
            },
            prListSequence: [
              // @effect-diagnostics-next-line preferSchemaOverJson:off
              JSON.stringify([
                {
                  number: 30,
                  title: "Add Cloudflare relay device access",
                  url: "https://github.com/Threadlines/threadlines/pull/30",
                  baseRefName: "main",
                  headRefName: "feature/cloudflare-relay",
                  state: "OPEN",
                  isCrossRepository: false,
                  headRepository: {
                    nameWithOwner: "Threadlines/threadlines",
                  },
                  headRepositoryOwner: {
                    login: "Threadlines",
                  },
                },
              ]),
            ],
          },
        });

        const status = yield* manager.status({ cwd: repoDir });

        expect(status.pr).toEqual({
          number: 30,
          title: "Add Cloudflare relay device access",
          url: "https://github.com/Threadlines/threadlines/pull/30",
          baseRef: "main",
          headRef: "feature/cloudflare-relay",
          state: "open",
        });
        expect(ghCalls).toContain("repo view badcuban/badcode --json nameWithOwner,url,sshUrl");
      }),
    20_000,
  );

  it.effect("status ignores invalid gh pr list entries and keeps valid ones", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("threadlines-git-manager-");
      yield* initRepo(repoDir);
      yield* runGit(repoDir, ["checkout", "-b", "feature/status-valid-pr-entry"]);
      const remoteDir = yield* createBareRemote();
      yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
      yield* runGit(repoDir, ["push", "-u", "origin", "feature/status-valid-pr-entry"]);

      const { manager } = yield* makeManager({
        ghScenario: {
          prListSequence: [
            // @effect-diagnostics-next-line preferSchemaOverJson:off
            JSON.stringify([
              {
                number: 0,
                title: "invalid",
                url: "https://github.com/pingdotgg/codething-mvp/pull/0",
                baseRefName: "main",
                headRefName: "feature/invalid",
              },
              {
                number: 15,
                title: "  Valid PR title  ",
                url: " https://github.com/pingdotgg/codething-mvp/pull/15 ",
                baseRefName: " main ",
                headRefName: "\tfeature/status-valid-pr-entry\t",
                headRepository: {
                  nameWithOwner: "   ",
                },
                headRepositoryOwner: {
                  login: "   ",
                },
              },
            ]),
          ],
        },
      });

      const status = yield* manager.status({ cwd: repoDir });

      expect(status.pr).toEqual({
        number: 15,
        title: "Valid PR title",
        url: "https://github.com/pingdotgg/codething-mvp/pull/15",
        baseRef: "main",
        headRef: "feature/status-valid-pr-entry",
        state: "open",
      });
    }),
  );

  it.effect("status preserves lowercase merged and closed PR states from gh json", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("threadlines-git-manager-");
      yield* initRepo(repoDir);
      yield* runGit(repoDir, ["checkout", "-b", "feature/status-lowercase-state"]);
      const remoteDir = yield* createBareRemote();
      yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
      yield* runGit(repoDir, ["push", "-u", "origin", "feature/status-lowercase-state"]);

      const { manager } = yield* makeManager({
        ghScenario: {
          prListSequence: [
            // @effect-diagnostics-next-line preferSchemaOverJson:off
            JSON.stringify([
              {
                number: 16,
                title: "Closed PR",
                url: "https://github.com/pingdotgg/codething-mvp/pull/16",
                baseRefName: "main",
                headRefName: "feature/status-lowercase-state",
                state: "closed",
                updatedAt: "2026-01-01T00:00:00.000Z",
              },
              {
                number: 17,
                title: "Merged PR",
                url: "https://github.com/pingdotgg/codething-mvp/pull/17",
                baseRefName: "main",
                headRefName: "feature/status-lowercase-state",
                state: "merged",
                updatedAt: "2026-01-02T00:00:00.000Z",
              },
            ]),
          ],
        },
      });

      const status = yield* manager.status({ cwd: repoDir });

      expect(status.pr).toEqual({
        number: 17,
        title: "Merged PR",
        url: "https://github.com/pingdotgg/codething-mvp/pull/17",
        baseRef: "main",
        headRef: "feature/status-lowercase-state",
        state: "merged",
      });
    }),
  );

  it.effect("status returns an explicit non-repo result for non-git directories", () =>
    Effect.gen(function* () {
      const cwd = yield* makeTempDir("threadlines-git-manager-non-repo-");
      const { manager } = yield* makeManager();

      const status = yield* manager.status({ cwd });

      expect(status).toEqual({
        isRepo: false,
        remoteWebUrl: null,
        hasPrimaryRemote: false,
        isDefaultRef: false,
        refName: null,
        headSha: null,
        hasWorkingTreeChanges: false,
        workingTree: {
          files: [],
          insertions: 0,
          deletions: 0,
        },
        hasUpstream: false,
        aheadCount: 0,
        behindCount: 0,
        aheadOfDefaultCount: 0,
        pr: null,
      });
    }),
  );

  it.effect("status returns an explicit non-repo result for deleted directories", () =>
    Effect.gen(function* () {
      const rootDir = yield* makeTempDir("threadlines-git-manager-missing-dir-");
      const cwd = path.join(rootDir, "deleted-repo");
      yield* makeDirectory(cwd);
      yield* removePath(cwd);
      const { manager } = yield* makeManager();

      const status = yield* manager.status({ cwd });

      expect(status).toEqual({
        isRepo: false,
        remoteWebUrl: null,
        hasPrimaryRemote: false,
        isDefaultRef: false,
        refName: null,
        headSha: null,
        hasWorkingTreeChanges: false,
        workingTree: {
          files: [],
          insertions: 0,
          deletions: 0,
        },
        hasUpstream: false,
        aheadCount: 0,
        behindCount: 0,
        aheadOfDefaultCount: 0,
        pr: null,
      });
    }),
  );

  it.effect("status briefly caches repeated lookups for the same cwd", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("threadlines-git-manager-");
      yield* initRepo(repoDir);
      yield* runGit(repoDir, ["checkout", "-b", "feature/status-cache"]);
      const remoteDir = yield* createBareRemote();
      yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
      yield* runGit(repoDir, ["push", "-u", "origin", "feature/status-cache"]);

      const existingPr = {
        number: 113,
        title: "Cached PR",
        url: "https://github.com/pingdotgg/codething-mvp/pull/113",
        baseRefName: "main",
        headRefName: "feature/status-cache",
      };
      const { manager, ghCalls } = yield* makeManager({
        ghScenario: {
          // @effect-diagnostics-next-line preferSchemaOverJson:off
          prListSequence: [JSON.stringify([existingPr]), JSON.stringify([existingPr])],
        },
      });

      const first = yield* manager.status({ cwd: repoDir });
      const second = yield* manager.status({ cwd: repoDir });

      expect(first.pr?.number).toBe(113);
      expect(second.pr?.number).toBe(113);
      expect(ghCalls.filter((call) => call.startsWith("pr list "))).toHaveLength(1);
    }),
  );

  it.effect("finds a newly opened PR on an unchanged branch without fetching again", () =>
    Effect.gen(function* () {
      const cwd = yield* makeTempDir("threadlines-git-manager-");
      yield* initRepo(cwd);
      const branch = "feature/new-pr";
      yield* runGit(cwd, ["checkout", "-b", branch]);
      const remote = yield* createBareRemote();
      yield* runGit(cwd, ["remote", "add", "origin", remote]);
      yield* runGit(cwd, ["push", "-u", "origin", branch]);

      const startedProcesses: Array<ReadonlyArray<string>> = [];
      const pr = {
        number: 1436,
        title: "New PR",
        url: "https://github.com/pingdotgg/codething-mvp/pull/1436",
        baseRefName: "main",
        headRefName: branch,
      };
      const { manager } = yield* makeManager({
        startedProcesses,
        ghScenario: {
          // @effect-diagnostics-next-line preferSchemaOverJson:off
          prListSequenceByHeadSelector: { [branch]: ["[]", JSON.stringify([pr])] },
        },
      });
      const layer = VcsStatusBroadcaster.layer.pipe(
        Layer.provide(NodeServices.layer),
        Layer.provide(
          Layer.mock(GitWorkflowService)({
            localStatus: manager.localStatus,
            remoteStatus: manager.remoteStatus,
            invalidateRemoteStatus: manager.invalidateRemoteStatus,
          }),
        ),
      );
      yield* Effect.gen(function* () {
        const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
        expect((yield* broadcaster.getStatus({ cwd })).pr).toBeNull();
        startedProcesses.length = 0;
        yield* broadcaster.refreshRemoteStatus(cwd, {
          skipUpstreamFetch: true,
          allowRecentPullRequest: false,
        });
        expect((yield* broadcaster.getStatus({ cwd })).pr?.number).toBe(pr.number);
        expect(startedProcesses.some((args) => args.includes("fetch"))).toBe(false);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect(
    "uses an open GitHub list for a matching checkout and bypasses it on a fresh read",
    () =>
      Effect.gen(function* () {
        const cwd = yield* makeTempDir("threadlines-git-manager-");
        yield* initRepo(cwd);
        const githubOrigin = "https://github.com/owner/repo.git";
        yield* runGit(cwd, ["remote", "add", "origin", githubOrigin]);
        yield* runGit(cwd, ["checkout", "-b", "topic"]);
        yield* runGit(cwd, ["update-ref", "refs/remotes/origin/topic", "HEAD"]);
        yield* runGit(cwd, ["branch", "--set-upstream-to", "origin/topic"]);
        const headSha = (yield* runGit(cwd, ["rev-parse", "HEAD"])).stdout.trim();
        const { manager, ghCalls, observations } = yield* makeManager({ githubOrigin });
        const row = {
          provider: "github" as const,
          repository: "owner/repo",
          number: 42,
          title: "Topic",
          url: "https://github.com/owner/repo/pull/42",
          state: "open" as const,
          headBranch: "topic",
          baseBranch: "stack",
          isCrossRepository: false,
          headSha,
        };
        const { observedAt } = yield* observations.observe(Effect.succeed([row]), (rows) => rows);
        observations.rememberOpenList("github.com/owner/repo", [row], observedAt);
        const status = (allowRecentPullRequest: boolean) =>
          manager.remoteStatus({ cwd }, { skipUpstreamFetch: true, allowRecentPullRequest });
        expect((yield* status(true))?.pr).toMatchObject({ number: 42, baseRef: "stack" });
        expect(ghCalls).toHaveLength(0);
        yield* status(false);
        expect(ghCalls.filter((call) => call.startsWith("pr list "))).toHaveLength(1);
      }),
  );

  it.effect("flags renamed and triangular branches for checkout-specific badge reads", () =>
    Effect.gen(function* () {
      const cwd = yield* makeTempDir("threadlines-git-manager-");
      yield* initRepo(cwd);
      yield* runGit(cwd, ["remote", "add", "origin", yield* createBareRemote()]);
      yield* runGit(cwd, ["push", "-u", "origin", "main"]);
      const { manager, ghCalls } = yield* makeManager();
      const needsCheckout = () =>
        manager.localStatus({ cwd }).pipe(Effect.map((local) => local.requiresCheckoutPrLookup));
      expect(yield* needsCheckout()).toBeUndefined();
      yield* runGit(cwd, ["config", "branch.main.merge", "refs/heads/other"]);
      yield* manager.invalidateLocalStatus(cwd);
      expect(yield* needsCheckout()).toBe(true);
      yield* runGit(cwd, ["config", "branch.main.merge", "refs/heads/main"]);
      yield* runGit(cwd, ["config", "branch.main.pushRemote", "fork"]);
      yield* manager.invalidateLocalStatus(cwd);
      expect(yield* needsCheckout()).toBe(true);
      expect(ghCalls).toHaveLength(0);
    }),
  );

  it.effect(
    "shares verified GitHub branch answers until a push, account change or forced read",
    () =>
      Effect.gen(function* () {
        const cwd = yield* makeTempDir("threadlines-git-manager-");
        yield* initRepo(cwd);
        const githubOrigin = "https://github.com/owner/repo.git";
        const remote = yield* createBareRemote();
        // Keep the forced fetch local while the checkout identifies as GitHub.
        yield* runGit(cwd, ["config", `url.${remote}.insteadOf`, githubOrigin]);
        yield* runGit(cwd, ["remote", "add", "origin", githubOrigin]);
        yield* runGit(cwd, ["checkout", "-b", "topic"]);
        yield* runGit(cwd, ["push", "-u", "origin", "topic"]);
        const { manager, ghCalls, observations } = yield* makeManager({ githubOrigin });
        const headSha = (yield* runGit(cwd, ["rev-parse", "HEAD"])).stdout.trim();
        const observe = (state: "open" | "merged" | "closed", branch = "topic", fork = false) => {
          const read = {
            provider: "github" as const,
            repository: "owner/repo",
            number: 42,
            title: "Topic",
            url: "https://github.com/owner/repo/pull/42",
            state,
            headBranch: branch,
            isCrossRepository: fork,
          };
          const branches = new Map([[branch, { ...read, baseBranch: "stack", headSha }]]);
          return observations.observe(Effect.succeed({ branches }), () => [read]);
        };
        const status = (forceRefresh = false) =>
          manager.remoteStatus(
            { cwd },
            { skipUpstreamFetch: true, allowRecentPullRequest: true, forceRefresh },
          );
        const calls = () => ghCalls.filter((call) => call.startsWith("pr list ")).length;
        for (const state of ["open", "closed", "merged"] as const) {
          yield* observe(state);
          expect((yield* status())?.pr).toMatchObject({ number: 42, state, baseRef: "stack" });
        }
        expect(calls()).toBe(0);
        yield* observations.clear!;
        expect((yield* status())?.pr).toBeNull();
        expect(calls()).toBe(1);
        yield* TestClock.adjust("1 second");
        yield* observe("open");
        expect((yield* status())?.pr?.number).toBe(42);
        yield* status(true);
        expect(calls()).toBe(2);
        yield* TestClock.adjust("1 second");
        yield* observe("merged");
        yield* runGit(cwd, ["commit", "--allow-empty", "-m", "next"]);
        yield* runGit(cwd, ["push"]);
        expect((yield* status())?.pr).toBeNull();
        expect(calls()).toBe(3);
        yield* runGit(cwd, ["checkout", "main"]);
        yield* runGit(cwd, ["push", "-u", "origin", "main"]);
        yield* runGit(cwd, ["remote", "set-head", "origin", "main"]);
        yield* TestClock.adjust("1 second");
        yield* observe("merged", "main");
        expect((yield* status())?.pr).toBeNull();
        expect(calls()).toBe(4);
        yield* TestClock.adjust("1 second");
        yield* observe("open", "main", true);
        expect((yield* status())?.pr).toBeNull();
        yield* observe("open", "main");
        expect((yield* status())?.pr?.number).toBe(42);
        expect(calls()).toBe(4);
      }),
  );

  it.effect("shares settled branch lookups for five minutes and open ones for thirty seconds", () =>
    Effect.gen(function* () {
      const cwd = yield* makeTempDir("threadlines-git-manager-");
      yield* initRepo(cwd);
      const githubOrigin = "https://github.com/owner/repo.git";
      yield* runGit(cwd, ["remote", "add", "origin", githubOrigin]);
      yield* runGit(cwd, ["checkout", "-b", "topic"]);
      yield* runGit(cwd, ["update-ref", "refs/remotes/origin/topic", "HEAD"]);
      yield* runGit(cwd, ["branch", "--set-upstream-to", "origin/topic"]);
      const headSha = (yield* runGit(cwd, ["rev-parse", "HEAD"])).stdout.trim();
      const { manager, ghCalls, observations } = yield* makeManager({ githubOrigin });
      const status = () =>
        manager.remoteStatus({ cwd }, { skipUpstreamFetch: true, allowRecentPullRequest: true });
      const calls = () => ghCalls.filter((call) => call.startsWith("pr list ")).length;
      for (const [number, state] of [
        [42, "closed"],
        [43, "merged"],
        [44, "open"],
      ] as const) {
        yield* TestClock.adjust("1 second");
        const row = {
          provider: "github" as const,
          repository: "owner/repo",
          number,
          title: "Topic",
          url: `https://github.com/owner/repo/pull/${number}`,
          state,
          headBranch: "topic",
          isCrossRepository: false,
        };
        const branches = new Map([["topic", { ...row, baseBranch: "main", headSha }]]);
        yield* observations.observe(Effect.succeed({ branches }), () => [row]);
        const before = calls();
        if (state === "open") {
          // The expired open observation still rules out the previous negative answer.
          yield* TestClock.adjust("31 seconds");
        } else {
          yield* TestClock.adjust("4 minutes");
          expect((yield* status())?.pr).toMatchObject({ number, state });
          expect(calls()).toBe(before);
          yield* TestClock.adjust("1 minute");
        }
        expect((yield* status())?.pr).toBeNull();
        expect(calls()).toBe(before + 1);
      }
    }),
  );

  it.effect("ages unchanged negative and open answers from the original host read", () =>
    Effect.gen(function* () {
      const cwd = yield* makeTempDir("threadlines-git-manager-");
      yield* initRepo(cwd);
      yield* runGit(cwd, ["checkout", "-b", "topic"]);
      yield* runGit(cwd, ["remote", "add", "origin", yield* createBareRemote()]);
      yield* runGit(cwd, ["push", "-u", "origin", "topic"]);
      const pr = {
        number: 42,
        title: "Topic",
        url: "https://github.com/owner/repo/pull/42",
        headRefName: "topic",
        baseRefName: "main",
      };
      const { manager, ghCalls } = yield* makeManager({
        ghScenario: {
          // @effect-diagnostics-next-line preferSchemaOverJson:off
          prListSequence: ["[]", JSON.stringify([pr]), "[]"],
        },
      });
      const status = () =>
        manager.remoteStatus({ cwd }, { skipUpstreamFetch: true, allowRecentPullRequest: true });
      expect((yield* status())?.pr).toBeNull();
      yield* TestClock.adjust("2 minutes");
      expect((yield* status())?.pr).toBeNull();
      yield* TestClock.adjust("1 minute");
      expect((yield* status())?.pr?.number).toBe(42);
      yield* TestClock.adjust("145 seconds");
      expect((yield* status())?.pr?.number).toBe(42);
      yield* TestClock.adjust("35 seconds");
      expect((yield* status())?.pr).toBeNull();
      expect(ghCalls.filter((call) => call.startsWith("pr list "))).toHaveLength(3);
    }),
  );

  it.effect("a screen refresh reuses the pull request answer until its inputs change", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("threadlines-git-manager-");
      yield* initRepo(repoDir);
      yield* runGit(repoDir, ["checkout", "-b", "feature/reuse-pr"]);
      const remoteDir = yield* createBareRemote();
      yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
      yield* runGit(repoDir, ["push", "-u", "origin", "feature/reuse-pr"]);

      const openPr = {
        number: 211,
        title: "Reused PR",
        url: "https://github.com/pingdotgg/codething-mvp/pull/211",
        baseRefName: "main",
        headRefName: "feature/reuse-pr",
      };
      const { manager, ghCalls } = yield* makeManager({
        ghScenario: {
          // @effect-diagnostics-next-line preferSchemaOverJson:off
          prListByHeadSelector: { "feature/reuse-pr": JSON.stringify([openPr]) },
        },
      });
      const lookups = () => ghCalls.filter((call) => call.startsWith("pr list ")).length;
      const screenRead = () =>
        manager.remoteStatus({ cwd: repoDir }, { allowRecentPullRequest: true });

      expect((yield* screenRead())?.pr?.number).toBe(211);
      expect((yield* screenRead())?.pr?.number).toBe(211);
      expect(lookups()).toBe(1);

      // Automation always asks the host, even right after a screen read.
      yield* manager.remoteStatus({ cwd: repoDir });
      expect(lookups()).toBe(2);

      // A push moves the upstream's commit.
      fs.writeFileSync(path.join(repoDir, "next.txt"), "next\n");
      yield* runGit(repoDir, ["add", "next.txt"]);
      yield* runGit(repoDir, ["commit", "-m", "next"]);
      yield* runGit(repoDir, ["push"]);
      yield* screenRead();
      expect(lookups()).toBe(3);

      // Our own git actions can open a pull request without moving anything.
      yield* manager.invalidateStatus(repoDir);
      yield* screenRead();
      expect(lookups()).toBe(4);
      yield* screenRead();
      expect(lookups()).toBe(4);

      // Pointing origin elsewhere asks about the other repository.
      yield* runGit(repoDir, ["remote", "set-url", "origin", `${remoteDir}/.`]);
      yield* screenRead();
      expect(lookups()).toBe(5);
    }),
  );

  // Status refreshes run on every commit, stage and poll in every open
  // checkout; each git process they start is felt, most of all on Windows.
  it.effect("a status refresh starts a bounded number of git processes", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("threadlines-git-manager-");
      yield* initRepo(repoDir);
      const remoteDir = yield* createBareRemote();
      yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
      yield* runGit(repoDir, ["push", "-u", "origin", "main"]);
      yield* runGit(repoDir, ["remote", "set-head", "origin", "main"]);
      yield* runGit(repoDir, ["checkout", "-b", "feature/process-count"]);
      yield* runGit(repoDir, ["push", "-u", "origin", "feature/process-count"]);
      fs.writeFileSync(path.join(repoDir, "change.txt"), "change\n");
      yield* runGit(repoDir, ["add", "change.txt"]);
      yield* runGit(repoDir, ["commit", "-m", "unpushed change"]);
      fs.writeFileSync(path.join(repoDir, "draft.txt"), "draft\n");

      const startedProcesses: Array<ReadonlyArray<string>> = [];
      const { manager } = yield* makeManager({ startedProcesses });
      const gitProcesses = () =>
        startedProcesses.filter(
          ([executable]) => executable === "git" || /[\\/]git(?:\.exe)?$/iu.test(executable ?? ""),
        );
      // The first remote read may fetch the upstream; measure the reads after it.
      yield* manager.remoteStatus({ cwd: repoDir });

      startedProcesses.length = 0;
      const local = yield* manager.localStatus({ cwd: repoDir });
      const localProcesses = gitProcesses().length;
      startedProcesses.length = 0;
      yield* manager.invalidateRemoteStatus(repoDir);
      const remote = yield* manager.remoteStatus({ cwd: repoDir });
      const remoteProcesses = gitProcesses().length;

      expect(local?.workingTree.files.map((file) => file.path)).toEqual(["draft.txt"]);
      expect(remote?.aheadCount).toBe(1);
      expect(remote?.aheadOfDefaultCount).toBe(1);
      expect({ localProcesses, remoteProcesses }).toEqual({
        localProcesses: 4,
        remoteProcesses: 9,
      });
    }),
  );

  it.effect(
    "status ignores unrelated fork PRs when the current branch tracks the same repository",
    () =>
      Effect.gen(function* () {
        const repoDir = yield* makeTempDir("threadlines-git-manager-");
        yield* initRepo(repoDir);
        const remoteDir = yield* createBareRemote();
        yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
        yield* runGit(repoDir, ["push", "-u", "origin", "main"]);

        const { manager } = yield* makeManager({
          ghScenario: {
            prListSequence: [
              // @effect-diagnostics-next-line preferSchemaOverJson:off
              JSON.stringify([
                {
                  number: 1661,
                  title: "Fork PR from main",
                  url: "https://github.com/pingdotgg/t3code/pull/1661",
                  baseRefName: "main",
                  headRefName: "main",
                  state: "OPEN",
                  updatedAt: "2026-04-01T15:00:00Z",
                  isCrossRepository: true,
                  headRepository: {
                    nameWithOwner: "lnieuwenhuis/t3code",
                  },
                  headRepositoryOwner: {
                    login: "lnieuwenhuis",
                  },
                },
              ]),
            ],
          },
        });

        const status = yield* manager.status({ cwd: repoDir });
        expect(status.refName).toBe("main");
        expect(status.pr).toBeNull();
      }),
  );

  it.effect(
    "status detects cross-repo PRs from the upstream remote URL owner",
    () =>
      Effect.gen(function* () {
        const repoDir = yield* makeTempDir("threadlines-git-manager-");
        yield* initRepo(repoDir);
        const forkDir = yield* createBareRemote();
        yield* runGit(repoDir, ["remote", "add", "fork-seed", forkDir]);
        yield* runGit(repoDir, ["checkout", "-b", "statemachine"]);
        fs.writeFileSync(path.join(repoDir, "fork-pr.txt"), "fork pr\n");
        yield* runGit(repoDir, ["add", "fork-pr.txt"]);
        yield* runGit(repoDir, ["commit", "-m", "Fork PR branch"]);
        yield* runGit(repoDir, ["push", "-u", "fork-seed", "statemachine"]);
        yield* runGit(repoDir, ["checkout", "-b", "threadlines/pr-488/statemachine"]);
        yield* runGit(repoDir, ["branch", "--set-upstream-to", "fork-seed/statemachine"]);
        yield* configureVisibleRemoteUrlWithLocalRewrite(
          repoDir,
          "fork-seed",
          "git@github.com:jasonLaster/codething-mvp.git",
          forkDir,
        );

        const { manager, ghCalls } = yield* makeManager({
          ghScenario: {
            prListSequence: [
              // @effect-diagnostics-next-line preferSchemaOverJson:off
              JSON.stringify([]),
              // @effect-diagnostics-next-line preferSchemaOverJson:off
              JSON.stringify([]),
              // @effect-diagnostics-next-line preferSchemaOverJson:off
              JSON.stringify([
                {
                  number: 488,
                  title: "Rebase this PR on latest main",
                  url: "https://github.com/pingdotgg/codething-mvp/pull/488",
                  baseRefName: "main",
                  headRefName: "statemachine",
                  state: "OPEN",
                  updatedAt: "2026-03-10T07:00:00Z",
                  isCrossRepository: true,
                  headRepository: {
                    nameWithOwner: "jasonLaster/codething-mvp",
                  },
                  headRepositoryOwner: {
                    login: "jasonLaster",
                  },
                },
              ]),
            ],
          },
        });

        const status = yield* manager.status({ cwd: repoDir });
        expect(status.refName).toBe("threadlines/pr-488/statemachine");
        expect(status.pr).toEqual({
          number: 488,
          title: "Rebase this PR on latest main",
          url: "https://github.com/pingdotgg/codething-mvp/pull/488",
          baseRef: "main",
          headRef: "statemachine",
          state: "open",
        });
        expect(ghCalls).toContain(
          "pr list --head jasonLaster:statemachine --state all --limit 20 --json id,number,title,url,baseRefName,headRefName,state,mergedAt,updatedAt,autoMergeRequest,isCrossRepository,headRepository,headRepositoryOwner",
        );
      }),
    20_000,
  );

  it.effect(
    "status ignores synthetic local branch aliases when the upstream remote name contains slashes",
    () =>
      Effect.gen(function* () {
        const repoDir = yield* makeTempDir("threadlines-git-manager-");
        yield* initRepo(repoDir);
        const originDir = yield* createBareRemote();
        const upstreamDir = yield* createBareRemote();
        yield* configureRemote(repoDir, "origin", originDir, "origin");
        yield* configureRemote(repoDir, "my-org/upstream", upstreamDir, "my-org/upstream");

        yield* runGit(repoDir, ["checkout", "-b", "effect-atom"]);
        yield* runGit(repoDir, ["push", "-u", "origin", "effect-atom"]);
        yield* runGit(repoDir, ["push", "-u", "my-org/upstream", "effect-atom"]);
        yield* configureVisibleRemoteUrlWithLocalRewrite(
          repoDir,
          "origin",
          "git@github.com:pingdotgg/codething-mvp.git",
          originDir,
        );
        yield* runGit(repoDir, ["config", "remote.origin.pushurl", originDir]);
        yield* configureVisibleRemoteUrlWithLocalRewrite(
          repoDir,
          "my-org/upstream",
          "ssh://git@github.com/pingdotgg/codething-mvp.git",
          upstreamDir,
        );
        yield* runGit(repoDir, ["config", "remote.my-org/upstream.pushurl", upstreamDir]);
        yield* runGit(repoDir, ["checkout", "main"]);
        yield* runGit(repoDir, ["branch", "-D", "effect-atom"]);
        yield* runGit(repoDir, ["checkout", "--track", "my-org/upstream/effect-atom"]);

        const { manager, ghCalls } = yield* makeManager({
          ghScenario: {
            prListByHeadSelector: {
              // @effect-diagnostics-next-line preferSchemaOverJson:off
              "effect-atom": JSON.stringify([
                {
                  number: 1618,
                  title: "Correct PR",
                  url: "https://github.com/pingdotgg/t3code/pull/1618",
                  baseRefName: "main",
                  headRefName: "effect-atom",
                  state: "OPEN",
                  updatedAt: "2026-03-01T10:00:00Z",
                },
              ]),
              // @effect-diagnostics-next-line preferSchemaOverJson:off
              "upstream/effect-atom": JSON.stringify([
                {
                  number: 1518,
                  title: "Wrong PR",
                  url: "https://github.com/pingdotgg/t3code/pull/1518",
                  baseRefName: "main",
                  headRefName: "upstream/effect-atom",
                  state: "OPEN",
                  updatedAt: "2026-04-01T10:00:00Z",
                },
              ]),
              // @effect-diagnostics-next-line preferSchemaOverJson:off
              "pingdotgg:effect-atom": JSON.stringify([]),
              // @effect-diagnostics-next-line preferSchemaOverJson:off
              "my-org/upstream:effect-atom": JSON.stringify([]),
              // @effect-diagnostics-next-line preferSchemaOverJson:off
              "pingdotgg:upstream/effect-atom": JSON.stringify([
                {
                  number: 1518,
                  title: "Wrong PR",
                  url: "https://github.com/pingdotgg/t3code/pull/1518",
                  baseRefName: "main",
                  headRefName: "upstream/effect-atom",
                  state: "OPEN",
                  updatedAt: "2026-04-01T10:00:00Z",
                },
              ]),
              // @effect-diagnostics-next-line preferSchemaOverJson:off
              "my-org/upstream:upstream/effect-atom": JSON.stringify([
                {
                  number: 1518,
                  title: "Wrong PR",
                  url: "https://github.com/pingdotgg/t3code/pull/1518",
                  baseRefName: "main",
                  headRefName: "upstream/effect-atom",
                  state: "OPEN",
                  updatedAt: "2026-04-01T10:00:00Z",
                },
              ]),
            },
          },
        });

        const status = yield* manager.status({ cwd: repoDir });
        expect(status.refName).toBe("upstream/effect-atom");
        expect(status.pr).toEqual({
          number: 1618,
          title: "Correct PR",
          url: "https://github.com/pingdotgg/t3code/pull/1618",
          baseRef: "main",
          headRef: "effect-atom",
          state: "open",
        });
        expect(ghCalls.some((call) => call.includes("pr list --head upstream/effect-atom "))).toBe(
          false,
        );
        expect(
          ghCalls.some((call) => call.includes("pr list --head pingdotgg:upstream/effect-atom ")),
        ).toBe(false);
        expect(
          ghCalls.some((call) =>
            call.includes("pr list --head my-org/upstream:upstream/effect-atom "),
          ),
        ).toBe(false);
      }),
    20_000,
  );

  it.effect("status returns merged PR state when latest PR was merged", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("threadlines-git-manager-");
      yield* initRepo(repoDir);
      yield* runGit(repoDir, ["checkout", "-b", "feature/status-merged-pr"]);

      const { manager } = yield* makeManager({
        ghScenario: {
          prListSequence: [
            // @effect-diagnostics-next-line preferSchemaOverJson:off
            JSON.stringify([
              {
                number: 22,
                title: "Merged PR",
                url: "https://github.com/pingdotgg/codething-mvp/pull/22",
                baseRefName: "main",
                headRefName: "feature/status-merged-pr",
                state: "MERGED",
                mergedAt: "2026-01-30T10:00:00Z",
                updatedAt: "2026-01-30T10:00:00Z",
              },
            ]),
          ],
        },
      });

      const status = yield* manager.status({ cwd: repoDir });
      expect(status.refName).toBe("feature/status-merged-pr");
      expect(status.pr).toEqual({
        number: 22,
        title: "Merged PR",
        url: "https://github.com/pingdotgg/codething-mvp/pull/22",
        baseRef: "main",
        headRef: "feature/status-merged-pr",
        state: "merged",
      });
    }),
  );

  it.effect("status hides merged PRs on the default branch", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("threadlines-git-manager-");
      yield* initRepo(repoDir);

      const { manager } = yield* makeManager({
        ghScenario: {
          prListSequence: [
            // @effect-diagnostics-next-line preferSchemaOverJson:off
            JSON.stringify([
              {
                number: 23,
                title: "Merged PR",
                url: "https://github.com/pingdotgg/codething-mvp/pull/23",
                baseRefName: "feature/status-default-branch-target",
                headRefName: "main",
                state: "MERGED",
                mergedAt: "2026-01-30T10:00:00Z",
                updatedAt: "2026-01-30T10:00:00Z",
              },
            ]),
          ],
        },
      });

      const status = yield* manager.status({ cwd: repoDir });
      expect(status.refName).toBe("main");
      expect(status.pr).toBeNull();
    }),
  );

  it.effect("status prefers open PR when merged PR has newer updatedAt", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("threadlines-git-manager-");
      yield* initRepo(repoDir);
      yield* runGit(repoDir, ["checkout", "-b", "feature/status-open-over-merged"]);

      const { manager } = yield* makeManager({
        ghScenario: {
          prListSequence: [
            // @effect-diagnostics-next-line preferSchemaOverJson:off
            JSON.stringify([
              {
                number: 45,
                title: "Merged PR",
                url: "https://github.com/pingdotgg/codething-mvp/pull/45",
                baseRefName: "main",
                headRefName: "feature/status-open-over-merged",
                state: "MERGED",
                mergedAt: "2026-01-31T10:00:00Z",
                updatedAt: "2026-02-01T10:00:00Z",
              },
              {
                number: 46,
                title: "Open PR",
                url: "https://github.com/pingdotgg/codething-mvp/pull/46",
                baseRefName: "main",
                headRefName: "feature/status-open-over-merged",
                state: "OPEN",
                updatedAt: "2026-01-30T10:00:00Z",
              },
            ]),
          ],
        },
      });

      const status = yield* manager.status({ cwd: repoDir });
      expect(status.refName).toBe("feature/status-open-over-merged");
      expect(status.pr).toEqual({
        number: 46,
        title: "Open PR",
        url: "https://github.com/pingdotgg/codething-mvp/pull/46",
        baseRef: "main",
        headRef: "feature/status-open-over-merged",
        state: "open",
      });
    }),
  );

  it.effect("status is resilient to gh lookup failures and returns pr null", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("threadlines-git-manager-");
      yield* initRepo(repoDir);
      yield* runGit(repoDir, ["checkout", "-b", "feature/status-no-gh"]);
      const remoteDir = yield* createBareRemote();
      yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
      yield* runGit(repoDir, ["push", "-u", "origin", "feature/status-no-gh"]);

      const { manager } = yield* makeManager({
        ghScenario: {
          failWith: new GitHubCliError({
            operation: "execute",
            detail: "GitHub CLI (`gh`) is required but not available on PATH.",
          }),
        },
      });

      const status = yield* manager.status({ cwd: repoDir });
      expect(status.refName).toBe("feature/status-no-gh");
      expect(status.pr).toBeNull();
    }),
  );

  it.effect("keeps the last-known PR through a lookup failure and clears it on success", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("threadlines-git-manager-");
      yield* initRepo(repoDir);
      yield* runGit(repoDir, ["checkout", "-b", "feature/status-stable-pr"]);
      const remoteDir = yield* createBareRemote();
      yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
      yield* runGit(repoDir, ["push", "-u", "origin", "feature/status-stable-pr"]);

      const existingPr = {
        number: 47,
        title: "Stable PR icon",
        url: "https://github.com/pingdotgg/codething-mvp/pull/47",
        baseRefName: "main",
        headRefName: "feature/status-stable-pr",
      };
      const { manager } = yield* makeManager({
        ghScenario: {
          prListSequence: [
            JSON.stringify([existingPr]),
            new GitHubCliError({
              operation: "execute",
              detail: "Temporary GitHub lookup failure.",
            }),
            "[]",
          ],
        },
      });

      const initial = yield* manager.status({ cwd: repoDir });
      const retained = yield* manager.remoteStatus({ cwd: repoDir }, { forceRefresh: true });
      const cleared = yield* manager.remoteStatus({ cwd: repoDir }, { forceRefresh: true });

      expect(initial.pr?.number).toBe(47);
      expect(retained?.pr?.number).toBe(47);
      expect(cleared?.pr).toBeNull();
    }),
  );

  it.effect("creates a commit when working tree is dirty", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("threadlines-git-manager-");
      yield* initRepo(repoDir);
      fs.writeFileSync(path.join(repoDir, "README.md"), "hello\nworld\n");

      const { manager } = yield* makeManager();
      const result = yield* runStackedAction(manager, {
        cwd: repoDir,
        action: "commit",
      });

      expect(result.branch.status).toBe("skipped_not_requested");
      expect(result.commit.status).toBe("created");
      expect(result.push.status).toBe("skipped_not_requested");
      expect(result.pr.status).toBe("skipped_not_requested");
      expect(result.toast).toMatchObject({
        description: "Implement stacked git actions",
        cta: {
          kind: "run_action",
          label: "Push",
          action: {
            kind: "push",
          },
        },
      });
      expect(result.toast.title).toMatch(/^Committed [0-9a-f]{7}$/);
      expect(
        yield* runGit(repoDir, ["log", "-1", "--pretty=%s"]).pipe(
          Effect.map((result) => result.stdout.trim()),
        ),
      ).toBe("Implement stacked git actions");
    }),
  );

  it.effect("uses custom commit message when provided", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("threadlines-git-manager-");
      yield* initRepo(repoDir);
      fs.writeFileSync(path.join(repoDir, "README.md"), "hello\ncustom\n");
      let generatedCount = 0;

      const { manager } = yield* makeManager({
        textGeneration: {
          generateCommitMessage: (input) =>
            Effect.sync(() => {
              generatedCount += 1;
              return {
                subject: "this should not be used",
                body: "",
                ...(input.includeBranch ? { branch: "feature/unused" } : {}),
              };
            }),
        },
      });
      const result = yield* runStackedAction(manager, {
        cwd: repoDir,
        action: "commit",
        commitMessage: "feat: custom summary line\n\n- details from user",
      });

      expect(result.branch.status).toBe("skipped_not_requested");
      expect(result.commit.status).toBe("created");
      expect(result.commit.subject).toBe("feat: custom summary line");
      expect(generatedCount).toBe(0);
      expect(
        yield* runGit(repoDir, ["log", "-1", "--pretty=%s"]).pipe(
          Effect.map((result) => result.stdout.trim()),
        ),
      ).toBe("feat: custom summary line");
      expect(
        yield* runGit(repoDir, ["log", "-1", "--pretty=%b"]).pipe(
          Effect.map((result) => result.stdout.trim()),
        ),
      ).toContain("- details from user");
    }),
  );

  it.effect("samples recent commit subjects into the repository conventions policy", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("threadlines-git-manager-");
      yield* initRepo(repoDir);
      fs.writeFileSync(path.join(repoDir, "sampled.txt"), "sampled\n");
      yield* runGit(repoDir, ["add", "sampled.txt"]);
      yield* runGit(repoDir, ["commit", "-m", "chore(deps): bump the linter"]);
      fs.writeFileSync(path.join(repoDir, "pending.txt"), "pending\n");

      let policy: TextGenerationPolicy | undefined;
      const { manager } = yield* makeManager({
        textGeneration: {
          generateCommitMessage: (input) =>
            Effect.sync(() => {
              policy = input.policy;
              return { subject: "Add pending file", body: "" };
            }),
        },
      });

      yield* runStackedAction(manager, { cwd: repoDir, action: "commit" });

      expect(policy?.kind).toBe("repo_conventions");
      expect(policy?.commitInstructions).toContain("Recent commit subjects from this repository:");
      expect(policy?.commitInstructions).toContain("chore(deps): bump the linter");
      expect(policy?.changeRequestInstructions).toContain("chore(deps): bump the linter");
    }),
  );

  it.effect("samples merged pull requests into the repository conventions PR policy", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("threadlines-git-manager-");
      yield* initRepo(repoDir);
      yield* runGit(repoDir, ["checkout", "-b", "feature/sampled-pr"]);
      const remoteDir = yield* createBareRemote();
      yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
      yield* runGit(repoDir, ["push", "-u", "origin", "feature/sampled-pr"]);
      fs.writeFileSync(path.join(repoDir, "sampled.txt"), "sampled\n");

      let policy: TextGenerationPolicy | undefined;
      const { manager } = yield* makeManager({
        ghScenario: {
          // @effect-diagnostics-next-line preferSchemaOverJson:off
          mergedPrSamples: JSON.stringify([
            {
              title: "Point report list at moved reports",
              body: "Reports moved, so the list linked to nothing.",
              author: { login: "badcuban", is_bot: false },
            },
          ]),
        },
        textGeneration: {
          generatePrContent: (input) =>
            Effect.sync(() => {
              policy = input.policy;
              return { title: "Add sampled file", body: "Adds the sampled file." };
            }),
        },
      });

      const result = yield* runStackedAction(manager, { cwd: repoDir, action: "commit_push_pr" });

      expect(result.pr.status).toBe("created");
      expect(policy?.kind).toBe("repo_conventions");
      expect(policy?.changeRequestInstructions).toContain(
        "Recent merged pull requests from this repository:",
      );
      expect(policy?.changeRequestInstructions).toContain(
        "Title: Point report list at moved reports",
      );
      expect(policy?.changeRequestInstructions).toContain(
        "Reports moved, so the list linked to nothing.",
      );
    }),
  );

  it.effect("passes custom writing instructions through as the policy", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("threadlines-git-manager-");
      yield* initRepo(repoDir);
      fs.writeFileSync(path.join(repoDir, "custom.txt"), "custom\n");

      let policy: TextGenerationPolicy | undefined;
      const { manager } = yield* makeManager({
        settings: {
          sourceControlWritingStyle: {
            mode: "custom",
            customInstructions: "Always mention the affected package.",
          },
        },
        textGeneration: {
          generateCommitMessage: (input) =>
            Effect.sync(() => {
              policy = input.policy;
              return { subject: "Add custom file", body: "" };
            }),
        },
      });

      yield* runStackedAction(manager, { cwd: repoDir, action: "commit" });

      expect(policy?.kind).toBe("custom");
      expect(policy?.commitInstructions).toBe("Always mention the affected package.");
      expect(policy?.changeRequestInstructions).toBe("Always mention the affected package.");
    }),
  );

  it.effect("commits only selected files when filePaths is provided", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("threadlines-git-manager-");
      yield* initRepo(repoDir);
      fs.writeFileSync(path.join(repoDir, "a.txt"), "file a\n");
      fs.writeFileSync(path.join(repoDir, "b.txt"), "file b\n");

      const { manager } = yield* makeManager();
      const result = yield* runStackedAction(manager, {
        cwd: repoDir,
        action: "commit",
        filePaths: ["a.txt"],
      });

      expect(result.commit.status).toBe("created");

      // b.txt should remain in the working tree
      const statusStdout = yield* runGit(repoDir, ["status", "--porcelain"]).pipe(
        Effect.map((r) => r.stdout),
      );
      expect(statusStdout).toContain("b.txt");
      expect(statusStdout).not.toContain("a.txt");
    }),
  );

  it.effect("does not stage files when generated commit message fails", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("threadlines-git-manager-");
      yield* initRepo(repoDir);
      fs.writeFileSync(path.join(repoDir, "staged.txt"), "already staged\n");
      yield* runGit(repoDir, ["add", "staged.txt"]);
      fs.writeFileSync(path.join(repoDir, "selected.txt"), "selected\n");

      const { manager } = yield* makeManager({
        textGeneration: {
          generateCommitMessage: () =>
            Effect.fail(
              new TextGenerationError({
                operation: "generateCommitMessage",
                detail: "generation failed",
              }),
            ),
        },
      });

      const errorMessage = yield* runStackedAction(manager, {
        cwd: repoDir,
        action: "commit",
        filePaths: ["selected.txt"],
      }).pipe(
        Effect.flip,
        Effect.map((error) => error.message),
      );

      expect(errorMessage.length).toBeGreaterThan(0);
      const staged = yield* runGit(repoDir, ["diff", "--cached", "--name-only"]).pipe(
        Effect.map((result) => result.stdout.trim()),
      );
      expect(staged).toBe("staged.txt");
      const status = yield* runGit(repoDir, ["status", "--porcelain"]).pipe(
        Effect.map((result) => result.stdout),
      );
      expect(status).toContain("A  staged.txt");
      expect(status).toContain("?? selected.txt");
    }),
  );

  it.effect("restores the previous index when a selected-file commit hook fails", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("threadlines-git-manager-");
      yield* initRepo(repoDir);
      fs.writeFileSync(path.join(repoDir, "staged.txt"), "already staged\n");
      yield* runGit(repoDir, ["add", "staged.txt"]);
      fs.writeFileSync(path.join(repoDir, "selected.txt"), "selected\n");
      fs.writeFileSync(
        path.join(repoDir, ".git", "hooks", "pre-commit"),
        '#!/bin/sh\necho "hook: fail" >&2\nexit 1\n',
        { mode: 0o755 },
      );

      const { manager } = yield* makeManager();
      const errorMessage = yield* runStackedAction(manager, {
        cwd: repoDir,
        action: "commit",
        filePaths: ["selected.txt"],
      }).pipe(
        Effect.flip,
        Effect.map((error) => error.message),
      );

      expect(errorMessage).toContain("hook: fail");
      const staged = yield* runGit(repoDir, ["diff", "--cached", "--name-only"]).pipe(
        Effect.map((result) => result.stdout.trim()),
      );
      expect(staged).toBe("staged.txt");
      const status = yield* runGit(repoDir, ["status", "--porcelain"]).pipe(
        Effect.map((result) => result.stdout),
      );
      expect(status).toContain("A  staged.txt");
      expect(status).toContain("?? selected.txt");
    }),
  );

  it.effect("creates feature branch, commits, and pushes with featureBranch option", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("threadlines-git-manager-");
      yield* initRepo(repoDir);
      const remoteDir = yield* createBareRemote();
      yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
      yield* runGit(repoDir, ["push", "-u", "origin", "main"]);
      fs.writeFileSync(path.join(repoDir, "README.md"), "hello\nfeature-branch\n");
      let generatedCount = 0;

      const { manager } = yield* makeManager({
        textGeneration: {
          generateCommitMessage: (input) =>
            Effect.sync(() => {
              generatedCount += 1;
              return {
                subject: "Implement stacked git actions",
                body: "",
                ...(input.includeBranch ? { branch: "feature/implement-stacked-git-actions" } : {}),
              };
            }),
        },
      });
      const result = yield* runStackedAction(manager, {
        cwd: repoDir,
        action: "commit_push",
        featureBranch: true,
      });

      expect(result.branch.status).toBe("created");
      expect(result.branch.name).toBe("feature/implement-stacked-git-actions");
      expect(result.commit.status).toBe("created");
      expect(result.push.status).toBe("pushed");
      expect(result.toast).toMatchObject({
        description: "Implement stacked git actions",
        cta: {
          kind: "run_action",
          label: "Create PR",
          action: {
            kind: "create_pr",
          },
        },
      });
      expect(result.toast.title).toMatch(
        /^Pushed [0-9a-f]{7} to origin\/feature\/implement-stacked-git-actions$/,
      );
      expect(
        yield* runGit(repoDir, ["rev-parse", "--abbrev-ref", "HEAD"]).pipe(
          Effect.map((result) => result.stdout.trim()),
        ),
      ).toBe("feature/implement-stacked-git-actions");

      const mainSha = yield* runGit(repoDir, ["rev-parse", "main"]).pipe(
        Effect.map((r) => r.stdout.trim()),
      );
      const mergeBase = yield* runGit(repoDir, ["merge-base", "main", "HEAD"]).pipe(
        Effect.map((r) => r.stdout.trim()),
      );
      expect(mergeBase).toBe(mainSha);
      expect(generatedCount).toBe(1);
    }),
  );

  it.effect("featureBranch uses custom commit message and derives branch name", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("threadlines-git-manager-");
      yield* initRepo(repoDir);
      fs.writeFileSync(path.join(repoDir, "README.md"), "hello\ncustom-feature\n");
      let generatedCount = 0;

      const { manager } = yield* makeManager({
        textGeneration: {
          generateCommitMessage: (input) =>
            Effect.sync(() => {
              generatedCount += 1;
              return {
                subject: "unused",
                body: "",
                ...(input.includeBranch ? { branch: "feature/unused" } : {}),
              };
            }),
        },
      });
      const result = yield* runStackedAction(manager, {
        cwd: repoDir,
        action: "commit",
        featureBranch: true,
        commitMessage: "feat: custom summary line\n\n- details from user",
      });

      expect(result.branch.status).toBe("created");
      expect(result.branch.name).toBe("feature/feat-custom-summary-line");
      expect(result.commit.status).toBe("created");
      expect(result.commit.subject).toBe("feat: custom summary line");
      expect(generatedCount).toBe(0);

      const mainSha = yield* runGit(repoDir, ["rev-parse", "main"]).pipe(
        Effect.map((r) => r.stdout.trim()),
      );
      const mergeBase = yield* runGit(repoDir, ["merge-base", "main", result.branch.name!]).pipe(
        Effect.map((r) => r.stdout.trim()),
      );
      expect(mergeBase).toBe(mainSha);
    }),
  );

  it.effect("featureBranch applies configured sourceControlBranchPrefix", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("threadlines-git-manager-");
      yield* initRepo(repoDir);
      fs.writeFileSync(path.join(repoDir, "README.md"), "hello\nprefixed-feature\n");

      const { manager } = yield* makeManager({
        settings: { sourceControlBranchPrefix: "will/" },
      });
      const result = yield* runStackedAction(manager, {
        cwd: repoDir,
        action: "commit",
        featureBranch: true,
        commitMessage: "feat: custom summary line",
      });

      expect(result.branch.status).toBe("created");
      expect(result.branch.name).toBe("will/feat-custom-summary-line");
    }),
  );

  it.effect("skips commit when there are no uncommitted changes", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("threadlines-git-manager-");
      yield* initRepo(repoDir);

      const { manager } = yield* makeManager();
      const result = yield* runStackedAction(manager, {
        cwd: repoDir,
        action: "commit",
      });

      expect(result.branch.status).toBe("skipped_not_requested");
      expect(result.commit.status).toBe("skipped_no_changes");
      expect(result.push.status).toBe("skipped_not_requested");
      expect(result.pr.status).toBe("skipped_not_requested");
    }),
  );

  it.effect("featureBranch returns error when worktree is clean", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("threadlines-git-manager-");
      yield* initRepo(repoDir);

      const { manager } = yield* makeManager();
      const errorMessage = yield* runStackedAction(manager, {
        cwd: repoDir,
        action: "commit",
        featureBranch: true,
      }).pipe(
        Effect.flip,
        Effect.map((error) => error.message),
      );

      expect(errorMessage).toContain("no changes to commit");
    }),
  );

  it.effect("commits and pushes with upstream auto-setup when needed", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("threadlines-git-manager-");
      yield* initRepo(repoDir);
      yield* runGit(repoDir, ["checkout", "-b", "feature/stacked-flow"]);
      const remoteDir = yield* createBareRemote();
      yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
      fs.writeFileSync(path.join(repoDir, "feature.txt"), "feature\n");

      const { manager } = yield* makeManager();
      const result = yield* runStackedAction(manager, {
        cwd: repoDir,
        action: "commit_push",
      });

      expect(result.branch.status).toBe("skipped_not_requested");
      expect(result.commit.status).toBe("created");
      expect(result.push.status).toBe("pushed");
      expect(result.push.setUpstream).toBe(true);
      expect(
        yield* runGit(repoDir, ["rev-parse", "--abbrev-ref", "@{upstream}"]).pipe(
          Effect.map((result) => result.stdout.trim()),
        ),
      ).toBe("origin/feature/stacked-flow");
    }),
  );

  it.effect(
    "pushes and creates PR from a no-upstream branch when local commits are ahead of base",
    () =>
      Effect.gen(function* () {
        const repoDir = yield* makeTempDir("threadlines-git-manager-");
        yield* initRepo(repoDir);
        yield* runGit(repoDir, ["checkout", "-b", "feature/no-upstream-pr"]);
        const remoteDir = yield* createBareRemote();
        yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
        fs.writeFileSync(path.join(repoDir, "feature.txt"), "feature\n");

        const { manager, ghCalls } = yield* makeManager({
          ghScenario: {
            prListSequence: [
              "[]",
              // @effect-diagnostics-next-line preferSchemaOverJson:off
              JSON.stringify([
                {
                  number: 77,
                  title: "Add no-upstream PR flow",
                  url: "https://github.com/pingdotgg/codething-mvp/pull/77",
                  baseRefName: "main",
                  headRefName: "feature/no-upstream-pr",
                },
              ]),
            ],
          },
        });

        const result = yield* runStackedAction(manager, {
          cwd: repoDir,
          action: "commit_push_pr",
        });

        expect(result.branch.status).toBe("skipped_not_requested");
        expect(result.commit.status).toBe("created");
        expect(result.push.status).toBe("pushed");
        expect(result.push.setUpstream).toBe(true);
        expect(result.pr.status).toBe("created");
        expect(
          yield* runGit(repoDir, ["rev-parse", "--abbrev-ref", "@{upstream}"]).pipe(
            Effect.map((result) => result.stdout.trim()),
          ),
        ).toBe("origin/feature/no-upstream-pr");
        expect(
          ghCalls.some((call) =>
            call.includes("pr create --base main --head feature/no-upstream-pr"),
          ),
        ).toBe(true);
      }),
  );

  it.effect("skips push when branch is already up to date", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("threadlines-git-manager-");
      yield* initRepo(repoDir);
      yield* runGit(repoDir, ["checkout", "-b", "feature/up-to-date"]);
      const remoteDir = yield* createBareRemote();
      yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
      yield* runGit(repoDir, ["push", "-u", "origin", "feature/up-to-date"]);

      const { manager } = yield* makeManager();
      const result = yield* runStackedAction(manager, {
        cwd: repoDir,
        action: "commit_push",
      });

      expect(result.branch.status).toBe("skipped_not_requested");
      expect(result.commit.status).toBe("skipped_no_changes");
      expect(result.push.status).toBe("skipped_up_to_date");
    }),
  );

  it.effect("pushes existing clean commits without rerunning commit logic", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("threadlines-git-manager-");
      yield* initRepo(repoDir);
      yield* runGit(repoDir, ["checkout", "-b", "feature/push-only"]);
      const remoteDir = yield* createBareRemote();
      yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
      fs.writeFileSync(path.join(repoDir, "push-only.txt"), "push only\n");
      yield* runGit(repoDir, ["add", "push-only.txt"]);
      yield* runGit(repoDir, ["commit", "-m", "Push only branch"]);

      const { manager } = yield* makeManager();
      const result = yield* runStackedAction(manager, {
        cwd: repoDir,
        action: "push",
      });

      expect(result.commit.status).toBe("skipped_not_requested");
      expect(result.push.status).toBe("pushed");
      expect(result.pr.status).toBe("skipped_not_requested");
      expect(
        yield* runGit(repoDir, ["rev-parse", "--abbrev-ref", "@{upstream}"]).pipe(
          Effect.map((output) => output.stdout.trim()),
        ),
      ).toBe("origin/feature/push-only");
    }),
  );

  it.effect("pushes existing commits without committing dirty worktree changes", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("threadlines-git-manager-");
      yield* initRepo(repoDir);
      yield* runGit(repoDir, ["checkout", "-b", "feature/push-dirty"]);
      const remoteDir = yield* createBareRemote();
      yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
      fs.writeFileSync(path.join(repoDir, "push-dirty.txt"), "push dirty\n");
      yield* runGit(repoDir, ["add", "push-dirty.txt"]);
      yield* runGit(repoDir, ["commit", "-m", "Push dirty branch"]);
      fs.mkdirSync(path.join(repoDir, ".vercel"));
      fs.writeFileSync(path.join(repoDir, ".vercel", "project.json"), "{}\n");

      const { manager } = yield* makeManager();
      const result = yield* runStackedAction(manager, {
        cwd: repoDir,
        action: "push",
      });

      expect(result.commit.status).toBe("skipped_not_requested");
      expect(result.push.status).toBe("pushed");
      expect(result.pr.status).toBe("skipped_not_requested");
      expect(
        yield* runGit(repoDir, ["status", "--porcelain"]).pipe(
          Effect.map((output) => output.stdout.trim()),
        ),
      ).toContain("?? .vercel/");
      expect(
        yield* runGit(remoteDir, ["log", "-1", "--pretty=%s", "feature/push-dirty"]).pipe(
          Effect.map((output) => output.stdout.trim()),
        ),
      ).toBe("Push dirty branch");
    }),
  );

  it.effect("starts a feature branch with the first commit of a repository", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("threadlines-git-manager-");
      yield* runGit(repoDir, ["init", "--initial-branch=main"]);
      yield* runGit(repoDir, ["config", "user.email", "test@example.com"]);
      yield* runGit(repoDir, ["config", "user.name", "Test User"]);
      yield* runGit(repoDir, ["config", "commit.gpgsign", "false"]);
      const remoteDir = yield* createBareRemote();
      yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
      fs.writeFileSync(path.join(repoDir, "first.txt"), "first\n");

      const { manager } = yield* makeManager();
      const result = yield* runStackedAction(manager, {
        cwd: repoDir,
        action: "commit_push",
        featureBranch: true,
        commitMessage: "First commit",
      });

      expect(result.branch.status).toBe("created");
      expect(result.push.status).toBe("pushed");
      expect(
        (yield* runGit(remoteDir, ["log", "-1", "--pretty=%s", result.branch.name!])).stdout.trim(),
      ).toBe("First commit");
    }),
  );

  it.effect("create_pr pushes a clean branch before creating the PR when needed", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("threadlines-git-manager-");
      yield* initRepo(repoDir);
      yield* runGit(repoDir, ["checkout", "-b", "feature/create-pr-only"]);
      const remoteDir = yield* createBareRemote();
      yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
      fs.writeFileSync(path.join(repoDir, "create-pr-only.txt"), "create pr\n");
      yield* runGit(repoDir, ["add", "create-pr-only.txt"]);
      yield* runGit(repoDir, ["commit", "-m", "Create PR only branch"]);

      const { manager, ghCalls } = yield* makeManager({
        ghScenario: {
          prListSequence: [
            "[]",
            // @effect-diagnostics-next-line preferSchemaOverJson:off
            JSON.stringify([
              {
                number: 303,
                title: "Create PR only branch",
                url: "https://github.com/pingdotgg/codething-mvp/pull/303",
                baseRefName: "main",
                headRefName: "feature/create-pr-only",
              },
            ]),
          ],
        },
      });

      const result = yield* runStackedAction(manager, {
        cwd: repoDir,
        action: "create_pr",
      });

      expect(result.commit.status).toBe("skipped_not_requested");
      expect(result.push.status).toBe("pushed");
      expect(result.push.setUpstream).toBe(true);
      expect(result.pr.status).toBe("created");
      expect(result.pr.number).toBe(303);
      expect(
        ghCalls.some((call) =>
          call.includes("pr create --base main --head feature/create-pr-only"),
        ),
      ).toBe(true);
    }),
  );

  it.effect("passes the committed PR template to generation only while the toggle is on", () =>
    Effect.gen(function* () {
      const prepareRepo = Effect.fn("prepareTemplateRepo")(function* (branch: string) {
        const repoDir = yield* makeTempDir("threadlines-git-manager-");
        yield* initRepo(repoDir);
        fs.mkdirSync(path.join(repoDir, ".github"), { recursive: true });
        fs.writeFileSync(
          path.join(repoDir, ".github", "pull_request_template.md"),
          "## What changed\n\n## Rollback plan\n",
        );
        yield* runGit(repoDir, ["add", ".github/pull_request_template.md"]);
        yield* runGit(repoDir, ["commit", "-m", "Add PR template"]);
        yield* runGit(repoDir, ["checkout", "-b", branch]);
        const remoteDir = yield* createBareRemote();
        yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
        fs.writeFileSync(path.join(repoDir, `${branch.split("/")[1]}.txt`), "change\n");
        yield* runGit(repoDir, ["add", "."]);
        yield* runGit(repoDir, ["commit", "-m", "Make a change"]);
        return repoDir;
      });

      const ghScenario: FakeGhScenario = {
        prListSequence: [
          "[]",
          // @effect-diagnostics-next-line preferSchemaOverJson:off
          JSON.stringify([
            {
              number: 505,
              title: "Make a change",
              url: "https://github.com/pingdotgg/codething-mvp/pull/505",
              baseRefName: "main",
              headRefName: "feature/with-template",
            },
          ]),
        ],
      };

      let templateWhenEnabled: string | undefined;
      const enabledRepoDir = yield* prepareRepo("feature/with-template");
      const enabled = yield* makeManager({
        ghScenario,
        textGeneration: {
          generatePrContent: (input) =>
            Effect.sync(() => {
              templateWhenEnabled = input.prTemplate;
              return { title: "Make a change", body: "## What changed\n- change" };
            }),
        },
      });
      yield* runStackedAction(enabled.manager, { cwd: enabledRepoDir, action: "create_pr" });

      expect(templateWhenEnabled).toContain("## What changed");
      expect(templateWhenEnabled).toContain("## Rollback plan");

      let templateWhenDisabled: string | undefined = "unset";
      const disabledRepoDir = yield* prepareRepo("feature/no-template");
      const disabled = yield* makeManager({
        ghScenario: {
          prListSequence: [
            "[]",
            // @effect-diagnostics-next-line preferSchemaOverJson:off
            JSON.stringify([
              {
                number: 506,
                title: "Make a change",
                url: "https://github.com/pingdotgg/codething-mvp/pull/506",
                baseRefName: "main",
                headRefName: "feature/no-template",
              },
            ]),
          ],
        },
        settings: { sourceControlWritingStyle: { followPrTemplates: false } },
        textGeneration: {
          generatePrContent: (input) =>
            Effect.sync(() => {
              templateWhenDisabled = input.prTemplate;
              return { title: "Make a change", body: "## Summary\n- change" };
            }),
        },
      });
      yield* runStackedAction(disabled.manager, { cwd: disabledRepoDir, action: "create_pr" });

      expect(templateWhenDisabled).toBeUndefined();
    }),
  );

  it.effect("create_pr falls back to main when source control provider detection fails", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("threadlines-git-manager-");
      yield* initRepo(repoDir);
      yield* runGit(repoDir, ["checkout", "-b", "feature/provider-fallback"]);
      fs.writeFileSync(path.join(repoDir, "provider-fallback.txt"), "fallback\n");
      yield* runGit(repoDir, ["add", "provider-fallback.txt"]);
      yield* runGit(repoDir, ["commit", "-m", "Provider fallback"]);
      const remoteDir = yield* createBareRemote();
      yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);

      const { manager, ghCalls } = yield* makeManager({
        ghScenario: {
          prListSequence: [
            "[]",
            // @effect-diagnostics-next-line preferSchemaOverJson:off
            JSON.stringify([
              {
                number: 404,
                title: "Provider fallback",
                url: "https://github.com/pingdotgg/codething-mvp/pull/404",
                baseRefName: "main",
                headRefName: "feature/provider-fallback",
              },
            ]),
          ],
        },
      });

      const result = yield* runStackedAction(manager, {
        cwd: repoDir,
        action: "create_pr",
      });

      expect(result.pr.status).toBe("created");
      expect(result.pr.number).toBe(404);
      expect(
        ghCalls.some((call) =>
          call.includes("pr create --base main --head feature/provider-fallback"),
        ),
      ).toBe(true);
    }),
  );

  it.effect("returns existing PR metadata for commit/push/pr action", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("threadlines-git-manager-");
      yield* initRepo(repoDir);
      yield* runGit(repoDir, ["checkout", "-b", "feature/existing-pr"]);
      const remoteDir = yield* createBareRemote();
      yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
      yield* runGit(repoDir, ["push", "-u", "origin", "feature/existing-pr"]);

      const { manager, ghCalls } = yield* makeManager({
        ghScenario: {
          prListSequence: [
            // @effect-diagnostics-next-line preferSchemaOverJson:off
            JSON.stringify([
              {
                number: 42,
                title: "Existing PR",
                url: "https://github.com/pingdotgg/codething-mvp/pull/42",
                baseRefName: "main",
                headRefName: "feature/existing-pr",
              },
            ]),
          ],
        },
      });
      const result = yield* runStackedAction(manager, {
        cwd: repoDir,
        action: "commit_push_pr",
      });

      expect(result.branch.status).toBe("skipped_not_requested");
      expect(result.pr.status).toBe("opened_existing");
      expect(result.pr.number).toBe(42);
      expect(result.toast).toEqual({
        title: "Opened PR #42",
        description: "Existing PR",
        cta: {
          kind: "open_pr",
          label: "View PR",
          url: "https://github.com/pingdotgg/codething-mvp/pull/42",
        },
      });
      expect(ghCalls.some((call) => call.startsWith("pr view "))).toBe(false);
    }),
  );

  it.effect(
    "returns existing cross-repo PR metadata using the fork owner selector",
    () =>
      Effect.gen(function* () {
        const repoDir = yield* makeTempDir("threadlines-git-manager-");
        yield* initRepo(repoDir);
        yield* runGit(repoDir, ["checkout", "-b", "statemachine"]);
        const forkDir = yield* createBareRemote();
        yield* runGit(repoDir, ["remote", "add", "fork-seed", forkDir]);
        yield* runGit(repoDir, ["push", "-u", "fork-seed", "statemachine"]);
        yield* configureVisibleRemoteUrlWithLocalRewrite(
          repoDir,
          "fork-seed",
          "git@github.com:octocat/codething-mvp.git",
          forkDir,
        );

        const { manager, ghCalls } = yield* makeManager({
          ghScenario: {
            prListSequence: [
              // @effect-diagnostics-next-line preferSchemaOverJson:off
              JSON.stringify([]),
              // @effect-diagnostics-next-line preferSchemaOverJson:off
              JSON.stringify([
                {
                  number: 142,
                  title: "Existing fork PR",
                  url: "https://github.com/pingdotgg/codething-mvp/pull/142",
                  baseRefName: "main",
                  headRefName: "statemachine",
                  state: "OPEN",
                  isCrossRepository: true,
                  headRepository: {
                    nameWithOwner: "octocat/codething-mvp",
                  },
                  headRepositoryOwner: {
                    login: "octocat",
                  },
                },
              ]),
            ],
          },
        });

        const result = yield* runStackedAction(manager, {
          cwd: repoDir,
          action: "commit_push_pr",
        });

        expect(result.pr.status).toBe("opened_existing");
        expect(result.pr.number).toBe(142);
        expect(
          ghCalls.some((call) =>
            call.includes("pr list --head octocat:statemachine --state open --limit 1"),
          ),
        ).toBe(true);
        expect(ghCalls.some((call) => call.startsWith("pr create "))).toBe(false);
      }),
    12_000,
  );

  it.effect(
    "returns the correct existing PR when a slash remote checks out to a synthetic local alias",
    () =>
      Effect.gen(function* () {
        const repoDir = yield* makeTempDir("threadlines-git-manager-");
        yield* initRepo(repoDir);
        const originDir = yield* createBareRemote();
        const upstreamDir = yield* createBareRemote();
        yield* configureRemote(repoDir, "origin", originDir, "origin");
        yield* configureRemote(repoDir, "my-org/upstream", upstreamDir, "my-org/upstream");

        yield* runGit(repoDir, ["checkout", "-b", "effect-atom"]);
        yield* runGit(repoDir, ["push", "-u", "origin", "effect-atom"]);
        yield* runGit(repoDir, ["push", "-u", "my-org/upstream", "effect-atom"]);
        yield* configureVisibleRemoteUrlWithLocalRewrite(
          repoDir,
          "origin",
          "git@github.com:pingdotgg/codething-mvp.git",
          originDir,
        );
        yield* runGit(repoDir, ["config", "remote.origin.pushurl", originDir]);
        yield* configureVisibleRemoteUrlWithLocalRewrite(
          repoDir,
          "my-org/upstream",
          "ssh://git@github.com/pingdotgg/codething-mvp.git",
          upstreamDir,
        );
        yield* runGit(repoDir, ["config", "remote.my-org/upstream.pushurl", upstreamDir]);
        yield* runGit(repoDir, ["checkout", "main"]);
        yield* runGit(repoDir, ["branch", "-D", "effect-atom"]);
        yield* runGit(repoDir, ["checkout", "--track", "my-org/upstream/effect-atom"]);
        fs.writeFileSync(path.join(repoDir, "changes.txt"), "change\n");
        yield* runGit(repoDir, ["add", "changes.txt"]);
        yield* runGit(repoDir, ["commit", "-m", "Feature commit"]);

        const { manager, ghCalls } = yield* makeManager({
          ghScenario: {
            prListByHeadSelector: {
              // @effect-diagnostics-next-line preferSchemaOverJson:off
              "effect-atom": JSON.stringify([
                {
                  number: 1618,
                  title: "Correct PR",
                  url: "https://github.com/pingdotgg/t3code/pull/1618",
                  baseRefName: "main",
                  headRefName: "effect-atom",
                },
              ]),
              // @effect-diagnostics-next-line preferSchemaOverJson:off
              "upstream/effect-atom": JSON.stringify([
                {
                  number: 1518,
                  title: "Wrong PR",
                  url: "https://github.com/pingdotgg/t3code/pull/1518",
                  baseRefName: "main",
                  headRefName: "upstream/effect-atom",
                },
              ]),
              // @effect-diagnostics-next-line preferSchemaOverJson:off
              "pingdotgg:effect-atom": JSON.stringify([]),
              // @effect-diagnostics-next-line preferSchemaOverJson:off
              "my-org/upstream:effect-atom": JSON.stringify([]),
              // @effect-diagnostics-next-line preferSchemaOverJson:off
              "pingdotgg:upstream/effect-atom": JSON.stringify([
                {
                  number: 1518,
                  title: "Wrong PR",
                  url: "https://github.com/pingdotgg/t3code/pull/1518",
                  baseRefName: "main",
                  headRefName: "upstream/effect-atom",
                },
              ]),
              // @effect-diagnostics-next-line preferSchemaOverJson:off
              "my-org/upstream:upstream/effect-atom": JSON.stringify([
                {
                  number: 1518,
                  title: "Wrong PR",
                  url: "https://github.com/pingdotgg/t3code/pull/1518",
                  baseRefName: "main",
                  headRefName: "upstream/effect-atom",
                },
              ]),
            },
          },
        });

        const result = yield* runStackedAction(manager, {
          cwd: repoDir,
          action: "commit_push_pr",
        });

        expect(result.pr.status).toBe("opened_existing");
        expect(result.pr.number).toBe(1618);
        expect(ghCalls.some((call) => call.includes("pr list --head upstream/effect-atom "))).toBe(
          false,
        );
      }),
    20_000,
  );

  it.effect(
    "prefers owner-qualified selectors before bare branch names for cross-repo PRs",
    () =>
      Effect.gen(function* () {
        const repoDir = yield* makeTempDir("threadlines-git-manager-");
        yield* initRepo(repoDir);
        yield* runGit(repoDir, ["checkout", "-b", "statemachine"]);
        const forkDir = yield* createBareRemote();
        yield* runGit(repoDir, ["remote", "add", "fork-seed", forkDir]);
        yield* runGit(repoDir, ["push", "-u", "fork-seed", "statemachine"]);
        yield* runGit(repoDir, ["checkout", "-b", "threadlines/pr-142/statemachine"]);
        yield* runGit(repoDir, ["branch", "--set-upstream-to", "fork-seed/statemachine"]);
        yield* configureVisibleRemoteUrlWithLocalRewrite(
          repoDir,
          "fork-seed",
          "git@github.com:octocat/codething-mvp.git",
          forkDir,
        );

        const { manager, ghCalls } = yield* makeManager({
          ghScenario: {
            prListByHeadSelector: {
              // @effect-diagnostics-next-line preferSchemaOverJson:off
              "threadlines/pr-142/statemachine": JSON.stringify([]),
              // @effect-diagnostics-next-line preferSchemaOverJson:off
              statemachine: JSON.stringify([
                {
                  number: 41,
                  title: "Unrelated same-repo PR",
                  url: "https://github.com/pingdotgg/codething-mvp/pull/41",
                  baseRefName: "main",
                  headRefName: "statemachine",
                },
              ]),
              // @effect-diagnostics-next-line preferSchemaOverJson:off
              "octocat:statemachine": JSON.stringify([
                {
                  number: 142,
                  title: "Existing fork PR",
                  url: "https://github.com/pingdotgg/codething-mvp/pull/142",
                  baseRefName: "main",
                  headRefName: "statemachine",
                  state: "OPEN",
                  isCrossRepository: true,
                  headRepository: {
                    nameWithOwner: "octocat/codething-mvp",
                  },
                  headRepositoryOwner: {
                    login: "octocat",
                  },
                },
              ]),
              // @effect-diagnostics-next-line preferSchemaOverJson:off
              "fork-seed:statemachine": JSON.stringify([]),
            },
          },
        });

        const result = yield* runStackedAction(manager, {
          cwd: repoDir,
          action: "commit_push_pr",
        });

        expect(result.pr.status).toBe("opened_existing");
        expect(result.pr.number).toBe(142);

        const ownerSelectorCallIndex = ghCalls.findIndex((call) =>
          call.includes("pr list --head octocat:statemachine --state open --limit 1"),
        );
        expect(ownerSelectorCallIndex).toBeGreaterThanOrEqual(0);
        expect(ghCalls.some((call) => call.startsWith("pr create "))).toBe(false);
      }),
    12_000,
  );

  it.effect(
    "stops probing head selectors after finding an existing PR",
    () =>
      Effect.gen(function* () {
        const repoDir = yield* makeTempDir("threadlines-git-manager-");
        yield* initRepo(repoDir);
        yield* runGit(repoDir, ["checkout", "-b", "statemachine"]);
        const forkDir = yield* createBareRemote();
        yield* runGit(repoDir, ["remote", "add", "fork-seed", forkDir]);
        yield* runGit(repoDir, ["push", "-u", "fork-seed", "statemachine"]);
        yield* runGit(repoDir, ["checkout", "-b", "threadlines/pr-142/statemachine"]);
        yield* runGit(repoDir, ["branch", "--set-upstream-to", "fork-seed/statemachine"]);
        yield* configureVisibleRemoteUrlWithLocalRewrite(
          repoDir,
          "fork-seed",
          "git@github.com:octocat/codething-mvp.git",
          forkDir,
        );

        const { manager, ghCalls } = yield* makeManager({
          ghScenario: {
            prListByHeadSelector: {
              // @effect-diagnostics-next-line preferSchemaOverJson:off
              "octocat:statemachine": JSON.stringify([
                {
                  number: 142,
                  title: "Existing fork PR",
                  url: "https://github.com/pingdotgg/codething-mvp/pull/142",
                  baseRefName: "main",
                  headRefName: "statemachine",
                  state: "OPEN",
                  isCrossRepository: true,
                  headRepository: {
                    nameWithOwner: "octocat/codething-mvp",
                  },
                  headRepositoryOwner: {
                    login: "octocat",
                  },
                },
              ]),
              // @effect-diagnostics-next-line preferSchemaOverJson:off
              "fork-seed:statemachine": JSON.stringify([]),
              // @effect-diagnostics-next-line preferSchemaOverJson:off
              "threadlines/pr-142/statemachine": JSON.stringify([]),
              // @effect-diagnostics-next-line preferSchemaOverJson:off
              statemachine: JSON.stringify([]),
            },
          },
        });

        const result = yield* runStackedAction(manager, {
          cwd: repoDir,
          action: "commit_push_pr",
        });

        expect(result.pr.status).toBe("opened_existing");
        expect(result.pr.number).toBe(142);

        const openLookupCalls = ghCalls.filter((call) => call.includes("--state open --limit 1"));
        expect(openLookupCalls).toHaveLength(1);
        expect(openLookupCalls[0]).toContain(
          "pr list --head octocat:statemachine --state open --limit 1",
        );
      }),
    12_000,
  );

  it.effect("creates PR when one does not already exist", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("threadlines-git-manager-");
      yield* initRepo(repoDir);
      yield* runGit(repoDir, ["checkout", "-b", "feature-create-pr"]);
      const remoteDir = yield* createBareRemote();
      yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
      fs.writeFileSync(path.join(repoDir, "changes.txt"), "change\n");
      yield* runGit(repoDir, ["add", "changes.txt"]);
      yield* runGit(repoDir, ["commit", "-m", "Feature commit"]);
      yield* runGit(repoDir, ["push", "-u", "origin", "feature-create-pr"]);
      yield* runGit(repoDir, ["config", "branch.feature-create-pr.gh-merge-base", "main"]);

      const { manager, ghCalls } = yield* makeManager({
        ghScenario: {
          prListSequence: [
            "[]",
            // @effect-diagnostics-next-line preferSchemaOverJson:off
            JSON.stringify([
              {
                number: 88,
                title: "Add stacked git actions",
                url: "https://github.com/pingdotgg/codething-mvp/pull/88",
                baseRefName: "main",
                headRefName: "feature-create-pr",
              },
            ]),
          ],
        },
      });
      const result = yield* runStackedAction(manager, {
        cwd: repoDir,
        action: "commit_push_pr",
      });

      expect(result.branch.status).toBe("skipped_not_requested");
      expect(result.pr.status).toBe("created");
      expect(result.pr.number).toBe(88);
      // Two open-PR lookups plus the repository-wide merged sample for PR style.
      expect(ghCalls.filter((call) => call.startsWith("pr list "))).toHaveLength(3);
      expect(
        ghCalls.some((call) => call.includes("pr create --base main --head feature-create-pr")),
      ).toBe(true);
      expect(ghCalls.some((call) => call.startsWith("pr view "))).toBe(false);
    }),
  );

  it.effect(
    "creates a new PR instead of reusing an unrelated fork PR with the same head branch",
    () =>
      Effect.gen(function* () {
        const repoDir = yield* makeTempDir("threadlines-git-manager-");
        yield* initRepo(repoDir);
        yield* runGit(repoDir, ["checkout", "-b", "feature/no-fork-match"]);
        const remoteDir = yield* createBareRemote();
        yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
        fs.writeFileSync(path.join(repoDir, "changes.txt"), "change\n");
        yield* runGit(repoDir, ["add", "changes.txt"]);
        yield* runGit(repoDir, ["commit", "-m", "Feature commit"]);
        yield* runGit(repoDir, ["push", "-u", "origin", "feature/no-fork-match"]);

        const { manager, ghCalls } = yield* makeManager({
          ghScenario: {
            prListSequence: [
              // @effect-diagnostics-next-line preferSchemaOverJson:off
              JSON.stringify([
                {
                  number: 1661,
                  title: "Fork PR with same branch name",
                  url: "https://github.com/pingdotgg/t3code/pull/1661",
                  baseRefName: "main",
                  headRefName: "feature/no-fork-match",
                  state: "OPEN",
                  isCrossRepository: true,
                  headRepository: {
                    nameWithOwner: "lnieuwenhuis/t3code",
                  },
                  headRepositoryOwner: {
                    login: "lnieuwenhuis",
                  },
                },
              ]),
              // @effect-diagnostics-next-line preferSchemaOverJson:off
              JSON.stringify([
                {
                  number: 188,
                  title: "Add stacked git actions",
                  url: "https://github.com/pingdotgg/codething-mvp/pull/188",
                  baseRefName: "main",
                  headRefName: "feature/no-fork-match",
                  state: "OPEN",
                  isCrossRepository: false,
                },
              ]),
            ],
          },
        });
        const result = yield* runStackedAction(manager, {
          cwd: repoDir,
          action: "commit_push_pr",
        });

        expect(result.pr.status).toBe("created");
        expect(result.pr.number).toBe(188);
        expect(result.toast).toEqual({
          title: "Created PR #188",
          description: "Add stacked git actions",
          cta: {
            kind: "open_pr",
            label: "View PR",
            url: "https://github.com/pingdotgg/codething-mvp/pull/188",
          },
        });
        expect(
          ghCalls.some((call) =>
            call.includes("pr create --base main --head feature/no-fork-match"),
          ),
        ).toBe(true);
      }),
  );

  it.effect("creates cross-repo PRs with the fork owner selector and default base branch", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("threadlines-git-manager-");
      yield* initRepo(repoDir);
      const forkDir = yield* createBareRemote();
      yield* runGit(repoDir, ["remote", "add", "fork-seed", forkDir]);
      yield* runGit(repoDir, ["checkout", "-b", "statemachine"]);
      fs.writeFileSync(path.join(repoDir, "changes.txt"), "change\n");
      yield* runGit(repoDir, ["add", "changes.txt"]);
      yield* runGit(repoDir, ["commit", "-m", "Feature commit"]);
      yield* runGit(repoDir, ["push", "-u", "fork-seed", "statemachine"]);
      yield* runGit(repoDir, ["checkout", "-b", "threadlines/pr-91/statemachine"]);
      yield* runGit(repoDir, ["branch", "--set-upstream-to", "fork-seed/statemachine"]);
      yield* configureVisibleRemoteUrlWithLocalRewrite(
        repoDir,
        "fork-seed",
        "git@github.com:octocat/codething-mvp.git",
        forkDir,
      );

      const { manager, ghCalls } = yield* makeManager({
        ghScenario: {
          prListSequenceByHeadSelector: {
            "octocat:statemachine": [
              // @effect-diagnostics-next-line preferSchemaOverJson:off
              JSON.stringify([]),
              // @effect-diagnostics-next-line preferSchemaOverJson:off
              JSON.stringify([
                {
                  number: 188,
                  title: "Add stacked git actions",
                  url: "https://github.com/pingdotgg/codething-mvp/pull/188",
                  baseRefName: "main",
                  headRefName: "statemachine",
                  state: "OPEN",
                  isCrossRepository: true,
                  headRepository: {
                    nameWithOwner: "octocat/codething-mvp",
                  },
                  headRepositoryOwner: {
                    login: "octocat",
                  },
                },
              ]),
            ],
            // @effect-diagnostics-next-line preferSchemaOverJson:off
            "fork-seed:statemachine": [JSON.stringify([])],
            // @effect-diagnostics-next-line preferSchemaOverJson:off
            statemachine: [JSON.stringify([])],
          },
        },
      });

      const result = yield* runStackedAction(manager, {
        cwd: repoDir,
        action: "commit_push_pr",
      });

      expect(result.pr.status).toBe("created");
      expect(result.pr.number).toBe(188);
      expect(
        ghCalls.some((call) => call.includes("pr create --base main --head octocat:statemachine")),
      ).toBe(true);
      expect(
        ghCalls.some((call) =>
          call.includes("pr create --base statemachine --head octocat:statemachine"),
        ),
      ).toBe(false);
    }),
  );

  it.effect("rejects push/pr actions from detached HEAD", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("threadlines-git-manager-");
      yield* initRepo(repoDir);
      yield* runGit(repoDir, ["checkout", "--detach", "HEAD"]);

      const { manager } = yield* makeManager();
      const errorMessage = yield* runStackedAction(manager, {
        cwd: repoDir,
        action: "commit_push",
      }).pipe(
        Effect.flip,
        Effect.map((error) => error.message),
      );
      expect(errorMessage).toContain("detached HEAD");
    }),
  );

  it.effect("asks for GitHub CLI before it branches, commits or pushes, then works on retry", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("threadlines-git-manager-");
      yield* initRepo(repoDir);
      const remoteDir = yield* createBareRemote();
      yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
      yield* runGit(repoDir, ["push", "-u", "origin", "main"]);
      const head = (yield* runGit(repoDir, ["rev-parse", "HEAD"])).stdout.trim();
      fs.writeFileSync(path.join(repoDir, "README.md"), "changed\n");

      const ghScenario: FakeGhScenario = {
        failWith: new GitHubCliError({
          operation: "execute",
          detail: "GitHub CLI (`gh`) is required but not available on PATH.",
        }),
      };
      const { manager } = yield* makeManager({ ghScenario });
      const reason =
        "GitHub CLI isn't installed. Set it up in Settings, under Source Control, then try again.";

      const prepareError = yield* manager
        .preparePullRequestDraft({ cwd: repoDir, featureBranch: true })
        .pipe(Effect.flip);
      expect(prepareError).toMatchObject({ detail: reason });

      const createPr = runStackedAction(manager, {
        cwd: repoDir,
        action: "commit_push_pr",
        featureBranch: true,
        expectedBranch: "main",
        expectedHeadSha: head,
      });
      expect(yield* createPr.pipe(Effect.flip)).toMatchObject({ detail: reason });
      expect((yield* runGit(repoDir, ["branch", "--show-current"])).stdout.trim()).toBe("main");
      expect((yield* runGit(repoDir, ["rev-parse", "HEAD"])).stdout.trim()).toBe(head);
      expect(
        (yield* runGit(remoteDir, ["branch", "--list"])).stdout.trim().split("\n"),
      ).toHaveLength(1);

      delete ghScenario.failWith;
      ghScenario.prListSequence = [];
      const result = yield* createPr;
      expect(result.branch.status).toBe("created");
      expect(result.push.status).toBe("pushed");
      expect(result.pr.status).toBe("created");
    }),
  );

  it.effect("says to sign in when GitHub CLI is signed out", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("threadlines-git-manager-");
      yield* initRepo(repoDir);
      yield* runGit(repoDir, ["checkout", "-b", "feature/gh-auth"]);
      const remoteDir = yield* createBareRemote();
      yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
      yield* runGit(repoDir, ["push", "-u", "origin", "feature/gh-auth"]);

      const { manager } = yield* makeManager({
        ghScenario: {
          failWith: new GitHubCliError({
            operation: "execute",
            detail: "GitHub CLI is not authenticated. Run `gh auth login` and retry.",
          }),
        },
      });

      const errorMessage = yield* runStackedAction(manager, {
        cwd: repoDir,
        action: "commit_push_pr",
      }).pipe(
        Effect.flip,
        Effect.map((error) => error.message),
      );
      expect(errorMessage).toContain(
        "You aren't signed in to GitHub. Sign in from Settings, under Source Control, then try again.",
      );
    }),
  );

  it.effect("resolves pull requests from #number references", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("threadlines-git-manager-");
      yield* initRepo(repoDir);

      const { manager, ghCalls } = yield* makeManager({
        ghScenario: {
          pullRequest: {
            number: 42,
            title: "Resolve PR",
            url: "https://github.com/pingdotgg/codething-mvp/pull/42",
            baseRefName: "main",
            headRefName: "feature/resolve-pr",
            state: "open",
          },
        },
      });

      const result = yield* resolvePullRequest(manager, {
        cwd: repoDir,
        reference: "#42",
      });

      expect(result.pullRequest).toEqual({
        number: 42,
        title: "Resolve PR",
        url: "https://github.com/pingdotgg/codething-mvp/pull/42",
        baseBranch: "main",
        headBranch: "feature/resolve-pr",
        state: "open",
      });
      expect(ghCalls.some((call) => call.startsWith("pr view 42 "))).toBe(true);
    }),
  );

  it.effect("prepares pull request threads in local mode by checking out the PR branch", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("threadlines-git-manager-");
      yield* initRepo(repoDir);
      yield* runGit(repoDir, ["checkout", "-b", "feature/pr-local"]);
      fs.writeFileSync(path.join(repoDir, "local.txt"), "local\n");
      yield* runGit(repoDir, ["add", "local.txt"]);
      yield* runGit(repoDir, ["commit", "-m", "Local PR branch"]);

      const { manager, ghCalls } = yield* makeManager({
        ghScenario: {
          pullRequest: {
            number: 64,
            title: "Local PR",
            url: "https://github.com/pingdotgg/codething-mvp/pull/64",
            baseRefName: "main",
            headRefName: "feature/pr-local",
            state: "open",
          },
        },
      });

      const result = yield* preparePullRequestThread(manager, {
        cwd: repoDir,
        reference: "#64",
        mode: "local",
      });

      expect(result.branch).toBe("feature/pr-local");
      expect(result.worktreePath).toBeNull();
      const branch = (yield* runGit(repoDir, ["branch", "--show-current"])).stdout.trim();
      expect(branch).toBe("feature/pr-local");
      expect(ghCalls).toContain("pr checkout 64 --force");
    }),
  );

  it.effect(
    "restores same-repository upstream tracking after local PR checkout without a remote ref",
    () =>
      Effect.gen(function* () {
        const repoDir = yield* makeTempDir("threadlines-git-manager-");
        yield* initRepo(repoDir);
        const remoteDir = yield* createBareRemote();
        yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
        yield* runGit(repoDir, ["push", "-u", "origin", "main"]);
        yield* runGit(repoDir, ["checkout", "-b", "feature/pr-local-upstream"]);
        fs.writeFileSync(path.join(repoDir, "upstream.txt"), "upstream\n");
        yield* runGit(repoDir, ["add", "upstream.txt"]);
        yield* runGit(repoDir, ["commit", "-m", "Local upstream PR branch"]);
        yield* runGit(repoDir, ["push", "-u", "origin", "feature/pr-local-upstream"]);
        yield* runGit(repoDir, ["checkout", "main"]);
        yield* runGit(repoDir, ["branch", "-D", "feature/pr-local-upstream"]);
        yield* runGit(repoDir, [
          "update-ref",
          "-d",
          "refs/remotes/origin/feature/pr-local-upstream",
        ]);

        const { manager } = yield* makeManager({
          ghScenario: {
            pullRequest: {
              number: 65,
              title: "Local upstream PR",
              url: "https://github.com/pingdotgg/codething-mvp/pull/65",
              baseRefName: "main",
              headRefName: "feature/pr-local-upstream",
              state: "open",
              isCrossRepository: false,
              headRepositoryNameWithOwner: "pingdotgg/codething-mvp",
              headRepositoryOwnerLogin: "pingdotgg",
            },
            repositoryCloneUrls: {
              "pingdotgg/codething-mvp": {
                url: remoteDir,
                sshUrl: remoteDir,
              },
            },
          },
        });

        const result = yield* preparePullRequestThread(manager, {
          cwd: repoDir,
          reference: "65",
          mode: "local",
        });

        expect(result.worktreePath).toBeNull();
        expect(result.branch).toBe("feature/pr-local-upstream");
        expect(
          (yield* runGit(repoDir, ["rev-parse", "--abbrev-ref", "@{upstream}"])).stdout.trim(),
        ).toBe("origin/feature/pr-local-upstream");
      }),
  );

  it.effect(
    "restores same-repository upstream tracking when provider omits head repository metadata",
    () =>
      Effect.gen(function* () {
        const repoDir = yield* makeTempDir("threadlines-git-manager-");
        yield* initRepo(repoDir);
        const remoteDir = yield* createBareRemote();
        yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
        yield* runGit(repoDir, ["push", "-u", "origin", "main"]);
        yield* runGit(repoDir, ["checkout", "-b", "feature/pr-local-no-head-repo"]);
        fs.writeFileSync(path.join(repoDir, "no-head-repo.txt"), "upstream\n");
        yield* runGit(repoDir, ["add", "no-head-repo.txt"]);
        yield* runGit(repoDir, ["commit", "-m", "Local PR branch without repo metadata"]);
        yield* runGit(repoDir, ["push", "-u", "origin", "feature/pr-local-no-head-repo"]);
        yield* runGit(repoDir, ["checkout", "main"]);
        yield* runGit(repoDir, ["branch", "-D", "feature/pr-local-no-head-repo"]);
        yield* runGit(repoDir, [
          "update-ref",
          "-d",
          "refs/remotes/origin/feature/pr-local-no-head-repo",
        ]);

        const { manager } = yield* makeManager({
          ghScenario: {
            pullRequest: {
              number: 66,
              title: "Local upstream PR without repo metadata",
              url: "https://github.com/pingdotgg/codething-mvp/pull/66",
              baseRefName: "main",
              headRefName: "feature/pr-local-no-head-repo",
              state: "open",
            },
          },
        });

        const result = yield* preparePullRequestThread(manager, {
          cwd: repoDir,
          reference: "66",
          mode: "local",
        });

        expect(result.worktreePath).toBeNull();
        expect(result.branch).toBe("feature/pr-local-no-head-repo");
        expect(
          (yield* runGit(repoDir, ["rev-parse", "--abbrev-ref", "@{upstream}"])).stdout.trim(),
        ).toBe("origin/feature/pr-local-no-head-repo");
      }),
  );

  it.effect("prepares pull request threads in worktree mode on the PR head branch", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("threadlines-git-manager-");
      yield* initRepo(repoDir);
      const remoteDir = yield* createBareRemote();
      yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
      yield* runGit(repoDir, ["push", "-u", "origin", "main"]);
      yield* runGit(repoDir, ["checkout", "-b", "feature/pr-worktree"]);
      fs.writeFileSync(path.join(repoDir, "worktree.txt"), "worktree\n");
      yield* runGit(repoDir, ["add", "worktree.txt"]);
      yield* runGit(repoDir, ["commit", "-m", "PR worktree branch"]);
      yield* runGit(repoDir, ["push", "-u", "origin", "feature/pr-worktree"]);
      yield* runGit(repoDir, ["push", "origin", "HEAD:refs/pull/77/head"]);
      yield* runGit(repoDir, ["checkout", "main"]);

      const { manager } = yield* makeManager({
        ghScenario: {
          pullRequest: {
            number: 77,
            title: "Worktree PR",
            url: "https://github.com/pingdotgg/codething-mvp/pull/77",
            baseRefName: "main",
            headRefName: "feature/pr-worktree",
            state: "open",
          },
        },
      });

      const result = yield* preparePullRequestThread(manager, {
        cwd: repoDir,
        reference: "77",
        mode: "worktree",
      });

      expect(result.branch).toBe("feature/pr-worktree");
      expect(result.worktreePath).not.toBeNull();
      expect(fs.existsSync(result.worktreePath as string)).toBe(true);
      const worktreeBranch = (yield* runGit(result.worktreePath as string, [
        "branch",
        "--show-current",
      ])).stdout.trim();
      expect(worktreeBranch).toBe("feature/pr-worktree");
    }),
  );

  it.effect("launches setup only when creating a new PR worktree", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("threadlines-git-manager-");
      yield* initRepo(repoDir);
      const remoteDir = yield* createBareRemote();
      yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
      yield* runGit(repoDir, ["push", "-u", "origin", "main"]);
      yield* runGit(repoDir, ["checkout", "-b", "feature/pr-worktree-setup"]);
      fs.writeFileSync(path.join(repoDir, "setup.txt"), "setup\n");
      yield* runGit(repoDir, ["add", "setup.txt"]);
      yield* runGit(repoDir, ["commit", "-m", "PR worktree setup branch"]);
      yield* runGit(repoDir, ["push", "-u", "origin", "feature/pr-worktree-setup"]);
      yield* runGit(repoDir, ["push", "origin", "HEAD:refs/pull/177/head"]);
      yield* runGit(repoDir, ["checkout", "main"]);

      const setupCalls: ProjectSetupScriptRunnerInput[] = [];
      const { manager } = yield* makeManager({
        ghScenario: {
          pullRequest: {
            number: 177,
            title: "Worktree setup PR",
            url: "https://github.com/pingdotgg/codething-mvp/pull/177",
            baseRefName: "main",
            headRefName: "feature/pr-worktree-setup",
            state: "open",
          },
        },
        setupScriptRunner: {
          runForThread: (setupInput) =>
            Effect.sync(() => {
              setupCalls.push(setupInput);
              return { status: "no-script" as const };
            }),
        },
      });

      const result = yield* preparePullRequestThread(manager, {
        cwd: repoDir,
        reference: "177",
        mode: "worktree",
        threadId: asThreadId("thread-pr-setup"),
      });

      expect(result.worktreePath).not.toBeNull();
      expect(setupCalls).toHaveLength(1);
      expect(setupCalls[0]).toEqual({
        threadId: "thread-pr-setup",
        projectCwd: repoDir,
        worktreePath: result.worktreePath as string,
      });
    }),
  );

  it.effect("does not copy .worktreeinclude secrets into PR worktrees", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("threadlines-git-manager-");
      yield* initRepo(repoDir);
      fs.writeFileSync(path.join(repoDir, ".gitignore"), ".env\n");
      fs.writeFileSync(path.join(repoDir, ".worktreeinclude"), ".env\n");
      yield* runGit(repoDir, ["add", ".gitignore", ".worktreeinclude"]);
      yield* runGit(repoDir, ["commit", "-m", "Add worktreeinclude"]);
      fs.writeFileSync(path.join(repoDir, ".env"), "SECRET_TOKEN=keep-out\n");

      const remoteDir = yield* createBareRemote();
      yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
      yield* runGit(repoDir, ["push", "-u", "origin", "main"]);
      yield* runGit(repoDir, ["checkout", "-b", "feature/untrusted-pr"]);
      fs.writeFileSync(path.join(repoDir, "pr.txt"), "pr change\n");
      yield* runGit(repoDir, ["add", "pr.txt"]);
      yield* runGit(repoDir, ["commit", "-m", "Untrusted PR"]);
      yield* runGit(repoDir, ["push", "-u", "origin", "feature/untrusted-pr"]);
      yield* runGit(repoDir, ["push", "origin", "HEAD:refs/pull/188/head"]);
      yield* runGit(repoDir, ["checkout", "main"]);

      const { manager } = yield* makeManager({
        ghScenario: {
          pullRequest: {
            number: 188,
            title: "Untrusted PR",
            url: "https://github.com/pingdotgg/codething-mvp/pull/188",
            baseRefName: "main",
            headRefName: "feature/untrusted-pr",
            state: "open",
          },
        },
      });

      const result = yield* preparePullRequestThread(manager, {
        cwd: repoDir,
        reference: "188",
        mode: "worktree",
      });

      expect(result.worktreePath).not.toBeNull();
      expect(fs.existsSync(path.join(result.worktreePath!, ".env"))).toBe(false);
    }),
  );

  it.effect("preserves fork upstream tracking when preparing a worktree PR thread", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("threadlines-git-manager-");
      yield* initRepo(repoDir);
      const originDir = yield* createBareRemote();
      const forkDir = yield* createBareRemote();
      yield* runGit(repoDir, ["remote", "add", "origin", originDir]);
      yield* runGit(repoDir, ["push", "-u", "origin", "main"]);
      yield* runGit(repoDir, ["remote", "add", "fork-seed", forkDir]);
      yield* runGit(repoDir, ["checkout", "-b", "feature/pr-fork"]);
      fs.writeFileSync(path.join(repoDir, "fork.txt"), "fork\n");
      yield* runGit(repoDir, ["add", "fork.txt"]);
      yield* runGit(repoDir, ["commit", "-m", "Fork PR branch"]);
      yield* runGit(repoDir, ["push", "-u", "fork-seed", "feature/pr-fork"]);
      yield* runGit(repoDir, ["checkout", "main"]);

      const { manager } = yield* makeManager({
        ghScenario: {
          pullRequest: {
            number: 81,
            title: "Fork PR",
            url: "https://github.com/pingdotgg/codething-mvp/pull/81",
            baseRefName: "main",
            headRefName: "feature/pr-fork",
            state: "open",
            isCrossRepository: true,
            headRepositoryNameWithOwner: "octocat/codething-mvp",
            headRepositoryOwnerLogin: "octocat",
          },
          repositoryCloneUrls: {
            "octocat/codething-mvp": {
              url: forkDir,
              sshUrl: forkDir,
            },
          },
        },
      });

      const result = yield* preparePullRequestThread(manager, {
        cwd: repoDir,
        reference: "81",
        mode: "worktree",
      });

      expect(result.worktreePath).not.toBeNull();
      const upstreamRef = (yield* runGit(result.worktreePath as string, [
        "rev-parse",
        "--abbrev-ref",
        "@{upstream}",
      ])).stdout.trim();
      expect(upstreamRef).toBe("fork-seed/feature/pr-fork");
      expect(upstreamRef.startsWith("origin/")).toBe(false);
      expect(
        (yield* runGit(result.worktreePath as string, [
          "config",
          "--get",
          "remote.fork-seed.url",
        ])).stdout.trim(),
      ).toBe(forkDir);
    }),
  );

  it.effect("preserves fork upstream tracking when preparing a local PR thread", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("threadlines-git-manager-");
      yield* initRepo(repoDir);
      const originDir = yield* createBareRemote();
      const forkDir = yield* createBareRemote();
      yield* runGit(repoDir, ["remote", "add", "origin", originDir]);
      yield* runGit(repoDir, ["push", "-u", "origin", "main"]);
      yield* runGit(repoDir, ["remote", "add", "fork-seed", forkDir]);
      yield* runGit(repoDir, ["checkout", "-b", "feature/pr-local-fork"]);
      fs.writeFileSync(path.join(repoDir, "local-fork.txt"), "local fork\n");
      yield* runGit(repoDir, ["add", "local-fork.txt"]);
      yield* runGit(repoDir, ["commit", "-m", "Local fork PR branch"]);
      yield* runGit(repoDir, ["push", "-u", "fork-seed", "feature/pr-local-fork"]);
      yield* runGit(repoDir, ["checkout", "main"]);
      yield* runGit(repoDir, ["branch", "-D", "feature/pr-local-fork"]);

      const { manager } = yield* makeManager({
        ghScenario: {
          pullRequest: {
            number: 82,
            title: "Local Fork PR",
            url: "https://github.com/pingdotgg/codething-mvp/pull/82",
            baseRefName: "main",
            headRefName: "feature/pr-local-fork",
            state: "open",
            isCrossRepository: true,
            headRepositoryNameWithOwner: "octocat/codething-mvp",
            headRepositoryOwnerLogin: "octocat",
          },
          repositoryCloneUrls: {
            "octocat/codething-mvp": {
              url: forkDir,
              sshUrl: forkDir,
            },
          },
        },
      });

      const result = yield* preparePullRequestThread(manager, {
        cwd: repoDir,
        reference: "82",
        mode: "local",
      });

      expect(result.worktreePath).toBeNull();
      expect(result.branch).toBe("feature/pr-local-fork");
      expect(
        (yield* runGit(repoDir, ["rev-parse", "--abbrev-ref", "@{upstream}"])).stdout.trim(),
      ).toBe("fork-seed/feature/pr-local-fork");
    }),
  );

  it.effect("derives fork repository identity from PR URL when GitHub omits nameWithOwner", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("threadlines-git-manager-");
      yield* initRepo(repoDir);
      const originDir = yield* createBareRemote();
      const forkDir = yield* createBareRemote();
      yield* runGit(repoDir, ["remote", "add", "origin", originDir]);
      yield* runGit(repoDir, ["push", "-u", "origin", "main"]);
      yield* runGit(repoDir, ["remote", "add", "binbandit-seed", forkDir]);
      yield* runGit(repoDir, ["checkout", "-b", "fix/git-action-default-without-origin"]);
      fs.writeFileSync(path.join(repoDir, "derived-fork.txt"), "derived fork\n");
      yield* runGit(repoDir, ["add", "derived-fork.txt"]);
      yield* runGit(repoDir, ["commit", "-m", "Derived fork PR branch"]);
      yield* runGit(repoDir, [
        "push",
        "-u",
        "binbandit-seed",
        "fix/git-action-default-without-origin",
      ]);
      yield* runGit(repoDir, ["checkout", "main"]);
      yield* runGit(repoDir, ["branch", "-D", "fix/git-action-default-without-origin"]);

      const { manager } = yield* makeManager({
        ghScenario: {
          pullRequest: {
            number: 642,
            title: "fix: use commit as the default git action without origin",
            url: "https://github.com/pingdotgg/t3code/pull/642",
            baseRefName: "main",
            headRefName: "fix/git-action-default-without-origin",
            state: "open",
            isCrossRepository: true,
            headRepositoryOwnerLogin: "binbandit",
          },
          repositoryCloneUrls: {
            "binbandit/t3code": {
              url: forkDir,
              sshUrl: forkDir,
            },
          },
        },
      });

      const result = yield* preparePullRequestThread(manager, {
        cwd: repoDir,
        reference: "642",
        mode: "local",
      });

      expect(result.branch).toBe("fix/git-action-default-without-origin");
      expect(result.worktreePath).toBeNull();
      expect(
        (yield* runGit(repoDir, ["rev-parse", "--abbrev-ref", "@{upstream}"])).stdout.trim(),
      ).toBe("binbandit-seed/fix/git-action-default-without-origin");
    }),
  );

  it.effect("reuses an existing dedicated worktree for the PR head branch", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("threadlines-git-manager-");
      yield* initRepo(repoDir);
      yield* runGit(repoDir, ["checkout", "-b", "feature/pr-existing-worktree"]);
      fs.writeFileSync(path.join(repoDir, "existing.txt"), "existing\n");
      yield* runGit(repoDir, ["add", "existing.txt"]);
      yield* runGit(repoDir, ["commit", "-m", "Existing worktree branch"]);
      yield* runGit(repoDir, ["checkout", "main"]);
      const worktreePath = path.join(repoDir, "..", `pr-existing-${path.basename(repoDir)}`);
      yield* runGit(repoDir, ["worktree", "add", worktreePath, "feature/pr-existing-worktree"]);

      const setupCalls: ProjectSetupScriptRunnerInput[] = [];
      const { manager } = yield* makeManager({
        ghScenario: {
          pullRequest: {
            number: 78,
            title: "Existing worktree PR",
            url: "https://github.com/pingdotgg/codething-mvp/pull/78",
            baseRefName: "main",
            headRefName: "feature/pr-existing-worktree",
            state: "open",
          },
        },
        setupScriptRunner: {
          runForThread: (setupInput) =>
            Effect.sync(() => {
              setupCalls.push(setupInput);
              return { status: "no-script" as const };
            }),
        },
      });

      const result = yield* preparePullRequestThread(manager, {
        cwd: repoDir,
        reference: "78",
        mode: "worktree",
        threadId: asThreadId("thread-pr-existing-worktree"),
      });

      expect(result.worktreePath && fs.realpathSync.native(result.worktreePath)).toBe(
        fs.realpathSync.native(worktreePath),
      );
      expect(result.branch).toBe("feature/pr-existing-worktree");
      expect(setupCalls).toHaveLength(0);
    }),
  );

  it.effect(
    "does not block fork PR worktree prep when the fork head branch collides with root main",
    () =>
      Effect.gen(function* () {
        const repoDir = yield* makeTempDir("threadlines-git-manager-");
        yield* initRepo(repoDir);
        const originDir = yield* createBareRemote();
        const forkDir = yield* createBareRemote();
        yield* runGit(repoDir, ["remote", "add", "origin", originDir]);
        yield* runGit(repoDir, ["push", "-u", "origin", "main"]);
        yield* runGit(repoDir, ["remote", "add", "fork-seed", forkDir]);
        yield* runGit(repoDir, ["checkout", "-b", "fork-main-source"]);
        fs.writeFileSync(path.join(repoDir, "fork-main.txt"), "fork main\n");
        yield* runGit(repoDir, ["add", "fork-main.txt"]);
        yield* runGit(repoDir, ["commit", "-m", "Fork main branch"]);
        yield* runGit(repoDir, ["push", "-u", "fork-seed", "fork-main-source:main"]);
        yield* runGit(repoDir, ["checkout", "main"]);
        const mainBefore = (yield* runGit(repoDir, ["rev-parse", "main"])).stdout.trim();

        const { manager } = yield* makeManager({
          ghScenario: {
            pullRequest: {
              number: 91,
              title: "Fork main PR",
              url: "https://github.com/pingdotgg/codething-mvp/pull/91",
              baseRefName: "main",
              headRefName: "main",
              state: "open",
              isCrossRepository: true,
              headRepositoryNameWithOwner: "octocat/codething-mvp",
              headRepositoryOwnerLogin: "octocat",
            },
            repositoryCloneUrls: {
              "octocat/codething-mvp": {
                url: forkDir,
                sshUrl: forkDir,
              },
            },
          },
        });

        const result = yield* preparePullRequestThread(manager, {
          cwd: repoDir,
          reference: "91",
          mode: "worktree",
        });

        expect(result.branch).toBe("threadlines/pr-91/main");
        expect(result.worktreePath).not.toBeNull();
        expect((yield* runGit(repoDir, ["branch", "--show-current"])).stdout.trim()).toBe("main");
        expect((yield* runGit(repoDir, ["rev-parse", "main"])).stdout.trim()).toBe(mainBefore);
        expect(
          (yield* runGit(result.worktreePath as string, [
            "symbolic-ref",
            "--quiet",
            "HEAD",
          ])).stdout.trim(),
        ).toBe("refs/heads/threadlines/pr-91/main");
      }),
  );

  it.effect(
    "does not overwrite an existing local main branch when preparing a fork PR worktree",
    () =>
      Effect.gen(function* () {
        const repoDir = yield* makeTempDir("threadlines-git-manager-");
        yield* initRepo(repoDir);
        const originDir = yield* createBareRemote();
        const forkDir = yield* createBareRemote();
        yield* runGit(repoDir, ["remote", "add", "origin", originDir]);
        yield* runGit(repoDir, ["push", "-u", "origin", "main"]);
        yield* runGit(repoDir, ["remote", "add", "fork-seed", forkDir]);
        yield* runGit(repoDir, ["checkout", "-b", "fork-main-source"]);
        fs.writeFileSync(path.join(repoDir, "fork-main-second.txt"), "fork main second\n");
        yield* runGit(repoDir, ["add", "fork-main-second.txt"]);
        yield* runGit(repoDir, ["commit", "-m", "Fork main second branch"]);
        yield* runGit(repoDir, ["push", "-u", "fork-seed", "fork-main-source:main"]);
        yield* runGit(repoDir, ["checkout", "main"]);
        const localMainBefore = (yield* runGit(repoDir, ["rev-parse", "main"])).stdout.trim();
        yield* runGit(repoDir, ["checkout", "-b", "feature/root-branch"]);

        const { manager } = yield* makeManager({
          ghScenario: {
            pullRequest: {
              number: 92,
              title: "Fork main overwrite PR",
              url: "https://github.com/pingdotgg/codething-mvp/pull/92",
              baseRefName: "main",
              headRefName: "main",
              state: "open",
              isCrossRepository: true,
              headRepositoryNameWithOwner: "octocat/codething-mvp",
              headRepositoryOwnerLogin: "octocat",
            },
            repositoryCloneUrls: {
              "octocat/codething-mvp": {
                url: forkDir,
                sshUrl: forkDir,
              },
            },
          },
        });

        const result = yield* preparePullRequestThread(manager, {
          cwd: repoDir,
          reference: "92",
          mode: "worktree",
        });

        expect(result.branch).toBe("threadlines/pr-92/main");
        expect((yield* runGit(repoDir, ["rev-parse", "main"])).stdout.trim()).toBe(localMainBefore);
        expect(
          (yield* runGit(result.worktreePath as string, [
            "rev-parse",
            "--abbrev-ref",
            "@{upstream}",
          ])).stdout.trim(),
        ).toBe("fork-seed/main");
      }),
  );

  it.effect("reuses an existing PR worktree and restores fork upstream tracking", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("threadlines-git-manager-");
      yield* initRepo(repoDir);
      const originDir = yield* createBareRemote();
      const forkDir = yield* createBareRemote();
      yield* runGit(repoDir, ["remote", "add", "origin", originDir]);
      yield* runGit(repoDir, ["push", "-u", "origin", "main"]);
      yield* runGit(repoDir, ["remote", "add", "fork-seed", forkDir]);
      yield* runGit(repoDir, ["checkout", "-b", "feature/pr-reused-fork"]);
      fs.writeFileSync(path.join(repoDir, "reused-fork.txt"), "reused fork\n");
      yield* runGit(repoDir, ["add", "reused-fork.txt"]);
      yield* runGit(repoDir, ["commit", "-m", "Reused fork PR branch"]);
      yield* runGit(repoDir, ["push", "-u", "fork-seed", "feature/pr-reused-fork"]);
      yield* runGit(repoDir, ["checkout", "main"]);
      const worktreePath = path.join(repoDir, "..", `pr-reused-fork-${path.basename(repoDir)}`);
      yield* runGit(repoDir, ["worktree", "add", worktreePath, "feature/pr-reused-fork"]);
      yield* runGit(worktreePath, ["branch", "--unset-upstream"], true);

      const { manager } = yield* makeManager({
        ghScenario: {
          pullRequest: {
            number: 83,
            title: "Reused Fork PR",
            url: "https://github.com/pingdotgg/codething-mvp/pull/83",
            baseRefName: "main",
            headRefName: "feature/pr-reused-fork",
            state: "open",
            isCrossRepository: true,
            headRepositoryNameWithOwner: "octocat/codething-mvp",
            headRepositoryOwnerLogin: "octocat",
          },
          repositoryCloneUrls: {
            "octocat/codething-mvp": {
              url: forkDir,
              sshUrl: forkDir,
            },
          },
        },
      });

      const result = yield* preparePullRequestThread(manager, {
        cwd: repoDir,
        reference: "83",
        mode: "worktree",
      });

      expect(result.worktreePath && fs.realpathSync.native(result.worktreePath)).toBe(
        fs.realpathSync.native(worktreePath),
      );
      expect(
        (yield* runGit(worktreePath, ["rev-parse", "--abbrev-ref", "@{upstream}"])).stdout.trim(),
      ).toBe("fork-seed/feature/pr-reused-fork");
    }),
  );

  it.effect("does not fail PR worktree prep when setup terminal startup fails", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("threadlines-git-manager-");
      yield* initRepo(repoDir);
      const remoteDir = yield* createBareRemote();
      yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
      yield* runGit(repoDir, ["push", "-u", "origin", "main"]);
      yield* runGit(repoDir, ["checkout", "-b", "feature/pr-setup-failure"]);
      fs.writeFileSync(path.join(repoDir, "setup-failure.txt"), "setup failure\n");
      yield* runGit(repoDir, ["add", "setup-failure.txt"]);
      yield* runGit(repoDir, ["commit", "-m", "PR setup failure branch"]);
      yield* runGit(repoDir, ["push", "-u", "origin", "feature/pr-setup-failure"]);
      yield* runGit(repoDir, ["push", "origin", "HEAD:refs/pull/184/head"]);
      yield* runGit(repoDir, ["checkout", "main"]);

      const { manager } = yield* makeManager({
        ghScenario: {
          pullRequest: {
            number: 184,
            title: "Setup failure PR",
            url: "https://github.com/pingdotgg/codething-mvp/pull/184",
            baseRefName: "main",
            headRefName: "feature/pr-setup-failure",
            state: "open",
          },
        },
        setupScriptRunner: {
          runForThread: () =>
            Effect.fail(new ProjectSetupScriptRunnerError({ message: "terminal start failed" })),
        },
      });

      const result = yield* preparePullRequestThread(manager, {
        cwd: repoDir,
        reference: "184",
        mode: "worktree",
        threadId: asThreadId("thread-pr-setup-failure"),
      });

      expect(result.branch).toBe("feature/pr-setup-failure");
      expect(result.worktreePath).not.toBeNull();
      expect(fs.existsSync(result.worktreePath as string)).toBe(true);
    }),
  );

  it.effect("rejects worktree prep when the PR head branch is checked out in the main repo", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("threadlines-git-manager-");
      yield* initRepo(repoDir);
      yield* runGit(repoDir, ["checkout", "-b", "feature/pr-root-only"]);

      const { manager } = yield* makeManager({
        ghScenario: {
          pullRequest: {
            number: 79,
            title: "Root-only PR",
            url: "https://github.com/pingdotgg/codething-mvp/pull/79",
            baseRefName: "main",
            headRefName: "feature/pr-root-only",
            state: "open",
          },
        },
      });

      const errorMessage = yield* preparePullRequestThread(manager, {
        cwd: repoDir,
        reference: "79",
        mode: "worktree",
      }).pipe(
        Effect.flip,
        Effect.map((error) => error.message),
      );

      expect(errorMessage).toContain("already checked out in the main repo");
    }),
  );

  it.effect("emits ordered progress events for commit hooks", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("threadlines-git-manager-");
      yield* initRepo(repoDir);
      fs.writeFileSync(path.join(repoDir, "hooked.txt"), "hooked\n");
      fs.writeFileSync(
        path.join(repoDir, ".git", "hooks", "pre-commit"),
        '#!/bin/sh\necho "hook: start" >&2\nsleep 0.05\necho "hook: end" >&2\n',
        { mode: 0o755 },
      );

      const { manager } = yield* makeManager();
      const events: GitActionProgressEvent[] = [];

      const result = yield* runStackedAction(
        manager,
        {
          cwd: repoDir,
          action: "commit",
        },
        {
          actionId: "action-1",
          progressReporter: {
            publish: (event) =>
              Effect.sync(() => {
                events.push(event);
              }),
          },
        },
      );

      expect(result.commit.status).toBe("created");
      expect(events.map((event) => event.kind)).toContain("action_started");
      expect(events).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            kind: "phase_started",
            phase: "commit",
          }),
          expect.objectContaining({
            kind: "hook_started",
            hookName: "pre-commit",
          }),
          expect.objectContaining({
            kind: "hook_output",
            text: "hook: start",
          }),
          expect.objectContaining({
            kind: "hook_output",
            text: "hook: end",
          }),
          expect.objectContaining({
            kind: "hook_finished",
            hookName: "pre-commit",
          }),
          expect.objectContaining({
            kind: "action_finished",
          }),
        ]),
      );
    }),
  );

  it.effect("emits action_failed when a commit hook rejects", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("threadlines-git-manager-");
      yield* initRepo(repoDir);
      fs.writeFileSync(path.join(repoDir, "hook-failure.txt"), "broken\n");
      fs.writeFileSync(
        path.join(repoDir, ".git", "hooks", "pre-commit"),
        '#!/bin/sh\necho "hook: fail" >&2\nexit 1\n',
        { mode: 0o755 },
      );

      const { manager } = yield* makeManager();
      const events: GitActionProgressEvent[] = [];

      const errorMessage = yield* runStackedAction(
        manager,
        {
          cwd: repoDir,
          action: "commit",
        },
        {
          actionId: "action-2",
          progressReporter: {
            publish: (event) =>
              Effect.sync(() => {
                events.push(event);
              }),
          },
        },
      ).pipe(
        Effect.flip,
        Effect.map((error) => error.message),
      );

      expect(errorMessage).toContain("hook: fail");
      expect(events).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            kind: "hook_started",
            hookName: "pre-commit",
          }),
          expect.objectContaining({
            kind: "action_failed",
            phase: "commit",
          }),
        ]),
      );
    }),
  );

  it.effect("keeps the new pull request's text private, and removes it when cancelled", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("threadlines-git-manager-");
      yield* initRepo(repoDir);
      yield* runGit(repoDir, ["checkout", "-b", "feature/cancelled-pr"]);
      const remoteDir = yield* createBareRemote();
      yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
      fs.writeFileSync(path.join(repoDir, "cancelled.txt"), "cancelled\n");
      yield* runGit(repoDir, ["add", "cancelled.txt"]);
      yield* runGit(repoDir, ["commit", "-m", "Cancelled PR"]);
      yield* runGit(repoDir, ["push", "-u", "origin", "feature/cancelled-pr"]);

      const { manager } = yield* makeManager({
        ghScenario: {
          // @effect-diagnostics-next-line preferSchemaOverJson:off
          prListSequence: [JSON.stringify([])],
        },
      });
      const bodyFiles = () =>
        fs
          .readdirSync(os.tmpdir())
          .filter((name) => name.startsWith(`threadlines-pr-body-${process.pid}-`))
          .map((name) => path.join(os.tmpdir(), name));
      const creating = yield* Deferred.make<void>();
      const fiber = yield* runStackedAction(
        manager,
        { cwd: repoDir, action: "create_pr" },
        {
          actionId: "action-cancelled-pr",
          progressReporter: {
            publish: (event) =>
              event.kind === "phase_started" && event.label === "Creating pull request..."
                ? Deferred.succeed(creating, undefined).pipe(Effect.andThen(Effect.never))
                : Effect.void,
          },
        },
      ).pipe(Effect.forkChild);

      yield* Deferred.await(creating);
      const written = bodyFiles();
      expect(written.length).toBe(1);
      if (process.platform !== "win32") {
        expect(fs.statSync(written[0]!).mode & 0o777).toBe(0o600);
      }
      yield* Fiber.interrupt(fiber);
      expect(bodyFiles()).toEqual([]);
    }),
  );

  it.effect("create_pr emits only the PR phase when the branch is already pushed", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("threadlines-git-manager-");
      yield* initRepo(repoDir);
      yield* runGit(repoDir, ["checkout", "-b", "feature/pr-only-follow-up"]);
      const remoteDir = yield* createBareRemote();
      yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
      fs.writeFileSync(path.join(repoDir, "pr-only.txt"), "pr only\n");
      yield* runGit(repoDir, ["add", "pr-only.txt"]);
      yield* runGit(repoDir, ["commit", "-m", "PR only branch"]);
      yield* runGit(repoDir, ["push", "-u", "origin", "feature/pr-only-follow-up"]);

      const { manager } = yield* makeManager({
        ghScenario: {
          prListSequence: [
            // @effect-diagnostics-next-line preferSchemaOverJson:off
            JSON.stringify([]),
            // @effect-diagnostics-next-line preferSchemaOverJson:off
            JSON.stringify([
              {
                number: 201,
                title: "PR only branch",
                url: "https://github.com/pingdotgg/codething-mvp/pull/201",
                baseRefName: "main",
                headRefName: "feature/pr-only-follow-up",
                state: "OPEN",
                isCrossRepository: false,
              },
            ]),
          ],
        },
      });
      const events: GitActionProgressEvent[] = [];

      const result = yield* runStackedAction(
        manager,
        {
          cwd: repoDir,
          action: "create_pr",
        },
        {
          actionId: "action-pr-only",
          progressReporter: {
            publish: (event) =>
              Effect.sync(() => {
                events.push(event);
              }),
          },
        },
      );

      expect(result.commit.status).toBe("skipped_not_requested");
      expect(result.push.status).toBe("skipped_not_requested");
      expect(result.pr.status).toBe("created");
      expect(
        events.filter(
          (event): event is Extract<GitActionProgressEvent, { kind: "phase_started" }> =>
            event.kind === "phase_started",
        ),
      ).toEqual([
        expect.objectContaining({
          kind: "phase_started",
          phase: "pr",
          label: "Preparing PR...",
        }),
        expect.objectContaining({
          kind: "phase_started",
          phase: "pr",
          label: "Generating PR content...",
        }),
        expect.objectContaining({
          kind: "phase_started",
          phase: "pr",
          label: "Creating pull request...",
        }),
      ]);
    }),
  );

  it.effect(
    "preserves unrelated staged files when committing selected filePaths via runStackedAction",
    () =>
      Effect.gen(function* () {
        const repoDir = yield* makeTempDir("threadlines-git-manager-");
        yield* initRepo(repoDir);
        fs.writeFileSync(path.join(repoDir, "staged.txt"), "already staged\n");
        yield* runGit(repoDir, ["add", "staged.txt"]);
        fs.writeFileSync(path.join(repoDir, "selected.txt"), "selected\n");

        const { manager } = yield* makeManager();
        const result = yield* runStackedAction(manager, {
          cwd: repoDir,
          action: "commit",
          filePaths: ["selected.txt"],
        });

        expect(result.commit.status).toBe("created");
        const committed = yield* runGit(repoDir, [
          "diff-tree",
          "--no-commit-id",
          "--name-only",
          "-r",
          "HEAD",
        ]).pipe(Effect.map((r) => r.stdout.trim()));
        expect(committed).toBe("selected.txt");
        const statusStdout = yield* runGit(repoDir, ["status", "--porcelain"]).pipe(
          Effect.map((r) => r.stdout.trim()),
        );
        expect(statusStdout).toBe("A  staged.txt");
      }),
  );

  it.effect(
    "creates a feature branch, inherits branch pushRemote, and pushes clean commits from the default branch",
    () =>
      Effect.gen(function* () {
        const repoDir = yield* makeTempDir("threadlines-git-manager-");
        yield* initRepo(repoDir);
        const remoteDir = yield* createBareRemote();
        const forkDir = yield* createBareRemote();
        yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
        yield* runGit(repoDir, ["remote", "add", "fork", forkDir]);
        yield* runGit(repoDir, ["push", "-u", "origin", "main"]);
        yield* runGit(repoDir, ["config", "branch.main.pushRemote", "fork"]);
        fs.writeFileSync(path.join(repoDir, "committed.txt"), "local commit on main\n");
        yield* runGit(repoDir, ["add", "committed.txt"]);
        yield* runGit(repoDir, ["commit", "-m", "Add default branch recovery"]);

        const { manager } = yield* makeManager();
        const result = yield* runStackedAction(manager, {
          cwd: repoDir,
          action: "push",
          featureBranch: true,
        });

        expect(result.branch.status).toBe("created");
        expect(result.branch.name).toBe("feature/add-default-branch-recovery");
        expect(result.commit.status).toBe("skipped_not_requested");
        expect(result.push.status).toBe("pushed");
        expect(result.push.branch).toBe("feature/add-default-branch-recovery");
        expect(result.push.upstreamBranch).toBe("fork/feature/add-default-branch-recovery");
        const currentBranch = yield* runGit(repoDir, ["branch", "--show-current"]).pipe(
          Effect.map((r) => r.stdout.trim()),
        );
        expect(currentBranch).toBe("feature/add-default-branch-recovery");
      }),
  );

  it.effect(
    "pushes to pushRemote and opens a cross-repo PR against the pull upstream repository and remote-only base ref",
    () =>
      Effect.gen(function* () {
        const repoDir = yield* makeTempDir("threadlines-git-manager-");
        yield* initRepo(repoDir);
        const upstreamDir = yield* createBareRemote();
        const forkDir = yield* createBareRemote();
        // `origin` is the contributor's fork; `upstream` is the central repository.
        yield* runGit(repoDir, ["remote", "add", "origin", forkDir]);
        yield* runGit(repoDir, ["remote", "add", "upstream", upstreamDir]);
        yield* runGit(repoDir, ["checkout", "-b", "release-2"]);
        yield* runGit(repoDir, ["push", "-u", "upstream", "release-2"]);
        yield* runGit(repoDir, ["config", "remote.pushDefault", "origin"]);
        yield* runGit(repoDir, [
          "checkout",
          "-b",
          "feature/triangular-pr",
          "--track",
          "upstream/release-2",
        ]);
        // Delete the local `release-2` branch so only `refs/remotes/upstream/release-2` exists.
        yield* runGit(repoDir, ["branch", "-D", "release-2"]);
        yield* configureVisibleRemoteUrlWithLocalRewrite(
          repoDir,
          "upstream",
          "git@github.com:pingdotgg/codething-mvp.git",
          upstreamDir,
        );
        yield* configureVisibleRemoteUrlWithLocalRewrite(
          repoDir,
          "origin",
          "git@github.com:contributor/codething-mvp.git",
          forkDir,
        );
        fs.writeFileSync(path.join(repoDir, "tri.txt"), "triangular pr\n");

        const { manager, ghCalls, createdPrRepositories, listedOpenPrRepositories } =
          yield* makeManager({
            ghScenario: {
              prListSequenceByHeadSelector: {
                "contributor:feature/triangular-pr": [
                  // @effect-diagnostics-next-line preferSchemaOverJson:off
                  JSON.stringify([]),
                  // @effect-diagnostics-next-line preferSchemaOverJson:off
                  JSON.stringify([
                    {
                      number: 512,
                      title: "Triangular PR",
                      url: "https://github.com/pingdotgg/codething-mvp/pull/512",
                      baseRefName: "release-2",
                      headRefName: "feature/triangular-pr",
                      state: "OPEN",
                      isCrossRepository: true,
                      headRepository: {
                        nameWithOwner: "contributor/codething-mvp",
                      },
                      headRepositoryOwner: {
                        login: "contributor",
                      },
                    },
                  ]),
                ],
              },
            },
          });

        const result = yield* runStackedAction(manager, {
          cwd: repoDir,
          action: "commit_push_pr",
        });

        expect(result.commit.status).toBe("created");
        expect(result.push.status).toBe("pushed");
        expect(result.push.upstreamBranch).toBe("origin/feature/triangular-pr");
        expect(result.pr.status).toBe("created");
        expect(result.pr.baseBranch).toBe("release-2");
        expect(createdPrRepositories).toEqual(["pingdotgg/codething-mvp"]);
        expect(listedOpenPrRepositories.length).toBeGreaterThan(0);
        expect(listedOpenPrRepositories.every((repo) => repo === "pingdotgg/codething-mvp")).toBe(
          true,
        );
        expect(
          ghCalls.some(
            (call) =>
              call.startsWith("pr create ") &&
              call.includes("--base release-2") &&
              call.includes("--head contributor:feature/triangular-pr"),
          ),
        ).toBe(true);
        const pullUpstream = yield* runGit(repoDir, [
          "rev-parse",
          "--abbrev-ref",
          "--symbolic-full-name",
          "@{upstream}",
        ]).pipe(Effect.map((r) => r.stdout.trim()));
        expect(pullUpstream).toBe("upstream/release-2");
      }),
    20_000,
  );

  it.effect(
    "preparePullRequestDraft lists templates and generatePullRequestDraft diffs against origin/main on default-branch recovery",
    () =>
      Effect.gen(function* () {
        const repoDir = yield* makeTempDir("threadlines-git-manager-");
        yield* initRepo(repoDir);
        const remoteDir = yield* createBareRemote();
        yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
        fs.mkdirSync(path.join(repoDir, ".github", "PULL_REQUEST_TEMPLATE"), { recursive: true });
        fs.writeFileSync(
          path.join(repoDir, ".github", "PULL_REQUEST_TEMPLATE", "bug.md"),
          "## Bug Summary\n",
        );
        fs.writeFileSync(
          path.join(repoDir, ".github", "PULL_REQUEST_TEMPLATE", "feature.md"),
          "## Feature Summary\n",
        );
        yield* runGit(repoDir, ["add", "."]);
        yield* runGit(repoDir, ["commit", "-m", "Add PR templates"]);
        yield* runGit(repoDir, ["push", "-u", "origin", "main"]);
        yield* configureVisibleRemoteUrlWithLocalRewrite(
          repoDir,
          "origin",
          "git@github.com:pingdotgg/codething-mvp.git",
          remoteDir,
        );
        // Commit locally on default branch `main` ahead of `origin/main`.
        fs.writeFileSync(path.join(repoDir, "feature.txt"), "new local work\n");
        yield* runGit(repoDir, ["add", "feature.txt"]);
        yield* runGit(repoDir, ["commit", "-m", "Add local work on main"]);

        const receivedPrInputs: Array<{
          readonly diffSummary: string;
          readonly prTemplate?: string | undefined;
        }> = [];
        const { manager } = yield* makeManager({
          ghScenario: {
            prListSequence: [
              // @effect-diagnostics-next-line preferSchemaOverJson:off
              JSON.stringify([]),
            ],
          },
          textGeneration: {
            generatePrContent: (input) => {
              receivedPrInputs.push({
                diffSummary: input.diffSummary,
                prTemplate: input.prTemplate,
              });
              return Effect.succeed({
                title: "Generated PR title",
                body: input.prTemplate ? `${input.prTemplate}\nFilled in` : "Plain generated body",
              });
            },
          },
        });

        const prepared = yield* manager.preparePullRequestDraft({
          cwd: repoDir,
          featureBranch: true,
        });
        expect(prepared.baseBranch).toBe("main");
        expect(prepared.expectedBranch).toBe("main");
        expect(prepared.expectedHeadSha).toBeTruthy();
        expect(prepared.headBranch).not.toBe("main");
        expect(prepared.needsPush).toBe(true);
        expect(prepared.existingPr).toBeNull();
        expect(prepared.templates.map((entry) => entry.path)).toEqual([
          ".github/PULL_REQUEST_TEMPLATE/bug.md",
          ".github/PULL_REQUEST_TEMPLATE/feature.md",
        ]);
        expect(prepared.defaultTemplatePath).toBeNull();

        // Checkout must not have moved yet.
        const currentBranch = yield* runGit(repoDir, ["branch", "--show-current"]).pipe(
          Effect.map((r) => r.stdout.trim()),
        );
        expect(currentBranch).toBe("main");

        // Generating with a selected template uses origin/main..HEAD (non-empty diff).
        const generatedWithTemplate = yield* manager.generatePullRequestDraft({
          cwd: repoDir,
          featureBranch: true,
          templatePath: ".github/PULL_REQUEST_TEMPLATE/feature.md",
          expectedBranch: prepared.expectedBranch!,
          expectedHeadSha: prepared.expectedHeadSha!,
        });
        expect(generatedWithTemplate.body).toContain("## Feature Summary");
        expect(receivedPrInputs[0]?.diffSummary).toContain("feature.txt");
        expect(receivedPrInputs[0]?.prTemplate).toBe("## Feature Summary\n");

        // Passing templatePath: null generates without any template.
        const generatedNoTemplate = yield* manager.generatePullRequestDraft({
          cwd: repoDir,
          featureBranch: true,
          templatePath: null,
          expectedBranch: prepared.expectedBranch!,
          expectedHeadSha: prepared.expectedHeadSha!,
        });
        expect(generatedNoTemplate.body).toBe("Plain generated body");
        expect(receivedPrInputs[1]?.prTemplate).toBeUndefined();
      }),
    20_000,
  );

  it.effect(
    "preparePullRequestDraft and generatePullRequestDraft prefer the committed source-branch template on Bitbucket Cloud",
    () =>
      Effect.gen(function* () {
        const repoDir = yield* makeTempDir("threadlines-git-manager-bb-tpl-");
        yield* initRepo(repoDir);
        const remoteDir = yield* createBareRemote();
        yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
        fs.mkdirSync(path.join(repoDir, ".bitbucket"), { recursive: true });
        fs.writeFileSync(
          path.join(repoDir, ".bitbucket", "pull_request_template.md"),
          "## Base Bitbucket Template\n",
        );
        yield* runGit(repoDir, ["add", "."]);
        yield* runGit(repoDir, ["commit", "-m", "Add base Bitbucket template"]);
        yield* runGit(repoDir, ["push", "-u", "origin", "main"]);
        yield* configureVisibleRemoteUrlWithLocalRewrite(
          repoDir,
          "origin",
          "git@bitbucket.org:acme/widgets.git",
          remoteDir,
        );

        yield* runGit(repoDir, ["checkout", "-b", "feat/bb-template"]);
        fs.writeFileSync(
          path.join(repoDir, ".bitbucket", "pull_request_template.md"),
          "## Source Branch Bitbucket Template\n",
        );
        yield* runGit(repoDir, ["add", ".bitbucket/pull_request_template.md"]);
        yield* runGit(repoDir, ["commit", "-m", "Update Bitbucket template on source branch"]);
        // Uncommitted edits on disk must never be read.
        fs.writeFileSync(
          path.join(repoDir, ".bitbucket", "pull_request_template.md"),
          "## Dirty Working Tree Template\n",
        );

        const receivedTemplates: Array<string | undefined> = [];
        const { manager } = yield* makeManager({
          providerKind: "bitbucket",
          textGeneration: {
            generatePrContent: (input) => {
              receivedTemplates.push(input.prTemplate);
              return Effect.succeed({
                title: "Bitbucket PR",
                body: input.prTemplate ?? "Plain",
              });
            },
          },
        });

        const prepared = yield* manager.preparePullRequestDraft({
          cwd: repoDir,
        });
        expect(prepared.provider?.kind).toBe("bitbucket");
        expect(prepared.defaultTemplatePath).toBe(".bitbucket/pull_request_template.md");
        expect(prepared.templates[0]?.content).toBe("## Source Branch Bitbucket Template\n");

        const generated = yield* manager.generatePullRequestDraft({
          cwd: repoDir,
          templatePath: ".bitbucket/pull_request_template.md",
          expectedBranch: prepared.expectedBranch!,
          expectedHeadSha: prepared.expectedHeadSha!,
        });
        expect(generated.body).toBe("## Source Branch Bitbucket Template\n");
        expect(receivedTemplates[0]).toBe("## Source Branch Bitbucket Template\n");

        // When the source branch removes the official template and only has an opt-in
        // docs template, the target branch's official .bitbucket/pull_request_template.md
        // still surfaces as the default alongside the source branch's opt-in choice.
        yield* runGit(repoDir, ["checkout", "--", ".bitbucket/pull_request_template.md"]);
        yield* runGit(repoDir, ["rm", ".bitbucket/pull_request_template.md"]);
        fs.mkdirSync(path.join(repoDir, "docs"), { recursive: true });
        fs.writeFileSync(
          path.join(repoDir, "docs", "pull_request_template.md"),
          "## Source Opt-In Docs Template\n",
        );
        yield* runGit(repoDir, ["add", "docs/pull_request_template.md"]);
        yield* runGit(repoDir, ["commit", "-m", "Replace official template with docs opt-in"]);

        const preparedFallback = yield* manager.preparePullRequestDraft({
          cwd: repoDir,
        });
        expect(preparedFallback.defaultTemplatePath).toBe(".bitbucket/pull_request_template.md");
        expect(preparedFallback.templates.map((entry) => entry.path)).toEqual([
          ".bitbucket/pull_request_template.md",
          "docs/pull_request_template.md",
        ]);
      }),
    20_000,
  );

  it.effect(
    "runStackedAction(create_pr) honors custom prTitle, empty prBody, and prDraft without calling AI generation",
    () =>
      Effect.gen(function* () {
        const repoDir = yield* makeTempDir("threadlines-git-manager-");
        yield* initRepo(repoDir);
        const remoteDir = yield* createBareRemote();
        yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
        yield* runGit(repoDir, ["push", "-u", "origin", "main"]);
        yield* runGit(repoDir, ["checkout", "-b", "feature/custom-draft"]);
        fs.writeFileSync(path.join(repoDir, "draft.txt"), "draft change\n");
        yield* runGit(repoDir, ["add", "draft.txt"]);
        yield* runGit(repoDir, ["commit", "-m", "Add draft change"]);
        yield* runGit(repoDir, ["push", "-u", "origin", "feature/custom-draft"]);
        const headSha = yield* runGit(repoDir, ["rev-parse", "HEAD"]).pipe(
          Effect.map((r) => r.stdout.trim()),
        );

        let aiCalls = 0;
        const { manager, createdPrInputs } = yield* makeManager({
          ghScenario: {
            prListSequence: [
              // @effect-diagnostics-next-line preferSchemaOverJson:off
              JSON.stringify([]),
              // @effect-diagnostics-next-line preferSchemaOverJson:off
              JSON.stringify([
                {
                  number: 77,
                  title: "My edited PR title",
                  url: "https://github.com/pingdotgg/codething-mvp/pull/77",
                  baseRefName: "main",
                  headRefName: "feature/custom-draft",
                  state: "OPEN",
                },
              ]),
            ],
          },
          textGeneration: {
            generatePrContent: () => {
              aiCalls += 1;
              return Effect.succeed({ title: "AI title", body: "AI body" });
            },
          },
        });

        const result = yield* runStackedAction(manager, {
          cwd: repoDir,
          action: "create_pr",
          prTitle: "My edited PR title",
          prBody: "",
          prDraft: true,
          expectedBranch: "feature/custom-draft",
          expectedHeadSha: headSha,
        });

        expect(result.pr.status).toBe("created");
        expect(aiCalls).toBe(0);
        expect(createdPrInputs).toEqual([
          expect.objectContaining({
            title: "My edited PR title",
            body: "",
            draft: true,
          }),
        ]);
      }),
    20_000,
  );

  it.effect(
    "runStackedAction(create_pr) aborts before creating a branch or pushing when expectedHeadSha is stale",
    () =>
      Effect.gen(function* () {
        const repoDir = yield* makeTempDir("threadlines-git-manager-");
        yield* initRepo(repoDir);
        const remoteDir = yield* createBareRemote();
        yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
        yield* runGit(repoDir, ["push", "-u", "origin", "main"]);
        fs.writeFileSync(path.join(repoDir, "first.txt"), "first\n");
        yield* runGit(repoDir, ["add", "first.txt"]);
        yield* runGit(repoDir, ["commit", "-m", "First local commit"]);
        const staleSha = yield* runGit(repoDir, ["rev-parse", "HEAD"]).pipe(
          Effect.map((r) => r.stdout.trim()),
        );
        // A second commit lands while the preview dialog was open.
        fs.writeFileSync(path.join(repoDir, "second.txt"), "second\n");
        yield* runGit(repoDir, ["add", "second.txt"]);
        yield* runGit(repoDir, ["commit", "-m", "Second local commit"]);

        const { manager, ghCalls } = yield* makeManager();
        const error = yield* runStackedAction(manager, {
          cwd: repoDir,
          action: "create_pr",
          featureBranch: true,
          prTitle: "Stale preview",
          prBody: "Keep my edits",
          expectedBranch: "main",
          expectedHeadSha: staleSha,
        }).pipe(Effect.flip);

        expect(error.message).toContain("changed");
        expect(ghCalls).toEqual([]);
        const currentBranch = yield* runGit(repoDir, ["branch", "--show-current"]).pipe(
          Effect.map((r) => r.stdout.trim()),
        );
        expect(currentBranch).toBe("main");
      }),
    20_000,
  );

  it.effect(
    "preserves configured gh-merge-base across feature-branch creation and rejects a branch switch right before push",
    () =>
      Effect.gen(function* () {
        const repoDir = yield* makeTempDir("threadlines-git-manager-");
        yield* initRepo(repoDir);
        const remoteDir = yield* createBareRemote();
        yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
        yield* runGit(repoDir, ["push", "-u", "origin", "main"]);
        yield* runGit(repoDir, ["branch", "release"]);
        yield* runGit(repoDir, ["push", "-u", "origin", "release"]);
        yield* runGit(repoDir, ["config", "branch.main.gh-merge-base", "release"]);
        yield* runGit(repoDir, ["checkout", "-b", "other-branch"]);
        yield* runGit(repoDir, ["checkout", "main"]);
        fs.writeFileSync(path.join(repoDir, "release-fix.txt"), "fix for release\n");
        yield* runGit(repoDir, ["add", "release-fix.txt"]);
        yield* runGit(repoDir, ["commit", "-m", "Fix release issue"]);
        const headSha = yield* runGit(repoDir, ["rev-parse", "HEAD"]).pipe(
          Effect.map((r) => r.stdout.trim()),
        );

        const { manager, createdPrInputs } = yield* makeManager({
          ghScenario: {
            prListSequence: [
              // @effect-diagnostics-next-line preferSchemaOverJson:off
              JSON.stringify([]),
              // @effect-diagnostics-next-line preferSchemaOverJson:off
              JSON.stringify([]),
            ],
          },
        });

        // 1) Preview from `main` sees `release` as base.
        const prepared = yield* manager.preparePullRequestDraft({
          cwd: repoDir,
          featureBranch: true,
        });
        expect(prepared.baseBranch).toBe("release");

        // 2) Switching checkout right as the push phase starts aborts before pushing.
        const switchError = yield* runStackedAction(
          manager,
          {
            cwd: repoDir,
            action: "create_pr",
            prTitle: "Switch race",
            prBody: "",
            expectedBranch: "main",
            expectedHeadSha: headSha,
          },
          {
            progressReporter: {
              publish: (event) =>
                event.kind === "phase_started" && event.phase === "push"
                  ? Effect.sync(() => {
                      runGitSyncForFakeGh(repoDir, ["checkout", "other-branch"]);
                    })
                  : Effect.void,
            },
          },
        ).pipe(Effect.flip);
        expect(switchError.message).toContain("switched from 'main' to 'other-branch'");
        expect(createdPrInputs).toEqual([]);
        const remoteOtherBranch = yield* runGit(remoteDir, [
          "rev-parse",
          "--verify",
          "--quiet",
          "refs/heads/other-branch",
        ]).pipe(Effect.flip);
        expect(remoteOtherBranch).toBeTruthy();

        // 3) Returning to `main` and submitting with featureBranch: true keeps `release` as base.
        yield* runGit(repoDir, ["checkout", "main"]);
        const created = yield* runStackedAction(manager, {
          cwd: repoDir,
          action: "create_pr",
          featureBranch: true,
          prTitle: "Release fix",
          prBody: "Targets release",
          expectedBranch: "main",
          expectedHeadSha: headSha,
        });
        expect(created.pr.status).toBe("created");
        expect(createdPrInputs[0]?.baseBranch).toBe("release");
      }),
    20_000,
  );

  it.effect(
    "asks for a missing Git name and email before anything is written, then saves them and commits",
    () =>
      Effect.gen(function* () {
        const repoDir = yield* makeTempDir("threadlines-git-manager-identity-");
        yield* initRepo(repoDir);
        yield* runGit(repoDir, ["config", "--remove-section", "user"]);
        const globalConfig = path.join(
          yield* makeTempDir("threadlines-git-manager-identity-home-"),
          "gitconfig",
        );
        // A new computer that can't guess an email either, as on Windows and Ubuntu.
        fs.writeFileSync(globalConfig, "[user]\n\tuseConfigOnly = true\n\tname = Sam\n");
        yield* Effect.acquireRelease(
          Effect.sync(() => {
            const saved = {
              GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL,
              GIT_CONFIG_NOSYSTEM: process.env.GIT_CONFIG_NOSYSTEM,
            };
            process.env.GIT_CONFIG_GLOBAL = globalConfig;
            process.env.GIT_CONFIG_NOSYSTEM = "1";
            return saved;
          }),
          (saved) =>
            Effect.sync(() => {
              for (const [key, value] of Object.entries(saved)) {
                if (value === undefined) delete process.env[key];
                else process.env[key] = value;
              }
            }),
        );
        fs.writeFileSync(path.join(repoDir, "README.md"), "hello\nworld\n");

        let messagesWritten = 0;
        const { manager } = yield* makeManager({
          providerKind: "bitbucket",
          textGeneration: {
            generateCommitMessage: () => {
              messagesWritten += 1;
              return Effect.succeed({
                subject: "Greet the world",
                body: "",
                branch: "feature/greet-the-world",
              });
            },
          },
        });

        const failed = yield* runStackedAction(manager, {
          cwd: repoDir,
          action: "commit",
          featureBranch: true,
        }).pipe(Effect.flip);
        expect(failed._tag).toBe("GitCommandError");
        if (failed._tag === "GitCommandError") {
          expect(failed.commitIdentityMissing).toEqual({ name: "Sam", email: null });
        }
        expect(messagesWritten).toBe(0);
        const branches = yield* runGit(repoDir, ["branch", "--format=%(refname:short)"]);
        expect(branches.stdout.trim()).toBe("main");

        const result = yield* runStackedAction(manager, {
          cwd: repoDir,
          action: "commit",
          featureBranch: true,
          commitIdentity: { name: "Sam Rivera", email: "sam@example.com" },
        });
        expect(result.commit.status).toBe("created");
        expect(result.branch.status).toBe("created");
        const author = yield* runGit(repoDir, ["log", "-1", "--format=%an <%ae>"]);
        expect(author.stdout.trim()).toBe("Sam Rivera <sam@example.com>");
        // For the next project too.
        const saved = yield* runGit(repoDir, ["config", "--global", "user.email"]);
        expect(saved.stdout.trim()).toBe("sam@example.com");
      }),
    20_000,
  );

  it.effect(
    "attaches commitHookFailed on silent failing pre-commit hooks and allows one-off noVerify retry on regular and selected-file commits",
    () =>
      Effect.gen(function* () {
        if (process.platform === "win32") {
          return;
        }
        const repoDir = yield* makeTempDir("threadlines-git-manager-hooks-");
        yield* initRepo(repoDir);
        const headSha = yield* runGit(repoDir, ["rev-parse", "HEAD"]).pipe(
          Effect.map((r) => r.stdout.trim()),
        );

        const preCommitPath = path.join(repoDir, ".git", "hooks", "pre-commit");
        fs.writeFileSync(preCommitPath, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
        fs.writeFileSync(path.join(repoDir, "a.txt"), "change-a\n");
        fs.writeFileSync(path.join(repoDir, "b.txt"), "change-b\n");

        const { manager } = yield* makeManager({
          providerKind: "bitbucket",
          textGeneration: {
            generateCommitMessage: () =>
              Effect.succeed({
                subject: "feat: silent hook test",
                body: "",
              }),
          },
        });

        // No progressReporter attached: Trace2 monitor still captures the silent pre-commit failure.
        const failed = yield* runStackedAction(manager, {
          cwd: repoDir,
          action: "commit",
        }).pipe(Effect.flip);
        expect(failed._tag).toBe("GitCommandError");
        let capturedTreeSha: string | undefined;
        if (failed._tag === "GitCommandError") {
          capturedTreeSha = failed.commitHookFailed?.expectedTreeSha;
          expect(capturedTreeSha).toMatch(/^[0-9a-f]{40}$/u);
          expect(failed.commitHookFailed).toEqual({
            hookName: "pre-commit",
            branch: "main",
            headSha,
            expectedTreeSha: capturedTreeSha,
            commitMessage: "feat: silent hook test",
          });
        }

        // Adding an extra file while the recovery dialog is open causes expectedTreeSha verification to reject.
        fs.writeFileSync(path.join(repoDir, "unreviewed.txt"), "extra\n");
        const changedTreeError = yield* runStackedAction(manager, {
          cwd: repoDir,
          action: "commit",
          commitMessage: "feat: silent hook test",
          noVerify: true,
          expectedBranch: "main",
          expectedHeadSha: headSha,
          ...(capturedTreeSha !== undefined ? { expectedTreeSha: capturedTreeSha } : {}),
        }).pipe(Effect.flip);
        expect(changedTreeError.message).toContain("changed since the commit hook failed");
        fs.unlinkSync(path.join(repoDir, "unreviewed.txt"));

        // Retrying a selected-file commit with noVerify: true commits only a.txt cleanly.
        const selectedResult = yield* runStackedAction(manager, {
          cwd: repoDir,
          action: "commit",
          filePaths: ["a.txt"],
          commitMessage: "feat: commit a without hooks",
          noVerify: true,
          expectedBranch: "main",
          expectedHeadSha: headSha,
        });
        expect(selectedResult.commit.status).toBe("created");
        const remainingStatus = yield* runGit(repoDir, ["status", "--porcelain"]).pipe(
          Effect.map((r) => r.stdout),
        );
        expect(remainingStatus).toContain("?? b.txt");

        // Detached HEAD failure records branch: null and refuses retry if switched to a named branch.
        const currentSha = yield* runGit(repoDir, ["rev-parse", "HEAD"]).pipe(
          Effect.map((r) => r.stdout.trim()),
        );
        yield* runGit(repoDir, ["checkout", "--detach", currentSha]);
        const detachedFail = yield* runStackedAction(manager, {
          cwd: repoDir,
          action: "commit",
          commitMessage: "detached commit",
        }).pipe(Effect.flip);
        expect(detachedFail._tag).toBe("GitCommandError");
        if (detachedFail._tag === "GitCommandError") {
          expect(detachedFail.commitHookFailed?.branch).toBeNull();
        }
        yield* runGit(repoDir, ["checkout", "main"]);
        const branchMismatch = yield* runStackedAction(manager, {
          cwd: repoDir,
          action: "commit",
          commitMessage: "detached commit",
          noVerify: true,
          expectedBranch: null,
        }).pipe(Effect.flip);
        expect(branchMismatch.message).toContain("detached HEAD");

        // prepare-commit-msg is NOT bypassed by --no-verify, so it must not attach commitHookFailed.
        fs.unlinkSync(preCommitPath);
        const prepareHookPath = path.join(repoDir, ".git", "hooks", "prepare-commit-msg");
        fs.writeFileSync(prepareHookPath, "#!/bin/sh\necho 'prepare failed' >&2\nexit 1\n", {
          mode: 0o755,
        });
        const prepareFail = yield* runStackedAction(manager, {
          cwd: repoDir,
          action: "commit",
          commitMessage: "should not offer no-verify",
        }).pipe(Effect.flip);
        expect(prepareFail._tag).toBe("GitCommandError");
        if (prepareFail._tag === "GitCommandError") {
          expect(prepareFail.commitHookFailed).toBeUndefined();
        }
      }),
    20_000,
  );

  it.effect(
    "attaches pushRejected for diverged non-default branches, enforces exact lease/local SHA/destination/default-branch safety, and supports inspectForcePush",
    () =>
      Effect.gen(function* () {
        const readRev = (cwd: string, ref: string) =>
          runGit(cwd, ["rev-parse", ref]).pipe(Effect.map((r) => r.stdout.trim()));

        const repoDir = yield* makeTempDir("threadlines-git-manager-force-");
        yield* initRepo(repoDir);
        const remoteDir = yield* makeTempDir("threadlines-git-manager-remote-");
        yield* runGit(remoteDir, ["init", "--bare", "--initial-branch=main"]);
        yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
        yield* runGit(repoDir, ["push", "-u", "origin", "main"]);

        // Create and push feature branch, then rewrite history locally so remote diverges.
        yield* runGit(repoDir, ["checkout", "-b", "feature/rewrite"]);
        fs.writeFileSync(path.join(repoDir, "feat.txt"), "v1\n");
        yield* runGit(repoDir, ["add", "feat.txt"]);
        yield* runGit(repoDir, ["commit", "-m", "feat: v1"]);
        yield* runGit(repoDir, ["push", "-u", "origin", "feature/rewrite"]);
        const remoteTipSha = yield* readRev(remoteDir, "refs/heads/feature/rewrite");

        fs.writeFileSync(path.join(repoDir, "feat.txt"), "v2\n");
        yield* runGit(repoDir, ["add", "feat.txt"]);
        yield* runGit(repoDir, ["commit", "--amend", "-m", "feat: v2 amended"]);
        const amendedLocalSha = yield* readRev(repoDir, "HEAD");

        const { manager } = yield* makeManager();

        // 1) Normal push fails and attaches structured pushRejected metadata with pushEndpointHash.
        const rejected = yield* runStackedAction(manager, {
          cwd: repoDir,
          action: "push",
        }).pipe(Effect.flip);
        expect(rejected._tag).toBe("GitCommandError");
        let originEndpointHash = "";
        if (rejected._tag === "GitCommandError") {
          originEndpointHash = rejected.pushRejected?.pushEndpointHash ?? "";
          expect(originEndpointHash).toMatch(/^[0-9a-f]{64}$/u);
          expect(rejected.pushRejected).toEqual({
            branch: "feature/rewrite",
            remoteName: "origin",
            remoteBranch: "feature/rewrite",
            remoteRef: "refs/heads/feature/rewrite",
            remoteDisplayRef: "origin/feature/rewrite",
            pushEndpointHash: originEndpointHash,
            remoteHeadSha: remoteTipSha,
            localHeadSha: amendedLocalSha,
          });
        }

        // 2) inspectForcePush returns eligible with the exact same verified target.
        const inspected = yield* manager.inspectForcePush({ cwd: repoDir });
        expect(inspected).toEqual({
          status: "eligible",
          target: {
            branch: "feature/rewrite",
            remoteName: "origin",
            remoteBranch: "feature/rewrite",
            remoteRef: "refs/heads/feature/rewrite",
            remoteDisplayRef: "origin/feature/rewrite",
            pushEndpointHash: originEndpointHash,
            remoteHeadSha: remoteTipSha,
            localHeadSha: amendedLocalSha,
          },
        });

        // 2b) A strictly behind branch (local ancestor of remote) is rejected by inspectForcePush.
        const behindRepoDir = yield* makeTempDir("threadlines-git-manager-behind-");
        yield* runGit(behindRepoDir, ["clone", remoteDir, "."]);
        yield* runGit(behindRepoDir, ["checkout", "feature/rewrite"]);
        yield* runGit(behindRepoDir, ["reset", "--hard", "HEAD~1"]);
        const behindInspected = yield* manager.inspectForcePush({ cwd: behindRepoDir });
        expect(behindInspected.status).toBe("ineligible");
        if (behindInspected.status === "ineligible") {
          expect(behindInspected.reason).toContain("behind");
        }

        // 3) Refuses forceWithLease when action includes a commit or featureBranch.
        const invalidCommitForce = yield* runStackedAction(manager, {
          cwd: repoDir,
          action: "commit_push",
          forceWithLease: {
            remoteName: "origin",
            remoteRef: "refs/heads/feature/rewrite",
            expectedPushEndpointHash: originEndpointHash,
            expectedRemoteSha: remoteTipSha,
            expectedLocalSha: amendedLocalSha,
          },
        }).pipe(Effect.flip);
        expect(invalidCommitForce.message).toContain("Force-with-lease push is only allowed");

        // 4) Refuses if destination ref or push endpoint URL changed since confirmation.
        const mismatchedDest = yield* runStackedAction(manager, {
          cwd: repoDir,
          action: "push",
          forceWithLease: {
            remoteName: "origin",
            remoteRef: "refs/heads/other-branch",
            expectedPushEndpointHash: originEndpointHash,
            expectedRemoteSha: remoteTipSha,
            expectedLocalSha: amendedLocalSha,
          },
        }).pipe(Effect.flip);
        expect(mismatchedDest.message).toContain("Push destination changed");

        const mismatchedEndpoint = yield* runStackedAction(manager, {
          cwd: repoDir,
          action: "push",
          forceWithLease: {
            remoteName: "origin",
            remoteRef: "refs/heads/feature/rewrite",
            expectedPushEndpointHash: "f".repeat(64),
            expectedRemoteSha: remoteTipSha,
            expectedLocalSha: amendedLocalSha,
          },
        }).pipe(Effect.flip);
        expect(mismatchedEndpoint.message).toContain("Push endpoint URL");

        // 5) Aborts safely when the remote tip moved concurrently (stale lease).
        const staleLease = yield* runStackedAction(manager, {
          cwd: repoDir,
          action: "push",
          expectedBranch: "feature/rewrite",
          expectedHeadSha: amendedLocalSha,
          forceWithLease: {
            remoteName: "origin",
            remoteRef: "refs/heads/feature/rewrite",
            expectedPushEndpointHash: originEndpointHash,
            expectedRemoteSha: "0".repeat(40),
            expectedLocalSha: amendedLocalSha,
          },
        }).pipe(Effect.flip);
        expect(staleLease._tag).toBe("GitCommandError");
        expect(yield* readRev(remoteDir, "refs/heads/feature/rewrite")).toBe(remoteTipSha);

        // 6) Confirmed forceWithLease succeeds and configures upstream explicitly when unset.
        yield* runGit(repoDir, ["branch", "--unset-upstream"]);
        const pushed = yield* runStackedAction(manager, {
          cwd: repoDir,
          action: "push",
          expectedBranch: "feature/rewrite",
          expectedHeadSha: amendedLocalSha,
          forceWithLease: {
            remoteName: "origin",
            remoteRef: "refs/heads/feature/rewrite",
            expectedPushEndpointHash: originEndpointHash,
            expectedRemoteSha: remoteTipSha,
            expectedLocalSha: amendedLocalSha,
          },
        });
        expect(pushed.push.status).toBe("pushed");
        expect(pushed.push.setUpstream).toBe(true);
        expect(yield* readRev(remoteDir, "refs/heads/feature/rewrite")).toBe(amendedLocalSha);
        const configuredUpstream = yield* runGit(repoDir, [
          "rev-parse",
          "--abbrev-ref",
          "--symbolic-full-name",
          "@{upstream}",
        ]).pipe(Effect.map((r) => r.stdout.trim()));
        expect(configuredUpstream).toBe("origin/feature/rewrite");

        // 7) Hard-refuses force-with-lease on local default branch `main`.
        yield* runGit(repoDir, ["checkout", "main"]);
        const mainSha = yield* readRev(repoDir, "HEAD");
        const mainRefusal = yield* runStackedAction(manager, {
          cwd: repoDir,
          action: "push",
          expectedBranch: "main",
          expectedHeadSha: mainSha,
          forceWithLease: {
            remoteName: "origin",
            remoteRef: "refs/heads/main",
            expectedPushEndpointHash: originEndpointHash,
            expectedRemoteSha: mainSha,
            expectedLocalSha: mainSha,
          },
        }).pipe(Effect.flip);
        expect(mainRefusal.message).toContain("disabled on the default branch");

        // 8) Hard-refuses pushing to a remote's advertised non-main default branch (`trunk`) even
        //    when local `refs/remotes/origin/HEAD` is absent.
        const trunkRemoteDir = yield* makeTempDir("threadlines-git-manager-trunk-remote-");
        const trunkRepoDir = yield* makeTempDir("threadlines-git-manager-trunk-repo-");
        yield* runGit(trunkRemoteDir, ["init", "--bare", "--initial-branch=trunk"]);
        yield* runGit(trunkRepoDir, ["init", "--initial-branch=trunk"]);
        yield* runGit(trunkRepoDir, ["config", "user.email", "test@example.com"]);
        yield* runGit(trunkRepoDir, ["config", "user.name", "Test User"]);
        fs.writeFileSync(path.join(trunkRepoDir, "README.md"), "trunk\n");
        yield* runGit(trunkRepoDir, ["add", "README.md"]);
        yield* runGit(trunkRepoDir, ["commit", "-m", "init trunk"]);
        yield* runGit(trunkRepoDir, ["remote", "add", "origin", trunkRemoteDir]);
        yield* runGit(trunkRepoDir, ["push", "-u", "origin", "trunk"]);
        const trunkRemoteSha = yield* readRev(trunkRemoteDir, "refs/heads/trunk");
        fs.writeFileSync(path.join(trunkRepoDir, "README.md"), "trunk amended\n");
        yield* runGit(trunkRepoDir, ["add", "README.md"]);
        yield* runGit(trunkRepoDir, ["commit", "--amend", "-m", "amended trunk"]);
        const trunkLocalSha = yield* readRev(trunkRepoDir, "HEAD");

        const trunkPushFail = yield* runStackedAction(manager, {
          cwd: trunkRepoDir,
          action: "push",
        }).pipe(Effect.flip);
        expect(trunkPushFail._tag).toBe("GitCommandError");
        if (trunkPushFail._tag === "GitCommandError") {
          expect(trunkPushFail.pushRejected).toBeUndefined();
        }
        const trunkEndpointHash = createHash("sha256").update(trunkRemoteDir).digest("hex");
        const trunkForceFail = yield* runStackedAction(manager, {
          cwd: trunkRepoDir,
          action: "push",
          expectedBranch: "trunk",
          expectedHeadSha: trunkLocalSha,
          forceWithLease: {
            remoteName: "origin",
            remoteRef: "refs/heads/trunk",
            expectedPushEndpointHash: trunkEndpointHash,
            expectedRemoteSha: trunkRemoteSha,
            expectedLocalSha: trunkLocalSha,
          },
        }).pipe(Effect.flip);
        expect(trunkForceFail.message).toContain("disabled when pushing to remote default branch");

        // 9) Separate remote pushurl probes the actual push repository, not the fetch repository.
        const forkPushDir = yield* makeTempDir("threadlines-git-manager-fork-");
        yield* runGit(forkPushDir, ["init", "--bare", "--initial-branch=main"]);
        yield* runGit(repoDir, ["checkout", "feature/rewrite"]);
        yield* runGit(repoDir, ["remote", "set-url", "--push", "origin", forkPushDir]);
        yield* runGit(repoDir, ["push", "origin", "HEAD:refs/heads/main"]);
        yield* runGit(repoDir, ["push", "origin", "HEAD:refs/heads/feature/rewrite"]);
        const forkTipSha = yield* readRev(forkPushDir, "refs/heads/feature/rewrite");
        fs.writeFileSync(path.join(repoDir, "feat.txt"), "v3-fork\n");
        yield* runGit(repoDir, ["add", "feat.txt"]);
        yield* runGit(repoDir, ["commit", "--amend", "-m", "feat: v3 fork"]);
        const forkLocalSha = yield* readRev(repoDir, "HEAD");
        const forkInspected = yield* manager.inspectForcePush({ cwd: repoDir });
        expect(forkInspected).toEqual({
          status: "eligible",
          target: {
            branch: "feature/rewrite",
            remoteName: "origin",
            remoteBranch: "feature/rewrite",
            remoteRef: "refs/heads/feature/rewrite",
            remoteDisplayRef: "origin/feature/rewrite",
            pushEndpointHash: createHash("sha256").update(forkPushDir).digest("hex"),
            remoteHeadSha: forkTipSha,
            localHeadSha: forkLocalSha,
          },
        });

        // 10) Refuses when the push remote does not advertise a valid HEAD symref.
        const unbornHeadRemoteDir = yield* makeTempDir("threadlines-git-manager-unborn-");
        yield* runGit(unbornHeadRemoteDir, ["init", "--bare", "--initial-branch=nonexistent"]);
        yield* runGit(repoDir, ["remote", "set-url", "--push", "origin", unbornHeadRemoteDir]);
        yield* runGit(repoDir, ["push", "origin", "HEAD:refs/heads/feature/rewrite"]);
        const unbornInspected = yield* manager.inspectForcePush({ cwd: repoDir });
        expect(unbornInspected.status).toBe("ineligible");
        if (unbornInspected.status === "ineligible") {
          expect(unbornInspected.reason).toContain("Could not verify the default branch");
        }
      }),
    25_000,
  );

  it.effect(
    "honors per-project writingStyle, followPrTemplates, branchPrefix, and server-side defaultBranchPushPolicy enforcement",
    () =>
      Effect.gen(function* () {
        const repoDir = yield* makeTempDir("threadlines-git-manager-project-overrides-");
        yield* initRepo(repoDir);
        const remoteDir = yield* createBareRemote();
        yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
        yield* runGit(repoDir, ["push", "-u", "origin", "main"]);
        fs.mkdirSync(path.join(repoDir, ".github"), { recursive: true });
        fs.writeFileSync(
          path.join(repoDir, ".github", "PULL_REQUEST_TEMPLATE.md"),
          "## Template\n",
        );
        yield* runGit(repoDir, ["add", ".github/PULL_REQUEST_TEMPLATE.md"]);
        yield* runGit(repoDir, ["commit", "-m", "Add PR template"]);
        yield* runGit(repoDir, ["push", "origin", "main"]);
        yield* configureVisibleRemoteUrlWithLocalRewrite(
          repoDir,
          "origin",
          "git@github.com:pingdotgg/codething-mvp.git",
          remoteDir,
        );

        // Make a new change on default branch `main`.
        fs.writeFileSync(path.join(repoDir, "override.txt"), "project override test\n");

        const projectId = ProjectId.make("project-strict");
        const receivedCommitPolicies: Array<TextGenerationPolicy | undefined> = [];
        const { manager } = yield* makeManager({
          settings: {
            sourceControlDefaultBranchPushPolicy: "allow",
            sourceControlBranchPrefix: "global/",
            sourceControlWritingStyle: {
              mode: "repo_conventions",
              customInstructions: "",
              followPrTemplates: true,
            },
            sourceControlProjectOverrides: {
              [projectId]: {
                defaultBranchPushPolicy: "feature_branch",
                branchPrefix: "team/",
                followPrTemplates: false,
                writingStyle: {
                  mode: "custom",
                  customInstructions: "Use JIRA ticket format.",
                },
              },
            },
          },
          textGeneration: {
            generateCommitMessage: (input) => {
              receivedCommitPolicies.push(input.policy);
              return Effect.succeed({
                subject: "Add override test",
                body: "",
                ...(input.includeBranch ? { branch: "add-override-test" } : {}),
              });
            },
          },
        });

        // 1) generateCommitMessage honors project `writingStyle` override.
        yield* runGit(repoDir, ["add", "override.txt"]);
        const generated = yield* manager.generateCommitMessage({
          cwd: repoDir,
          projectId,
        });
        expect(generated.subject).toBe("Add override test");
        expect(receivedCommitPolicies[0]).toMatchObject({
          kind: "custom",
          commitInstructions: "Use JIRA ticket format.",
        });

        // 2) runStackedAction(commit_push) from `main` WITHOUT client `featureBranch: true`
        //    must still enforce the project's `defaultBranchPushPolicy: "feature_branch"` and `branchPrefix: "team/"`.
        const mainBefore = yield* runGit(repoDir, ["rev-parse", "HEAD"]).pipe(
          Effect.map((r) => r.stdout.trim()),
        );
        const result = yield* runStackedAction(manager, {
          cwd: repoDir,
          projectId,
          action: "commit_push",
          commitMessage: "Add override test",
        });

        expect(result.branch.status).toBe("created");
        expect(result.branch.name).toBe("team/add-override-test");
        expect(result.push.status).toBe("pushed");
        // Remote `main` must NOT have been advanced by the push.
        const remoteMain = yield* runGit(remoteDir, ["rev-parse", "refs/heads/main"]).pipe(
          Effect.map((r) => r.stdout.trim()),
        );
        expect(remoteMain).toBe(mainBefore);

        // 3) preparePullRequestDraft sees defaultTemplatePath === null because project disabled followPrTemplates,
        //    whereas an un-overridden project inherits followPrTemplates: true and selects the template.
        const prepared = yield* manager.preparePullRequestDraft({
          cwd: repoDir,
          projectId,
        });
        expect(prepared.templates).toHaveLength(1);
        expect(prepared.defaultTemplatePath).toBeNull();

        const preparedDefault = yield* manager.preparePullRequestDraft({
          cwd: repoDir,
          projectId: ProjectId.make("project-inheriting"),
        });
        expect(preparedDefault.defaultTemplatePath).toBe(".github/PULL_REQUEST_TEMPLATE.md");

        // 4) preparePullRequestDraft on `main` without `featureBranch: true` still previews a
        //    prefixed feature branch head under project `defaultBranchPushPolicy: "feature_branch"`.
        yield* runGit(repoDir, ["checkout", "main"]);
        const preparedOnMain = yield* manager.preparePullRequestDraft({
          cwd: repoDir,
          projectId,
        });
        expect(preparedOnMain.headBranch.startsWith("team/")).toBe(true);
        expect(preparedOnMain.headBranch).not.toBe("main");
        expect(preparedOnMain.needsPush).toBe(true);
      }),
    25_000,
  );

  it.effect(
    "blocks default-branch pushes on upstream-tracking topic branches, non-origin trunk remotes, and concurrent branch switches under project feature_branch policy",
    () =>
      Effect.gen(function* () {
        const projectId = ProjectId.make("project-guarded");
        const { manager } = yield* makeManager({
          settings: {
            sourceControlDefaultBranchPushPolicy: "allow",
            sourceControlProjectOverrides: {
              [projectId]: {
                defaultBranchPushPolicy: "feature_branch",
                branchPrefix: "guard/",
              },
            },
          },
        });

        // 1) Local `topic` tracking `origin/main` must NOT push to `origin/main`.
        const repoDir = yield* makeTempDir("threadlines-git-manager-topic-main-");
        yield* initRepo(repoDir);
        const remoteDir = yield* createBareRemote();
        yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
        yield* runGit(repoDir, ["push", "-u", "origin", "main"]);
        const mainShaBefore = yield* runGit(repoDir, ["rev-parse", "HEAD"]).pipe(
          Effect.map((r) => r.stdout.trim()),
        );
        yield* runGit(repoDir, ["checkout", "-b", "topic", "--track", "origin/main"]);
        fs.writeFileSync(path.join(repoDir, "topic.txt"), "topic change\n");
        yield* runGit(repoDir, ["add", "topic.txt"]);
        yield* runGit(repoDir, ["commit", "-m", "Topic commit"]);

        const topicResult = yield* runStackedAction(manager, {
          cwd: repoDir,
          projectId,
          action: "push",
        });
        expect(topicResult.branch.status).toBe("created");
        expect(topicResult.branch.name?.startsWith("guard/")).toBe(true);
        expect(topicResult.push.status).toBe("pushed");
        expect(
          yield* runGit(remoteDir, ["rev-parse", "refs/heads/main"]).pipe(
            Effect.map((r) => r.stdout.trim()),
          ),
        ).toBe(mainShaBefore);

        // 2) Concurrent checkout to `main` right before push is refused even without expectedBranch.
        yield* runGit(repoDir, ["checkout", "-b", "safe-branch"]);
        fs.writeFileSync(path.join(repoDir, "safe.txt"), "safe change\n");
        yield* runGit(repoDir, ["add", "safe.txt"]);
        yield* runGit(repoDir, ["commit", "-m", "Safe commit"]);
        const raceError = yield* runStackedAction(
          manager,
          {
            cwd: repoDir,
            projectId,
            action: "push",
          },
          {
            progressReporter: {
              publish: (event) =>
                event.kind === "phase_started" && event.phase === "push"
                  ? Effect.sync(() => {
                      runGitSyncForFakeGh(repoDir, ["checkout", "main"]);
                    })
                  : Effect.void,
            },
          },
        ).pipe(Effect.flip);
        expect(raceError.message).toContain("changed before pushing");

        // 3) Non-origin remote `upstream` with default branch `trunk` (no local upstream/HEAD)
        //    is still detected and routed to a feature branch instead of advancing `upstream/trunk`.
        const trunkRemoteDir = yield* makeTempDir("threadlines-git-manager-upstream-trunk-remote-");
        const trunkRepoDir = yield* makeTempDir("threadlines-git-manager-upstream-trunk-repo-");
        yield* runGit(trunkRemoteDir, ["init", "--bare", "--initial-branch=trunk"]);
        yield* runGit(trunkRepoDir, ["init", "--initial-branch=trunk"]);
        yield* runGit(trunkRepoDir, ["config", "user.email", "test@example.com"]);
        yield* runGit(trunkRepoDir, ["config", "user.name", "Test User"]);
        fs.writeFileSync(path.join(trunkRepoDir, "README.md"), "trunk\n");
        yield* runGit(trunkRepoDir, ["add", "README.md"]);
        yield* runGit(trunkRepoDir, ["commit", "-m", "Init trunk"]);
        yield* runGit(trunkRepoDir, ["remote", "add", "upstream", trunkRemoteDir]);
        yield* runGit(trunkRepoDir, ["push", "-u", "upstream", "trunk"]);
        const trunkShaBefore = yield* runGit(trunkRepoDir, ["rev-parse", "HEAD"]).pipe(
          Effect.map((r) => r.stdout.trim()),
        );
        fs.writeFileSync(path.join(trunkRepoDir, "work.txt"), "trunk work\n");
        yield* runGit(trunkRepoDir, ["add", "work.txt"]);
        yield* runGit(trunkRepoDir, ["commit", "-m", "Work on trunk"]);

        const trunkResult = yield* runStackedAction(manager, {
          cwd: trunkRepoDir,
          projectId,
          action: "push",
        });
        expect(trunkResult.branch.status).toBe("created");
        expect(trunkResult.branch.name?.startsWith("guard/")).toBe(true);
        expect(trunkResult.push.status).toBe("pushed");
        expect(
          yield* runGit(trunkRemoteDir, ["rev-parse", "refs/heads/trunk"]).pipe(
            Effect.map((r) => r.stdout.trim()),
          ),
        ).toBe(trunkShaBefore);
      }),
    25_000,
  );

  it.effect(
    "supports skipUpstreamFetch, skipPullRequestLookup with same-branch PR preservation, and open-only default-branch PR lookups",
    () =>
      Effect.gen(function* () {
        const repoDir = yield* makeTempDir("threadlines-git-manager-batch-b-");
        yield* initRepo(repoDir);
        const remoteDir = yield* createBareRemote();
        yield* configureVisibleRemoteUrlWithLocalRewrite(
          repoDir,
          "origin",
          "https://github.com/octocat/example-app.git",
          remoteDir,
        );
        yield* runGit(repoDir, ["push", "-u", "origin", "main"]);
        yield* runGit(repoDir, ["checkout", "-b", "feature/batch-b"]);
        fs.writeFileSync(path.join(repoDir, "feature.txt"), "feature\n");
        yield* runGit(repoDir, ["add", "feature.txt"]);
        yield* runGit(repoDir, ["commit", "-m", "Feature commit"]);
        yield* runGit(repoDir, ["push", "-u", "origin", "feature/batch-b"]);

        const { manager, ghCalls } = yield* makeManager({
          ghScenario: {
            prListByHeadSelector: {
              "feature/batch-b": JSON.stringify([
                {
                  number: 77,
                  title: "Feature PR",
                  url: "https://github.com/octocat/example-app/pull/77",
                  baseRefName: "main",
                  headRefName: "feature/batch-b",
                  state: "OPEN",
                },
              ]),
            },
          },
        });

        // 1) Initial interactive remoteStatus fetches PR #77 for feature/batch-b.
        const initial = yield* manager.remoteStatus({ cwd: repoDir });
        expect(initial?.pr?.number).toBe(77);
        const callsAfterInitial = ghCalls.length;
        expect(callsAfterInitial).toBeGreaterThan(0);

        // Push a new commit to the bare remote from a separate clone.
        const peerDir = yield* makeTempDir("threadlines-git-manager-batch-b-peer-");
        yield* runGit(peerDir, ["clone", remoteDir, "."]);
        yield* runGit(peerDir, ["config", "user.email", "test@example.com"]);
        yield* runGit(peerDir, ["config", "user.name", "Test User"]);
        yield* runGit(peerDir, ["checkout", "feature/batch-b"]);
        fs.writeFileSync(path.join(peerDir, "peer.txt"), "peer\n");
        yield* runGit(peerDir, ["add", "peer.txt"]);
        yield* runGit(peerDir, ["commit", "-m", "Peer commit"]);
        yield* runGit(peerDir, ["push", "origin", "feature/batch-b"]);

        // 2) skipUpstreamFetch + skipPullRequestLookup skips both git fetch and gh pr list,
        //    preserving the cached same-branch PR #77.
        const skipped = yield* manager.remoteStatus(
          { cwd: repoDir },
          { skipUpstreamFetch: true, skipPullRequestLookup: true },
        );
        expect(skipped?.behindCount).toBe(0);
        expect(skipped?.pr?.number).toBe(77);
        expect(ghCalls.length).toBe(callsAfterInitial);

        // 3) Switching to default branch `main` with skipPullRequestLookup clears the old
        //    feature branch PR without spawning gh.
        yield* runGit(repoDir, ["checkout", "main"]);
        const skippedOnMain = yield* manager.remoteStatus(
          { cwd: repoDir },
          { skipUpstreamFetch: true, skipPullRequestLookup: true },
        );
        expect(skippedOnMain?.pr).toBeNull();
        expect(ghCalls.length).toBe(callsAfterInitial);

        // 4) Interactive remoteStatus on default branch `main` queries `--state open` (not `all`).
        yield* manager.remoteStatus({ cwd: repoDir }, { skipUpstreamFetch: true });
        const newCalls = ghCalls.slice(callsAfterInitial);
        expect(newCalls.length).toBeGreaterThan(0);
        expect(newCalls.every((call) => call.includes("--state open"))).toBe(true);
      }),
    25_000,
  );
});
