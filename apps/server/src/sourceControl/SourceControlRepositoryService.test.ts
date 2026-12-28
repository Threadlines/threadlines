import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { ChildProcessSpawner } from "effect/process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import {
  GitCommandError,
  type SourceControlCloneProtocol,
  type SourceControlProviderError,
  SourceControlRepositoryError,
  VcsProcessSpawnError,
} from "@threadlines/contracts";

import { ServerConfig } from "../config.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as JjVcsWorkflow from "../vcs/JjVcsWorkflow.ts";
import type * as VcsDriver from "../vcs/VcsDriver.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import type * as SourceControlProvider from "./SourceControlProvider.ts";
import * as SourceControlProviderRegistry from "./SourceControlProviderRegistry.ts";
import * as SourceControlRepositoryService from "./SourceControlRepositoryService.ts";

const CLONE_URLS = {
  nameWithOwner: "octocat/t3code",
  url: "https://github.com/octocat/t3code",
  sshUrl: "git@github.com:octocat/t3code.git",
};
const isSourceControlRepositoryError = Schema.is(SourceControlRepositoryError);

function makeProvider(
  overrides: Partial<SourceControlProvider.SourceControlProviderShape> = {},
): SourceControlProvider.SourceControlProviderShape {
  const unsupported = (operation: string) =>
    Effect.die(`unexpected provider operation ${operation}`) as Effect.Effect<
      never,
      SourceControlProviderError
    >;

  return {
    kind: "github",
    listChangeRequests: () => unsupported("listChangeRequests"),
    listRecentMergedChangeRequests: () => unsupported("listRecentMergedChangeRequests"),
    getChangeRequest: () => unsupported("getChangeRequest"),
    createChangeRequest: () => unsupported("createChangeRequest"),
    getRepositoryCloneUrls: () => Effect.succeed(CLONE_URLS),
    listRepositories: () => Effect.succeed([{ provider: "github", ...CLONE_URLS }]),
    createRepository: () => Effect.succeed(CLONE_URLS),
    getDefaultBranch: () => Effect.succeed(null),
    checkoutChangeRequest: () => unsupported("checkoutChangeRequest"),
    ...overrides,
  };
}

/** Does what `git clone` does to the disk: makes the folder named last. */
function cloneOnDisk(input: Pick<GitVcsDriver.ExecuteGitInput, "cwd" | "args">) {
  const folder = NodePath.join(input.cwd, input.args.at(-1)!);
  NodeFS.mkdirSync(folder, { recursive: true });
  NodeFS.writeFileSync(NodePath.join(folder, "README.md"), "cloned\n");
  return processOutput();
}

function processOutput(): GitVcsDriver.ExecuteGitResult {
  return {
    exitCode: ChildProcessSpawner.ExitCode(0),
    stdout: "",
    stderr: "",
    stdoutTruncated: false,
    stderrTruncated: false,
  };
}

function makeLayer(input: {
  readonly provider?: SourceControlProvider.SourceControlProviderShape;
  readonly git?: Partial<GitVcsDriver.GitVcsDriverShape>;
  readonly configuredProtocol?: SourceControlCloneProtocol;
  readonly discoveredPreferredProtocol?: "ssh" | "https" | null;
  readonly discoveredAccounts?: ReadonlyArray<{
    readonly host: string;
    readonly account: Option.Option<string>;
    readonly status: "authenticated" | "unauthenticated" | "unknown";
    readonly active?: boolean;
    readonly preferredProtocol?: "ssh" | "https";
    readonly source?: "cli" | "env" | "saved";
    readonly detail: Option.Option<string>;
  }>;
}) {
  return SourceControlRepositoryService.layer.pipe(
    Layer.provide(
      Layer.mock(SourceControlProviderRegistry.SourceControlProviderRegistry)({
        get: () => Effect.succeed(input.provider ?? makeProvider()),
        discover: Effect.succeed([
          {
            kind: "github" as const,
            label: "GitHub",
            executable: "gh",
            status: "available" as const,
            version: Option.some("2.98.0"),
            installHint: "",
            detail: Option.none(),
            auth: {
              status: "authenticated" as const,
              account: Option.some("octocat"),
              host: Option.some("github.com"),
              detail: Option.none(),
              ...(input.discoveredPreferredProtocol
                ? { preferredProtocol: input.discoveredPreferredProtocol }
                : {}),
              ...(input.discoveredAccounts ? { accounts: input.discoveredAccounts } : {}),
            },
          },
        ]),
      }),
    ),
    Layer.provide(
      ServerSettingsService.layerTest(
        input.configuredProtocol
          ? { sourceControlRemoteProtocol: input.configuredProtocol }
          : undefined,
      ),
    ),
    Layer.provide(
      Layer.mock(GitVcsDriver.GitVcsDriver)({
        execute: (request) =>
          Effect.sync(() =>
            request.args.includes("clone") ? cloneOnDisk(request) : processOutput(),
          ),
        statusDetails: () =>
          Effect.succeed({
            isRepo: true,
            hasOriginRemote: false,
            isDefaultBranch: false,
            branch: "feature/remote-v1",
            headSha: "abc123",
            upstreamRef: null,
            hasWorkingTreeChanges: false,
            workingTree: { files: [], insertions: 0, deletions: 0 },
            hasUpstream: false,
            aheadCount: 0,
            behindCount: 0,
            aheadOfDefaultCount: 0,
          }),
        ensureRemote: () => Effect.succeed("origin"),
        renameBranch: (request) => Effect.succeed({ branch: request.newBranch }),
        pushCurrentBranch: () =>
          Effect.succeed({
            status: "pushed" as const,
            branch: "feature/remote-v1",
            upstreamBranch: "origin/feature/remote-v1",
            setUpstream: true,
          }),
        ...input.git,
      }),
    ),
    Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-source-control-repos-" })),
    Layer.provideMerge(NodeServices.layer),
  );
}

