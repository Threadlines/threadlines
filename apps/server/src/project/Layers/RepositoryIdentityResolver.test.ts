// @effect-diagnostics nodeBuiltinImport:off
import { statSync } from "node:fs";
// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFs from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Scheduler from "effect/Scheduler";
import { TestClock } from "effect/testing";
import { ChildProcessSpawner } from "effect/process";

import * as ProcessRunner from "../../processRunner.ts";
import { ServerSecretStore } from "../../auth/Services/ServerSecretStore.ts";
import { GITEA_CREDENTIALS_SECRET_KEY } from "../../sourceControl/GiteaApi.ts";
import { RepositoryIdentityResolver } from "../Services/RepositoryIdentityResolver.ts";
import {
  makeRepositoryIdentityResolver,
  RepositoryIdentityResolverLive,
} from "./RepositoryIdentityResolver.ts";

const normalizePathSeparators = (value: string) => value.replaceAll("\\", "/");
const normalizeResolvedPath = (value: string) =>
  process.platform === "win32"
    ? normalizePathSeparators(value).toLowerCase()
    : normalizePathSeparators(value);

function expectSameDirectory(received: string, expected: string): void {
  if (normalizeResolvedPath(received) === normalizeResolvedPath(expected)) {
    return;
  }

  const receivedStat = statSync(received);
  const expectedStat = statSync(expected);
  expect({ dev: receivedStat.dev, ino: receivedStat.ino }).toEqual({
    dev: expectedStat.dev,
    ino: expectedStat.ino,
  });
}

const git = (cwd: string, args: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const processRunner = yield* ProcessRunner.ProcessRunner;
    return yield* processRunner.run({
      command: "git",
      args: ["-C", cwd, ...args],
      shell: process.platform === "win32",
    });
  }).pipe(Effect.provide(ProcessRunner.layer));

const makeRepositoryIdentityResolverTestLayer = (options: {
  readonly positiveCacheTtl?: Duration.Input;
  readonly negativeCacheTtl?: Duration.Input;
}) =>
  Layer.effect(
    RepositoryIdentityResolver,
    makeRepositoryIdentityResolver({
      cacheCapacity: 16,
      ...options,
    }),
  ).pipe(Layer.provide(ProcessRunner.layer));

/**
 * A resolver whose git runs are recorded in `runs`, oldest first, so a test
 * can count how many processes a sequence of resolves started.
 */
const makeCountingResolverLayer = (
  runs: Array<ReadonlyArray<string>>,
  options: {
    readonly positiveCacheTtl?: Duration.Input;
    readonly negativeCacheTtl?: Duration.Input;
    readonly rootRecheckInterval?: Duration.Input;
  } = {},
) =>
  Layer.effect(
    RepositoryIdentityResolver,
    makeRepositoryIdentityResolver({ cacheCapacity: 16, ...options }),
  ).pipe(
    Layer.provide(
      Layer.effect(
        ProcessRunner.ProcessRunner,
        Effect.map(ProcessRunner.make(), (real) =>
          ProcessRunner.ProcessRunner.of({
            run: (input) => {
              runs.push(input.args);
              return real.run(input);
            },
          }),
        ),
      ),
    ),
  );

const countGit = (runs: ReadonlyArray<ReadonlyArray<string>>, subcommand: "rev-parse" | "remote") =>
  runs.filter((args) => args.includes(subcommand)).length;

