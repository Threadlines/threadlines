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
import { THREADLINES_GITHUB_CLI_ENV } from "./GitHubCliEnvironment.ts";
import * as GitLabCli from "./GitLabCli.ts";
import * as SourceControlDiscovery from "./SourceControlDiscovery.ts";
import * as SourceControlProviderRegistry from "./SourceControlProviderRegistry.ts";

const hasGitGhAndWingetCommand = (command: string) =>
  command === "git" || command === "gh" || command === "winget";
const hasAllCommandsExceptJj = (command: string) => command !== "jj";
const noCommandsAvailable = () => false;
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
  "discovers tools installed or removed after startup and refreshes install actions",
  () => {
    const commands = new Set<string>();
    const commandAvailable = (command: string) => commands.has(command);
    const processMock = {
      run: (input: VcsProcess.VcsProcessInput) =>
        Effect.succeed(
          processOutput(
            input.command === "git"
              ? "git version 2.55.0.windows.4"
              : input.args[0] === "--version"
                ? "gh version 2.98.0"
                : '{"hosts":{}}',
          ),
        ),
    } satisfies Partial<VcsProcess.VcsProcessShape>;
    const testLayer = Layer.effect(
      SourceControlDiscovery.SourceControlDiscovery,
      SourceControlDiscovery.make({
        commandAvailable,
        platform: "win32",
        latestVersionResolver: noLatestToolVersion,
      }),
    ).pipe(
      Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-source-control-rescan-" })),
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
      const initial = yield* discovery.discover;
      assert.equal(
        initial.versionControlSystems.find((item) => item.kind === "git")?.status,
        "missing",
      );
      commands.add("winget");
      const installable = yield* discovery.discover;
      assert.ok(
        installable.versionControlSystems
          .find((item) => item.kind === "git")
          ?.versionAdvisory?.actions.some(
            (action) => action.kind === "runUpdate" && action.operation === "install",
          ),
      );
      commands.add("git");
      commands.add("gh");
      const installed = yield* discovery.discover;
      assert.equal(
        installed.versionControlSystems.find((item) => item.kind === "git")?.status,
        "available",
      );
      assert.equal(
        installed.sourceControlProviders.find((item) => item.kind === "github")?.status,
        "available",
      );
      commands.clear();
      const removed = yield* discovery.discover;
      assert.equal(
        removed.versionControlSystems.find((item) => item.kind === "git")?.status,
        "missing",
      );
      assert.equal(
        removed.sourceControlProviders.find((item) => item.kind === "github")?.status,
        "missing",
      );
      assert.equal(
        removed.versionControlSystems
          .find((item) => item.kind === "git")
          ?.versionAdvisory?.actions.some((action) => action.kind === "runUpdate") ?? false,
        false,
      );
    }).pipe(Effect.provide(testLayer));
  },
);

