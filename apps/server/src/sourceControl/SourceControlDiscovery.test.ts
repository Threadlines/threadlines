import { assert, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { ChildProcessSpawner } from "effect/process";
import { VcsProcessSpawnError, VcsProcessTimeoutError } from "@threadlines/contracts";

import { ServerConfig } from "../config.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as AzureDevOpsCli from "./AzureDevOpsCli.ts";
import * as BitbucketApi from "./BitbucketApi.ts";
import * as GiteaApi from "./GiteaApi.ts";
import * as GitHubCli from "./GitHubCli.ts";
import * as GitLabCli from "./GitLabCli.ts";
import * as SourceControlDiscovery from "./SourceControlDiscovery.ts";
import * as SourceControlProviderRegistry from "./SourceControlProviderRegistry.ts";

const noLatestToolVersion = () => Effect.succeed(null);

const sourceControlProviderRegistryTestLayer = (input: {
  readonly bitbucket: Partial<BitbucketApi.BitbucketApiShape>;
  readonly gitea?: Partial<GiteaApi.GiteaApiShape>;
  readonly process: Partial<VcsProcess.VcsProcessShape>;
  readonly commandAvailable?: (command: string) => boolean;
}) =>
  Layer.effect(
    SourceControlProviderRegistry.SourceControlProviderRegistry,
    SourceControlProviderRegistry.make(
      input.commandAvailable ? { commandAvailable: input.commandAvailable } : undefined,
    ),
  ).pipe(
    Layer.provide(
      Layer.mergeAll(
        ServerConfig.layerTest(process.cwd(), { prefix: "t3-source-control-registry-test-" }).pipe(
          Layer.provide(NodeServices.layer),
        ),
        Layer.mock(AzureDevOpsCli.AzureDevOpsCli)({}),
        Layer.mock(BitbucketApi.BitbucketApi)(input.bitbucket),
        Layer.mock(GiteaApi.GiteaApi)({
          probeAuth: Effect.succeed({
            status: "unauthenticated",
            account: Option.none(),
            host: Option.none(),
            detail: Option.none(),
            accounts: [],
          }),
          refineUnknownRemote: () => Effect.succeed(null),
          ...input.gitea,
        }),
        Layer.mock(GitHubCli.GitHubCli)({}),
        Layer.mock(GitLabCli.GitLabCli)({}),
        Layer.mock(VcsDriverRegistry.VcsDriverRegistry)({}),
        Layer.mock(VcsProcess.VcsProcess)(input.process),
      ),
    ),
  );

const processOutput = (
  stdout: string,
  options?: {
    readonly stderr?: string;
    readonly exitCode?: ChildProcessSpawner.ExitCode;
  },
): VcsProcess.VcsProcessOutput => ({
  exitCode: options?.exitCode ?? ChildProcessSpawner.ExitCode(0),
  stdout,
  stderr: options?.stderr ?? "",
  stdoutTruncated: false,
  stderrTruncated: false,
});

it.effect(
  "marks Azure DevOps missing when az is installed without the azure-devops extension",
  () => {
    const hasAzAndBrew = (command: string) => command === "az" || command === "brew";
    const azArgs: Array<string> = [];
    const processMock = {
      run: (input: VcsProcess.VcsProcessInput) => {
        if (input.command === "az") {
          azArgs.push(input.args.join(" "));
          if (input.args[0] === "--version") {
            return Effect.succeed(processOutput("azure-cli 2.67.0\n"));
          }
          if (input.args[0] === "extension") {
            return Effect.succeed(
              processOutput("", {
                stderr: "The extension azure-devops is not installed.\n",
                exitCode: ChildProcessSpawner.ExitCode(3),
              }),
            );
          }
          if (input.args[0] === "account") {
            return Effect.succeed(processOutput("azure-user@example.com\n"));
          }
        }
        return Effect.fail(
          new VcsProcessSpawnError({
            operation: input.operation,
            command: input.command,
            cwd: input.cwd,
            cause: new Error(`${input.command} not found`),
          }),
        );
      },
    } satisfies Partial<VcsProcess.VcsProcessShape>;
    const testLayer = Layer.effect(
      SourceControlDiscovery.SourceControlDiscovery,
      SourceControlDiscovery.make({
        commandAvailable: hasAzAndBrew,
        platform: "darwin",
        latestVersionResolver: noLatestToolVersion,
      }),
    ).pipe(
      Layer.provide(
        ServerConfig.layerTest(process.cwd(), { prefix: "t3-source-control-az-ext-discovery-" }),
      ),
      Layer.provide(Layer.mock(VcsProcess.VcsProcess)(processMock)),
      Layer.provide(
        sourceControlProviderRegistryTestLayer({
          process: processMock,
          commandAvailable: hasAzAndBrew,
          bitbucket: {
            probeAuth: Effect.succeed({
              status: "unauthenticated",
              account: Option.none(),
              host: Option.some("bitbucket.org"),
              detail: Option.none(),
            }),
          },
        }),
      ),
      Layer.provideMerge(NodeServices.layer),
    );

    return Effect.gen(function* () {
      const discovery = yield* SourceControlDiscovery.SourceControlDiscovery;
      const result = yield* discovery.discover;
      const azure = result.sourceControlProviders.find((item) => item.kind === "azure-devops");

      assert.ok(azure);
      assert.strictEqual(azure.status, "missing");
      assert.deepStrictEqual(azure.version, Option.some("azure-cli 2.67.0"));
      assert.strictEqual(azure.auth.status, "unknown");
      assert.match(azure.installHint, /az extension add --name azure-devops/);
      assert.strictEqual(azure.versionAdvisory?.status, "install_available");
      assert.strictEqual(azure.versionAdvisory?.currentVersion, "azure-cli 2.67.0");
      assert.deepStrictEqual(
        azure.versionAdvisory?.actions.find((action) => action.kind === "copyCommand"),
        {
          label: "Copy extension command",
          kind: "copyCommand",
          value: "az extension add --name azure-devops",
        },
      );
      assert.strictEqual(
        azure.versionAdvisory?.actions.some((action) => action.kind === "runUpdate") ?? false,
        false,
      );
      // Auth probe is skipped once the required extension is missing.
      assert.strictEqual(
        azArgs.some((entry) => entry.startsWith("account ")),
        false,
      );
    }).pipe(Effect.provide(testLayer));
  },
);

it.effect("preserves timeout diagnostics when the azure-devops extension check times out", () => {
  const hasAz = (command: string) => command === "az";
  const azArgs: Array<string> = [];
  const processMock = {
    run: (input: VcsProcess.VcsProcessInput) => {
      if (input.command === "az") {
        azArgs.push(input.args.join(" "));
        if (input.args[0] === "--version") {
          return Effect.succeed(processOutput("azure-cli 2.67.0\n"));
        }
        if (input.args[0] === "extension") {
          return Effect.fail(
            new VcsProcessTimeoutError({
              operation: input.operation,
              command: input.command,
              cwd: input.cwd,
              timeoutMs: 5_000,
            }),
          );
        }
      }
      return Effect.fail(
        new VcsProcessSpawnError({
          operation: input.operation,
          command: input.command,
          cwd: input.cwd,
          cause: new Error(`${input.command} not found`),
        }),
      );
    },
  } satisfies Partial<VcsProcess.VcsProcessShape>;
  const testLayer = Layer.effect(
    SourceControlDiscovery.SourceControlDiscovery,
    SourceControlDiscovery.make({
      commandAvailable: hasAz,
      platform: "darwin",
      latestVersionResolver: noLatestToolVersion,
    }),
  ).pipe(
    Layer.provide(
      ServerConfig.layerTest(process.cwd(), { prefix: "t3-source-control-az-timeout-" }),
    ),
    Layer.provide(Layer.mock(VcsProcess.VcsProcess)(processMock)),
    Layer.provide(
      sourceControlProviderRegistryTestLayer({
        process: processMock,
        commandAvailable: hasAz,
        bitbucket: {
          probeAuth: Effect.succeed({
            status: "unauthenticated",
            account: Option.none(),
            host: Option.some("bitbucket.org"),
            detail: Option.none(),
          }),
        },
      }),
    ),
    Layer.provideMerge(NodeServices.layer),
  );

  return Effect.gen(function* () {
    const discovery = yield* SourceControlDiscovery.SourceControlDiscovery;
    const result = yield* discovery.discover;
    const azure = result.sourceControlProviders.find((item) => item.kind === "azure-devops");

    assert.ok(azure);
    assert.strictEqual(azure.status, "available");
    assert.strictEqual(azure.auth.status, "unknown");
    assert.match(
      Option.getOrElse(azure.detail, () => ""),
      /timed out/i,
    );
    assert.match(
      Option.getOrElse(azure.auth.detail, () => ""),
      /timed out/i,
    );
    assert.strictEqual(azure.versionAdvisory, undefined);
    assert.strictEqual(
      azArgs.some((entry) => entry.startsWith("account ")),
      false,
    );
  }).pipe(Effect.provide(testLayer));
});

it.effect(
  "uses configured gitBinaryPath, exposes global gitDetails, and suppresses system Git update actions",
  () => {
    const customGit = "C:\\Program Files\\CustomGit\\bin\\git.exe";
    const invokedCommands: Array<{ readonly command: string; readonly args: readonly string[] }> =
      [];
    const processMock = {
      run: (input: VcsProcess.VcsProcessInput) => {
        invokedCommands.push({ command: input.command, args: input.args });
        if (input.command === customGit && input.args[0] === "--version") {
          return Effect.succeed(processOutput("git version 2.49.0\n"));
        }
        if (input.command === customGit && input.args[0] === "config") {
          return Effect.succeed(
            processOutput(
              [
                "user.name\nWill Test",
                "user.email\nwill@example.com",
                "commit.gpgsign",
                "gpg.format\nssh",
                "user.signingkey\n~/.ssh/id_ed25519.pub",
              ].join("\0") + "\0",
            ),
          );
        }
        return Effect.fail(
          new VcsProcessSpawnError({
            operation: input.operation,
            command: input.command,
            cwd: input.cwd,
            cause: new Error(`${input.command} not found`),
          }),
        );
      },
    } satisfies Partial<VcsProcess.VcsProcessShape>;

    const commandAvailable = (command: string) => command === customGit || command === "winget";
    const testLayer = Layer.effect(
      SourceControlDiscovery.SourceControlDiscovery,
      SourceControlDiscovery.make({
        commandAvailable,
        platform: "win32",
        latestVersionResolver: (target) =>
          Effect.succeed(target === "github-cli" ? null : "2.55.0.windows.4"),
        winGetVersionResolver: (target) =>
          Effect.succeed(target === "github-cli" ? null : "2.55.0.windows.4"),
      }),
    ).pipe(
      Layer.provide(
        ServerConfig.layerTest(process.cwd(), { prefix: "t3-source-control-custom-git-" }),
      ),
      Layer.provide(ServerSettingsService.layerTest({ gitBinaryPath: customGit })),
      Layer.provide(Layer.mock(VcsProcess.VcsProcess)(processMock)),
      Layer.provide(
        sourceControlProviderRegistryTestLayer({
          process: processMock,
          commandAvailable,
          bitbucket: {
            probeAuth: Effect.succeed({
              status: "unauthenticated",
              account: Option.none(),
              host: Option.none(),
              detail: Option.none(),
            }),
          },
        }),
      ),
      Layer.provideMerge(NodeServices.layer),
    );

    return Effect.gen(function* () {
      const discovery = yield* SourceControlDiscovery.SourceControlDiscovery;
      const result = yield* discovery.discover;
      const gitItem = result.versionControlSystems.find((item) => item.kind === "git");

      assert.ok(gitItem);
      assert.strictEqual(gitItem.status, "available");
      assert.strictEqual(gitItem.executable, customGit);
      assert.deepStrictEqual(gitItem.gitDetails, {
        userName: "Will Test",
        userEmail: "will@example.com",
        commitSigning: true,
        signingFormat: "ssh",
        signingKeyConfigured: true,
        resolvedBinaryPath: customGit,
      });
      // Must not offer automatic Git-for-Windows / WinGet update over a custom binary path.
      assert.strictEqual(
        gitItem.versionAdvisory?.actions.some((action) => action.kind === "runUpdate") ?? false,
        false,
      );
      assert.ok(invokedCommands.some((entry) => entry.command === customGit));
    }).pipe(Effect.provide(testLayer));
  },
);

it.effect("gives the command that installs Git on Linux", () => {
  const processMock = {
    run: (input: VcsProcess.VcsProcessInput) =>
      Effect.fail(
        new VcsProcessSpawnError({
          operation: input.operation,
          command: input.command,
          cwd: input.cwd,
          cause: new Error(`${input.command} not found`),
        }),
      ),
  } satisfies Partial<VcsProcess.VcsProcessShape>;
  const testLayer = Layer.effect(
    SourceControlDiscovery.SourceControlDiscovery,
    SourceControlDiscovery.make({
      commandAvailable: (command) => command === "apt-get",
      platform: "linux",
      latestVersionResolver: noLatestToolVersion,
    }),
  ).pipe(
    Layer.provide(
      ServerConfig.layerTest(process.cwd(), { prefix: "t3-source-control-linux-git-" }),
    ),
    Layer.provide(Layer.mock(VcsProcess.VcsProcess)(processMock)),
    Layer.provide(
      sourceControlProviderRegistryTestLayer({
        process: processMock,
        commandAvailable: () => false,
        bitbucket: {
          probeAuth: Effect.succeed({
            status: "unauthenticated",
            account: Option.none(),
            host: Option.none(),
            detail: Option.none(),
          }),
        },
      }),
    ),
    Layer.provideMerge(NodeServices.layer),
  );

  return Effect.gen(function* () {
    const discovery = yield* SourceControlDiscovery.SourceControlDiscovery;
    const result = yield* discovery.discover;
    const gitItem = result.versionControlSystems.find((item) => item.kind === "git");

    assert.ok(gitItem);
    assert.strictEqual(gitItem.status, "missing");
    assert.include(gitItem.installHint, "sudo apt install git");
    // It asks for a password, so it is shown to copy and never run here.
    assert.deepEqual(
      gitItem.versionAdvisory?.actions.map((action) =>
        action.kind === "runUpdate" ? action.kind : [action.kind, action.value],
      ),
      [
        ["copyCommand", "sudo apt install git"],
        ["openUrl", "https://git-scm.com/downloads"],
      ],
    );
  }).pipe(Effect.provide(testLayer));
});

it.effect("rejects relative gitBinaryPath values in discovery without spawning them", () => {
  const invokedCommands: Array<string> = [];
  const processMock = {
    run: (input: VcsProcess.VcsProcessInput) => {
      invokedCommands.push(input.command);
      return Effect.succeed(processOutput("git version 2.49.0\n"));
    },
  } satisfies Partial<VcsProcess.VcsProcessShape>;
  const testLayer = Layer.effect(
    SourceControlDiscovery.SourceControlDiscovery,
    SourceControlDiscovery.make({
      commandAvailable: () => true,
      latestVersionResolver: noLatestToolVersion,
    }),
  ).pipe(
    Layer.provide(
      ServerConfig.layerTest(process.cwd(), { prefix: "t3-source-control-relative-git-" }),
    ),
    Layer.provide(ServerSettingsService.layerTest({ gitBinaryPath: "./tools/git" })),
    Layer.provide(Layer.mock(VcsProcess.VcsProcess)(processMock)),
    Layer.provide(
      sourceControlProviderRegistryTestLayer({
        process: processMock,
        commandAvailable: () => false,
        bitbucket: {
          probeAuth: Effect.succeed({
            status: "unauthenticated",
            account: Option.none(),
            host: Option.none(),
            detail: Option.none(),
          }),
        },
      }),
    ),
    Layer.provideMerge(NodeServices.layer),
  );

  return Effect.gen(function* () {
    const discovery = yield* SourceControlDiscovery.SourceControlDiscovery;
    const result = yield* discovery.discover;
    const gitItem = result.versionControlSystems.find((item) => item.kind === "git");

    assert.ok(gitItem);
    assert.strictEqual(gitItem.status, "missing");
    assert.match(
      Option.getOrElse(gitItem.detail, () => ""),
      /absolute(?:\s+Windows)?\s+path/iu,
    );
    assert.strictEqual(invokedCommands.includes("./tools/git"), false);
  }).pipe(Effect.provide(testLayer));
});

it.effect(
  "uses configured jjBinaryPath, suppresses system install actions, and rejects wrong-OS jjBinaryPath on POSIX",
  () => {
    const customJj = "/opt/custom/bin/jj";
    const invokedCommands: Array<string> = [];
    const processMock = {
      run: (input: VcsProcess.VcsProcessInput) => {
        invokedCommands.push(input.command);
        if (input.command === customJj && input.args[0] === "--version") {
          return Effect.succeed(processOutput("jj 0.28.0\n"));
        }
        return Effect.fail(
          new VcsProcessSpawnError({
            operation: input.operation,
            command: input.command,
            cwd: input.cwd,
            cause: new Error(`${input.command} not found`),
          }),
        );
      },
    } satisfies Partial<VcsProcess.VcsProcessShape>;

    const makeDiscoveryLayer = (jjBinaryPath: string, commandAvailable: (cmd: string) => boolean) =>
      Layer.effect(
        SourceControlDiscovery.SourceControlDiscovery,
        SourceControlDiscovery.make({
          commandAvailable,
          platform: "darwin",
          latestVersionResolver: noLatestToolVersion,
        }),
      ).pipe(
        Layer.provide(
          ServerConfig.layerTest(process.cwd(), { prefix: "t3-source-control-custom-jj-" }),
        ),
        Layer.provide(ServerSettingsService.layerTest({ jjBinaryPath })),
        Layer.provide(Layer.mock(VcsProcess.VcsProcess)(processMock)),
        Layer.provide(
          sourceControlProviderRegistryTestLayer({
            process: processMock,
            commandAvailable: () => false,
            bitbucket: {
              probeAuth: Effect.succeed({
                status: "unauthenticated",
                account: Option.none(),
                host: Option.none(),
                detail: Option.none(),
              }),
            },
          }),
        ),
        Layer.provideMerge(NodeServices.layer),
      );

    return Effect.gen(function* () {
      const validResult = yield* Effect.gen(function* () {
        const discovery = yield* SourceControlDiscovery.SourceControlDiscovery;
        return yield* discovery.discover;
      }).pipe(
        Effect.provide(
          makeDiscoveryLayer(customJj, (command) => command === customJj || command === "brew"),
        ),
      );
      const jjItem = validResult.versionControlSystems.find((item) => item.kind === "jj");
      assert.ok(jjItem);
      assert.strictEqual(jjItem.status, "available");
      assert.strictEqual(jjItem.executable, customJj);
      assert.strictEqual(Option.getOrNull(jjItem.version), "jj 0.28.0");
      assert.strictEqual(
        jjItem.versionAdvisory?.actions.some((action) => action.kind === "runUpdate") ?? false,
        false,
      );

      // A Windows drive path must be rejected on macOS/Linux before spawning.
      const wrongOsResult = yield* Effect.gen(function* () {
        const discovery = yield* SourceControlDiscovery.SourceControlDiscovery;
        return yield* discovery.discover;
      }).pipe(Effect.provide(makeDiscoveryLayer("C:/tools/jj.exe", () => true)));
      const wrongOsJj = wrongOsResult.versionControlSystems.find((item) => item.kind === "jj");
      assert.ok(wrongOsJj);
      assert.strictEqual(wrongOsJj.status, "missing");
      assert.strictEqual(invokedCommands.includes("C:/tools/jj.exe"), false);
    });
  },
);