it.layer(NodeServices.layer)("RepositoryIdentityResolverLive", (it) => {
  it.effect("normalizes equivalent GitHub remotes into a stable repository identity", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const cwd = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-repository-identity-test-",
      });

      yield* git(cwd, ["init"]);
      yield* git(cwd, ["remote", "add", "origin", "git@github.com:T3Tools/t3code.git"]);

      const resolver = yield* RepositoryIdentityResolver;
      const identity = yield* resolver.resolve(cwd);

      expect(identity).not.toBeNull();
      expect(identity?.canonicalKey).toBe("github.com/t3tools/t3code");
      expectSameDirectory(identity?.rootPath ?? "", cwd);
      expect(identity?.displayName).toBe("t3tools/t3code");
      expect(identity?.provider).toBe("github");
      expect(identity?.host).toBe("github.com");
      expect(identity?.owner).toBe("t3tools");
      expect(identity?.name).toBe("t3code");
    }).pipe(Effect.provide(RepositoryIdentityResolverLive)),
  );

  it.effect("refines custom-domain GHES remotes via cached gh auth status", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const cwd = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-repository-identity-ghes-custom-",
      });

      yield* git(cwd, ["init"]);
      yield* git(cwd, ["remote", "add", "origin", "ssh://git@git.corp.internal:2222/Acme/App.git"]);

      let ghProbeCount = 0;
      const customLayer = Layer.effect(
        RepositoryIdentityResolver,
        makeRepositoryIdentityResolver({ cacheCapacity: 16 }),
      ).pipe(
        Layer.provide(
          Layer.effect(
            ProcessRunner.ProcessRunner,
            Effect.map(ProcessRunner.make(), (real) =>
              ProcessRunner.ProcessRunner.of({
                run: (input) => {
                  if (input.command === "gh") {
                    ghProbeCount += 1;
                    return Effect.succeed({
                      stdout: JSON.stringify({
                        hosts: {
                          "git.corp.internal": [
                            {
                              state: "success",
                              active: true,
                              host: "git.corp.internal",
                              login: "corp-user",
                            },
                          ],
                        },
                      }),
                      stderr: "",
                      code: 0 as never,
                      timedOut: false,
                      stdoutTruncated: false,
                      stderrTruncated: false,
                    });
                  }
                  if (input.command === "glab") {
                    return Effect.succeed({
                      stdout: "",
                      stderr: "",
                      code: 1 as never,
                      timedOut: false,
                      stdoutTruncated: false,
                      stderrTruncated: false,
                    });
                  }
                  return real.run(input);
                },
              }),
            ),
          ),
        ),
      );

      const identity = yield* Effect.flatMap(RepositoryIdentityResolver, (resolver) =>
        resolver.resolve(cwd),
      ).pipe(Effect.provide(customLayer));

      expect(identity?.canonicalKey).toBe("git.corp.internal/acme/app");
      expect(identity?.provider).toBe("github");
      expect(identity?.host).toBe("git.corp.internal");
      expect(ghProbeCount).toBe(1);
    }),
  );

  it.effect("returns the git top-level root path when resolving from a nested workspace", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const repoRoot = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-repository-identity-nested-root-test-",
      });
      const nestedWorkspace = path.join(repoRoot, "packages", "web");

      yield* fileSystem.makeDirectory(nestedWorkspace, { recursive: true });
      yield* git(repoRoot, ["init"]);
      yield* git(repoRoot, ["remote", "add", "origin", "git@github.com:T3Tools/t3code.git"]);

      const resolver = yield* RepositoryIdentityResolver;
      const identity = yield* resolver.resolve(nestedWorkspace);

      expect(identity).not.toBeNull();
      expect(identity?.canonicalKey).toBe("github.com/t3tools/t3code");
      expectSameDirectory(identity?.rootPath ?? "", repoRoot);
    }).pipe(Effect.provide(RepositoryIdentityResolverLive)),
  );

  it.effect("returns null for non-git folders and repos without remotes", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const nonGitDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-repository-identity-non-git-",
      });
      const gitDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-repository-identity-no-remote-",
      });

      yield* git(gitDir, ["init"]);

      const resolver = yield* RepositoryIdentityResolver;
      const nonGitIdentity = yield* resolver.resolve(nonGitDir);
      const noRemoteIdentity = yield* resolver.resolve(gitDir);

      expect(nonGitIdentity).toBeNull();
      expect(noRemoteIdentity).toBeNull();
    }).pipe(Effect.provide(RepositoryIdentityResolverLive)),
  );

  it.effect("prefers origin over upstream when both remotes are configured", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const cwd = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-repository-identity-upstream-test-",
      });

      yield* git(cwd, ["init"]);
      yield* git(cwd, ["remote", "add", "origin", "git@github.com:badcuban/badcode.git"]);
      yield* git(cwd, ["remote", "add", "upstream", "git@github.com:pingdotgg/t3code.git"]);

      const resolver = yield* RepositoryIdentityResolver;
      const identity = yield* resolver.resolve(cwd);

      expect(identity).not.toBeNull();
      expect(identity?.locator.remoteName).toBe("origin");
      expect(identity?.canonicalKey).toBe("github.com/badcuban/badcode");
      expect(identity?.displayName).toBe("badcuban/badcode");
    }).pipe(Effect.provide(RepositoryIdentityResolverLive)),
  );

  it.effect("uses the last remote path segment as the repository name for nested groups", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const cwd = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-repository-identity-nested-group-test-",
      });

      yield* git(cwd, ["init"]);
      yield* git(cwd, ["remote", "add", "origin", "git@gitlab.com:T3Tools/platform/t3code.git"]);

      const resolver = yield* RepositoryIdentityResolver;
      const identity = yield* resolver.resolve(cwd);

      expect(identity).not.toBeNull();
      expect(identity?.canonicalKey).toBe("gitlab.com/t3tools/platform/t3code");
      expect(identity?.displayName).toBe("t3tools/platform/t3code");
      expect(identity?.owner).toBe("t3tools");
      expect(identity?.name).toBe("t3code");
    }).pipe(Effect.provide(RepositoryIdentityResolverLive)),
  );

  it.effect(
    "keeps null identities cached across repeated resolves until the negative TTL expires",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const cwd = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-repository-identity-late-remote-test-",
        });

        yield* git(cwd, ["init"]);

        const resolver = yield* RepositoryIdentityResolver;
        const initialIdentity = yield* resolver.resolve(cwd);
        expect(initialIdentity).toBeNull();

        yield* git(cwd, ["remote", "add", "origin", "git@github.com:T3Tools/t3code.git"]);

        for (const _attempt of [1, 2, 3]) {
          const cachedIdentity = yield* resolver.resolve(cwd);
          expect(cachedIdentity).toBeNull();
        }

        yield* TestClock.adjust(Duration.millis(120));

        const refreshedIdentity = yield* resolver.resolve(cwd);
        expect(refreshedIdentity).not.toBeNull();
        expect(refreshedIdentity?.canonicalKey).toBe("github.com/t3tools/t3code");
        expect(refreshedIdentity?.name).toBe("t3code");
      }).pipe(
        Effect.provide(
          Layer.merge(
            TestClock.layer(),
            makeRepositoryIdentityResolverTestLayer({
              negativeCacheTtl: Duration.millis(50),
              positiveCacheTtl: Duration.seconds(1),
            }),
          ),
        ),
      ),
  );

  it.effect("refreshes cached identities after the positive TTL when a remote changes", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const cwd = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-repository-identity-remote-change-test-",
      });

      yield* git(cwd, ["init"]);
      yield* git(cwd, ["remote", "add", "origin", "git@github.com:T3Tools/t3code.git"]);

      const resolver = yield* RepositoryIdentityResolver;
      const initialIdentity = yield* resolver.resolve(cwd);
      expect(initialIdentity).not.toBeNull();
      expect(initialIdentity?.canonicalKey).toBe("github.com/t3tools/t3code");

      yield* git(cwd, ["remote", "set-url", "origin", "git@github.com:T3Tools/t3code-next.git"]);

      const cachedIdentity = yield* resolver.resolve(cwd);
      expect(cachedIdentity).not.toBeNull();
      expect(cachedIdentity?.canonicalKey).toBe("github.com/t3tools/t3code");

      yield* TestClock.adjust(Duration.millis(180));

      const refreshedIdentity = yield* resolver.resolve(cwd);
      expect(refreshedIdentity).not.toBeNull();
      expect(refreshedIdentity?.canonicalKey).toBe("github.com/t3tools/t3code-next");
      expect(refreshedIdentity?.displayName).toBe("t3tools/t3code-next");
      expect(refreshedIdentity?.name).toBe("t3code-next");
    }).pipe(
      Effect.provide(
        Layer.merge(
          TestClock.layer(),
          makeRepositoryIdentityResolverTestLayer({
            negativeCacheTtl: Duration.millis(50),
            positiveCacheTtl: Duration.millis(100),
          }),
        ),
      ),
    ),
  );

  it.effect("asks git for a folder's root once, however often and concurrently it resolves", () => {
    const runs: Array<ReadonlyArray<string>> = [];
    return Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const repoRoot = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-repository-identity-repeat-test-",
      });
      const nestedWorkspace = path.join(repoRoot, "packages", "web");
      yield* fileSystem.makeDirectory(nestedWorkspace, { recursive: true });
      yield* git(repoRoot, ["init"]);
      yield* git(repoRoot, ["remote", "add", "origin", "git@github.com:T3Tools/t3code.git"]);

      const resolver = yield* RepositoryIdentityResolver;
      const identities = yield* Effect.all(
        [repoRoot, repoRoot, nestedWorkspace, nestedWorkspace, repoRoot, nestedWorkspace].map(
          (cwd) => resolver.resolve(cwd),
        ),
        { concurrency: "unbounded" },
      );
      for (const _sweep of [1, 2, 3]) {
        identities.push(
          yield* resolver.resolve(repoRoot),
          yield* resolver.resolve(nestedWorkspace),
        );
      }

      expect(identities.map((identity) => identity?.canonicalKey)).toEqual(
        identities.map(() => "github.com/t3tools/t3code"),
      );
      expect(countGit(runs, "rev-parse")).toBe(2);
      expect(countGit(runs, "remote")).toBe(1);

      // A remembered root is still re-asked once the recheck interval passes.
      yield* TestClock.adjust(Duration.minutes(5));
      yield* resolver.resolve(repoRoot);
      expect(countGit(runs, "rev-parse")).toBe(3);
    }).pipe(
      Effect.provide(
        Layer.merge(
          TestClock.layer(),
          makeCountingResolverLayer(runs, {
            positiveCacheTtl: Duration.minutes(10),
            rootRecheckInterval: Duration.minutes(5),
          }),
        ),
      ),
    );
  });

  it.effect("finds a repository created inside a remembered root on the next resolve", () => {
    const runs: Array<ReadonlyArray<string>> = [];
    return Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const repoRoot = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-repository-identity-nested-repo-test-",
      });
      const nestedWorkspace = path.join(repoRoot, "vendor", "lib");
      yield* fileSystem.makeDirectory(nestedWorkspace, { recursive: true });
      yield* git(repoRoot, ["init"]);
      yield* git(repoRoot, ["remote", "add", "origin", "git@github.com:T3Tools/t3code.git"]);

      const resolver = yield* RepositoryIdentityResolver;
      expect((yield* resolver.resolve(nestedWorkspace))?.canonicalKey).toBe(
        "github.com/t3tools/t3code",
      );

      yield* git(nestedWorkspace, ["init"]);
      yield* git(nestedWorkspace, ["remote", "add", "origin", "git@github.com:T3Tools/lib.git"]);

      const nestedIdentity = yield* resolver.resolve(nestedWorkspace);
      expect(nestedIdentity?.canonicalKey).toBe("github.com/t3tools/lib");
      expectSameDirectory(nestedIdentity?.rootPath ?? "", nestedWorkspace);
      expect(countGit(runs, "rev-parse")).toBe(2);
    }).pipe(Effect.provide(Layer.merge(TestClock.layer(), makeCountingResolverLayer(runs))));
  });

  it.effect("finds a bare repository created inside a remembered root on the next resolve", () => {
    const runs: Array<ReadonlyArray<string>> = [];
    return Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const repoRoot = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-repository-identity-nested-bare-test-",
      });
      const nestedWorkspace = path.join(repoRoot, "vendor");
      yield* fileSystem.makeDirectory(nestedWorkspace);
      yield* git(repoRoot, ["init"]);
      yield* git(repoRoot, ["remote", "add", "origin", "git@github.com:T3Tools/t3code.git"]);

      const resolver = yield* RepositoryIdentityResolver;
      expect((yield* resolver.resolve(nestedWorkspace))?.canonicalKey).toBe(
        "github.com/t3tools/t3code",
      );

      yield* git(nestedWorkspace, ["init", "--bare"]);
      yield* git(nestedWorkspace, ["remote", "add", "origin", "git@github.com:T3Tools/lib.git"]);

      expect((yield* resolver.resolve(nestedWorkspace))?.canonicalKey).toBe(
        "github.com/t3tools/lib",
      );
    }).pipe(Effect.provide(Layer.merge(TestClock.layer(), makeCountingResolverLayer(runs))));
  });

  it.effect("asks git again once a folder that had no repository gets one", () => {
    const runs: Array<ReadonlyArray<string>> = [];
    return Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const cwd = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-repository-identity-git-init-test-",
      });

      const resolver = yield* RepositoryIdentityResolver;
      expect(yield* resolver.resolve(cwd)).toBeNull();
      expect(yield* resolver.resolve(cwd)).toBeNull();
      expect(countGit(runs, "rev-parse")).toBe(1);

      yield* git(cwd, ["init"]);
      yield* git(cwd, ["remote", "add", "origin", "git@github.com:T3Tools/t3code.git"]);
      yield* resolver.resolve(cwd);
      expect(countGit(runs, "rev-parse")).toBe(2);

      // Where git spells the new root the same as the folder, the cached
      // "no identity" answer holds until the negative TTL, as before.
      yield* TestClock.adjust(Duration.millis(120));
      expect((yield* resolver.resolve(cwd))?.canonicalKey).toBe("github.com/t3tools/t3code");
      expect(countGit(runs, "rev-parse")).toBe(2);
    }).pipe(
      Effect.provide(
        Layer.merge(
          TestClock.layer(),
          makeCountingResolverLayer(runs, { negativeCacheTtl: Duration.millis(100) }),
        ),
      ),
    );
  });

  it.effect("picks up a folder re-created as another repository once the identity TTL ends", () => {
    const runs: Array<ReadonlyArray<string>> = [];
    return Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const cwd = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-repository-identity-recreated-test-",
      });
      yield* git(cwd, ["init"]);
      yield* git(cwd, ["remote", "add", "origin", "git@github.com:T3Tools/t3code.git"]);

      const resolver = yield* RepositoryIdentityResolver;
      expect((yield* resolver.resolve(cwd))?.canonicalKey).toBe("github.com/t3tools/t3code");

      yield* fileSystem.remove(cwd, { recursive: true });
      yield* fileSystem.makeDirectory(cwd);
      yield* git(cwd, ["init"]);
      yield* git(cwd, ["remote", "add", "origin", "git@github.com:T3Tools/other.git"]);

      expect((yield* resolver.resolve(cwd))?.canonicalKey).toBe("github.com/t3tools/t3code");
      yield* TestClock.adjust(Duration.millis(120));
      expect((yield* resolver.resolve(cwd))?.canonicalKey).toBe("github.com/t3tools/other");
      // The root never changed, so git was asked for it only once.
      expect(countGit(runs, "rev-parse")).toBe(1);
    }).pipe(
      Effect.provide(
        Layer.merge(
          TestClock.layer(),
          makeCountingResolverLayer(runs, { positiveCacheTtl: Duration.millis(100) }),
        ),
      ),
    );
  });

  it.effect(
    "re-probes authenticated hosts immediately after invalidateAuthCache without waiting for TTL",
    () => {
      let signedIn = false;
      const customRunner = Layer.succeed(ProcessRunner.ProcessRunner, {
        run: (input) => {
          if (input.command === "git" && input.args.includes("--show-toplevel")) {
            return Effect.succeed({
              stdout: `${input.cwd}\n`,
              stderr: "",
              code: ChildProcessSpawner.ExitCode(0),
              timedOut: false,
              stdoutTruncated: false,
              stderrTruncated: false,
            });
          }
          if (input.command === "git" && input.args.includes("remote")) {
            return Effect.succeed({
              stdout: "origin\thttps://code.corp.internal/acme/app.git (fetch)\n",
              stderr: "",
              code: ChildProcessSpawner.ExitCode(0),
              timedOut: false,
              stdoutTruncated: false,
              stderrTruncated: false,
            });
          }
          if (input.command === "gh") {
            return Effect.succeed({
              stdout: signedIn
                ? JSON.stringify({
                    hosts: {
                      "code.corp.internal": [
                        {
                          state: "success",
                          active: true,
                          host: "code.corp.internal",
                          login: "corp-dev",
                        },
                      ],
                    },
                  })
                : JSON.stringify({ hosts: {} }),
              stderr: "",
              code: ChildProcessSpawner.ExitCode(0),
              timedOut: false,
              stdoutTruncated: false,
              stderrTruncated: false,
            });
          }
          return Effect.succeed({
            stdout: "",
            stderr: "",
            code: ChildProcessSpawner.ExitCode(1),
            timedOut: false,
            stdoutTruncated: false,
            stderrTruncated: false,
          });
        },
      });
      const resolverLayer = Layer.effect(
        RepositoryIdentityResolver,
        makeRepositoryIdentityResolver({ positiveCacheTtl: Duration.minutes(10) }),
      ).pipe(Layer.provide(customRunner));

      return Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const cwd = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-repository-identity-auth-invalidate-",
        });
        yield* fileSystem.makeDirectory(`${cwd}/.git`, { recursive: true });

        const resolver = yield* RepositoryIdentityResolver;
        expect((yield* resolver.resolve(cwd))?.provider).toBe("unknown");

        signedIn = true;
        yield* resolver.invalidateAuthCache!;
        expect((yield* resolver.resolve(cwd))?.provider).toBe("github");
      }).pipe(Effect.provide(resolverLayer));
    },
  );

  it.effect(
    "refines custom-domain Gitea/Forgejo SSH remotes with exact HTTPS host authority from secret storage",
    () => {
      const secrets = new Map<string, Uint8Array>([
        [
          GITEA_CREDENTIALS_SECRET_KEY,
          new TextEncoder().encode(
            JSON.stringify({
              version: 1,
              hosts: [
                {
                  host: "forge.corp.internal:8443",
                  token: "pat-123",
                  login: "alice",
                  flavor: "forgejo",
                },
              ],
            }),
          ),
        ],
      ]);
      const customRunner = Layer.succeed(ProcessRunner.ProcessRunner, {
        run: (input) => {
          if (input.command === "git" && input.args.includes("--show-toplevel")) {
            const cwd = input.args[1] ?? "";
            return Effect.succeed({
              stdout: `${cwd}\n`,
              stderr: "",
              code: ChildProcessSpawner.ExitCode(0),
              timedOut: false,
              stdoutTruncated: false,
              stderrTruncated: false,
            });
          }
          if (input.command === "git" && input.args.includes("remote")) {
            return Effect.succeed({
              stdout: "origin\tssh://git@forge.corp.internal:2222/Team/Service.git (fetch)\n",
              stderr: "",
              code: ChildProcessSpawner.ExitCode(0),
              timedOut: false,
              stdoutTruncated: false,
              stderrTruncated: false,
            });
          }
          return Effect.succeed({
            stdout: "",
            stderr: "",
            code: ChildProcessSpawner.ExitCode(1),
            timedOut: false,
            stdoutTruncated: false,
            stderrTruncated: false,
          });
        },
      });
      const secretStoreLayer = Layer.succeed(ServerSecretStore, {
        get: (name) => Effect.sync(() => secrets.get(name) ?? null),
        set: () => Effect.void,
        getOrCreateRandom: () => Effect.succeed(new Uint8Array(16)),
        remove: () => Effect.void,
        list: () => Effect.succeed([...secrets.keys()]),
      });
      const resolverLayer = Layer.effect(
        RepositoryIdentityResolver,
        makeRepositoryIdentityResolver({ cacheCapacity: 16 }),
      ).pipe(Layer.provide(Layer.merge(customRunner, secretStoreLayer)));

      return Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const cwd = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-repository-identity-gitea-custom-",
        });
        yield* fileSystem.makeDirectory(`${cwd}/.git`, { recursive: true });

        const resolver = yield* RepositoryIdentityResolver;
        const identity = yield* resolver.resolve(cwd);

        expect(identity?.provider).toBe("gitea");
        expect(identity?.host).toBe("forge.corp.internal:8443");
        expect(identity?.canonicalKey).toBe("forge.corp.internal:8443/team/service");
        expect(identity?.owner).toBe("team");
        expect(identity?.name).toBe("service");
      }).pipe(Effect.provide(resolverLayer));
    },
  );

  it.effect(
    "prefers exact-port Gitea host over port-443 GitLab CLI and strips embedded HTTPS credentials",
    () => {
      const secrets = new Map<string, Uint8Array>([
        [
          GITEA_CREDENTIALS_SECRET_KEY,
          new TextEncoder().encode(
            JSON.stringify({
              version: 1,
              hosts: [
                {
                  host: "git.corp.internal:8443",
                  token: "pat-8443",
                  login: "alice",
                },
              ],
            }),
          ),
        ],
      ]);
      const customRunner = Layer.succeed(ProcessRunner.ProcessRunner, {
        run: (input) => {
          if (input.command === "git" && input.args.includes("--show-toplevel")) {
            const cwd = input.args[1] ?? "";
            return Effect.succeed({
              stdout: `${cwd}\n`,
              stderr: "",
              code: ChildProcessSpawner.ExitCode(0),
              timedOut: false,
              stdoutTruncated: false,
              stderrTruncated: false,
            });
          }
          if (input.command === "git" && input.args.includes("remote")) {
            return Effect.succeed({
              stdout:
                "origin\thttps://alice:secret-pat@git.corp.internal:8443/Team/Service.git (fetch)\n",
              stderr: "",
              code: ChildProcessSpawner.ExitCode(0),
              timedOut: false,
              stdoutTruncated: false,
              stderrTruncated: false,
            });
          }
          if (input.command === "glab") {
            return Effect.succeed({
              stdout: "git.corp.internal\n  ✓ Logged in to git.corp.internal as gl-user\n",
              stderr: "",
              code: ChildProcessSpawner.ExitCode(0),
              timedOut: false,
              stdoutTruncated: false,
              stderrTruncated: false,
            });
          }
          return Effect.succeed({
            stdout: "",
            stderr: "",
            code: ChildProcessSpawner.ExitCode(1),
            timedOut: false,
            stdoutTruncated: false,
            stderrTruncated: false,
          });
        },
      });
      const secretStoreLayer = Layer.succeed(ServerSecretStore, {
        get: (name) => Effect.sync(() => secrets.get(name) ?? null),
        set: () => Effect.void,
        getOrCreateRandom: () => Effect.succeed(new Uint8Array(16)),
        remove: () => Effect.void,
        list: () => Effect.succeed([...secrets.keys()]),
      });
      const resolverLayer = Layer.effect(
        RepositoryIdentityResolver,
        makeRepositoryIdentityResolver({ cacheCapacity: 16 }),
      ).pipe(Layer.provide(Layer.merge(customRunner, secretStoreLayer)));

      return Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const cwd = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-repository-identity-gitea-port-precedence-",
        });
        yield* fileSystem.makeDirectory(`${cwd}/.git`, { recursive: true });

        const resolver = yield* RepositoryIdentityResolver;
        const identity = yield* resolver.resolve(cwd);

        expect(identity?.provider).toBe("gitea");
        expect(identity?.host).toBe("git.corp.internal:8443");
        expect(identity?.canonicalKey).toBe("git.corp.internal:8443/team/service");
        expect(identity?.locator.remoteUrl).toBe("https://git.corp.internal:8443/Team/Service.git");
      }).pipe(Effect.provide(resolverLayer));
    },
  );

  it.effect(
    "resolves repository identity for pure .jj repositories and secondary .jj workspaces",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const mainRoot = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-repository-identity-jj-main-",
        });
        const wsRoot = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-repository-identity-jj-ws-",
        });
        const storeDir = `${mainRoot}/.jj/repo/store`;
        const bareGitDir = `${storeDir}/git`;
        yield* fileSystem.makeDirectory(bareGitDir, { recursive: true });
        yield* git(bareGitDir, ["init", "--bare"]);
        yield* git(bareGitDir, ["remote", "add", "origin", "https://github.com/acme/jj-app.git"]);
        yield* fileSystem.writeFileString(`${storeDir}/git_target`, "git");

        yield* fileSystem.makeDirectory(`${wsRoot}/.jj`, { recursive: true });
        yield* fileSystem.writeFileString(`${wsRoot}/.jj/repo`, `${mainRoot}/.jj/repo`);

        const resolver = yield* RepositoryIdentityResolver;
        const mainIdentity = yield* resolver.resolve(mainRoot);
        expect(mainIdentity).not.toBeNull();
        expect(mainIdentity?.canonicalKey).toBe("github.com/acme/jj-app");
        expect(mainIdentity?.displayName).toBe("acme/jj-app");

        const wsIdentity = yield* resolver.resolve(wsRoot);
        expect(wsIdentity).not.toBeNull();
        expect(wsIdentity?.canonicalKey).toBe("github.com/acme/jj-app");

        // A pure .jj repository nested INSIDE an outer Git checkout must resolve
        // to its own `.jj` remote identity, NOT the enclosing Git repo's identity.
        const outerGit = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-repository-identity-outer-git-",
        });
        yield* git(outerGit, ["init"]);
        yield* git(outerGit, ["remote", "add", "origin", "https://github.com/outer/parent.git"]);
        const nestedJj = `${outerGit}/nested-jj`;
        const nestedStore = `${nestedJj}/.jj/repo/store`;
        const nestedBare = `${nestedStore}/git`;
        yield* fileSystem.makeDirectory(nestedBare, { recursive: true });
        yield* git(nestedBare, ["init", "--bare"]);
        yield* git(nestedBare, ["remote", "add", "origin", "https://github.com/inner/child.git"]);
        yield* fileSystem.writeFileString(`${nestedStore}/git_target`, "git");

        const nestedIdentity = yield* resolver.resolve(nestedJj);
        expect(nestedIdentity?.canonicalKey).toBe("github.com/inner/child");
      }).pipe(Effect.provide(RepositoryIdentityResolverLive)),
  );

  it.effect(
    "reuses cached Git identity past positive TTL when git config is unchanged and invalidates on remote change",
    () => {
      const runs: Array<ReadonlyArray<string>> = [];
      return Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const cwd = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-repository-identity-config-fp-",
        });
        yield* git(cwd, ["init"]);
        yield* git(cwd, ["remote", "add", "origin", "git@github.com:T3Tools/t3code.git"]);

        const configPath = NodePath.join(cwd, ".git", "config");
        const oldTime = new Date(Date.now() - 60_000);
        yield* Effect.promise(() => NodeFs.utimes(configPath, oldTime, oldTime));

        const prevGlobal = process.env.GIT_CONFIG_GLOBAL;
        const prevNoSystem = process.env.GIT_CONFIG_NOSYSTEM;
        process.env.GIT_CONFIG_GLOBAL = NodePath.join(cwd, "missing-global.gitconfig");
        process.env.GIT_CONFIG_NOSYSTEM = "1";

        try {
          const resolver = yield* RepositoryIdentityResolver;
          const first = yield* resolver.resolve(cwd);
          expect(first?.canonicalKey).toBe("github.com/t3tools/t3code");
          expect(countGit(runs, "remote")).toBe(1);

          // Advance past the 1-minute positive TTL: unchanged `.git/config` avoids `git remote -v`.
          yield* TestClock.adjust(Duration.minutes(2));
          const second = yield* resolver.resolve(cwd);
          expect(second?.canonicalKey).toBe("github.com/t3tools/t3code");
          expect(countGit(runs, "remote")).toBe(1);

          // Changing the remote updates `.git/config` and refreshes past positive TTL.
          yield* git(cwd, [
            "remote",
            "set-url",
            "origin",
            "git@github.com:T3Tools/t3code-renamed.git",
          ]);
          yield* TestClock.adjust(Duration.minutes(2));
          const third = yield* resolver.resolve(cwd);
          expect(third?.canonicalKey).toBe("github.com/t3tools/t3code-renamed");
          expect(countGit(runs, "remote")).toBe(2);
        } finally {
          if (prevGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL;
          else process.env.GIT_CONFIG_GLOBAL = prevGlobal;
          if (prevNoSystem === undefined) delete process.env.GIT_CONFIG_NOSYSTEM;
          else process.env.GIT_CONFIG_NOSYSTEM = prevNoSystem;
        }
      }).pipe(
        Effect.provide(
          Layer.merge(
            TestClock.layer(),
            makeCountingResolverLayer(runs, {
              positiveCacheTtl: Duration.minutes(1),
              rootRecheckInterval: Duration.minutes(10),
            }),
          ),
        ),
      );
    },
  );

  it.effect(
    "coalesces concurrent root-validity checks for the same cached folder while still detecting subsequent removals",
    () =>
      Effect.gen(function* () {
        const realFs = yield* FileSystem.FileSystem;
        const cwd = yield* realFs.makeTempDirectoryScoped({
          prefix: "t3-repository-identity-coalesce-root-",
        });
        yield* git(cwd, ["init"]);
        yield* git(cwd, ["remote", "add", "origin", "git@github.com:T3Tools/t3code.git"]);
        const subDir = NodePath.join(cwd, "nested");
        yield* realFs.makeDirectory(subDir, { recursive: true });

        let realPathCalls = 0;
        let gate: Deferred.Deferred<void> | null = null;
        let entered: Deferred.Deferred<void> | null = null;
        const wrappedFsLayer = Layer.succeed(FileSystem.FileSystem, {
          ...realFs,
          realPath: (target) =>
            Effect.gen(function* () {
              if (target === subDir) {
                realPathCalls += 1;
                if (entered !== null) {
                  yield* Deferred.succeed(entered, undefined);
                }
                if (gate !== null) {
                  yield* Deferred.await(gate);
                }
              }
              return yield* realFs.realPath(target);
            }),
        });

        const resolverLayer = Layer.effect(
          RepositoryIdentityResolver,
          makeRepositoryIdentityResolver({
            positiveCacheTtl: Duration.minutes(5),
            rootRecheckInterval: Duration.minutes(10),
          }),
        ).pipe(
          Layer.provide(wrappedFsLayer),
          Layer.provide(ProcessRunner.layer),
          Layer.provide(NodeServices.layer),
        );

        yield* Effect.gen(function* () {
          const resolver = yield* RepositoryIdentityResolver;
          // Warm the root cache first.
          const initial = yield* resolver.resolve(subDir);
          expect(initial?.canonicalKey).toBe("github.com/t3tools/t3code");

          // Reset counter and hold `realPath` open so 5 concurrent callers overlap.
          realPathCalls = 0;
          gate = yield* Deferred.make<void>();
          entered = yield* Deferred.make<void>();

          const concurrentFiber = yield* Effect.all(
            Array.from({ length: 5 }, () => resolver.resolve(subDir)),
            { concurrency: "unbounded" },
          ).pipe(Effect.forkChild);

          yield* Deferred.await(entered);
          yield* Effect.yieldNow;
          yield* Deferred.succeed(gate, undefined);
          const results = yield* Fiber.join(concurrentFiber);

          expect(results).toHaveLength(5);
          for (const result of results) {
            expect(result?.canonicalKey).toBe("github.com/t3tools/t3code");
          }
          expect(realPathCalls).toBe(1);

          // Sequential disk mutation after completion must still be observed immediately.
          gate = null;
          entered = null;
          yield* realFs.remove(NodePath.join(cwd, ".git"), { recursive: true });
          const afterRemove = yield* resolver.resolve(subDir);
          expect(afterRemove).toBeNull();
        }).pipe(Effect.provide(resolverLayer));
      }),
  );

  it.effect(
    "does not spawn duplicate root checks or leak work on cancellation under aggressive cooperative yielding",
    () =>
      Effect.gen(function* () {
        const realFs = yield* FileSystem.FileSystem;
        const cwd = yield* realFs.makeTempDirectoryScoped({
          prefix: "repo-identity-yield-race-",
        });
        yield* git(cwd, ["init"]);
        yield* git(cwd, ["remote", "add", "origin", "git@github.com:T3Tools/t3code.git"]);
        const subDir = NodePath.join(cwd, "nested");
        yield* realFs.makeDirectory(subDir, { recursive: true });

        let realPathCalls = 0;
        let interruptedWorkers = 0;
        let gate: Deferred.Deferred<void> | null = null;
        let entered: Deferred.Deferred<void> | null = null;
        const interrupted = yield* Deferred.make<void>();
        const wrappedFsLayer = Layer.succeed(FileSystem.FileSystem, {
          ...realFs,
          realPath: (target) =>
            Effect.gen(function* () {
              if (target === subDir) {
                realPathCalls += 1;
                if (entered !== null) {
                  yield* Deferred.succeed(entered, undefined);
                }
                if (gate !== null) {
                  yield* Deferred.await(gate).pipe(
                    Effect.onInterrupt(() =>
                      Effect.sync(() => {
                        interruptedWorkers += 1;
                      }).pipe(Effect.andThen(Deferred.succeed(interrupted, undefined))),
                    ),
                  );
                }
              }
              return yield* realFs.realPath(target);
            }),
        });

        const resolverLayer = Layer.effect(
          RepositoryIdentityResolver,
          makeRepositoryIdentityResolver({
            positiveCacheTtl: Duration.minutes(5),
            rootRecheckInterval: Duration.minutes(10),
          }),
        ).pipe(
          Layer.provide(wrappedFsLayer),
          Layer.provide(ProcessRunner.layer),
          Layer.provide(NodeServices.layer),
        );

        yield* Effect.gen(function* () {
          const resolver = yield* RepositoryIdentityResolver;
          const initial = yield* resolver.resolve(subDir);
          expect(initial?.canonicalKey).toBe("github.com/t3tools/t3code");

          realPathCalls = 0;
          gate = yield* Deferred.make<void>();
          entered = yield* Deferred.make<void>();

          const first = yield* resolver.resolve(subDir).pipe(Effect.forkChild);
          const second = yield* resolver.resolve(subDir).pipe(Effect.forkChild);
          yield* Deferred.await(entered);
          yield* Effect.yieldNow;

          // Interrupting both waiters must interrupt the single shared check with no leaked worker.
          yield* Fiber.interrupt(first);
          yield* Fiber.interrupt(second);
          yield* Deferred.await(interrupted);

          expect(realPathCalls).toBe(1);
          expect(interruptedWorkers).toBe(1);
        }).pipe(
          Effect.provide(resolverLayer),
          Effect.provideService(Scheduler.MaxOpsBeforeYield, 3),
        );
      }),
  );

  it.effect(
    "returns null with zero Git subprocesses when a checkout disappears between outer and inner presence checks",
    () =>
      Effect.gen(function* () {
        const realFs = yield* FileSystem.FileSystem;
        const targetDir = yield* realFs.makeTempDirectoryScoped({
          prefix: "t3-repository-identity-vanished-",
        });
        let statCount = 0;
        let spawnedCommands = 0;

        const flakyFsLayer = Layer.succeed(FileSystem.FileSystem, {
          ...realFs,
          stat: (target) => {
            if (target === targetDir) {
              statCount += 1;
              if (statCount >= 2) {
                return Effect.fail(
                  PlatformError.systemError({
                    _tag: "NotFound",
                    module: "FileSystem",
                    method: "stat",
                    pathOrDescriptor: target,
                    description: "ENOENT: no such file or directory",
                    cause: Object.assign(new Error("ENOENT: no such file or directory"), {
                      code: "ENOENT",
                    }),
                  }),
                );
              }
            }
            return realFs.stat(target);
          },
        });
        const countingRunnerLayer = Layer.succeed(ProcessRunner.ProcessRunner, {
          run: () => {
            spawnedCommands += 1;
            return Effect.succeed({
              stdout: "",
              stderr: "",
              code: ChildProcessSpawner.ExitCode(1),
              timedOut: false,
              stdoutTruncated: false,
              stderrTruncated: false,
            });
          },
        });

        const resolverLayer = Layer.effect(
          RepositoryIdentityResolver,
          makeRepositoryIdentityResolver({ cacheCapacity: 16 }),
        ).pipe(
          Layer.provide(flakyFsLayer),
          Layer.provide(countingRunnerLayer),
          Layer.provide(NodeServices.layer),
        );

        const resolved = yield* Effect.gen(function* () {
          const resolver = yield* RepositoryIdentityResolver;
          return yield* resolver.resolve(targetDir);
        }).pipe(Effect.provide(resolverLayer));

        expect(resolved).toBeNull();
        expect(statCount).toBeGreaterThanOrEqual(2);
        expect(spawnedCommands).toBe(0);
      }),
  );
});