it.effect("reports implemented tools separately from locally available executables", () => {
  const processCommands: Array<string> = [];
  const processMock = {
    run: (input: VcsProcess.VcsProcessInput) => {
      processCommands.push(input.command);
      if (input.command === "gh") {
        assert.deepStrictEqual(input.env, THREADLINES_GITHUB_CLI_ENV);
      }
      if (input.command === "git") {
        return Effect.succeed(processOutput("git version 2.51.0\n"));
      }
      if (input.command === "gh" && input.args[0] === "--version") {
        return Effect.succeed(processOutput("gh version 2.83.0\n"));
      }
      if (input.command === "gh" && input.args.join(" ") === "auth status --json hosts") {
        return Effect.succeed(
          processOutput(
            JSON.stringify({
              hosts: {
                "github.com": [
                  {
                    state: "success",
                    active: true,
                    host: "github.com",
                    login: "juliusmarminge",
                    tokenSource: "keyring",
                    gitProtocol: "ssh",
                    scopes: "admin:public_key, gist, read:org, repo",
                  },
                ],
              },
            }),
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
  const testLayer = Layer.effect(
    SourceControlDiscovery.SourceControlDiscovery,
    SourceControlDiscovery.make({
      commandAvailable: hasGitGhAndWingetCommand,
      platform: "win32",
      latestVersionResolver: (target) =>
        Effect.succeed(target === "github-cli" ? "2.98.0" : "2.55.0.windows.4"),
      winGetVersionResolver: (target) =>
        Effect.succeed(target === "github-cli" ? "2.98.0" : "2.55.0.windows.4"),
    }),
  ).pipe(
    Layer.provide(
      ServerConfig.layerTest(process.cwd(), { prefix: "t3-source-control-discovery-" }),
    ),
    Layer.provide(Layer.mock(VcsProcess.VcsProcess)(processMock)),
    Layer.provide(
      sourceControlProviderRegistryTestLayer({
        process: processMock,
        commandAvailable: hasGitGhAndWingetCommand,
        bitbucket: {
          probeAuth: Effect.succeed({
            status: "unauthenticated",
            account: Option.none(),
            host: Option.some("bitbucket.org"),
            detail: Option.some(
              "Set THREADLINES_BITBUCKET_EMAIL and THREADLINES_BITBUCKET_API_TOKEN, or THREADLINES_BITBUCKET_ACCESS_TOKEN.",
            ),
          }),
        },
      }),
    ),
    Layer.provideMerge(NodeServices.layer),
  );

  return Effect.gen(function* () {
    const discovery = yield* SourceControlDiscovery.SourceControlDiscovery;
    const result = yield* discovery.discover;

    assert.deepStrictEqual(
      result.versionControlSystems.map((item) => ({
        kind: item.kind,
        implemented: item.implemented,
        status: item.status,
      })),
      [
        { kind: "git", implemented: true, status: "available" },
        { kind: "jj", implemented: true, status: "missing" },
      ],
    );
    assert.deepStrictEqual(
      result.sourceControlProviders.map((item) => ({
        kind: item.kind,
        status: item.status,
        auth: item.auth.status,
        account: item.auth.account,
      })),
      [
        {
          kind: "github",
          status: "available",
          auth: "authenticated",
          account: Option.some("juliusmarminge"),
        },
        {
          kind: "gitlab",
          status: "missing",
          auth: "unknown",
          account: Option.none(),
        },
        {
          kind: "azure-devops",
          status: "missing",
          auth: "unknown",
          account: Option.none(),
        },
        {
          kind: "bitbucket",
          status: "available",
          auth: "unauthenticated",
          account: Option.none(),
        },
        {
          kind: "gitea",
          status: "available",
          auth: "unauthenticated",
          account: Option.none(),
        },
      ],
    );
    const bitbucket = result.sourceControlProviders.find((item) => item.kind === "bitbucket");
    assert.ok(bitbucket);
    assert.strictEqual(bitbucket.executable, undefined);
    const gitea = result.sourceControlProviders.find((item) => item.kind === "gitea");
    assert.ok(gitea);
    assert.strictEqual(gitea.executable, undefined);
    const github = result.sourceControlProviders.find((item) => item.kind === "github");
    assert.ok(github);
    assert.deepStrictEqual(github.versionAdvisory, {
      status: "recommended_update",
      severity: "warning",
      currentVersion: "2.83.0",
      latestVersion: "2.98.0",
      recommendedVersion: "2.97.0",
      checkedAt: github.versionAdvisory?.checkedAt ?? null,
      message:
        "This GitHub CLI version can briefly open terminal windows during background telemetry on Windows and is below the recommended security-fix release.",
      notificationKey: "github-cli:2.98.0",
      actions: [
        {
          label: "Update now",
          kind: "runUpdate",
          target: "github-cli",
        },
        {
          label: "Copy WinGet command",
          kind: "copyCommand",
          value:
            "winget upgrade --id GitHub.cli --exact --source winget --silent --accept-source-agreements --accept-package-agreements --disable-interactivity",
        },
        {
          label: "Open releases",
          kind: "openUrl",
          value: "https://github.com/cli/cli/releases/latest",
        },
      ],
    });
    assert.deepStrictEqual(
      processCommands.filter(
        (command) => command === "jj" || command === "glab" || command === "az",
      ),
      [],
    );
  }).pipe(Effect.provide(testLayer));
});

it.effect("probes provider authentication without exposing token details", () => {
  const processMock = {
    run: (input: VcsProcess.VcsProcessInput) => {
      if (input.args[0] === "--version") {
        return Effect.succeed(processOutput(`${input.command} version test\n`));
      }
      if (input.command === "gh" && input.args.join(" ") === "auth status --json hosts") {
        return Effect.succeed(
          processOutput(
            JSON.stringify({
              hosts: {
                "github.com": [
                  {
                    state: "success",
                    active: true,
                    host: "github.com",
                    login: "octocat",
                    tokenSource: "keyring",
                    gitProtocol: "https",
                    scopes: "repo",
                  },
                ],
              },
            }),
          ),
        );
      }
      if (input.command === "glab" && input.args.join(" ") === "auth status") {
        return Effect.succeed(
          processOutput(`gitlab.com
  ✓ Logged in to gitlab.com as gitlab-user (/Users/test/.config/glab-cli/config.yml)
  ✓ Git operations for gitlab.com configured to use https protocol.
`),
        );
      }
      if (
        input.command === "az" &&
        input.args.join(" ") ===
          "extension show --name azure-devops --only-show-errors --query name -o tsv"
      ) {
        return Effect.succeed(processOutput("azure-devops\n"));
      }
      if (
        input.command === "az" &&
        input.args.join(" ") === "account show --query user.name -o tsv"
      ) {
        return Effect.succeed(processOutput("azure-user@example.com\n"));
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
      commandAvailable: hasAllCommandsExceptJj,
      latestVersionResolver: noLatestToolVersion,
    }),
  ).pipe(
    Layer.provide(
      ServerConfig.layerTest(process.cwd(), { prefix: "t3-source-control-auth-discovery-" }),
    ),
    Layer.provide(Layer.mock(VcsProcess.VcsProcess)(processMock)),
    Layer.provide(
      sourceControlProviderRegistryTestLayer({
        process: processMock,
        commandAvailable: hasAllCommandsExceptJj,
        bitbucket: {
          probeAuth: Effect.succeed({
            status: "authenticated",
            account: Option.some("bitbucket-user"),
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

    assert.deepStrictEqual(
      result.sourceControlProviders.map((item) => ({
        kind: item.kind,
        auth: item.auth.status,
        account: item.auth.account,
        detail: item.auth.detail,
      })),
      [
        {
          kind: "github",
          auth: "authenticated",
          account: Option.some("octocat"),
          detail: Option.none(),
        },
        {
          kind: "gitlab",
          auth: "authenticated",
          account: Option.some("gitlab-user"),
          detail: Option.none(),
        },
        {
          kind: "azure-devops",
          auth: "authenticated",
          account: Option.some("azure-user@example.com"),
          detail: Option.none(),
        },
        {
          kind: "bitbucket",
          auth: "authenticated",
          account: Option.some("bitbucket-user"),
          detail: Option.none(),
        },
        {
          kind: "gitea",
          auth: "unauthenticated",
          account: Option.none(),
          detail: Option.none(),
        },
      ],
    );
    assert.strictEqual(
      result.sourceControlProviders.find((item) => item.kind === "gitlab")?.auth.preferredProtocol,
      "https",
    );
  }).pipe(Effect.provide(testLayer));
});

it.effect("skips unavailable discovery commands before spawning probes", () => {
  const processCommands: Array<string> = [];
  const processMock = {
    run: (input: VcsProcess.VcsProcessInput) => {
      processCommands.push(input.command);
      return Effect.fail(
        new VcsProcessSpawnError({
          operation: input.operation,
          command: input.command,
          cwd: input.cwd,
          cause: new Error(`${input.command} should not be spawned`),
        }),
      );
    },
  } satisfies Partial<VcsProcess.VcsProcessShape>;
  const testLayer = Layer.effect(
    SourceControlDiscovery.SourceControlDiscovery,
    SourceControlDiscovery.make({
      commandAvailable: noCommandsAvailable,
      latestVersionResolver: noLatestToolVersion,
    }),
  ).pipe(
    Layer.provide(
      ServerConfig.layerTest(process.cwd(), { prefix: "t3-source-control-skip-discovery-" }),
    ),
    Layer.provide(Layer.mock(VcsProcess.VcsProcess)(processMock)),
    Layer.provide(
      sourceControlProviderRegistryTestLayer({
        process: processMock,
        commandAvailable: noCommandsAvailable,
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

    assert.deepStrictEqual(
      result.versionControlSystems.map((item) => ({
        kind: item.kind,
        status: item.status,
      })),
      [
        { kind: "git", status: "missing" },
        { kind: "jj", status: "missing" },
      ],
    );
    assert.deepStrictEqual(
      result.sourceControlProviders
        .filter((item) => item.kind !== "bitbucket" && item.kind !== "gitea")
        .map((item) => ({
          kind: item.kind,
          status: item.status,
        })),
      [
        { kind: "github", status: "missing" },
        { kind: "gitlab", status: "missing" },
        { kind: "azure-devops", status: "missing" },
      ],
    );
    assert.deepStrictEqual(processCommands, []);
  }).pipe(Effect.provide(testLayer));
});

it.effect("offers allowlisted Homebrew installs for missing macOS tools", () => {
  const hasOnlyHomebrew = (command: string) => command === "brew";
  const processMock = {
    run: (input: VcsProcess.VcsProcessInput) =>
      Effect.fail(
        new VcsProcessSpawnError({
          operation: input.operation,
          command: input.command,
          cwd: input.cwd,
          cause: new Error(`${input.command} should not be spawned`),
        }),
      ),
  } satisfies Partial<VcsProcess.VcsProcessShape>;
  const testLayer = Layer.effect(
    SourceControlDiscovery.SourceControlDiscovery,
    SourceControlDiscovery.make({
      commandAvailable: hasOnlyHomebrew,
      platform: "darwin",
      latestVersionResolver: noLatestToolVersion,
    }),
  ).pipe(
    Layer.provide(
      ServerConfig.layerTest(process.cwd(), { prefix: "t3-source-control-brew-discovery-" }),
    ),
    Layer.provide(Layer.mock(VcsProcess.VcsProcess)(processMock)),
    Layer.provide(
      sourceControlProviderRegistryTestLayer({
        process: processMock,
        commandAvailable: hasOnlyHomebrew,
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
    const actions = [...result.versionControlSystems, ...result.sourceControlProviders].flatMap(
      (item) => item.versionAdvisory?.actions.filter((action) => action.kind === "runUpdate") ?? [],
    );

    assert.deepStrictEqual(
      actions.map((action) =>
        action.kind === "runUpdate" ? [action.target, action.operation] : null,
      ),
      [
        ["git", "install"],
        ["jj", "install"],
        ["github-cli", "install"],
        ["gitlab-cli", "install"],
        ["azure-cli", "install"],
      ],
    );
  }).pipe(Effect.provide(testLayer));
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

it.effect("gates Homebrew GitHub CLI update actions on the Homebrew catalog version", () => {
  let homebrewFormulaVersion: string | null = "2.107.0";
  const hasGhAndBrew = (command: string) => command === "gh" || command === "brew";
  const processMock = {
    run: (input: VcsProcess.VcsProcessInput) => {
      if (input.command === "gh" && input.args[0] === "--version") {
        return Effect.succeed(processOutput("gh version 2.107.0 (2026-12-10)\n"));
      }
      if (input.command === "gh" && input.args.join(" ") === "auth status --json hosts") {
        return Effect.succeed(processOutput('{"hosts":{}}'));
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
      commandAvailable: hasGhAndBrew,
      platform: "darwin",
      homebrewManagedExecutable: (executable) => executable === "gh",
      latestVersionResolver: (target) => Effect.succeed(target === "github-cli" ? "2.108.0" : null),
      homebrewVersionResolver: () => Effect.succeed(homebrewFormulaVersion),
    }),
  ).pipe(
    Layer.provide(
      ServerConfig.layerTest(process.cwd(), { prefix: "t3-source-control-brew-catalog-" }),
    ),
    Layer.provide(Layer.mock(VcsProcess.VcsProcess)(processMock)),
    Layer.provide(
      sourceControlProviderRegistryTestLayer({
        process: processMock,
        commandAvailable: hasGhAndBrew,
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
    const beforeHomebrewPublishes = yield* discovery.discover;
    const waitingGitHub = beforeHomebrewPublishes.sourceControlProviders.find(
      (item) => item.kind === "github",
    );
    assert.strictEqual(waitingGitHub?.versionAdvisory?.status, "behind_latest");
    assert.strictEqual(waitingGitHub?.versionAdvisory?.notificationKey, null);
    assert.strictEqual(
      waitingGitHub?.versionAdvisory?.actions.some((action) => action.kind === "runUpdate"),
      false,
    );

    homebrewFormulaVersion = "2.108.0";
    const afterHomebrewPublishes = yield* discovery.discover;
    const readyGitHub = afterHomebrewPublishes.sourceControlProviders.find(
      (item) => item.kind === "github",
    );
    assert.strictEqual(readyGitHub?.versionAdvisory?.status, "behind_latest");
    assert.strictEqual(readyGitHub?.versionAdvisory?.notificationKey, "github-cli:2.108.0");
    assert.strictEqual(
      readyGitHub?.versionAdvisory?.actions.some((action) => action.kind === "runUpdate"),
      true,
    );
  }).pipe(Effect.provide(testLayer));
});
