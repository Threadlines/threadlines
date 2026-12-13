// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFs from "node:fs/promises";
import * as NodePath from "node:path";
import { assert, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { ChildProcessSpawner } from "effect/process";
import * as TestClock from "effect/testing/TestClock";

import { ServerConfig } from "../config.ts";
import type * as VcsDriver from "../vcs/VcsDriver.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as AzureDevOpsCli from "./AzureDevOpsCli.ts";
import * as BitbucketApi from "./BitbucketApi.ts";
import * as GiteaApi from "./GiteaApi.ts";
import * as GitHubCli from "./GitHubCli.ts";
import * as GitLabCli from "./GitLabCli.ts";
import * as SourceControlProviderRegistry from "./SourceControlProviderRegistry.ts";

const TEST_EPOCH = DateTime.makeUnsafe("1970-01-01T00:00:00.000Z");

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

function makeRegistry(input: {
  readonly remotes: ReadonlyArray<{
    readonly name: string;
    readonly url: string;
  }>;
  readonly process?: Partial<VcsProcess.VcsProcessShape>;
  readonly gitea?: Partial<GiteaApi.GiteaApiShape>;
}) {
  const driver = {
    listRemotes: () =>
      Effect.succeed({
        remotes: input.remotes.map((remote) => ({
          ...remote,
          pushUrl: Option.none(),
          isPrimary: remote.name === "origin",
        })),
        freshness: {
          source: "live-local" as const,
          observedAt: TEST_EPOCH,
          expiresAt: Option.none(),
        },
      }),
  } satisfies Partial<VcsDriver.VcsDriverShape>;

  const registryLayer = Layer.mock(VcsDriverRegistry.VcsDriverRegistry)({
    get: () => Effect.succeed(driver as unknown as VcsDriver.VcsDriverShape),
    resolve: () =>
      Effect.succeed({
        kind: "git",
        repository: {
          kind: "git",
          rootPath: "/repo",
          metadataPath: null,
          freshness: {
            source: "live-local" as const,
            observedAt: TEST_EPOCH,
            expiresAt: Option.none(),
          },
        },
        driver: driver as unknown as VcsDriver.VcsDriverShape,
      }),
  });

  const processLayer = Layer.mock(VcsProcess.VcsProcess)({
    run: () => Effect.succeed(processOutput("")),
    ...input.process,
  });

  return SourceControlProviderRegistry.make().pipe(
    Effect.provide(
      Layer.mergeAll(
        registryLayer,
        processLayer,
        Layer.mock(AzureDevOpsCli.AzureDevOpsCli)({}),
        Layer.mock(BitbucketApi.BitbucketApi)({}),
        Layer.mock(GiteaApi.GiteaApi)({
          refineUnknownRemote: () => Effect.succeed(null),
          ...input.gitea,
        }),
        Layer.mock(GitHubCli.GitHubCli)({}),
        Layer.mock(GitLabCli.GitLabCli)({}),
        ServerConfig.layerTest(process.cwd(), { prefix: "t3-source-control-registry-test-" }).pipe(
          Layer.provide(NodeServices.layer),
        ),
      ),
    ),
  );
}

it.effect("routes GitHub remotes to the GitHub provider", () =>
  Effect.gen(function* () {
    const registry = yield* makeRegistry({
      remotes: [{ name: "origin", url: "git@github.com:pingdotgg/t3code.git" }],
    });

    const provider = yield* registry.resolve({ cwd: "/repo" });

    assert.strictEqual(provider.kind, "github");
  }),
);

it.effect("routes directly by provider kind for remote-first workflows", () =>
  Effect.gen(function* () {
    const registry = yield* makeRegistry({
      remotes: [],
    });

    const provider = yield* registry.get("github");

    assert.strictEqual(provider.kind, "github");
  }),
);

it.effect("routes GitLab remotes to the GitLab provider", () =>
  Effect.gen(function* () {
    const registry = yield* makeRegistry({
      remotes: [{ name: "origin", url: "git@gitlab.com:group/project.git" }],
    });

    const provider = yield* registry.resolve({ cwd: "/repo" });

    assert.strictEqual(provider.kind, "gitlab");
  }),
);

it.effect("routes authenticated self-hosted GitLab remotes without relying on host naming", () =>
  Effect.gen(function* () {
    const registry = yield* makeRegistry({
      remotes: [{ name: "origin", url: "https://self-hosted.example.test/group/project.git" }],
      process: {
        run: () =>
          Effect.succeed(
            processOutput(
              `gitlab.com
  x gitlab.com: API call failed: 401 Unauthorized
  ! No token found
self-hosted.example.test
  ✓ Logged in to self-hosted.example.test as gitlab-user
  ✓ Token found: ******
`,
              { exitCode: ChildProcessSpawner.ExitCode(1) },
            ),
          ),
      },
    });

    const provider = yield* registry.resolve({ cwd: "/repo" });

    assert.strictEqual(provider.kind, "gitlab");
  }),
);

it.effect("routes authenticated self-hosted GitLab remotes on non-standard ports", () =>
  Effect.gen(function* () {
    const registry = yield* makeRegistry({
      remotes: [{ name: "origin", url: "https://self-hosted.example.test:8443/group/project.git" }],
      process: {
        run: (input) =>
          Effect.succeed(
            processOutput(
              input.command === "glab"
                ? `self-hosted.example.test:8443
  ✓ Logged in to self-hosted.example.test:8443 as gitlab-user
  ✓ Token found: ******
`
                : "",
            ),
          ),
      },
    });

    const provider = yield* registry.resolve({ cwd: "/repo" });

    assert.strictEqual(provider.kind, "gitlab");
  }),
);

it.effect("routes custom-domain GHES remotes over SSH ports using gh auth status", () =>
  Effect.gen(function* () {
    const registry = yield* makeRegistry({
      remotes: [{ name: "origin", url: "ssh://git@git.corp.internal:2222/acme/app.git" }],
      process: {
        run: (input) =>
          Effect.succeed(
            processOutput(
              input.command === "gh"
                ? JSON.stringify({
                    hosts: {
                      "git.corp.internal": [
                        {
                          state: "success",
                          active: true,
                          host: "git.corp.internal",
                          login: "enterprise-user",
                          gitProtocol: "ssh",
                        },
                      ],
                    },
                  })
                : "",
            ),
          ),
      },
    });

    const handle = yield* registry.resolveHandle({ cwd: "/repo" });

    assert.strictEqual(handle.provider.kind, "github");
    assert.deepStrictEqual(handle.context?.provider, {
      kind: "github",
      name: "GitHub Self-Hosted",
      baseUrl: "https://git.corp.internal",
    });
  }),
);

it.effect("routes custom-domain GitLab remotes over custom SSH ports using glab auth status", () =>
  Effect.gen(function* () {
    const registry = yield* makeRegistry({
      remotes: [{ name: "origin", url: "ssh://git@forge.corp.internal:2222/team/app.git" }],
      process: {
        run: (input) =>
          Effect.succeed(
            processOutput(
              input.command === "glab"
                ? `forge.corp.internal
  ✓ Logged in to forge.corp.internal as gitlab-user
  ✓ Token found: ******
`
                : "",
            ),
          ),
      },
    });

    const handle = yield* registry.resolveHandle({ cwd: "/repo" });

    assert.strictEqual(handle.provider.kind, "gitlab");
    assert.strictEqual(handle.context?.provider.baseUrl, "https://forge.corp.internal");
  }),
);

it.effect("routes Bitbucket remotes to the Bitbucket provider", () =>
  Effect.gen(function* () {
    const registry = yield* makeRegistry({
      remotes: [{ name: "origin", url: "git@bitbucket.org:pingdotgg/t3code.git" }],
    });

    const provider = yield* registry.resolve({ cwd: "/repo" });

    assert.strictEqual(provider.kind, "bitbucket");
  }),
);

it.effect("does not route self-hosted Bitbucket remotes to Bitbucket Cloud", () =>
  Effect.gen(function* () {
    const registry = yield* makeRegistry({
      remotes: [{ name: "origin", url: "git@bitbucket.corp.internal:team/app.git" }],
    });

    const provider = yield* registry.resolve({ cwd: "/repo" });

    assert.strictEqual(provider.kind, "unknown");
  }),
);

it.effect("routes Azure DevOps remotes to the Azure DevOps provider", () =>
  Effect.gen(function* () {
    const registry = yield* makeRegistry({
      remotes: [{ name: "origin", url: "https://dev.azure.com/acme/project/_git/repo" }],
    });

    const provider = yield* registry.resolve({ cwd: "/repo" });

    assert.strictEqual(provider.kind, "azure-devops");
  }),
);

it.effect("routes Azure DevOps SSH remotes to the Azure DevOps provider", () =>
  Effect.gen(function* () {
    const registry = yield* makeRegistry({
      remotes: [{ name: "origin", url: "git@ssh.dev.azure.com:v3/acme/project/repo" }],
    });

    const provider = yield* registry.resolve({ cwd: "/repo" });

    assert.strictEqual(provider.kind, "azure-devops");
  }),
);

it.effect("falls back to a non-origin remote when origin is not configured", () =>
  Effect.gen(function* () {
    const registry = yield* makeRegistry({
      remotes: [{ name: "upstream", url: "https://dev.azure.com/acme/project/_git/repo" }],
    });

    const provider = yield* registry.resolve({ cwd: "/repo" });

    assert.strictEqual(provider.kind, "azure-devops");
  }),
);

it.effect("routes Codeberg and Forgejo remotes to the Gitea provider", () =>
  Effect.gen(function* () {
    const codeberg = yield* makeRegistry({
      remotes: [{ name: "origin", url: "git@codeberg.org:alice/widget.git" }],
    });
    const codebergHandle = yield* codeberg.resolveHandle({ cwd: "/repo" });
    assert.strictEqual(codebergHandle.provider.kind, "gitea");
    assert.strictEqual(codebergHandle.context?.provider.name, "Codeberg");

    const forgejo = yield* makeRegistry({
      remotes: [{ name: "origin", url: "https://forgejo.example.org/team/app.git" }],
    });
    const forgejoHandle = yield* forgejo.resolveHandle({ cwd: "/repo" });
    assert.strictEqual(forgejoHandle.provider.kind, "gitea");
    assert.strictEqual(forgejoHandle.context?.provider.name, "Forgejo");
  }),
);

it.effect("refines custom-domain Gitea/Forgejo remotes via authenticated host discovery", () =>
  Effect.gen(function* () {
    const registry = yield* makeRegistry({
      remotes: [{ name: "origin", url: "ssh://git@git.company.internal:2222/team/app.git" }],
      gitea: {
        refineUnknownRemote: () =>
          Effect.succeed({
            kind: "gitea" as const,
            name: "Forgejo",
            baseUrl: "https://git.company.internal:8443",
          }),
      },
    });

    const handle = yield* registry.resolveHandle({ cwd: "/repo" });
    assert.strictEqual(handle.provider.kind, "gitea");
    assert.strictEqual(handle.context?.provider.name, "Forgejo");
    assert.strictEqual(handle.context?.provider.baseUrl, "https://git.company.internal:8443");
  }),
);

it.effect(
  "reuses known Git provider past 5s when git config is unchanged, invalidates on config change, and keeps 5s TTL for unknown providers",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-scp-cache-" });
      const gitDir = NodePath.join(root, ".git");
      const configPath = NodePath.join(gitDir, "config");
      yield* fs.makeDirectory(gitDir);
      yield* fs.writeFileString(
        configPath,
        '[remote "origin"]\n  url = git@github.com:acme/app.git\n',
      );
      const oldTime = new Date(Date.now() - 60_000);
      yield* Effect.promise(() => NodeFs.utimes(configPath, oldTime, oldTime));

      const prevGlobal = process.env.GIT_CONFIG_GLOBAL;
      const prevNoSystem = process.env.GIT_CONFIG_NOSYSTEM;
      process.env.GIT_CONFIG_GLOBAL = NodePath.join(root, "missing-global.gitconfig");
      process.env.GIT_CONFIG_NOSYSTEM = "1";

      try {
        let currentRemote = "git@github.com:acme/app.git";
        let listRemotesCalls = 0;

        const driver = {
          listRemotes: () =>
            Effect.sync(() => {
              listRemotesCalls += 1;
              return {
                remotes: [
                  {
                    name: "origin",
                    url: currentRemote,
                    pushUrl: Option.none(),
                    isPrimary: true,
                  },
                ],
                freshness: {
                  source: "live-local" as const,
                  observedAt: TEST_EPOCH,
                  expiresAt: Option.none(),
                },
              };
            }),
        } satisfies Partial<VcsDriver.VcsDriverShape>;

        const registry = yield* SourceControlProviderRegistry.make().pipe(
          Effect.provide(
            Layer.mergeAll(
              Layer.mock(VcsDriverRegistry.VcsDriverRegistry)({
                get: () => Effect.succeed(driver as unknown as VcsDriver.VcsDriverShape),
                resolve: () =>
                  Effect.succeed({
                    kind: "git",
                    repository: {
                      kind: "git",
                      rootPath: root,
                      metadataPath: gitDir,
                      freshness: {
                        source: "live-local" as const,
                        observedAt: TEST_EPOCH,
                        expiresAt: Option.none(),
                      },
                    },
                    driver: driver as unknown as VcsDriver.VcsDriverShape,
                  }),
              }),
              Layer.mock(VcsProcess.VcsProcess)({
                run: () => Effect.succeed(processOutput("")),
              }),
              Layer.mock(AzureDevOpsCli.AzureDevOpsCli)({}),
              Layer.mock(BitbucketApi.BitbucketApi)({}),
              Layer.mock(GiteaApi.GiteaApi)({
                refineUnknownRemote: () => Effect.succeed(null),
              }),
              Layer.mock(GitHubCli.GitHubCli)({}),
              Layer.mock(GitLabCli.GitLabCli)({}),
              ServerConfig.layerTest(process.cwd(), {
                prefix: "t3-source-control-registry-cache-test-",
              }).pipe(Layer.provide(NodeServices.layer)),
            ),
          ),
        );

        // 1. Known GitHub remote reuses cache past 5s without re-running listRemotes.
        const first = yield* registry.resolveHandle({ cwd: root });
        assert.strictEqual(first.provider.kind, "github");
        assert.strictEqual(listRemotesCalls, 1);

        yield* TestClock.adjust(Duration.seconds(30));
        const second = yield* registry.resolveHandle({ cwd: root });
        assert.strictEqual(second.provider.kind, "github");
        assert.strictEqual(listRemotesCalls, 1);

        // 2. Mutating `.git/config` invalidates immediately past 5s and picks up GitLab.
        currentRemote = "git@gitlab.com:acme/app.git";
        yield* fs.writeFileString(
          configPath,
          '[remote "origin"]\n  url = git@gitlab.com:acme/app.git\n',
        );
        yield* TestClock.adjust(Duration.seconds(6));
        const third = yield* registry.resolveHandle({ cwd: root });
        assert.strictEqual(third.provider.kind, "gitlab");
        assert.strictEqual(listRemotesCalls, 2);

        // 3. Unknown provider stays on the 5s TTL even when git config is old and unchanged.
        currentRemote = "https://unknown.internal.test/acme/app.git";
        yield* fs.writeFileString(
          configPath,
          '[remote "origin"]\n  url = https://unknown.internal.test/acme/app.git\n',
        );
        yield* Effect.promise(() => NodeFs.utimes(configPath, oldTime, oldTime));
        yield* registry.invalidateCache!;
        const fourth = yield* registry.resolveHandle({ cwd: root });
        assert.strictEqual(fourth.provider.kind, "unknown");
        assert.strictEqual(listRemotesCalls, 3);

        yield* TestClock.adjust(Duration.seconds(6));
        yield* registry.resolveHandle({ cwd: root });
        assert.strictEqual(listRemotesCalls, 4);
      } finally {
        if (prevGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL;
        else process.env.GIT_CONFIG_GLOBAL = prevGlobal;
        if (prevNoSystem === undefined) delete process.env.GIT_CONFIG_NOSYSTEM;
        else process.env.GIT_CONFIG_NOSYSTEM = prevNoSystem;
      }
    }).pipe(Effect.provide(Layer.merge(NodeServices.layer, TestClock.layer()))),
);