function assertCloneDestinationConflict(error: unknown) {
  if (!isSourceControlRepositoryError(error)) {
    assert.fail(`Expected SourceControlRepositoryError, received ${String(error)}`);
  }
  assert.equal(error.provider, "github");
  assert.equal(
    error.detail,
    "The destination folder already has files in it. Choose another folder, then try again.",
  );
}

it.effect("clones into a repository-named child when the destination is a non-empty parent", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const parent = yield* fs.makeTempDirectoryScoped({
      prefix: "t3-source-control-clone-parent-",
    });
    yield* fs.writeFileString(path.join(parent, "existing-project.txt"), "already here\n");
    const destinationPath = path.join(parent, "t3code");
    const cloneCalls: Array<{ cwd: string; args: ReadonlyArray<string> }> = [];

    yield* Effect.gen(function* () {
      const service = yield* SourceControlRepositoryService.SourceControlRepositoryService;
      const result = yield* service.cloneRepository({
        provider: "github",
        remoteUrl: CLONE_URLS.sshUrl,
        destinationPath: parent,
      });

      assert.deepStrictEqual(result, {
        cwd: destinationPath,
        remoteUrl: CLONE_URLS.sshUrl,
        repository: null,
      });
      assert.lengthOf(cloneCalls, 1);
      assert.equal(cloneCalls[0]!.cwd, parent);
      assert.include(cloneCalls[0]!.args, CLONE_URLS.sshUrl);
      assert.deepStrictEqual((yield* fs.readDirectory(parent)).toSorted(), [
        "existing-project.txt",
        "t3code",
      ]);
      assert.deepStrictEqual(yield* fs.readDirectory(destinationPath), ["README.md"]);
    }).pipe(
      Effect.provide(
        makeLayer({
          git: {
            execute: (input) =>
              Effect.sync(() => {
                cloneCalls.push({ cwd: input.cwd, args: input.args });
                return cloneOnDisk(input);
              }),
          },
        }),
      ),
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("reports the clone provider when the inferred destination child is not empty", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const parent = yield* fs.makeTempDirectoryScoped({
      prefix: "t3-source-control-clone-parent-",
    });
    const existingChild = path.join(parent, "t3code");
    yield* fs.makeDirectory(existingChild);
    yield* fs.writeFileString(path.join(existingChild, "README.md"), "already cloned\n");

    const result = yield* Effect.gen(function* () {
      const service = yield* SourceControlRepositoryService.SourceControlRepositoryService;
      return yield* service.cloneRepository({
        provider: "github",
        remoteUrl: CLONE_URLS.sshUrl,
        destinationPath: parent,
      });
    }).pipe(
      Effect.provide(makeLayer({})),
      Effect.match({
        onFailure: (left) => ({ _tag: "Left" as const, left }),
        onSuccess: (right) => ({ _tag: "Right" as const, right }),
      }),
    );

    assert.equal(result._tag, "Left");
    if (result._tag === "Left") {
      assertCloneDestinationConflict(result.left);
    }
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("removes what a failed or cancelled clone made, and nothing else", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const parent = yield* fs.makeTempDirectoryScoped({ prefix: "t3-source-control-clone-" });
    yield* fs.makeDirectory(path.join(parent, "empty"));
    yield* fs.writeFileString(path.join(parent, "notes.txt"), "mine\n");
    const clone = (name: string, execute: GitVcsDriver.GitVcsDriverShape["execute"]) =>
      Effect.gen(function* () {
        const service = yield* SourceControlRepositoryService.SourceControlRepositoryService;
        return yield* service.cloneRepository({
          remoteUrl: CLONE_URLS.url,
          destinationPath: path.join(parent, name),
        });
      }).pipe(Effect.provide(makeLayer({ git: { execute } })));
    const refused: GitVcsDriver.GitVcsDriverShape["execute"] = (input) =>
      Effect.suspend(() => {
        cloneOnDisk(input);
        return Effect.fail(
          new GitCommandError({
            operation: input.operation,
            command: "git clone",
            cwd: input.cwd,
            detail: "git clone failed: fatal: early EOF",
          }),
        );
      });
    const before = ["empty", "notes.txt"];

    for (const name of ["app", "empty"]) {
      yield* clone(name, refused).pipe(Effect.flip);
      assert.deepStrictEqual((yield* fs.readDirectory(parent)).toSorted(), before);
    }

    const started = yield* Deferred.make<void>();
    const cancelled = yield* clone("app", (input) =>
      Effect.sync(() => cloneOnDisk(input)).pipe(
        Effect.andThen(Deferred.succeed(started, undefined)),
        Effect.andThen(Effect.never),
      ),
    ).pipe(Effect.forkChild);
    yield* Deferred.await(started);
    assert.lengthOf(yield* fs.readDirectory(parent), 3);
    yield* Fiber.interrupt(cancelled);
    assert.deepStrictEqual((yield* fs.readDirectory(parent)).toSorted(), before);

    // A link to an empty folder somewhere else stays a link.
    const elsewhere = yield* fs.makeTempDirectoryScoped({ prefix: "t3-source-control-elsewhere-" });
    yield* fs.makeDirectory(path.join(elsewhere, "target"));
    yield* fs.symlink(path.join(elsewhere, "target"), path.join(parent, "link"));
    let clonedFrom = "";
    yield* clone("link", (input) =>
      Effect.sync(() => {
        clonedFrom = input.cwd;
        return cloneOnDisk(input);
      }),
    );
    assert.equal(clonedFrom, yield* fs.realPath(elsewhere));
    assert.equal(yield* fs.readLink(path.join(parent, "link")), path.join(elsewhere, "target"));
    assert.deepStrictEqual(yield* fs.readDirectory(path.join(parent, "link")), ["README.md"]);
    yield* fs.remove(path.join(parent, "link"));

    // Someone saves a file in the empty destination while the clone runs.
    const late = path.join(parent, "empty", "late.txt");
    const conflict = yield* clone("empty", (input) =>
      Effect.sync(() => {
        NodeFS.writeFileSync(late, "keep me\n");
        return cloneOnDisk(input);
      }),
    ).pipe(Effect.flip);
    assert.match(conflict.message, /already has files in it/u);
    assert.equal(yield* fs.readFileString(late), "keep me\n");
    assert.deepStrictEqual((yield* fs.readDirectory(parent)).toSorted(), before);
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("says in plain words why a clone failed", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const parent = yield* fs.makeTempDirectoryScoped({ prefix: "t3-source-control-clone-" });
    const missingGit = Object.assign(new Error("spawn git ENOENT"), { code: "ENOENT" });
    const cases = [
      {
        detail: "spawn git ENOENT - failed to spawn.",
        cause: missingGit,
        says: "Git isn't installed on this computer. Set it up in Settings, under Source Control, then try again.",
      },
      {
        detail:
          "git clone failed: fatal: could not read Username for 'https://github.com': terminal prompts disabled",
        says: "github.com asked for a sign-in, so the repository is private or the address is wrong. Check the address, or sign in to GitHub in Settings, under Source Control, then try again.",
      },
      {
        // Signing in to GitLab in Settings doesn't sign Git in.
        detail:
          "git clone failed: fatal: could not read Username for 'https://gitlab.com': terminal prompts disabled",
        says: "gitlab.com asked for a sign-in, so the repository is private or the address is wrong. Check the address, or sign in to gitlab.com with Git in a terminal, then try again.",
      },
      {
        detail:
          "git clone failed: remote: Repository not found.\nfatal: repository 'https://github.com/a/b/' not found",
        says: "There is no repository at this address, or your account can't open it. Check the address and your sign-in, then try again.",
      },
      {
        detail:
          "git clone failed: fatal: unable to access 'https://nope.example/a.git/': Could not resolve host: nope.example",
        says: "This computer couldn't reach nope.example. Check the address and your internet connection, then try again.",
      },
      {
        detail: "git clone failed: fatal: early EOF",
        says: "The connection dropped before the clone finished. Check your internet connection, then try again.",
      },
      {
        detail: "git clone failed: fatal: something else",
        says: "Git couldn't clone this repository. Check the address, then try again.",
      },
    ];
    for (const [index, { detail, cause, says }] of cases.entries()) {
      const error = yield* Effect.gen(function* () {
        const service = yield* SourceControlRepositoryService.SourceControlRepositoryService;
        return yield* service.cloneRepository({
          remoteUrl: CLONE_URLS.url,
          destinationPath: path.join(parent, `app-${index}`),
        });
      }).pipe(
        Effect.provide(
          makeLayer({
            git: {
              execute: (input) =>
                Effect.fail(
                  new GitCommandError({
                    operation: input.operation,
                    command: "git clone",
                    cwd: input.cwd,
                    detail,
                    ...(cause ? { cause } : {}),
                  }),
                ),
            },
          }),
        ),
        Effect.flip,
      );
      assert.equal(error.message, says);
    }
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("goes on with the repository it created when the first push failed", () => {
  let creates = 0;
  let pushes = 0;
  let remoteBranches = "";
  const setUrls: Array<string | undefined> = [];
  const nameTaken = new GitCommandError({
    operation: "createRepository",
    command: "gh repo create",
    cwd: "/workspace",
    detail: "GraphQL: Name already exists on this account (createRepository)",
  }) as unknown as SourceControlProviderError;
  return Effect.gen(function* () {
    const service = yield* SourceControlRepositoryService.SourceControlRepositoryService;
    const publish = (overrides: { visibility?: "public" | "private"; repository?: string } = {}) =>
      service.publishRepository({
        cwd: "/workspace",
        provider: "github",
        repository: "octocat/t3code",
        visibility: "private",
        protocol: "https",
        ...overrides,
      });

    const first = yield* publish().pipe(Effect.flip);
    assert.equal(
      first.message,
      "Created octocat/t3code on GitHub, but couldn't push your commits. github.com didn't accept an SSH key from this computer. Add this computer's key to your account there, or use HTTPS instead.",
    );

    // Never into a repository with another visibility than the one asked for.
    const madePublic = yield* publish({ visibility: "public" }).pipe(Effect.flip);
    assert.equal(
      madePublic.message,
      "octocat/t3code already exists as private. Choose private to finish publishing, or choose another name.",
    );

    remoteBranches = "abc123\trefs/heads/main\n";
    const someoneElses = yield* publish().pipe(Effect.flip);
    assert.equal(
      someoneElses.message,
      "octocat/t3code already exists on GitHub. Choose another name, then try again.",
    );
    assert.equal(pushes, 1);

    remoteBranches = "";
    assert.equal((yield* publish()).status, "pushed");
    assert.equal(pushes, 2);
    assert.deepStrictEqual(setUrls, [CLONE_URLS.url]);

    // Finished: the name is simply taken now.
    assert.match((yield* publish().pipe(Effect.flip)).message, /already exists on GitHub/u);
    assert.equal(pushes, 2);
  }).pipe(
    Effect.provide(
      makeLayer({
        provider: makeProvider({
          createRepository: () =>
            Effect.suspend(() => {
              creates += 1;
              return creates === 1
                ? Effect.succeed({ ...CLONE_URLS, defaultBranch: "main" })
                : Effect.fail(nameTaken);
            }),
        }),
        git: {
          execute: (input) =>
            Effect.sync(() => {
              if (input.args[1] === "set-url") setUrls.push(input.args.at(-1));
              return {
                ...processOutput(),
                stdout:
                  input.args[0] === "ls-remote"
                    ? remoteBranches
                    : input.args[1] === "get-url"
                      ? `${CLONE_URLS.sshUrl}\n`
                      : "",
              };
            }),
          pushCurrentBranch: () =>
            Effect.suspend(() => {
              pushes += 1;
              return pushes === 1
                ? Effect.fail(
                    new GitCommandError({
                      operation: "push",
                      command: "git push",
                      cwd: "/workspace",
                      detail: "git@github.com: Permission denied (publickey).",
                    }),
                  )
                : Effect.succeed({
                    status: "pushed" as const,
                    branch: "feature/remote-v1",
                    upstreamBranch: "origin/feature/remote-v1",
                    setUpstream: true,
                  });
            }),
        },
      }),
    ),
  );
});

it.effect("publish succeeds with status remote_added when the local repo has no commits", () => {
  let pushCalls = 0;
  const renameCalls: Array<{ oldBranch: string; newBranch: string }> = [];
  return Effect.gen(function* () {
    const service = yield* SourceControlRepositoryService.SourceControlRepositoryService;
    const result = yield* service.publishRepository({
      cwd: "/workspace",
      provider: "github",
      repository: "octocat/t3code",
      visibility: "private",
      remoteName: "origin",
      protocol: "ssh",
    });

    assert.deepStrictEqual(result, {
      repository: { provider: "github", ...CLONE_URLS },
      remoteName: "origin",
      remoteUrl: CLONE_URLS.sshUrl,
      branch: "main",
      status: "remote_added",
    });
    assert.strictEqual(pushCalls, 0);
  }).pipe(
    Effect.provide(
      makeLayer({
        provider: makeProvider({
          createRepository: () => Effect.succeed({ ...CLONE_URLS, defaultBranch: "main" }),
        }),
        git: {
          execute: (input) =>
            input.args[0] === "rev-parse"
              ? Effect.fail(
                  new GitCommandError({
                    operation: input.operation,
                    command: "git rev-parse --verify HEAD",
                    cwd: input.cwd,
                    detail: "fatal: Needed a single revision",
                  }),
                )
              : Effect.succeed(processOutput()),
          statusDetails: () =>
            Effect.succeed({
              isRepo: true,
              hasOriginRemote: true,
              isDefaultBranch: true,
              branch: "master",
              headSha: null,
              upstreamRef: null,
              hasWorkingTreeChanges: false,
              workingTree: { files: [], insertions: 0, deletions: 0 },
              hasUpstream: false,
              aheadCount: 0,
              behindCount: 0,
              aheadOfDefaultCount: 0,
            }),
          renameBranch: (request) =>
            Effect.sync(() => {
              renameCalls.push({ oldBranch: request.oldBranch, newBranch: request.newBranch });
              return { branch: request.newBranch };
            }),
          pushCurrentBranch: () =>
            Effect.sync(() => {
              pushCalls += 1;
              return {
                status: "pushed" as const,
                branch: "main",
                upstreamBranch: "origin/main",
                setUpstream: true,
              };
            }),
        },
      }),
    ),
    Effect.tap(() =>
      Effect.sync(() => {
        assert.deepStrictEqual(renameCalls, [{ oldBranch: "master", newBranch: "main" }]);
      }),
    ),
  );
});

it.effect(
  "rejects unauthenticated custom hosts on listRepositories and lookupRepository and honors per-host preferredProtocol",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const parent = yield* fs.makeTempDirectoryScoped({
        prefix: "t3-source-control-host-auth-",
      });
      const listedHosts: Array<string | undefined> = [];
      const lookedUpHosts: Array<string | undefined> = [];
      const provider = makeProvider({
        listRepositories: (input) =>
          Effect.sync(() => {
            listedHosts.push(input.host);
            return [
              {
                provider: "github",
                nameWithOwner: "acme/app",
                url: "https://github.acme.internal/acme/app",
                sshUrl: "git@github.acme.internal:acme/app.git",
              },
            ];
          }),
        getRepositoryCloneUrls: (input) =>
          Effect.sync(() => {
            lookedUpHosts.push(input.host);
            return {
              nameWithOwner: "acme/app",
              url: "https://github.acme.internal/acme/app",
              sshUrl: "git@github.acme.internal:acme/app.git",
            };
          }),
      });
      const accounts = [
        {
          host: "github.com",
          account: Option.some("octocat"),
          status: "authenticated" as const,
          active: true,
          preferredProtocol: "ssh" as const,
          detail: Option.none(),
        },
        {
          host: "github.acme.internal",
          account: Option.some("corp"),
          status: "authenticated" as const,
          active: true,
          preferredProtocol: "https" as const,
          detail: Option.none(),
        },
      ];
      const layer = makeLayer({
        provider,
        configuredProtocol: "auto",
        discoveredPreferredProtocol: "ssh",
        discoveredAccounts: accounts,
      });

      const unauthList = yield* Effect.gen(function* () {
        const service = yield* SourceControlRepositoryService.SourceControlRepositoryService;
        return yield* service.listRepositories({
          provider: "github",
          host: "evil.attacker.example",
        });
      }).pipe(Effect.provide(layer), Effect.result);
      assert.equal(unauthList._tag, "Failure");
      assert.deepStrictEqual(listedHosts, []);

      const unauthLookup = yield* Effect.gen(function* () {
        const service = yield* SourceControlRepositoryService.SourceControlRepositoryService;
        return yield* service.lookupRepository({
          provider: "github",
          repository: "acme/app",
          host: "evil.attacker.example",
        });
      }).pipe(Effect.provide(layer), Effect.result);
      assert.equal(unauthLookup._tag, "Failure");
      assert.deepStrictEqual(lookedUpHosts, []);

      // Host-qualified or URL-shaped repository slugs must not bypass host authorization.
      for (const smuggled of [
        "evil.attacker.example/acme/app",
        "https://evil.attacker.example/acme/app",
        "-flag/app",
      ]) {
        const smuggledLookup = yield* Effect.gen(function* () {
          const service = yield* SourceControlRepositoryService.SourceControlRepositoryService;
          return yield* service.lookupRepository({
            provider: "github",
            repository: smuggled,
          });
        }).pipe(Effect.provide(layer), Effect.result);
        assert.equal(smuggledLookup._tag, "Failure");
      }
      assert.deepStrictEqual(lookedUpHosts, []);

      const listed = yield* Effect.gen(function* () {
        const service = yield* SourceControlRepositoryService.SourceControlRepositoryService;
        return yield* service.listRepositories({
          provider: "github",
          host: "github.acme.internal",
        });
      }).pipe(Effect.provide(layer));
      assert.equal(listed.repositories.length, 1);
      assert.deepStrictEqual(listedHosts, ["github.acme.internal"]);

      const cloned = yield* Effect.gen(function* () {
        const service = yield* SourceControlRepositoryService.SourceControlRepositoryService;
        return yield* service.cloneRepository({
          provider: "github",
          repository: "acme/app",
          host: "github.acme.internal",
          destinationPath: path.join(parent, "acme-app"),
        });
      }).pipe(Effect.provide(layer));
      assert.equal(cloned.remoteUrl, "https://github.acme.internal/acme/app");
      assert.deepStrictEqual(lookedUpHosts, ["github.acme.internal"]);
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "requires an unambiguous authorized host for Gitea/Forgejo lookup, list, and publish",
  () =>
    Effect.gen(function* () {
      const createdCalls: Array<{
        readonly repository: string;
        readonly host?: string;
      }> = [];
      const giteaProvider = makeProvider({
        kind: "gitea",
        listRepositories: (input) =>
          Effect.succeed([
            {
              provider: "gitea",
              nameWithOwner: "alice/widget",
              url: `https://${input.host}/alice/widget`,
              sshUrl: `git@${input.host}:alice/widget.git`,
            },
          ]),
        createRepository: (input) =>
          Effect.sync(() => {
            createdCalls.push({
              repository: input.repository,
              ...(input.host !== undefined ? { host: input.host } : {}),
            });
            return {
              nameWithOwner: input.repository,
              url: `https://${input.host}/${input.repository}`,
              sshUrl: `git@${input.host}:${input.repository}.git`,
            };
          }),
      });

      const makeGiteaLayer = (hosts: ReadonlyArray<string>) =>
        SourceControlRepositoryService.layer.pipe(
          Layer.provide(
            Layer.mock(SourceControlProviderRegistry.SourceControlProviderRegistry)({
              get: () => Effect.succeed(giteaProvider),
              discover: Effect.succeed([
                {
                  kind: "gitea" as const,
                  label: "Gitea / Forgejo",
                  status: "available" as const,
                  version: Option.none(),
                  installHint: "",
                  detail: Option.none(),
                  auth: {
                    status:
                      hosts.length > 0 ? ("authenticated" as const) : ("unauthenticated" as const),
                    account: hosts.length > 0 ? Option.some("alice") : Option.none(),
                    host: hosts[0] ? Option.some(hosts[0]) : Option.none(),
                    detail: Option.none(),
                    accounts: hosts.map((host) => ({
                      host,
                      account: Option.some("alice"),
                      status: "authenticated" as const,
                      source: "saved" as const,
                      detail: Option.none(),
                    })),
                  },
                },
              ]),
            }),
          ),
          Layer.provide(ServerSettingsService.layerTest()),
          Layer.provide(
            Layer.mock(GitVcsDriver.GitVcsDriver)({
              execute: () => Effect.succeed(processOutput()),
              statusDetails: () =>
                Effect.succeed({
                  isRepo: true,
                  hasOriginRemote: false,
                  isDefaultBranch: false,
                  branch: "main",
                  headSha: "abc123",
                  upstreamRef: null,
                  hasWorkingTreeChanges: false,
                  workingTree: { files: [], insertions: 0, deletions: 0 },
                  hasUpstream: false,
                  aheadCount: 0,
                  behindCount: 0,
                  aheadOfDefaultCount: 0,
                }),
              ensureRemote: () => Effect.succeed("origin"),
              renameBranch: (request) => Effect.succeed({ branch: request.newBranch }),
              pushCurrentBranch: () =>
                Effect.succeed({
                  status: "pushed" as const,
                  branch: "main",
                  upstreamBranch: "origin/main",
                  setUpstream: true,
                }),
            }),
          ),
          Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-gitea-repos-" })),
          Layer.provideMerge(NodeServices.layer),
        );

      const multiHostLayer = makeGiteaLayer(["codeberg.org", "forge.company.internal:8443"]);

      // Omitting host with multiple Gitea hosts must fail rather than guessing.
      const ambiguousPublish = yield* Effect.gen(function* () {
        const service = yield* SourceControlRepositoryService.SourceControlRepositoryService;
        return yield* service.publishRepository({
          cwd: "/repo",
          provider: "gitea",
          repository: "alice/widget",
          visibility: "private",
          remoteName: "origin",
          protocol: "https",
        });
      }).pipe(Effect.provide(multiHostLayer), Effect.result);
      assert.equal(ambiguousPublish._tag, "Failure");
      assert.deepStrictEqual(createdCalls, []);

      // Invalid 3-segment slug rejected before calling provider.
      const badSlug = yield* Effect.gen(function* () {
        const service = yield* SourceControlRepositoryService.SourceControlRepositoryService;
        return yield* service.lookupRepository({
          provider: "gitea",
          host: "codeberg.org",
          repository: "org/sub/widget",
        });
      }).pipe(Effect.provide(multiHostLayer), Effect.result);
      assert.equal(badSlug._tag, "Failure");

      // Publish also enforces owner/repo for Gitea.
      const badPublishSlug = yield* Effect.gen(function* () {
        const service = yield* SourceControlRepositoryService.SourceControlRepositoryService;
        return yield* service.publishRepository({
          cwd: "/repo",
          provider: "gitea",
          host: "codeberg.org",
          repository: "widget-without-owner",
          visibility: "private",
          remoteName: "origin",
          protocol: "https",
        });
      }).pipe(Effect.provide(multiHostLayer), Effect.result);
      assert.equal(badPublishSlug._tag, "Failure");

      // URL clone with provider="gitea" rejects an unauthorized or mismatched host.
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const cloneParent = yield* fs.makeTempDirectoryScoped({ prefix: "t3-gitea-clone-auth-" });
      const unauthorizedUrlClone = yield* Effect.gen(function* () {
        const service = yield* SourceControlRepositoryService.SourceControlRepositoryService;
        return yield* service.cloneRepository({
          provider: "gitea",
          host: "codeberg.org",
          remoteUrl: "https://evil.example/alice/widget.git",
          destinationPath: path.join(cloneParent, "widget"),
        });
      }).pipe(Effect.provide(multiHostLayer), Effect.result);
      assert.equal(unauthorizedUrlClone._tag, "Failure");

      // Explicit host forwards cleanly.
      const explicitPublish = yield* Effect.gen(function* () {
        const service = yield* SourceControlRepositoryService.SourceControlRepositoryService;
        return yield* service.publishRepository({
          cwd: "/repo",
          provider: "gitea",
          host: "forge.company.internal:8443",
          repository: "alice/widget",
          visibility: "private",
          remoteName: "origin",
          protocol: "https",
        });
      }).pipe(Effect.provide(multiHostLayer));
      assert.equal(explicitPublish.remoteUrl, "https://forge.company.internal:8443/alice/widget");
      assert.deepStrictEqual(createdCalls, [
        { repository: "alice/widget", host: "forge.company.internal:8443" },
      ]);

      // Single authenticated Gitea host auto-resolves when host is omitted.
      const singleHostLayer = makeGiteaLayer(["codeberg.org"]);
      const singlePublish = yield* Effect.gen(function* () {
        const service = yield* SourceControlRepositoryService.SourceControlRepositoryService;
        return yield* service.publishRepository({
          cwd: "/repo",
          provider: "gitea",
          repository: "alice/solo",
          visibility: "public",
          remoteName: "origin",
          protocol: "https",
        });
      }).pipe(Effect.provide(singleHostLayer));
      assert.equal(singlePublish.remoteUrl, "https://codeberg.org/alice/solo");
      assert.deepStrictEqual(createdCalls.at(-1), {
        repository: "alice/solo",
        host: "codeberg.org",
      });
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "publishes Jujutsu repositories cleanly without pushing dirty empty @ or clobbering bookmarks",
  () =>
    Effect.gen(function* () {
      const makeJjPublishLayer = (options: {
        readonly branch: string | null;
        readonly headSha: string | null;
        readonly completedParentSha: string | null;
        readonly localBranches?: ReadonlyArray<string>;
        readonly onCreateBookmark?: (input: {
          readonly refName: string;
          readonly revision: string;
        }) => void;
        readonly onPush?: (input: {
          readonly bookmark: string;
          readonly remoteName: string;
          readonly expectedCommitSha: string;
        }) => void;
        readonly detectError?: GitCommandError;
        readonly resolveHeadError?: GitCommandError;
        readonly onCreateRepository?: () => void;
      }) => {
        const fakeDriver = {
          capabilities: { kind: "jj" as const },
          checkpoints: {
            resolveHeadCommit: () =>
              options.resolveHeadError
                ? Effect.fail(options.resolveHeadError)
                : Effect.succeed(options.completedParentSha),
          },
        } as unknown as VcsDriver.VcsDriverShape;
        return SourceControlRepositoryService.layer.pipe(
          Layer.provide(
            Layer.mock(VcsDriverRegistry.VcsDriverRegistry)({
              detect: () =>
                options.detectError
                  ? Effect.fail(
                      new VcsProcessSpawnError({
                        operation: "detect",
                        command: "/custom/jj",
                        cwd: "/jj-repo",
                        cause: options.detectError,
                      }),
                    )
                  : Effect.succeed({
                      kind: "jj" as const,
                      repository: {
                        kind: "jj" as const,
                        rootPath: "/jj-repo",
                        metadataPath: "/jj-repo/.jj/repo",
                        freshness: {
                          source: "live-local" as const,
                          observedAt: DateTime.makeUnsafe(0),
                          expiresAt: Option.none(),
                        },
                      },
                      driver: fakeDriver,
                    }),
            }),
          ),
          Layer.provide(
            Layer.mock(JjVcsWorkflow.JjVcsWorkflow)({
              statusDetails: () =>
                Effect.succeed({
                  isRepo: true,
                  branch: options.branch,
                  headSha: options.headSha,
                  upstreamRef: null,
                  hasUpstream: false,
                  hasWorkingTreeChanges: true,
                  workingTree: { files: [], insertions: 0, deletions: 0 },
                  hasOriginRemote: false,
                  isDefaultBranch: false,
                  aheadCount: 0,
                  behindCount: 0,
                  aheadOfDefaultCount: 0,
                }),
              listLocalBranchNames: () => Effect.succeed([...(options.localBranches ?? [])]),
              ensureRemote: () => Effect.succeed("origin"),
              createBookmarkAtRevision: (input) =>
                Effect.sync(() => {
                  options.onCreateBookmark?.({
                    refName: input.refName,
                    revision: input.revision,
                  });
                  return { refName: input.refName };
                }),
              pushBookmark: (input) =>
                Effect.sync(() => {
                  options.onPush?.({
                    bookmark: input.bookmark,
                    remoteName: input.remoteName,
                    expectedCommitSha: input.expectedCommitSha,
                  });
                  return {
                    status: "pushed" as const,
                    branch: input.bookmark,
                    upstreamBranch: `${input.remoteName}/${input.bookmark}`,
                    setUpstream: true,
                  };
                }),
            }),
          ),
          Layer.provide(
            Layer.mock(SourceControlProviderRegistry.SourceControlProviderRegistry)({
              get: () =>
                Effect.succeed(
                  makeProvider({
                    createRepository: () => {
                      options.onCreateRepository?.();
                      return Effect.succeed({ ...CLONE_URLS, defaultBranch: "main" });
                    },
                  }),
                ),
              discover: Effect.succeed([
                {
                  kind: "github" as const,
                  label: "GitHub",
                  executable: "gh",
                  status: "available" as const,
                  version: Option.some("2.98.0"),
                  installHint: "",
                  detail: Option.none(),
                  auth: {
                    status: "authenticated" as const,
                    account: Option.some("octocat"),
                    host: Option.some("github.com"),
                    detail: Option.none(),
                  },
                },
              ]),
            }),
          ),
          Layer.provide(Layer.mock(GitVcsDriver.GitVcsDriver)({})),
          Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-jj-publish-" })),
          Layer.provide(ServerSettingsService.layerTest({})),
          Layer.provideMerge(NodeServices.layer),
        );
      };

      // 1. Fresh unbookmarked jj repo with dirty @ and root @- returns remote_added without bookmarking @ or pushing.
      let createdOnFresh = false;
      let pushedOnFresh = false;
      const freshResult = yield* Effect.gen(function* () {
        const service = yield* SourceControlRepositoryService.SourceControlRepositoryService;
        return yield* service.publishRepository({
          cwd: "/jj-repo",
          provider: "github",
          repository: "octocat/t3code",
          visibility: "private",
          remoteName: "origin",
          protocol: "https",
        });
      }).pipe(
        Effect.provide(
          makeJjPublishLayer({
            branch: null,
            headSha: "1111111111111111111111111111111111111111", // @ commit sha
            completedParentSha: null, // @- is root
            onCreateBookmark: () => {
              createdOnFresh = true;
            },
            onPush: () => {
              pushedOnFresh = true;
            },
          }),
        ),
      );
      assert.strictEqual(freshResult.status, "remote_added");
      assert.strictEqual(createdOnFresh, false);
      assert.strictEqual(pushedOnFresh, false);

      // 2. Unbookmarked jj repo with completed parent @- bookmarks @- (not @) and pushes exact commit SHA.
      const createdBookmarks: Array<{ refName: string; revision: string }> = [];
      const pushes: Array<{ bookmark: string; remoteName: string; expectedCommitSha: string }> = [];
      const parentSha = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
      const completedResult = yield* Effect.gen(function* () {
        const service = yield* SourceControlRepositoryService.SourceControlRepositoryService;
        return yield* service.publishRepository({
          cwd: "/jj-repo",
          provider: "github",
          repository: "octocat/t3code",
          visibility: "private",
          remoteName: "origin",
          protocol: "https",
        });
      }).pipe(
        Effect.provide(
          makeJjPublishLayer({
            branch: null,
            headSha: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
            completedParentSha: parentSha,
            onCreateBookmark: (entry) => createdBookmarks.push(entry),
            onPush: (entry) => pushes.push(entry),
          }),
        ),
      );
      assert.strictEqual(completedResult.status, "pushed");
      assert.deepStrictEqual(createdBookmarks, [{ refName: "main", revision: parentSha }]);
      assert.deepStrictEqual(pushes, [
        { bookmark: "main", remoteName: "origin", expectedCommitSha: parentSha },
      ]);

      // 3. VCS detection failure does NOT fall back to Git or create a remote.
      let remoteCreatedOnDetectError = false;
      const detectFailure = yield* Effect.gen(function* () {
        const service = yield* SourceControlRepositoryService.SourceControlRepositoryService;
        return yield* service.publishRepository({
          cwd: "/jj-repo",
          provider: "github",
          repository: "octocat/t3code",
          visibility: "private",
          remoteName: "origin",
          protocol: "https",
        });
      }).pipe(
        Effect.provide(
          makeJjPublishLayer({
            branch: null,
            headSha: null,
            completedParentSha: null,
            detectError: new GitCommandError({
              operation: "detect",
              command: "/custom/jj",
              cwd: "/jj-repo",
              detail: "spawn failed",
            }),
            onCreateRepository: () => {
              remoteCreatedOnDetectError = true;
            },
          }),
        ),
        Effect.result,
      );
      assert.strictEqual(detectFailure._tag, "Failure");
      assert.strictEqual(remoteCreatedOnDetectError, false);

      // 4. Failed revision lookup propagates BEFORE creating a remote instead of returning remote_added.
      let remoteCreatedOnLookupError = false;
      const lookupFailure = yield* Effect.gen(function* () {
        const service = yield* SourceControlRepositoryService.SourceControlRepositoryService;
        return yield* service.publishRepository({
          cwd: "/jj-repo",
          provider: "github",
          repository: "octocat/t3code",
          visibility: "private",
          remoteName: "origin",
          protocol: "https",
        });
      }).pipe(
        Effect.provide(
          makeJjPublishLayer({
            branch: null,
            headSha: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
            completedParentSha: null,
            resolveHeadError: new GitCommandError({
              operation: "resolveHeadCommit",
              command: "jj log",
              cwd: "/jj-repo",
              detail: "timed out",
            }),
            onCreateRepository: () => {
              remoteCreatedOnLookupError = true;
            },
          }),
        ),
        Effect.result,
      );
      assert.strictEqual(lookupFailure._tag, "Failure");
      assert.strictEqual(remoteCreatedOnLookupError, false);
    }),
);