it.effect(
  "does not bind a pre-change provider to a replacement config written during slow auth refinement",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-scp-toctou-" });
      const gitDir = NodePath.join(root, ".git");
      const configPath = NodePath.join(gitDir, "config");
      yield* fs.makeDirectory(gitDir);
      yield* fs.writeFileString(
        configPath,
        '[remote "origin"]\n  url = https://git.company.internal/acme/old.git\n',
      );
      const oldTime = new Date(Date.now() - 60_000);
      yield* Effect.promise(() => NodeFs.utimes(configPath, oldTime, oldTime));

      const prevGlobal = process.env.GIT_CONFIG_GLOBAL;
      const prevNoSystem = process.env.GIT_CONFIG_NOSYSTEM;
      process.env.GIT_CONFIG_GLOBAL = NodePath.join(root, "missing-global.gitconfig");
      process.env.GIT_CONFIG_NOSYSTEM = "1";

      try {
        let currentRemote = "https://git.company.internal/acme/old.git";
        let listRemotesCalls = 0;
        const refineStarted = yield* Deferred.make<void>();
        const allowRefineFinish = yield* Deferred.make<void>();

        const driver = {
          listRemotes: () =>
            Effect.sync(() => {
              listRemotesCalls += 1;
              return {
                remotes: [
                  {
                    name: "origin",
                    url: currentRemote,
                    pushUrl: Option.none(),
                    isPrimary: true,
                  },
                ],
                freshness: {
                  source: "live-local" as const,
                  observedAt: TEST_EPOCH,
                  expiresAt: Option.none(),
                },
              };
            }),
        } satisfies Partial<VcsDriver.VcsDriverShape>;

        const registry = yield* SourceControlProviderRegistry.make().pipe(
          Effect.provide(
            Layer.mergeAll(
              Layer.mock(VcsDriverRegistry.VcsDriverRegistry)({
                get: () => Effect.succeed(driver as unknown as VcsDriver.VcsDriverShape),
                resolve: () =>
                  Effect.succeed({
                    kind: "git",
                    repository: {
                      kind: "git",
                      rootPath: root,
                      metadataPath: gitDir,
                      freshness: {
                        source: "live-local" as const,
                        observedAt: TEST_EPOCH,
                        expiresAt: Option.none(),
                      },
                    },
                    driver: driver as unknown as VcsDriver.VcsDriverShape,
                  }),
              }),
              Layer.mock(VcsProcess.VcsProcess)({
                run: () => Effect.succeed(processOutput("")),
              }),
              Layer.mock(AzureDevOpsCli.AzureDevOpsCli)({}),
              Layer.mock(BitbucketApi.BitbucketApi)({}),
              Layer.mock(GiteaApi.GiteaApi)({
                refineUnknownRemote: () =>
                  Effect.gen(function* () {
                    yield* Deferred.succeed(refineStarted, undefined).pipe(Effect.ignore);
                    yield* Deferred.await(allowRefineFinish);
                    return {
                      kind: "gitea" as const,
                      name: "Forgejo",
                      baseUrl: "https://git.company.internal",
                    };
                  }),
              }),
              Layer.mock(GitHubCli.GitHubCli)({}),
              Layer.mock(GitLabCli.GitLabCli)({}),
              ServerConfig.layerTest(process.cwd(), {
                prefix: "t3-source-control-registry-toctou-test-",
              }).pipe(Layer.provide(NodeServices.layer)),
            ),
          ),
        );

        const firstFiber = yield* Effect.forkChild(registry.resolveHandle({ cwd: root }));
        yield* Deferred.await(refineStarted);

        // Replace `.git/config` with a different remote whose mtime is ALREADY old (>2s)
        // before the slow auth refinement finishes.
        currentRemote = "git@github.com:acme/new.git";
        yield* fs.writeFileString(
          configPath,
          '[remote "origin"]\n  url = git@github.com:acme/new.git\n',
        );
        const replacementOldTime = new Date(Date.now() - 30_000);
        yield* Effect.promise(() =>
          NodeFs.utimes(configPath, replacementOldTime, replacementOldTime),
        );

        yield* Deferred.succeed(allowRefineFinish, undefined);
        const first = yield* Fiber.join(firstFiber);
        assert.strictEqual(first.provider.kind, "gitea");
        assert.strictEqual(listRemotesCalls, 1);

        // Past the 5s short TTL, the stale gitea result must NOT survive on the replacement's fingerprint.
        yield* TestClock.adjust(Duration.seconds(6));
        const second = yield* registry.resolveHandle({ cwd: root });
        assert.strictEqual(second.provider.kind, "github");
        assert.strictEqual(listRemotesCalls, 2);
      } finally {
        if (prevGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL;
        else process.env.GIT_CONFIG_GLOBAL = prevGlobal;
        if (prevNoSystem === undefined) delete process.env.GIT_CONFIG_NOSYSTEM;
        else process.env.GIT_CONFIG_NOSYSTEM = prevNoSystem;
      }
    }).pipe(Effect.provide(Layer.merge(NodeServices.layer, TestClock.layer()))),
);
