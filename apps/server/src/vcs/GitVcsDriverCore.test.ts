import { execFileSync, spawn } from "node:child_process";
import { symlinkSync } from "node:fs";
import { createServer } from "node:http";
import { setTimeout as sleepRealTime } from "node:timers/promises";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it, describe } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Data from "effect/Data";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Logger from "effect/Logger";
import * as TestClock from "effect/testing/TestClock";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Scope from "effect/Scope";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as Tracer from "effect/Tracer";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { GitCommandError } from "@threadlines/contracts";
import { ServerConfig } from "../config.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import * as GitVcsDriver from "./GitVcsDriver.ts";
import {
  makeGitVcsDriverCore,
  makeRemoteRefsRefresh,
  missingTagBatches,
  withPairedStatusReads,
} from "./GitVcsDriverCore.ts";
import { GitInstallProbe } from "./gitLaunch.ts";

const ServerConfigLayer = ServerConfig.layerTest(process.cwd(), {
  prefix: "t3-git-vcs-driver-test-",
});
const TestLayer = GitVcsDriver.layer.pipe(
  // Merged, not just provided: a test reads where Threadlines keeps its own worktrees.
  Layer.provideMerge(ServerConfigLayer),
  Layer.provideMerge(NodeServices.layer),
);

const makeTmpDir = (
  prefix = "git-vcs-driver-test-",
): Effect.Effect<string, PlatformError.PlatformError, FileSystem.FileSystem | Scope.Scope> =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const directory = yield* fileSystem.makeTempDirectory({ prefix });
    yield* Effect.addFinalizer(() => removeTempDirectoryWithRetry(fileSystem, directory));
    return directory;
  });

const removeTempDirectoryWithRetry = (
  fileSystem: FileSystem.FileSystem,
  directory: string,
  attemptsRemaining = 10,
): Effect.Effect<void> =>
  fileSystem
    .remove(directory, { recursive: true, force: true })
    .pipe(
      Effect.catch((error) =>
        attemptsRemaining <= 1
          ? Effect.logWarning(`Failed to remove temporary Git test directory ${directory}`, error)
          : Effect.promise(() => sleepRealTime(50)).pipe(
              Effect.andThen(() =>
                removeTempDirectoryWithRetry(fileSystem, directory, attemptsRemaining - 1),
              ),
            ),
      ),
    );

// Put the directory itself past Windows MAX_PATH, even under a short temp root.
const deepNote = `${"nested/".repeat(38)}draft.txt`;

const writeTextFile = (
  cwd: string,
  relativePath: string,
  contents: string,
): Effect.Effect<void, PlatformError.PlatformError, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const pathService = yield* Path.Path;
    const filePath = pathService.join(cwd, ...relativePath.split("/"));
    yield* fileSystem.makeDirectory(pathService.dirname(filePath), { recursive: true });
    yield* fileSystem.writeFileString(filePath, contents);
  });

const git = (
  cwd: string,
  args: ReadonlyArray<string>,
  env?: NodeJS.ProcessEnv,
): Effect.Effect<string, GitCommandError, GitVcsDriver.GitVcsDriver> =>
  Effect.gen(function* () {
    const driver = yield* GitVcsDriver.GitVcsDriver;
    const result = yield* driver.execute({
      operation: "GitVcsDriver.test.git",
      cwd,
      args,
      ...(env ? { env } : {}),
      timeoutMs: 10_000,
    });
    return result.stdout.trim();
  });

// Simulate disconnecting a drive. The worktree's index stays in the main
// repository and holds a different draft from the one on disk.
const takeOtherWorktreeOffline = (cwd: string, branch = ["-b", "other"]) =>
  Effect.gen(function* () {
    const path = yield* Path.Path;
    const fs = yield* FileSystem.FileSystem;
    const folder = yield* makeTmpDir();
    const other = path.join(folder, "other");
    const away = path.join(folder, "away");
    yield* git(cwd, ["worktree", "add", other, ...branch]);
    yield* writeTextFile(other, "draft.txt", "staged");
    yield* git(other, ["add", "draft.txt"]);
    yield* writeTextFile(other, "draft.txt", "working");
    yield* fs.rename(other, away);
    return Effect.gen(function* () {
      yield* fs.rename(away, other);
      assert.equal(yield* git(other, ["show", ":draft.txt"]), "staged");
      assert.equal(yield* fs.readFileString(path.join(other, "draft.txt")), "working");
    });
  });

class WaitForGitOutputError extends Data.TaggedError("WaitForGitOutputError")<{
  readonly message: string;
}> {}

const waitForGitOutput = (
  cwd: string,
  args: ReadonlyArray<string>,
  predicate: (output: string) => boolean,
): Effect.Effect<void, GitCommandError | WaitForGitOutputError, GitVcsDriver.GitVcsDriver> =>
  Effect.gen(function* () {
    const startedAtMs = Date.now();
    let output = "";
    do {
      output = yield* git(cwd, args);
      if (predicate(output)) {
        return;
      }
      yield* Effect.promise(() => sleepRealTime(50));
    } while (Date.now() - startedAtMs < 5_000);
    return yield* new WaitForGitOutputError({
      message: `Timed out waiting for git ${args.join(" ")}.`,
    });
  });

const waitForFileText = (
  filePath: string,
  predicate: (output: string) => boolean,
): Effect.Effect<
  void,
  PlatformError.PlatformError | WaitForGitOutputError,
  FileSystem.FileSystem
> =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const startedAtMs = Date.now();
    let output = "";
    do {
      output = yield* fileSystem
        .readFileString(filePath)
        .pipe(Effect.catch(() => Effect.succeed("")));
      if (predicate(output)) {
        return;
      }
      yield* Effect.promise(() => sleepRealTime(50));
    } while (Date.now() - startedAtMs < 5_000);
    return yield* new WaitForGitOutputError({
      message: `Timed out waiting for file ${filePath}.`,
    });
  });

const initRepoWithCommit = (
  cwd: string,
): Effect.Effect<
  { readonly initialBranch: string },
  GitCommandError | PlatformError.PlatformError,
  GitVcsDriver.GitVcsDriver | FileSystem.FileSystem | Path.Path
> =>
  Effect.gen(function* () {
    const driver = yield* GitVcsDriver.GitVcsDriver;
    yield* driver.initRepo({ cwd });
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    // Set the author and preserve LF in one write before any other Git commands run.
    yield* fileSystem.writeFileString(
      path.join(cwd, ".git", "config"),
      "\n[user]\n\temail = test@test.com\n\tname = Test\n[core]\n\tautocrlf = false\n",
      { flag: "a" },
    );
    yield* writeTextFile(cwd, "README.md", "# test\n");
    yield* git(cwd, ["add", "."]);
    yield* git(cwd, ["commit", "-m", "initial commit"]);
    const initialBranch = yield* git(cwd, ["branch", "--show-current"]);
    return { initialBranch };
  });

function gitCommitDateEnv(isoDate: string): NodeJS.ProcessEnv {
  return {
    GIT_AUTHOR_DATE: isoDate,
    GIT_COMMITTER_DATE: isoDate,
  };
}

/** Minimal HTTP server that answers every request with a Basic auth challenge. */
const makeBasicAuthChallengeRemote = Effect.acquireRelease(
  Effect.promise(
    () =>
      new Promise<{ readonly url: string; readonly server: ReturnType<typeof createServer> }>(
        (resolve, reject) => {
          const server = createServer((_request, response) => {
            response.writeHead(401, { "WWW-Authenticate": 'Basic realm="test"' });
            response.end("authentication required");
          });
          server.listen(0, "127.0.0.1", () => {
            const address = server.address();
            if (address === null || typeof address === "string") {
              reject(new Error("Failed to bind auth challenge server."));
              return;
            }
            resolve({ url: `http://127.0.0.1:${address.port}/private.git`, server });
          });
          server.on("error", reject);
        },
      ),
  ),
  ({ server }) =>
    Effect.promise(() => new Promise<void>((resolve) => server.close(() => resolve()))),
);

const pushRemoteBranchFromPeer = (input: {
  readonly remote: string;
  readonly baseBranch: string;
  readonly branch: string;
  readonly subject: string;
  readonly fileName: string;
}) =>
  Effect.gen(function* () {
    const peer = yield* makeTmpDir("git-vcs-driver-peer-");
    yield* git(peer, ["clone", "--branch", input.baseBranch, input.remote, "."]);
    yield* git(peer, ["config", "user.email", "test@test.com"]);
    yield* git(peer, ["config", "user.name", "Test"]);
    yield* git(peer, ["checkout", "-b", input.branch]);
    yield* writeTextFile(peer, input.fileName, `${input.branch}\n`);
    yield* git(peer, ["add", "."]);
    yield* git(peer, ["commit", "-m", input.subject]);
    yield* git(peer, ["push", "origin", input.branch]);
  });

describe("GitVcsDriver git launch", () => {
  // On Git for Windows, the driver's own reads start on the real git.exe
  // without a console; commands that can run hooks keep the launcher.
  it.effect("starts Windows git reads on the real git.exe without a console", () => {
    const realGit = "C:\\Program Files\\Git\\mingw64\\bin\\git.exe";
    const spawned: Array<{
      readonly command: string;
      readonly options: {
        readonly detached?: boolean;
        readonly windowsHide?: boolean;
        readonly env?: Record<string, string | undefined>;
      };
    }> = [];
    const spawner = ChildProcessSpawner.make((command) =>
      Effect.sync(() => {
        spawned.push(command as unknown as (typeof spawned)[number]);
        return ChildProcessSpawner.makeHandle({
          pid: ChildProcessSpawner.ProcessId(1),
          exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
          isRunning: Effect.succeed(false),
          kill: () => Effect.void,
          unref: Effect.succeed(Effect.void),
          stdin: Sink.drain,
          stdout: Stream.encodeText(Stream.make("ok\n")),
          stderr: Stream.empty,
          all: Stream.empty,
          getInputFd: () => Sink.drain,
          getOutputFd: () => Stream.empty,
        });
      }),
    );
    const layer = Layer.fresh(GitVcsDriver.layer).pipe(
      Layer.provide(ServerConfigLayer),
      Layer.provide(Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner)),
      Layer.provideMerge(NodeServices.layer),
    );

    // The probe skips the real git.exe for a server started from Git Bash
    // (MSYSTEM) or with its own GIT_EXEC_PATH. Both are cleared, so the shell
    // that runs this test does not decide the outcome.
    const env: NodeJS.ProcessEnv = { MSYSTEM: undefined, GIT_EXEC_PATH: undefined };
    return Effect.gen(function* () {
      const driver = yield* GitVcsDriver.GitVcsDriver;
      yield* driver.execute({
        operation: "test.read",
        cwd: process.cwd(),
        args: ["rev-parse", "HEAD"],
        env,
      });
      yield* driver.execute({
        operation: "test.status",
        cwd: process.cwd(),
        args: ["status"],
        env,
      });

      const [read, status] = spawned;
      assert.equal(read?.command, realGit);
      assert.equal(read?.options.detached, true);
      assert.equal(read?.options.windowsHide, true);
      assert.equal(read?.options.env?.LC_ALL, "C");
      assert.equal(status?.command, "git");
      assert.equal(status?.options.detached, undefined);
      assert.equal(status?.options.env?.LC_ALL, undefined);
    }).pipe(
      Effect.provide(layer),
      Effect.provideService(GitInstallProbe, {
        platform: "win32",
        findOnPath: () => "C:\\Program Files\\Git\\cmd\\git.exe",
        isFile: () => true,
        readExecPath: async () => "C:/Program Files/Git/mingw64/libexec/git-core",
      }),
    );
  });
});

describe("remote ref refresh", () => {
  it.effect("shares forced Windows refreshes and starts one fresh fetch after a mutation", () =>
    Effect.gen(function* () {
      const main = "C:\\Work\\Repo\\.git";
      const linked = "C:/Work/Repo/.git";
      const started = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const calls: string[] = [];
      const cache = yield* makeRemoteRefsRefresh(
        (dir, kind) =>
          Effect.gen(function* () {
            calls.push(kind + " " + dir);
            yield* Deferred.succeed(started, undefined);
            yield* Deferred.await(release);
          }),
        "win32",
      );
      const force = (dir: string) => cache.refresh(Effect.succeed(dir), { force: true });
      const first = yield* force(main).pipe(Effect.forkChild);
      yield* Deferred.await(started);
      const burst = () =>
        Effect.all([force(linked), force(main), force(linked)], { concurrency: "unbounded" });
      const joined = yield* burst().pipe(Effect.forkChild);
      yield* TestClock.adjust(1);
      assert.deepStrictEqual(calls, ["branches " + main]);

      yield* cache.invalidate(linked, "all");
      const next = yield* burst().pipe(Effect.forkChild);
      yield* TestClock.adjust(1);
      assert.deepStrictEqual(calls, ["branches " + main, "branches " + linked]);
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(first);
      yield* Fiber.join(joined);
      yield* Fiber.join(next);
      yield* cache.refresh(Effect.succeed(main), { includeTags: true });
      yield* cache.refresh(Effect.succeed(linked), { includeTags: true });
      yield* force(main);
      assert.deepStrictEqual(calls, [
        "branches " + main,
        "branches " + linked,
        "tags " + main,
        "branches " + main,
      ]);
    }),
  );

  it.effect("cools down failed tags for ten minutes independently of branch freshness", () =>
    Effect.gen(function* () {
      const calls: string[] = [];
      const cache = yield* makeRemoteRefsRefresh((cwd, kind) =>
        Effect.gen(function* () {
          calls.push(kind);
          if (kind === "tags")
            return yield* new GitCommandError({
              cwd,
              command: "git fetch",
              operation: "tags",
              detail: "failed",
            });
        }),
      );
      const graph = cache.refresh(Effect.succeed("/repo/.git"), { includeTags: true });
      yield* graph;
      yield* cache.invalidate("/repo/.git", "branches");
      yield* graph;
      yield* TestClock.adjust("3 minutes");
      yield* graph;
      yield* cache.refresh(Effect.succeed("/repo/.git"), { force: true });
      yield* graph;
      assert.deepStrictEqual(calls, ["branches", "tags", "branches", "branches", "branches"]);
      yield* TestClock.adjust("8 minutes");
      yield* graph;
      assert.deepStrictEqual(calls.slice(5), ["branches", "tags"]);
    }),
  );

  it("bounds UTF-8 tag batches by both size and count and excludes existing names", () => {
    const refs = Array.from(
      { length: 350 },
      (_, i) => "refs/tags/" + (i < 200 ? "" : "語".repeat(60)) + i,
    );
    const remote = [...refs, refs[1]].map((ref) => "a".repeat(40) + "\t" + ref).join("\n");
    const batches = [...missingTagBatches(remote, refs[0] + "\n")];
    assert.equal(batches[0]?.length, 128);
    for (const batch of batches) {
      assert.isAtMost(batch.length, 128);
      assert.isAtMost(Buffer.byteLength(batch.join("\n") + "\n"), 8192);
    }
    assert.deepStrictEqual(
      batches.flat(),
      refs.slice(1).map((ref) => ref + ":" + ref),
    );
  });
});

it.layer(TestLayer)("GitVcsDriver core integration", (it) => {
  describe("repository status", () => {
    it.effect("reads config and origin HEAD once per paired status refresh", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const commands: string[] = [];
        const tracer = Tracer.make({
          span: (options) => {
            commands.push(options.name);
            return new Tracer.NativeSpan(options);
          },
        });
        const refresh = Effect.all(
          [driver.statusDetailsLocal(cwd), driver.statusDetailsRemote(cwd)],
          { concurrency: "unbounded" },
        ).pipe(withPairedStatusReads, Effect.withTracer(tracer));
        const setDefault = (branch: string) =>
          git(cwd, ["symbolic-ref", "refs/remotes/origin/HEAD", `refs/remotes/origin/${branch}`]);

        yield* git(cwd, ["remote", "add", "origin", "."]);
        yield* setDefault(initialBranch);
        const [local, remote] = yield* refresh;
        assert.isTrue(local.isDefaultBranch);
        assert.isTrue(remote.isDefaultBranch);

        yield* setDefault("another-branch");
        yield* git(cwd, ["config", "remote.origin.url", "../other"]);
        const [nextLocal, nextRemote] = yield* refresh;
        assert.isFalse(nextLocal.isDefaultBranch);
        assert.isFalse(nextRemote.isDefaultBranch);
        assert.equal(nextLocal.configSnapshot?.get("remote.origin.url"), "../other");
        assert.equal(nextRemote.configSnapshot?.get("remote.origin.url"), "../other");
        for (const name of [
          "GitVcsDriver.readConfigSnapshot",
          "GitVcsDriver.resolveDefaultBranchName",
        ]) {
          assert.equal(commands.filter((command) => command === name).length, 2, name);
        }
      }),
    );

    it.effect("reports non-repository directories without failing", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const driver = yield* GitVcsDriver.GitVcsDriver;

        const refs = yield* driver.listRefs({ cwd });
        assert.equal(refs.isRepo, false);
        assert.deepStrictEqual(refs.refs, []);
        assert.isNull(yield* driver.readUntrustedRepository!(cwd));
      }),
    );

    it.effect("gives Git's own command for a repository another account owns", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        assert.isNull(yield* driver.readUntrustedRepository!(cwd));

        // Git's own switch for testing this without a second account. GitHub's
        // runners trust every folder in the system config, so that stays out.
        yield* Effect.acquireRelease(
          Effect.sync(() => {
            process.env.GIT_TEST_ASSUME_DIFFERENT_OWNER = "1";
            process.env.GIT_CONFIG_NOSYSTEM = "1";
          }),
          () =>
            Effect.sync(() => {
              delete process.env.GIT_TEST_ASSUME_DIFFERENT_OWNER;
              delete process.env.GIT_CONFIG_NOSYSTEM;
            }),
        );
        assert.match(
          (yield* driver.readUntrustedRepository!(cwd))?.trustCommand ?? "",
          /^git config --global --add safe\.directory \S/u,
        );
      }),
    );

    it.effect("lists the repository's checkouts and skips deleted ones", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;

        const livePath = path.join(cwd, "worktrees", "live");
        const deletedPath = path.join(cwd, "worktrees", "deleted");
        yield* git(cwd, ["worktree", "add", "-b", "live-branch", livePath]);
        yield* git(cwd, ["worktree", "add", "-b", "deleted-branch", deletedPath]);
        // Git keeps listing a worktree whose directory was removed by hand.
        yield* fileSystem.remove(deletedPath, { recursive: true, force: true });

        const lockedPath = path.join(cwd, "worktrees", "locked");
        yield* git(cwd, ["worktree", "add", "-b", "locked-branch", lockedPath]);
        yield* git(cwd, ["worktree", "lock", "--reason", "initializing", lockedPath]);

        const worktrees = yield* driver.listWorktrees({ cwd });

        assert.deepStrictEqual(
          worktrees.map((worktree) => worktree.branch),
          [initialBranch, "live-branch", "locked-branch"],
        );
        // A lock and its reason come with the listing (ThreadBootstrap reads
        // git's "initializing" lock as an add a crash cut short).
        assert.deepStrictEqual(
          worktrees.map((worktree) => worktree.lockReason),
          [undefined, undefined, "initializing"],
        );
        // Git reports checkouts by their real path (resolving macOS temp symlinks),
        // normalized to this system's native path form.
        const liveRealPath = yield* fileSystem.realPath(livePath);
        assert.equal(worktrees[1]?.path, liveRealPath);
        assert.isUndefined(worktrees.find((worktree) => worktree.branch === "deleted-branch"));

        // The same enumeration backs listRefs' branch-to-checkout mapping,
        // which gives the path in this system's own form.
        const refs = yield* driver.listRefs({ cwd });
        assert.equal(
          refs.refs.find((ref) => ref.name === "live-branch")?.worktreePath,
          liveRealPath,
        );
      }),
    );

    // The cleanup UI only ever offers to delete a checkout it can describe:
    // the tag it shows ("has uncommitted changes", "2 commits not on main")
    // comes straight from these two fields.
    it.effect("reports dirty and unmerged state per checkout", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const path = yield* Path.Path;

        const cleanPath = path.join(cwd, "worktrees", "clean");
        const messyPath = path.join(cwd, "worktrees", "messy");
        yield* git(cwd, ["worktree", "add", "-b", "clean-branch", cleanPath]);
        yield* git(cwd, ["worktree", "add", "-b", "messy-branch", messyPath]);
        yield* git(messyPath, ["config", "user.email", "test@test.com"]);
        yield* git(messyPath, ["config", "user.name", "Test"]);
        yield* writeTextFile(messyPath, "shipped.ts", "export const shipped = true;\n");
        yield* git(messyPath, ["add", "."]);
        yield* git(messyPath, ["commit", "-m", "work only this checkout has"]);
        yield* writeTextFile(messyPath, "scratch.ts", "export const scratch = true;\n");

        const { worktrees } = yield* driver.listWorktreeStatuses({ cwd });

        const root = worktrees.find((worktree) => worktree.isRoot);
        assert.isDefined(root);
        const clean = worktrees.find((worktree) => worktree.refName === "clean-branch");
        assert.deepStrictEqual(
          { dirty: clean?.dirty, unmerged: clean?.unmergedCommitCount, isRoot: clean?.isRoot },
          { dirty: false, unmerged: 0, isRoot: false },
        );
        const messy = worktrees.find((worktree) => worktree.refName === "messy-branch");
        assert.deepStrictEqual(
          { dirty: messy?.dirty, unmerged: messy?.unmergedCommitCount, isRoot: messy?.isRoot },
          { dirty: true, unmerged: 1, isRoot: false },
        );
        assert.isFalse(clean?.unrelatedHistory);
        assert.isFalse(messy?.unrelatedHistory);

        // A single untracked draft must keep both manual and automatic cleanup from
        // treating the worktree as clean.
        yield* git(cwd, ["config", "core.longpaths", "false"]);
        yield* writeTextFile(cleanPath, deepNote, "only copy\n");
        const updated = yield* driver.listWorktreeStatuses({ cwd });
        assert.strictEqual(
          updated.worktrees.find((entry) => entry.refName === "clean-branch")?.changedFileCount,
          1,
        );
        assert.isFalse(yield* driver.isWorktreeCleanIncludingIgnored!({ cwd, path: cleanPath }));
      }),
    );

    // Picking up worktrees a repository already had: only the ones made
    // outside Threadlines are offered, each with what its row shows.
    it.effect("lists the checkouts made elsewhere, apart from the ones Threadlines made", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const path = yield* Path.Path;
        const { worktreesDir } = yield* ServerConfig;

        const elsewherePath = path.join(yield* makeTmpDir(), "retry");
        const managedPath = path.join(worktreesDir, "repo", "made-for-a-thread");
        yield* git(cwd, ["worktree", "add", "-b", "fix/retry", elsewherePath]);
        yield* git(cwd, ["worktree", "add", "-b", "threadlines/abc", managedPath]);
        yield* writeTextFile(elsewherePath, "one.ts", "export const one = 1;\n");
        yield* writeTextFile(elsewherePath, "two.ts", "export const two = 2;\n");

        const all = (yield* driver.listWorktreeStatuses({ cwd })).worktrees;
        assert.deepStrictEqual(
          all.map((worktree) => [worktree.refName, worktree.managed]).toSorted(),
          [
            [all.find((worktree) => worktree.isRoot)?.refName ?? null, false],
            ["fix/retry", false],
            ["threadlines/abc", true],
          ].toSorted(),
        );

        const { worktrees } = yield* driver.listWorktreeStatuses({ cwd, scope: "elsewhere" });
        assert.deepStrictEqual(
          worktrees.map((worktree) => worktree.refName),
          ["fix/retry"],
        );
        assert.strictEqual(worktrees[0]?.changedFileCount, 2);
        // The commit it is on is the repository's first one, made just now.
        assert.isBelow(Math.abs(Date.parse(worktrees[0]?.lastCommitAt ?? "") - Date.now()), 60_000);

        // Named without being read: what is in it stays unknown, never "clean".
        const named = (yield* driver.listWorktreeStatuses({
          cwd,
          scope: "elsewhere",
          statuses: false,
        })).worktrees;
        assert.deepStrictEqual(
          named.map((worktree) => ({
            refName: worktree.refName,
            dirtyUnknown: worktree.dirtyUnknown,
            changedFileCount: worktree.changedFileCount,
            unmergedCommitCount: worktree.unmergedCommitCount,
          })),
          [
            {
              refName: "fix/retry",
              dirtyUnknown: true,
              changedFileCount: null,
              unmergedCommitCount: null,
            },
          ],
        );
      }),
    );

    // Checkouts left over from before a history rewrite share no commit with
    // the default branch. Counting there reports the branch's whole history as
    // unshipped work, so the listing says "unrelated" and skips the number.
    it.effect("flags a checkout whose branch shares no history with the base", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const path = yield* Path.Path;

        yield* git(cwd, ["checkout", "--orphan", "ancient-branch"]);
        yield* git(cwd, ["rm", "-rf", "--cached", "."]);
        yield* writeTextFile(cwd, "ancient.ts", "export const ancient = true;\n");
        yield* git(cwd, ["add", "ancient.ts"]);
        yield* git(cwd, ["commit", "-m", "history from before the rewrite"]);
        // Forced: the orphan commit leaves the base branch's files untracked.
        yield* git(cwd, ["checkout", "-f", initialBranch]);
        const ancientPath = path.join(cwd, "worktrees", "ancient");
        yield* git(cwd, ["worktree", "add", ancientPath, "ancient-branch"]);

        const { worktrees } = yield* driver.listWorktreeStatuses({ cwd });

        const ancient = worktrees.find((worktree) => worktree.refName === "ancient-branch");
        assert.deepStrictEqual(
          {
            unrelated: ancient?.unrelatedHistory,
            unmerged: ancient?.unmergedCommitCount,
          },
          { unrelated: true, unmerged: null },
        );
      }),
    );

    // Squash and rebase merges ship a branch's work under new commits, so its
    // own commits never reach the default branch. Counting them alone would
    // mark every merged pull request's checkout as holding unshipped work.
    it.effect("recognizes squash-merged branches as merged by content", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const path = yield* Path.Path;
        yield* writeTextFile(cwd, "app.ts", "export const a = 1;\nexport const b = 2;\n");
        // Two identical blocks: an edit to either one has the same patch id.
        const twinBlock = "a\nb\nc\nX\nd\ne\nf\n";
        yield* writeTextFile(cwd, "twin.txt", `${twinBlock}${twinBlock}`);
        yield* git(cwd, ["add", "."]);
        yield* git(cwd, ["commit", "-m", "app"]);

        const addBranch = (name: string, edits: ReadonlyArray<readonly [string, string]>) =>
          Effect.gen(function* () {
            const worktreePath = path.join(cwd, "worktrees", name);
            yield* git(cwd, ["worktree", "add", "-b", name, worktreePath]);
            for (const [file, contents] of edits) {
              yield* writeTextFile(worktreePath, file, contents);
              yield* git(worktreePath, ["add", "."]);
              yield* git(worktreePath, ["commit", "-m", `edit ${file}`]);
            }
          });
        const squashMerge = (name: string) =>
          Effect.gen(function* () {
            yield* git(cwd, ["merge", "--squash", name]);
            yield* git(cwd, ["commit", "-m", `${name} (#1)`]);
          });

        // Squashed, and main has not touched those lines since.
        yield* addBranch("fresh-squash", [
          ["fresh.ts", "export const fresh = 1;\n"],
          ["fresh.ts", "export const fresh = 2;\n"],
        ]);
        // Squashed, then main reworked the same line, so a trial merge
        // conflicts and only the patch fingerprint can tell.
        yield* addBranch("reworked-squash", [
          ["app.ts", "export const a = 10;\nexport const b = 2;\n"],
        ]);
        yield* addBranch("unshipped", [["wip.ts", "export const wip = true;\n"]]);
        // Edits the first block; main makes the same edit to the second one.
        yield* addBranch("look-alike", [
          ["twin.txt", "a\nb\nc\nY\nd\ne\nf\na\nb\nc\nX\nd\ne\nf\n"],
        ]);
        // Rebase-merged commit by commit, then main reworked one of them.
        yield* addBranch("rebased", [
          ["first.ts", "export const first = 1;\n"],
          ["second.ts", "export const second = 1;\n"],
        ]);
        const rebasedCommits = (yield* git(cwd, [
          "rev-list",
          "--reverse",
          `${initialBranch}..rebased`,
        ]))
          .split("\n")
          .filter((line) => line.length > 0);
        yield* squashMerge("fresh-squash");
        yield* squashMerge("reworked-squash");
        yield* writeTextFile(cwd, "app.ts", "export const a = 11;\nexport const b = 2;\n");
        yield* git(cwd, ["commit", "-am", "rework a"]);
        yield* writeTextFile(cwd, "twin.txt", "a\nb\nc\nX\nd\ne\nf\na\nb\nc\nY\nd\ne\nf\n");
        yield* git(cwd, ["commit", "-am", "edit the second block"]);
        yield* git(cwd, ["cherry-pick", ...rebasedCommits]);
        yield* writeTextFile(cwd, "first.ts", "export const first = 2;\n");
        yield* git(cwd, ["commit", "-am", "rework first"]);
        assert.equal(yield* git(cwd, ["branch", "--show-current"]), initialBranch);

        const { worktrees } = yield* driver.listWorktreeStatuses({ cwd });
        const byBranch = (name: string) => {
          const worktree = worktrees.find((entry) => entry.refName === name);
          return { unmerged: worktree?.unmergedCommitCount, merged: worktree?.mergedByContent };
        };
        assert.deepStrictEqual(byBranch("fresh-squash"), { unmerged: 2, merged: true });
        assert.deepStrictEqual(byBranch("reworked-squash"), { unmerged: 1, merged: true });
        assert.deepStrictEqual(byBranch("unshipped"), { unmerged: 1, merged: false });
        assert.deepStrictEqual(byBranch("look-alike"), { unmerged: 1, merged: false });
        assert.deepStrictEqual(byBranch("rebased"), { unmerged: 2, merged: true });
      }),
    );

    // The cleanup list is the one place a user can see these, so it must not
    // drop them: a lock says an agent may still be working there, a folder
    // deleted by hand leaves a registration nothing else can reach, and a
    // checkout git cannot read is unknown, not clean.
    it.effect("lists locked, hand-deleted and unreadable checkouts as such", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const path = yield* Path.Path;
        const fileSystem = yield* FileSystem.FileSystem;

        const lockedPath = path.join(cwd, "worktrees", "locked");
        const gonePath = path.join(cwd, "worktrees", "gone");
        const brokenPath = path.join(cwd, "worktrees", "broken");
        yield* git(cwd, ["worktree", "add", "-b", "locked-branch", lockedPath]);
        yield* git(cwd, ["worktree", "lock", "--reason", "claude agent (pid 42)", lockedPath]);
        yield* git(cwd, ["worktree", "add", "-b", "gone-branch", gonePath]);
        yield* fileSystem.remove(gonePath, { recursive: true });
        yield* git(cwd, ["worktree", "add", "-b", "broken-branch", brokenPath]);
        // A corrupt index makes `git status` fail outright.
        const brokenGitDir = yield* git(brokenPath, ["rev-parse", "--absolute-git-dir"]);
        yield* fileSystem.writeFileString(path.join(brokenGitDir, "index"), "not an index");

        const { worktrees } = yield* driver.listWorktreeStatuses({ cwd });
        const byBranch = (name: string) => worktrees.find((entry) => entry.refName === name);

        assert.equal(byBranch("locked-branch")?.lockReason, "claude agent (pid 42)");
        assert.deepStrictEqual(
          { missing: byBranch("gone-branch")?.missing, lock: byBranch("gone-branch")?.lockReason },
          { missing: true, lock: null },
        );
        assert.deepStrictEqual(
          {
            dirty: byBranch("broken-branch")?.dirty,
            unknown: byBranch("broken-branch")?.dirtyUnknown,
          },
          { dirty: true, unknown: true },
        );
      }),
    );

    it.effect("reports no checkouts for a non-repository directory", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const worktrees = yield* (yield* GitVcsDriver.GitVcsDriver).listWorktrees({ cwd });
        assert.deepStrictEqual(worktrees, []);
      }),
    );

    it.effect("reports refName and dirty state for a repository", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        yield* writeTextFile(
          cwd,
          "feature.ts",
          ["export const value = 1;", "export const next = 2;", ""].join("\n"),
        );

        const status = yield* (yield* GitVcsDriver.GitVcsDriver).statusDetails(cwd);

        assert.equal(status.isRepo, true);
        assert.equal(status.branch, initialBranch);
        assert.equal(status.hasWorkingTreeChanges, true);
        assert.include(
          status.workingTree.files.map((file) => file.path),
          "feature.ts",
        );
        const featureFile = status.workingTree.files.find((file) => file.path === "feature.ts");
        assert.equal(featureFile?.indexStatus, null);
        assert.equal(featureFile?.worktreeStatus, "untracked");
        assert.equal(featureFile?.insertions, 2);
        assert.equal(featureFile?.deletions, 0);
        assert.equal(featureFile?.unstagedInsertions, 2);
        assert.equal(featureFile?.unstagedDeletions, 0);
        assert.equal(status.workingTree.insertions, 2);
        assert.equal(status.workingTree.deletions, 0);
      }),
    );

    // Saving a refreshed index takes `.git/index.lock`, which makes an agent's
    // own `git commit` in the same checkout fail if it lands at that moment.
    it.effect("reads status without rewriting the index", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const fileSystem = yield* FileSystem.FileSystem;
        const pathService = yield* Path.Path;
        yield* fileSystem.writeFile(
          pathService.join(cwd, "logo.bin"),
          new Uint8Array([0, 1, 2, 3, 0, 255]),
        );
        yield* git(cwd, ["add", "logo.bin"]);
        yield* git(cwd, ["commit", "-m", "add binary"]);
        // Same content, older timestamp: git would refresh these entries, and
        // the binary one still gets a numstat row when it doesn't.
        const touchedAt = new Date("2020-01-01T00:00:00Z");
        for (const fileName of ["README.md", "logo.bin"]) {
          yield* fileSystem.utimes(pathService.join(cwd, fileName), touchedAt, touchedAt);
        }
        yield* writeTextFile(cwd, "feature.ts", "export const value = 1;\n");
        yield* git(cwd, ["add", "feature.ts"]);
        const indexPath = pathService.join(cwd, ".git", "index");
        const indexBefore = yield* fileSystem.readFile(indexPath);

        const status = yield* (yield* GitVcsDriver.GitVcsDriver).statusDetails(cwd);

        assert.deepStrictEqual(
          status.workingTree.files.map((file) => file.path),
          ["feature.ts"],
        );
        assert.deepStrictEqual(yield* fileSystem.readFile(indexPath), indexBefore);
      }),
    );

    it.effect("preserves staged and unstaged stats when one path has both", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        yield* writeTextFile(cwd, "README.md", "# test\n\nstaged\n");
        yield* git(cwd, ["add", "README.md"]);
        // Restore the worktree to HEAD while leaving the staged insertion in
        // the index. The two changes cancel in `git diff HEAD`, so this case
        // must use the exact split fallback.
        yield* writeTextFile(cwd, "README.md", "# test\n");

        const status = yield* (yield* GitVcsDriver.GitVcsDriver).statusDetails(cwd);
        const readme = status.workingTree.files.find((file) => file.path === "README.md");

        assert.equal(readme?.stagedInsertions, 2);
        assert.equal(readme?.stagedDeletions, 0);
        assert.equal(readme?.unstagedInsertions, 0);
        assert.equal(readme?.unstagedDeletions, 2);
        assert.equal(readme?.insertions, 2);
        assert.equal(readme?.deletions, 2);
      }),
    );

    it.effect("reports staged stats on an unborn branch", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* driver.initRepo({ cwd });
        yield* writeTextFile(cwd, "first.txt", "first\nsecond\n");
        yield* git(cwd, ["add", "first.txt"]);

        const status = yield* driver.statusDetails(cwd);
        const first = status.workingTree.files.find((file) => file.path === "first.txt");

        assert.equal(status.headSha, null);
        assert.equal(first?.stagedInsertions, 2);
        assert.equal(first?.stagedDeletions, 0);
        assert.equal(first?.unstagedInsertions, 0);
        assert.equal(first?.unstagedDeletions, 0);

        // A failure here would hold back the whole status after "Initialize Git".
        const remote = yield* driver.statusDetailsRemote(cwd);
        assert.equal(remote.hasUpstream, false);
      }),
    );

    it.effect("reports nested untracked files individually with text insertion counts", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        yield* writeTextFile(cwd, "src/screenCapture/DesktopScreenCapture.ts", "one\ntwo\n");
        yield* writeTextFile(
          cwd,
          "src/screenCapture/DesktopScreenCapture.test.ts",
          "one\ntwo\nthree\n",
        );

        const status = yield* (yield* GitVcsDriver.GitVcsDriver).statusDetails(cwd);

        assert.equal(status.hasWorkingTreeChanges, true);
        assert.notInclude(
          status.workingTree.files.map((file) => file.path),
          "src/screenCapture/",
        );
        assert.deepStrictEqual(
          status.workingTree.files.map((file) => ({
            path: file.path,
            worktreeStatus: file.worktreeStatus,
            insertions: file.insertions,
            deletions: file.deletions,
            unstagedInsertions: file.unstagedInsertions,
            unstagedDeletions: file.unstagedDeletions,
          })),
          [
            {
              path: "src/screenCapture/DesktopScreenCapture.test.ts",
              worktreeStatus: "untracked",
              insertions: 3,
              deletions: 0,
              unstagedInsertions: 3,
              unstagedDeletions: 0,
            },
            {
              path: "src/screenCapture/DesktopScreenCapture.ts",
              worktreeStatus: "untracked",
              insertions: 2,
              deletions: 0,
              unstagedInsertions: 2,
              unstagedDeletions: 0,
            },
          ],
        );
        assert.equal(status.workingTree.insertions, 5);
        assert.equal(status.workingTree.deletions, 0);
      }),
    );

    it.effect("keeps UTF-8 paths and line counts when staging a Git-quoted file", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        yield* git(cwd, ["config", "core.quotePath", "true"]);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const path = "docs/résumé draft.md";
        yield* writeTextFile(cwd, path, "one\ntwo\n");

        const before = yield* driver.statusDetails(cwd);
        const paths = before.workingTree.files.map((file) => file.path);
        assert.deepStrictEqual(paths, [path]);
        assert.equal(before.workingTree.files[0]?.unstagedInsertions, 2);

        yield* driver.stageChanges({ cwd, filePaths: paths });
        const after = yield* driver.statusDetails(cwd);
        assert.equal(after.workingTree.files[0]?.path, path);
        assert.equal(after.workingTree.files[0]?.stagedInsertions, 2);
      }),
    );

    (process.platform === "win32" ? it.effect.skip : it.effect)(
      "decodes Git-quoted working tree paths with escaped control characters",
      () =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          yield* initRepoWithCommit(cwd);
          const untrackedPath = "@AGENTS.md\n";
          const modifiedPath = "src/tracked\nfile.txt";

          yield* writeTextFile(cwd, modifiedPath, "before\n");
          yield* git(cwd, ["add", "."]);
          yield* git(cwd, ["commit", "-m", "add quoted path fixture"]);
          yield* writeTextFile(cwd, modifiedPath, "before\nafter\n");
          yield* writeTextFile(cwd, untrackedPath, "@AGENTS.md\n");

          const status = yield* (yield* GitVcsDriver.GitVcsDriver).statusDetails(cwd);
          const paths = status.workingTree.files.map((file) => file.path);
          const modified = status.workingTree.files.find((file) => file.path === modifiedPath);
          const untracked = status.workingTree.files.find((file) => file.path === untrackedPath);

          assert.include(paths, modifiedPath);
          assert.include(paths, untrackedPath);
          assert.notInclude(paths, '"@AGENTS.md\\n"');
          assert.notInclude(paths, '"src/tracked\\nfile.txt"');
          assert.equal(modified?.worktreeStatus, "modified");
          assert.equal(modified?.unstagedInsertions, 1);
          assert.equal(untracked?.worktreeStatus, "untracked");
          assert.equal(untracked?.unstagedInsertions, 1);
        }),
    );

    it.effect("reports default-branch delta separately from upstream delta", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const remote = yield* makeTmpDir("git-vcs-driver-remote-");
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        yield* git(remote, ["init", "--bare"]);
        yield* git(cwd, ["remote", "add", "origin", remote]);
        yield* git(cwd, ["push", "-u", "origin", initialBranch]);
        yield* git(cwd, ["checkout", "-b", "feature/synced"]);
        yield* writeTextFile(cwd, "feature.txt", "feature\n");
        yield* git(cwd, ["add", "feature.txt"]);
        yield* git(cwd, ["commit", "-m", "feature commit"]);
        yield* git(cwd, ["push", "-u", "origin", "feature/synced"]);

        const status = yield* (yield* GitVcsDriver.GitVcsDriver).statusDetails(cwd);

        assert.equal(status.hasUpstream, true);
        assert.equal(status.aheadCount, 0);
        assert.equal(status.behindCount, 0);
        assert.equal(status.aheadOfDefaultCount, 1);
      }),
    );

    it.effect("reports remote divergence without reading working-tree details", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const remote = yield* makeTmpDir("git-vcs-driver-remote-");
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        yield* git(remote, ["init", "--bare"]);
        yield* git(cwd, ["remote", "add", "origin", remote]);
        yield* git(cwd, ["push", "-u", "origin", initialBranch]);
        yield* git(cwd, ["checkout", "-b", "feature/remote-status"]);
        yield* writeTextFile(cwd, "feature.txt", "feature\n");
        yield* git(cwd, ["add", "feature.txt"]);
        yield* git(cwd, ["commit", "-m", "feature commit"]);
        yield* git(cwd, ["push", "-u", "origin", "feature/remote-status"]);
        yield* writeTextFile(cwd, "untracked.txt", "local-only\n");

        const status = yield* (yield* GitVcsDriver.GitVcsDriver).statusDetailsRemote(cwd);

        assert.equal(status.isRepo, true);
        assert.equal(status.branch, "feature/remote-status");
        assert.equal(status.hasUpstream, true);
        assert.equal(status.aheadCount, 0);
        assert.equal(status.behindCount, 0);
        assert.equal(status.aheadOfDefaultCount, 1);
        assert.notProperty(status, "workingTree");
        assert.notProperty(status, "hasWorkingTreeChanges");
      }),
    );

    it.effect("reports remote ahead and behind divergence against the upstream", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const remote = yield* makeTmpDir("git-vcs-driver-remote-");
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        yield* git(remote, ["init", "--bare"]);
        yield* git(cwd, ["remote", "add", "origin", remote]);
        yield* git(cwd, ["push", "-u", "origin", initialBranch]);

        // A peer clone advances the remote branch while the local repo commits
        // independently, leaving the branch ahead 1 / behind 1.
        const peer = yield* makeTmpDir("git-vcs-driver-peer-");
        yield* git(peer, ["clone", "--branch", initialBranch, remote, "."]);
        yield* git(peer, ["config", "user.email", "test@test.com"]);
        yield* git(peer, ["config", "user.name", "Test"]);
        yield* writeTextFile(peer, "peer.txt", "peer\n");
        yield* git(peer, ["add", "."]);
        yield* git(peer, ["commit", "-m", "peer commit"]);
        yield* git(peer, ["push", "origin", initialBranch]);

        yield* writeTextFile(cwd, "local.txt", "local\n");
        yield* git(cwd, ["add", "local.txt"]);
        yield* git(cwd, ["commit", "-m", "local commit"]);

        const status = yield* (yield* GitVcsDriver.GitVcsDriver).statusDetailsRemote(cwd);

        assert.equal(status.hasUpstream, true);
        assert.equal(status.aheadCount, 1);
        assert.equal(status.behindCount, 1);
        // Where the remote branch is, which is the peer's push, not local HEAD.
        const peerHead = (yield* git(peer, ["rev-parse", "HEAD"])).trim();
        assert.equal(status.upstreamHeadSha, peerHead);
        assert.notEqual(status.upstreamHeadSha, (yield* git(cwd, ["rev-parse", "HEAD"])).trim());
      }),
    );

    it.effect(
      "shares one status fetch across linked branches and refreshes both tracking refs",
      () =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          const remote = yield* makeTmpDir("git-vcs-driver-remote-");
          const sibling = (yield* Path.Path).join(yield* makeTmpDir(), "linked");
          const { initialBranch } = yield* initRepoWithCommit(cwd);
          const driver = yield* GitVcsDriver.GitVcsDriver;
          yield* git(remote, ["init", "--bare"]);
          yield* git(cwd, ["remote", "add", "origin", remote]);
          yield* git(cwd, ["push", "-u", "origin", initialBranch]);
          yield* git(cwd, ["worktree", "add", "-b", "feature/linked", sibling]);
          yield* git(sibling, ["push", "-u", "origin", "feature/linked"]);
          const third = (yield* Path.Path).join(yield* makeTmpDir(), "third");
          yield* git(cwd, ["worktree", "add", "-b", "third", third]);
          yield* git(third, ["push", "-u", "origin", "third"]);
          yield* git(cwd, ["commit", "--allow-empty", "-m", "advance both"]);
          yield* git(cwd, ["push", "origin", initialBranch, "HEAD:feature/linked"]);
          // Simulate tracking refs that have not seen either push.
          for (const branch of [initialBranch, "feature/linked"]) {
            yield* git(cwd, ["update-ref", "refs/remotes/origin/" + branch, "HEAD~1"]);
          }
          let fetches = 0;
          const tracer = Tracer.make({
            span: (options) => {
              if (options.name === "GitVcsDriver.fetchRemoteForStatus") fetches++;
              return new Tracer.NativeSpan(options);
            },
          });
          const read = (root: string) =>
            driver
              .statusDetailsRemote(root, { upstreamMaxAgeMs: 30_000 })
              .pipe(Effect.withTracer(tracer));
          const together = () => Effect.all([read(cwd), read(sibling)], { concurrency: 2 });
          const [main, linked] = yield* together();
          assert.equal(main.aheadCount, 0);
          assert.equal(linked.behindCount, 1);
          assert.equal(fetches, 1);
          yield* read(sibling);
          assert.equal(fetches, 1);
          yield* TestClock.adjust("31 seconds");
          yield* together();
          assert.equal(fetches, 2);

          // A remote outage shares one failed fetch and one cooldown.
          yield* git(cwd, ["remote", "set-url", "origin", remote + "/not-found"]);
          yield* TestClock.adjust("31 seconds");
          yield* together();
          assert.equal(fetches, 3);
          yield* together();
          assert.equal(fetches, 3);
          yield* git(cwd, ["remote", "set-url", "origin", remote]);
          yield* TestClock.adjust("11 minutes");

          // A deleted upstream makes Git reject a multi-ref fetch. The other
          // branch still advances, and unrelated remote branches stay absent.
          yield* git(remote, ["update-ref", "-d", "refs/heads/feature/linked"]);
          yield* git(remote, ["update-ref", "refs/heads/unrelated", "refs/heads/" + initialBranch]);
          yield* git(cwd, ["update-ref", "refs/remotes/origin/" + initialBranch, "HEAD~1"]);
          yield* TestClock.adjust("31 seconds");
          const [refreshed, other] = yield* Effect.all([read(cwd), read(third)], {
            concurrency: 2,
          });
          assert.equal(refreshed.aheadCount, 0);
          assert.equal(other.hasUpstream, true);
          assert.equal(fetches, 5);
          assert.equal(
            (yield* git(cwd, ["branch", "-r", "--list", "origin/unrelated"])).trim(),
            "",
          );
        }),
    );

    it.effect("knows a repository opened through a link as the one its worktrees share", () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const pathService = yield* Path.Path;
        const repo = pathService.join(yield* makeTmpDir(), "repo");
        yield* fileSystem.makeDirectory(repo);
        const { initialBranch } = yield* initRepoWithCommit(repo);
        yield* writeTextFile(repo, "packages/app/index.txt", "app\n");
        const worktree = pathService.join(yield* makeTmpDir(), "linked");
        yield* git(repo, ["worktree", "add", "-b", "linked", worktree]);
        const links = yield* makeTmpDir();
        const cwd = pathService.join(links, "repo-link");
        const subfolder = pathService.join(links, "app-link");
        // A junction on Windows, which any user can make; a symlink elsewhere.
        symlinkSync(repo, cwd, "junction");
        symlinkSync(pathService.join(repo, "packages", "app"), subfolder, "junction");
        const driver = yield* GitVcsDriver.GitVcsDriver;

        // No remote yet, so no background fetch can refresh the list instead.
        for (const [root, refName] of [
          [cwd, "seen-from-repo-link"],
          [subfolder, "seen-from-app-link"],
        ] as const) {
          const branches = driver
            .listRefs({ cwd: root })
            .pipe(Effect.map(({ refs }) => refs.map(({ name }) => name)));
          assert.include(yield* branches, initialBranch);
          yield* driver.createRef({ cwd: worktree, refName });
          assert.include(yield* branches, refName);
        }

        let holding = 0;
        let mostHolding = 0;
        const hold = Effect.promise(async () => {
          mostHolding = Math.max(mostHolding, ++holding);
          await sleepRealTime(200);
          holding--;
        });
        yield* Effect.forEach(
          [cwd, subfolder, worktree],
          (root) => driver.withWorktreeMutationPermit!(root, hold),
          { concurrency: "unbounded" },
        );
        assert.equal(mostHolding, 1);

        const remote = yield* makeTmpDir("git-vcs-driver-remote-");
        yield* git(remote, ["init", "--bare"]);
        yield* git(repo, ["remote", "add", "origin", remote]);
        yield* git(repo, ["push", "-u", "origin", initialBranch]);
        yield* git(worktree, ["push", "-u", "origin", "linked"]);
        let fetches = 0;
        const tracer = Tracer.make({
          span: (options) => {
            if (options.name === "GitVcsDriver.fetchRemoteForStatus") fetches++;
            return new Tracer.NativeSpan(options);
          },
        });
        yield* Effect.forEach(
          [cwd, subfolder, worktree],
          (root) => driver.statusDetailsRemote(root),
          { concurrency: "unbounded" },
        ).pipe(Effect.withTracer(tracer));
        assert.equal(fetches, 1);
      }),
    );

    it.effect("rechecks missing owners after 30 minutes but excludes siblings for four hours", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const remote = yield* makeTmpDir();
        const sibling = (yield* Path.Path).join(yield* makeTmpDir(), "linked");
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* git(remote, ["init", "--bare"]);
        yield* git(cwd, ["remote", "add", "origin", remote]);
        yield* git(cwd, ["push", "-u", "origin", initialBranch]);
        yield* git(cwd, ["worktree", "add", "-b", "linked", sibling]);
        yield* git(sibling, ["push", "-u", "origin", "linked"]);
        const deleteLinked = () => git(remote, ["update-ref", "-d", "refs/heads/linked"]);
        yield* deleteLinked();

        let fetches = 0;
        let trackingProbes = 0;
        const tracer = Tracer.make({
          span: (options) => {
            if (options.name === "GitVcsDriver.fetchRemoteForStatus") fetches++;
            if (options.name === "GitVcsDriver.readMissingTrackingRefs") trackingProbes++;
            return new Tracer.NativeSpan(options);
          },
        });
        const read = (root: string) =>
          driver.statusDetailsRemote(root).pipe(Effect.withTracer(tracer));

        yield* read(cwd);
        assert.equal(fetches, 2);
        yield* git(cwd, ["pack-refs", "--all"]);
        yield* TestClock.adjust("29 minutes");
        yield* read(sibling);
        assert.equal(fetches, 2);
        yield* TestClock.adjust("2 minutes");
        yield* read(cwd);
        assert.equal(fetches, 3);
        yield* read(sibling);
        assert.equal(fetches, 4);

        yield* TestClock.adjust("239 minutes");
        yield* read(cwd);
        assert.equal(fetches, 5);
        yield* TestClock.adjust("3 minutes");
        yield* read(cwd);
        assert.equal(fetches, 7);

        // A shell push updates the tracking SHA without notifying the driver.
        yield* git(sibling, ["commit", "--allow-empty", "-m", "restore"]);
        yield* git(sibling, ["push", "origin", "linked"]);
        yield* read(sibling);
        assert.equal(fetches, 8);
        assert.equal(trackingProbes, 0);

        yield* deleteLinked();
        yield* TestClock.adjust("3 minutes");
        yield* read(sibling);
        const afterDelete = fetches;
        yield* read(sibling);
        assert.equal(fetches, afterDelete);
        // Restore the same SHA on the server so only a manual refresh clears the miss.
        yield* git(remote, [
          "update-ref",
          "refs/heads/linked",
          yield* git(sibling, ["rev-parse", "HEAD"]),
        ]);
        yield* driver.statusDetailsRemote(cwd, { forceRefresh: true });
        yield* read(sibling);
        assert.equal(fetches, afterDelete + 1);
      }),
    );

    it.effect("batches a missing sibling again when its first tracking ref appears", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const remote = yield* makeTmpDir();
        const sibling = (yield* Path.Path).join(yield* makeTmpDir(), "linked");
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* git(remote, ["init", "--bare"]);
        yield* git(cwd, ["remote", "add", "origin", remote]);
        yield* git(cwd, ["push", "-u", "origin", initialBranch]);
        yield* git(cwd, ["worktree", "add", "-b", "linked", sibling]);
        yield* git(cwd, ["config", "branch.linked.remote", "origin"]);
        yield* git(cwd, ["config", "branch.linked.merge", "refs/heads/linked"]);
        const operations: string[] = [];
        const tracer = Tracer.make({
          span: (options) => {
            operations.push(options.name);
            return new Tracer.NativeSpan(options);
          },
        });
        const read = () => driver.statusDetailsRemote(cwd).pipe(Effect.withTracer(tracer));
        yield* read();
        yield* TestClock.adjust("3 minutes");
        yield* read();
        // The first fetch retries without the absent sibling. The next poll
        // fetches only the healthy branch and needs no Git tracking probe.
        assert.equal(
          operations.filter((op) => op === "GitVcsDriver.fetchRemoteForStatus").length,
          3,
        );
        assert.notInclude(operations, "GitVcsDriver.readMissingTrackingRefs");

        // Publish in a shell, then rewind just the local tracking ref.
        yield* git(sibling, ["commit", "--allow-empty", "-m", "publish"]);
        yield* git(sibling, ["push", "origin", "linked"]);
        yield* git(cwd, ["update-ref", "refs/remotes/origin/linked", "HEAD"]);
        yield* TestClock.adjust("3 minutes");
        yield* read();
        assert.notInclude(operations, "GitVcsDriver.readMissingTrackingRefs");
        assert.equal(
          yield* git(cwd, ["rev-parse", "refs/remotes/origin/linked"]),
          yield* git(sibling, ["rev-parse", "HEAD"]),
        );
      }),
    );

    it.effect(
      "bounds recovery and suppresses repeated fetches when many linked worktrees have deleted remote branches",
      () =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          const remote = yield* makeTmpDir("git-vcs-driver-remote-");
          const worktreeParent = yield* makeTmpDir("git-vcs-driver-many-wt-");
          const pathService = yield* Path.Path;
          const { initialBranch } = yield* initRepoWithCommit(cwd);
          const driver = yield* GitVcsDriver.GitVcsDriver;
          yield* git(remote, ["init", "--bare"]);
          yield* git(cwd, ["remote", "add", "origin", remote]);
          yield* git(cwd, ["push", "-u", "origin", initialBranch]);

          // Create 28 older linked worktrees (> 24 batch cap) whose remote branches
          // no longer exist on origin (simulating merged & auto-deleted PR branches),
          // plus one older live worktree outside the top-24 mtime window and one
          // newer live worktree inside the top-24 mtime window.
          const olderLive = pathService.join(worktreeParent, "older-live");
          yield* git(cwd, ["worktree", "add", "-b", "feature/older-live", olderLive]);
          yield* git(olderLive, ["push", "-u", "origin", "feature/older-live"]);

          let firstDeadWorktree = "";
          const deadBranches: string[] = [];
          for (let index = 1; index <= 28; index += 1) {
            const branch = `merged/dead-${String(index).padStart(2, "0")}`;
            const wtDir = pathService.join(
              worktreeParent,
              `dead-${String(index).padStart(2, "0")}`,
            );
            if (index === 1) firstDeadWorktree = wtDir;
            yield* git(cwd, ["worktree", "add", "--no-checkout", "-b", branch, wtDir]);
            deadBranches.push(branch);
          }
          // Push them, then delete them on the remote itself, so the stale local
          // remote-tracking refs stay and `@{upstream}` still resolves.
          yield* git(cwd, ["push", "-u", "origin", ...deadBranches]);
          yield* git(remote, ["branch", "-D", ...deadBranches]);

          // Ensure liveSibling has a strictly newer HEAD mtime than the dead worktrees.
          yield* Effect.promise(() => sleepRealTime(20));
          const liveSibling = pathService.join(worktreeParent, "live-sibling");
          yield* git(cwd, ["worktree", "add", "-b", "feature/live", liveSibling]);
          yield* git(liveSibling, ["push", "-u", "origin", "feature/live"]);

          yield* git(cwd, ["commit", "--allow-empty", "-m", "advance live branches"]);
          yield* git(cwd, [
            "push",
            "origin",
            initialBranch,
            "HEAD:feature/live",
            "HEAD:feature/older-live",
          ]);
          yield* git(cwd, ["update-ref", `refs/remotes/origin/${initialBranch}`, "HEAD~1"]);
          yield* git(cwd, ["update-ref", "refs/remotes/origin/feature/live", "HEAD~1"]);
          yield* git(cwd, ["update-ref", "refs/remotes/origin/feature/older-live", "HEAD~1"]);

          let fetches = 0;
          let lsRemotes = 0;
          const tracer = Tracer.make({
            span: (options) => {
              if (options.name === "GitVcsDriver.fetchRemoteForStatus") fetches++;
              if (options.name === "GitVcsDriver.lsRemoteStatusBranches") lsRemotes++;
              return new Tracer.NativeSpan(options);
            },
          });
          const read = (root: string) =>
            driver
              .statusDetailsRemote(root, { upstreamMaxAgeMs: 30_000 })
              .pipe(Effect.withTracer(tracer));

          // Cold refresh for worktrees inside the top-24 window: 1 failed batch fetch
          // + 1 ls-remote + 1 confirmed fetch. Never O(N) across 28 deleted worktrees.
          const [mainStatus, liveStatus] = yield* Effect.all([read(cwd), read(liveSibling)], {
            concurrency: 2,
          });
          assert.equal(mainStatus.aheadCount, 0);
          assert.equal(liveStatus.behindCount, 1);
          assert.equal(fetches, 2);
          assert.equal(lsRemotes, 1);

          // Next refresh after maxAge: known-missing refs stay suppressed without
          // backfilling older dead worktrees, so it takes 1 fetch and 0 ls-remotes.
          yield* TestClock.adjust("31 seconds");
          yield* Effect.all([read(cwd), read(liveSibling)], { concurrency: 2 });
          assert.equal(fetches, 3);
          assert.equal(lsRemotes, 1);

          // An older active worktree outside the top-24 mtime window joins the recent
          // batch cleanly in 1 fetch (0 ls-remotes because top-24 dead refs are cached).
          const olderStatus = yield* read(olderLive);
          assert.equal(olderStatus.behindCount, 1);
          assert.equal(fetches, 4);
          assert.equal(lsRemotes, 1);

          // Once active, all three live worktrees share 1 fetch with 0 ls-remotes.
          yield* TestClock.adjust("31 seconds");
          yield* Effect.all([read(cwd), read(liveSibling), read(olderLive)], { concurrency: 3 });
          assert.equal(fetches, 5);
          assert.equal(lsRemotes, 1);

          // Refreshing a deleted worktree directly fails once (exact 1 fetch), then
          // stays on cooldown with 0 fetches and never poisons live worktrees.
          const fetchesBeforeDead = fetches;
          const deadFirst = yield* read(firstDeadWorktree);
          assert.equal(deadFirst.hasUpstream, true);
          assert.equal(fetches, fetchesBeforeDead + 1);
          const fetchesAfterDeadFirst = fetches;
          yield* TestClock.adjust("31 seconds");
          yield* read(firstDeadWorktree);
          assert.equal(fetches, fetchesAfterDeadFirst);

          // Live worktrees still refresh in 1 clean fetch with 0 ls-remote probes.
          yield* Effect.all([read(cwd), read(liveSibling), read(olderLive)], { concurrency: 3 });
          assert.equal(fetches, fetchesAfterDeadFirst + 1);
          assert.equal(lsRemotes, 1);

          // Pushing the previously deleted branch back to origin clears its
          // missing-ref suppression immediately (no stale cached failure replay).
          yield* git(firstDeadWorktree, ["commit", "--allow-empty", "-m", "republish branch"]);
          yield* driver.pushCurrentBranch(firstDeadWorktree, "merged/dead-01");
          yield* git(cwd, ["push", "origin", "HEAD:merged/dead-01", "--force"]);
          const expectedUpstreamSha = yield* git(cwd, ["rev-parse", "HEAD"]);
          yield* git(cwd, ["update-ref", "refs/remotes/origin/merged/dead-01", "HEAD~1"]);
          const fetchesBeforeRepublished = fetches;
          const republishedStatus = yield* read(firstDeadWorktree);
          assert.equal(fetches, fetchesBeforeRepublished + 1);
          assert.equal(republishedStatus.hasUpstream, true);
          assert.equal(republishedStatus.upstreamHeadSha, expectedUpstreamSha);
        }),
    );

    it.effect(
      "batches 30 rotating active worktrees across >15 minutes without expiry spikes, and handles apostrophe and Unicode branch names",
      () =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          const remote = yield* makeTmpDir("git-vcs-driver-remote-");
          const worktreeParent = yield* makeTmpDir("git-vcs-driver-rotate-");
          const pathService = yield* Path.Path;
          const { initialBranch } = yield* initRepoWithCommit(cwd);
          const driver = yield* GitVcsDriver.GitVcsDriver;
          yield* git(remote, ["init", "--bare"]);
          yield* git(cwd, ["remote", "add", "origin", remote]);
          yield* git(cwd, ["push", "-u", "origin", initialBranch]);

          const worktrees: string[] = [cwd];
          const branches: string[] = [];
          for (let index = 1; index <= 29; index += 1) {
            const branch = `active/wt-${String(index).padStart(2, "0")}`;
            const wtDir = pathService.join(worktreeParent, `wt-${String(index).padStart(2, "0")}`);
            yield* git(cwd, ["worktree", "add", "--no-checkout", "-b", branch, wtDir]);
            branches.push(branch);
            worktrees.push(wtDir);
          }
          yield* git(cwd, ["push", "-u", "origin", ...branches]);

          let fetches = 0;
          let lsRemotes = 0;
          const tracer = Tracer.make({
            span: (options) => {
              if (options.name === "GitVcsDriver.fetchRemoteForStatus") fetches++;
              if (options.name === "GitVcsDriver.lsRemoteStatusBranches") lsRemotes++;
              return new Tracer.NativeSpan(options);
            },
          });
          const read = (root: string) =>
            driver
              .statusDetailsRemote(root, { upstreamMaxAgeMs: 30_000 })
              .pipe(Effect.withTracer(tracer));

          // Cycle 1 warms recent activity across all 30 worktrees.
          for (const wt of worktrees) {
            yield* read(wt);
          }
          // Subsequent cycles at 5m, 10m, and 16m (past the 15-minute recent-branch
          // TTL) must each take exactly 2 fetches (24 + 6) because cache hits renew activity.
          for (const advance of ["5 minutes", "5 minutes", "6 minutes"] as const) {
            yield* TestClock.adjust(advance);
            const fetchesBeforeCycle = fetches;
            for (const wt of worktrees) {
              yield* read(wt);
            }
            assert.equal(fetches - fetchesBeforeCycle, 2);
          }
          assert.equal(lsRemotes, 0);

          // Separate repo for apostrophe + Unicode branch tests so no earlier
          // branches mask the exact missing-ref parser or ls-remote probe.
          const specialCwd = yield* makeTmpDir();
          const specialRemote = yield* makeTmpDir("git-vcs-driver-special-remote-");
          const specialParent = yield* makeTmpDir("git-vcs-driver-special-wt-");
          const { initialBranch: specialBase } = yield* initRepoWithCommit(specialCwd);
          yield* git(specialRemote, ["init", "--bare"]);
          yield* git(specialCwd, ["remote", "add", "origin", specialRemote]);
          yield* git(specialCwd, ["push", "-u", "origin", specialBase]);

          const liveTopic = pathService.join(specialParent, "topic");
          yield* git(specialCwd, ["worktree", "add", "--no-checkout", "-b", "topic", liveTopic]);
          yield* git(specialCwd, ["push", "-u", "origin", "topic"]);

          const missingApostrophe = pathService.join(specialParent, "topics-missing");
          yield* git(specialCwd, [
            "worktree",
            "add",
            "--no-checkout",
            "-b",
            "topic's",
            missingApostrophe,
          ]);
          yield* git(specialCwd, ["config", "branch.topic's.remote", "origin"]);
          yield* git(specialCwd, ["config", "branch.topic's.merge", "refs/heads/topic's"]);
          yield* git(specialCwd, ["update-ref", "refs/remotes/origin/topic's", "HEAD"]);

          yield* git(specialCwd, ["commit", "--allow-empty", "-m", "advance topic"]);
          yield* git(specialCwd, ["push", "origin", "HEAD:topic"]);
          yield* git(specialCwd, ["update-ref", "refs/remotes/origin/topic", "HEAD~1"]);

          // `topic's` is the only missing branch, so git fails on `refs/heads/topic's`.
          // The parser must suppress `topic's` intact without suppressing live `topic`.
          const fetchesBeforeApostrophe = fetches;
          const lsRemotesBeforeApostrophe = lsRemotes;
          yield* read(missingApostrophe);
          assert.equal(fetches - fetchesBeforeApostrophe, 1);
          assert.equal(lsRemotes - lsRemotesBeforeApostrophe, 1);
          const topicStatus = yield* read(liveTopic);
          assert.equal(topicStatus.behindCount, 1);

          // Now add a Unicode caller (`feature/日本語`) plus two deleted siblings and
          // verify it probes both deleted siblings in 1 ls-remote and batches with siblings.
          const unicodeCaller = pathService.join(specialParent, "unicode-caller");
          yield* git(specialCwd, [
            "worktree",
            "add",
            "--no-checkout",
            "-b",
            "feature/日本語",
            unicodeCaller,
          ]);
          yield* git(specialCwd, ["push", "-u", "origin", "feature/日本語"]);
          for (const dead of ["dead-a", "dead-b"]) {
            const deadDir = pathService.join(specialParent, dead);
            yield* git(specialCwd, ["worktree", "add", "--no-checkout", "-b", dead, deadDir]);
            yield* git(specialCwd, ["config", `branch.${dead}.remote`, "origin"]);
            yield* git(specialCwd, ["config", `branch.${dead}.merge`, `refs/heads/${dead}`]);
            yield* git(specialCwd, ["update-ref", `refs/remotes/origin/${dead}`, "HEAD"]);
          }

          yield* TestClock.adjust("31 seconds");
          const fetchesBeforeUnicode = fetches;
          const lsRemotesBeforeUnicode = lsRemotes;
          yield* read(unicodeCaller);
          assert.equal(fetches - fetchesBeforeUnicode, 2);
          assert.equal(lsRemotes - lsRemotesBeforeUnicode, 1);

          // Next cycle: `feature/日本語`, `topic`, and `specialBase` batch in 1 shared fetch.
          yield* TestClock.adjust("31 seconds");
          const fetchesBeforeSharedUnicode = fetches;
          yield* read(specialCwd);
          yield* read(liveTopic);
          yield* read(unicodeCaller);
          assert.equal(fetches - fetchesBeforeSharedUnicode, 1);
          assert.equal(lsRemotes - lsRemotesBeforeUnicode, 1);
        }),
      // Over a minute on Windows even with the machine to itself.
      240_000,
    );

    it.effect("force-refreshes remote refs even while the background fetch cache is warm", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const remote = yield* makeTmpDir("git-vcs-driver-remote-");
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* git(remote, ["init", "--bare"]);
        yield* git(cwd, ["remote", "add", "origin", remote]);
        yield* git(cwd, ["push", "-u", "origin", initialBranch]);

        const initialStatus = yield* driver.statusDetailsRemote(cwd);
        assert.equal(initialStatus.behindCount, 0);

        const peer = yield* makeTmpDir("git-vcs-driver-peer-");
        yield* git(peer, ["clone", "--branch", initialBranch, remote, "."]);
        yield* git(peer, ["config", "user.email", "test@test.com"]);
        yield* git(peer, ["config", "user.name", "Test"]);
        yield* writeTextFile(peer, "peer.txt", "peer\n");
        yield* git(peer, ["add", "."]);
        yield* git(peer, ["commit", "-m", "peer advances remote"]);
        yield* git(peer, ["push", "origin", initialBranch]);

        const cachedStatus = yield* driver.statusDetailsRemote(cwd);
        assert.equal(cachedStatus.behindCount, 0);

        const refreshedStatus = yield* driver.statusDetailsRemote(cwd, { forceRefresh: true });
        assert.equal(refreshedStatus.behindCount, 1);
      }),
    );

    it.effect(
      "fetches an upstream older than a caller asks for, ahead of the usual two minutes",
      () =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          const remote = yield* makeTmpDir("git-vcs-driver-remote-");
          const { initialBranch } = yield* initRepoWithCommit(cwd);
          const driver = yield* GitVcsDriver.GitVcsDriver;
          yield* git(remote, ["init", "--bare"]);
          yield* git(cwd, ["remote", "add", "origin", remote]);
          yield* git(cwd, ["push", "-u", "origin", initialBranch]);
          assert.equal((yield* driver.statusDetailsRemote(cwd)).behindCount, 0);

          const peer = yield* makeTmpDir("git-vcs-driver-peer-");
          yield* git(peer, ["clone", "--branch", initialBranch, remote, "."]);
          yield* git(peer, ["config", "user.email", "test@test.com"]);
          yield* git(peer, ["config", "user.name", "Test"]);
          yield* writeTextFile(peer, "peer.txt", "peer\n");
          yield* git(peer, ["add", "."]);
          yield* git(peer, ["commit", "-m", "peer advances remote"]);
          yield* git(peer, ["push", "origin", initialBranch]);

          // Fetched just now: fresh enough for a caller asking for half a minute.
          const fresh = yield* driver.statusDetailsRemote(cwd, { upstreamMaxAgeMs: 30_000 });
          assert.equal(fresh.behindCount, 0);

          yield* TestClock.adjust("31 seconds");
          // Everyone else still waits out the two minutes...
          assert.equal((yield* driver.statusDetailsRemote(cwd)).behindCount, 0);
          // ...but a caller asking for a fetch from the last half minute gets one.
          const refreshed = yield* driver.statusDetailsRemote(cwd, { upstreamMaxAgeMs: 30_000 });
          assert.equal(refreshed.behindCount, 1);
        }),
    );

    it.effect("uses origin HEAD for default-branch detection with a non-origin upstream", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const origin = yield* makeTmpDir("git-vcs-driver-origin-");
        const upstream = yield* makeTmpDir("git-vcs-driver-upstream-");
        yield* initRepoWithCommit(cwd);
        yield* git(origin, ["init", "--bare"]);
        yield* git(upstream, ["init", "--bare"]);
        yield* git(cwd, ["branch", "-M", "main"]);
        yield* git(cwd, ["remote", "add", "origin", origin]);
        yield* git(cwd, ["remote", "add", "upstream", upstream]);
        yield* git(cwd, ["push", "origin", "main"]);
        yield* git(cwd, ["push", "upstream", "main"]);
        yield* git(cwd, ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"]);
        yield* git(cwd, ["checkout", "-b", "release"]);
        yield* writeTextFile(cwd, "release.txt", "release\n");
        yield* git(cwd, ["add", "release.txt"]);
        yield* git(cwd, ["commit", "-m", "release commit"]);
        yield* git(cwd, ["push", "-u", "upstream", "release"]);
        yield* git(cwd, [
          "symbolic-ref",
          "refs/remotes/upstream/HEAD",
          "refs/remotes/upstream/release",
        ]);

        const status = yield* (yield* GitVcsDriver.GitVcsDriver).statusDetailsRemote(cwd);

        assert.equal(status.branch, "release");
        assert.equal(status.upstreamRef, "upstream/release");
        assert.equal(status.isDefaultBranch, false);
      }),
    );

    it.effect("disables SSH askpass for background upstream status fetches", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const tempDir = yield* makeTmpDir("git-vcs-driver-ssh-env-");
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const fileSystem = yield* FileSystem.FileSystem;
        const pathService = yield* Path.Path;
        const sshLogPath = pathService.join(tempDir, "ssh-env.txt");
        const sshWrapperPath = pathService.join(tempDir, "ssh-wrapper.sh");
        const previousGitSsh = process.env.GIT_SSH;
        const previousAskpassRequire = process.env.SSH_ASKPASS_REQUIRE;
        const previousAskpassLog = process.env.T3_TEST_SSH_ASKPASS_LOG;

        yield* fileSystem.writeFileString(
          sshWrapperPath,
          [
            "#!/bin/sh",
            // Appends: Git starts SSH twice, first to see which one it is.
            'printf "%s\\n" "${SSH_ASKPASS_REQUIRE:-}" >> "$T3_TEST_SSH_ASKPASS_LOG"',
            "exit 1",
            "",
          ].join("\n"),
        );
        yield* fileSystem.chmod(sshWrapperPath, 0o755);
        yield* git(cwd, ["remote", "add", "origin", "ssh://example.invalid/repo.git"]);
        yield* git(cwd, ["update-ref", `refs/remotes/origin/${initialBranch}`, "HEAD"]);
        yield* git(cwd, ["branch", "--set-upstream-to", `origin/${initialBranch}`]);

        yield* Effect.gen(function* () {
          process.env.GIT_SSH = sshWrapperPath;
          process.env.SSH_ASKPASS_REQUIRE = "force";
          process.env.T3_TEST_SSH_ASKPASS_LOG = sshLogPath;

          yield* (yield* GitVcsDriver.GitVcsDriver).statusDetails(cwd);

          yield* waitForFileText(sshLogPath, (output) => output.includes("\n"));
          const requested = (yield* fileSystem.readFileString(sshLogPath)).trim().split("\n");
          assert.deepEqual([...new Set(requested)], ["never"]);
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              if (previousGitSsh === undefined) {
                delete process.env.GIT_SSH;
              } else {
                process.env.GIT_SSH = previousGitSsh;
              }
              if (previousAskpassRequire === undefined) {
                delete process.env.SSH_ASKPASS_REQUIRE;
              } else {
                process.env.SSH_ASKPASS_REQUIRE = previousAskpassRequire;
              }
              if (previousAskpassLog === undefined) {
                delete process.env.T3_TEST_SSH_ASKPASS_LOG;
              } else {
                process.env.T3_TEST_SSH_ASKPASS_LOG = previousAskpassLog;
              }
            }),
          ),
        );
      }),
    );

    it.effect("reuses the no-upstream fallback ahead count for default-branch delta", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const remote = yield* makeTmpDir("git-vcs-driver-remote-");
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        yield* git(remote, ["init", "--bare"]);
        yield* git(cwd, ["remote", "add", "origin", remote]);
        yield* git(cwd, ["push", "-u", "origin", initialBranch]);
        yield* git(cwd, ["checkout", "-b", "feature/no-upstream"]);
        yield* writeTextFile(cwd, "feature.txt", "feature\n");
        yield* git(cwd, ["add", "feature.txt"]);
        yield* git(cwd, ["commit", "-m", "feature commit"]);

        const status = yield* (yield* GitVcsDriver.GitVcsDriver).statusDetails(cwd);

        assert.equal(status.hasUpstream, false);
        assert.equal(status.aheadCount, 1);
        assert.equal(status.behindCount, 0);
        assert.equal(status.aheadOfDefaultCount, 1);
      }),
    );

    it.effect("skips remote tags during background upstream status refreshes", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const remote = yield* makeTmpDir("git-vcs-driver-remote-");
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        yield* git(remote, ["init", "--bare"]);
        yield* git(cwd, ["remote", "add", "origin", remote]);
        yield* git(cwd, ["push", "-u", "origin", initialBranch]);
        const initialSha = yield* git(cwd, ["rev-parse", "HEAD"]);
        yield* git(remote, ["tag", "v0.0.9", initialSha]);

        assert.equal(yield* git(cwd, ["tag", "--list", "v0.0.9"]), "");

        yield* (yield* GitVcsDriver.GitVcsDriver).statusDetails(cwd);

        assert.equal(yield* git(cwd, ["tag", "--list", "v0.0.9"]), "");
      }),
    );
  });

  describe("refName operations", () => {
    it.effect("creates, checks out, renames, and lists refs", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;

        yield* driver.createRef({ cwd, refName: "feature/original" });
        const switchRef = yield* driver.switchRef({ cwd, refName: "feature/original" });
        assert.equal(switchRef.refName, "feature/original");

        const renamed = yield* driver.renameBranch({
          cwd,
          oldBranch: "feature/original",
          newBranch: "feature/renamed",
        });
        assert.equal(renamed.branch, "feature/renamed");
        assert.equal(yield* git(cwd, ["branch", "--show-current"]), "feature/renamed");

        const refs = yield* driver.listRefs({ cwd });
        assert.equal(
          refs.refs.find((refName) => refName.name === "feature/renamed")?.current,
          true,
        );
      }),
    );

    it.effect("starts a new branch before the first commit", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* driver.initRepo({ cwd });
        yield* git(cwd, ["config", "user.email", "test@test.com"]);
        yield* git(cwd, ["config", "user.name", "Test"]);
        yield* git(cwd, ["config", "commit.gpgsign", "false"]);
        yield* writeTextFile(cwd, "README.md", "# one\n");
        yield* git(cwd, ["add", "."]);

        const created = yield* driver.createRef({
          cwd,
          refName: "feature/first",
          switchRef: true,
        });
        assert.equal(created.refName, "feature/first");
        assert.equal(yield* git(cwd, ["branch", "--show-current"]), "feature/first");

        yield* git(cwd, ["commit", "-m", "First commit"]);
        assert.deepEqual(yield* driver.listLocalBranchNames(cwd), ["feature/first"]);
        assert.equal(yield* git(cwd, ["log", "-1", "--pretty=%s"]), "First commit");
      }),
    );

    it.effect("renames around branch names a remote already uses", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const remote = yield* makeTmpDir("git-vcs-driver-remote-");
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        yield* git(remote, ["init", "--bare"]);
        yield* git(cwd, ["remote", "add", "origin", remote]);
        yield* git(cwd, ["push", "origin", `${initialBranch}:fix/login-timeout`]);
        yield* git(cwd, ["push", "origin", `${initialBranch}:docs`]);
        yield* git(cwd, ["fetch", "origin"]);
        yield* git(cwd, ["checkout", "-b", "threadlines/deadbeef"]);
        const driver = yield* GitVcsDriver.GitVcsDriver;

        const suffixed = yield* driver.renameBranch({
          cwd,
          oldBranch: "threadlines/deadbeef",
          newBranch: "fix/login-timeout",
        });
        assert.equal(suffixed.branch, "fix/login-timeout-1");

        // A `docs` branch blocks every `docs/...` name, so the name flattens.
        const flattened = yield* driver.renameBranch({
          cwd,
          oldBranch: suffixed.branch,
          newBranch: "docs/setup-guide",
        });
        assert.equal(flattened.branch, "docs-setup-guide");
        assert.equal(yield* git(cwd, ["branch", "--show-current"]), "docs-setup-guide");
      }),
    );

    it.effect("returns the existing refName when rename source and target match", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;

        const current = yield* git(cwd, ["branch", "--show-current"]);
        const result = yield* driver.renameBranch({
          cwd,
          oldBranch: current,
          newBranch: current,
        });

        assert.equal(result.branch, current);
      }),
    );

    it.effect("shares ref snapshots until an explicit refresh or ref mutation", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;

        yield* driver.listRefs({ cwd, refresh: true });
        yield* git(cwd, ["branch", "external-before-mutation"]);

        const cached = yield* driver.listRefs({ cwd });
        assert.isUndefined(cached.refs.find((ref) => ref.name === "external-before-mutation"));

        yield* driver.createRef({ cwd, refName: "driver-created" });
        const afterMutation = yield* driver.listRefs({ cwd });
        assert.isDefined(afterMutation.refs.find((ref) => ref.name === "external-before-mutation"));
        assert.isDefined(afterMutation.refs.find((ref) => ref.name === "driver-created"));

        yield* git(cwd, ["branch", "external-before-refresh"]);
        const stillCached = yield* driver.listRefs({ cwd });
        assert.isUndefined(stillCached.refs.find((ref) => ref.name === "external-before-refresh"));

        const refreshed = yield* driver.listRefs({ cwd, refresh: true });
        assert.isDefined(refreshed.refs.find((ref) => ref.name === "external-before-refresh"));
      }),
    );

    it.effect("creates a tag at a selected commit", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const initialSha = yield* git(cwd, ["rev-parse", "HEAD"]);

        yield* writeTextFile(cwd, "feature.txt", "feature\n");
        yield* git(cwd, ["add", "feature.txt"]);
        yield* git(cwd, ["commit", "-m", "feature commit"]);

        const result = yield* driver.createTag({
          cwd,
          tagName: "v1.0.0",
          targetSha: initialSha,
        });

        assert.equal(result.tagName, "v1.0.0");
        assert.equal(result.targetSha, initialSha);
        assert.equal(yield* git(cwd, ["tag", "--list", "v1.0.0"]), "v1.0.0");
        assert.equal(yield* git(cwd, ["rev-parse", "refs/tags/v1.0.0^{commit}"]), initialSha);
      }),
    );

    it.effect(
      "lists existing refs immediately while refreshing remote refs in the background",
      () =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          const remote = yield* makeTmpDir("git-vcs-driver-remote-");
          const { initialBranch } = yield* initRepoWithCommit(cwd);
          const driver = yield* GitVcsDriver.GitVcsDriver;

          yield* git(remote, ["init", "--bare"]);
          yield* git(cwd, ["remote", "add", "origin", remote]);
          yield* git(cwd, ["push", "-u", "origin", initialBranch]);
          yield* git(remote, ["symbolic-ref", "HEAD", `refs/heads/${initialBranch}`]);
          yield* pushRemoteBranchFromPeer({
            remote,
            baseBranch: initialBranch,
            branch: "claude-redesign",
            subject: "remote redesign branch",
            fileName: "redesign.txt",
          });

          assert.equal(
            yield* git(cwd, ["branch", "--remotes", "--list", "origin/claude-redesign"]),
            "",
          );

          const initialRefs = yield* driver.listRefs({ cwd, query: "claude-redesign" });

          assert.deepStrictEqual(initialRefs.refs, []);

          yield* waitForGitOutput(
            cwd,
            ["branch", "--remotes", "--list", "origin/claude-redesign"],
            (output) => output.trim().length > 0,
          );

          const refs = yield* driver.listRefs({ cwd, query: "claude-redesign" });
          const remoteRef = refs.refs.find((refName) => refName.name === "origin/claude-redesign");
          assert.equal(remoteRef?.isRemote, true);
          assert.equal(remoteRef?.remoteName, "origin");
        }),
    );

    it.effect("shows branches a background fetch brought in to the next fresh listing", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const remote = yield* makeTmpDir("git-vcs-driver-remote-");
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* git(remote, ["init", "--bare"]);
        yield* git(cwd, ["remote", "add", "origin", remote]);
        yield* git(cwd, ["push", "-u", "origin", initialBranch]);
        yield* pushRemoteBranchFromPeer({
          remote,
          baseBranch: initialBranch,
          branch: "fetched-later",
          subject: "remote branch",
          fileName: "later.txt",
        });

        // A fresh listing starts the background fetch and is shared for a few
        // seconds with the next fresh one. (It may already include the branch
        // if the fetch beat its read.)
        yield* driver.listRefs({ cwd, query: "fetched-later", refresh: true });
        yield* waitForGitOutput(
          cwd,
          ["branch", "--remotes", "--list", "origin/fetched-later"],
          (output) => output.trim().length > 0,
        );

        // The fetch has landed (the server notes it a moment after git does):
        // the shared listing from before it isn't handed out again, which
        // would otherwise last until its few seconds ran out.
        const startedAtMs = Date.now();
        let after = yield* driver.listRefs({ cwd, query: "fetched-later", refresh: true });
        while (after.refs.length === 0 && Date.now() - startedAtMs < 5_000) {
          yield* Effect.promise(() => sleepRealTime(50));
          after = yield* driver.listRefs({ cwd, query: "fetched-later", refresh: true });
        }
        assert.deepStrictEqual(
          after.refs.map((ref) => ref.name),
          ["origin/fetched-later"],
        );
      }),
    );

    it.effect("puts the branch named exactly what was searched for on the first page", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        for (const branch of ["dev-tools", "feature/dev", "dev"]) {
          yield* git(cwd, ["branch", branch]);
        }

        const refs = yield* driver.listRefs({ cwd, query: "dev", limit: 1, refresh: true });

        assert.deepStrictEqual(
          refs.refs.map((ref) => ref.name),
          ["dev"],
        );
        assert.equal(refs.totalCount, 3);
      }),
    );
  });

  describe("worktree operations", () => {
    it.effect("defaults parallel checkout only on multicore Windows without a worker setting", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const pathService = yield* Path.Path;
        const parent = yield* makeTmpDir();
        for (const [platform, parallelism, configured, expected] of [
          ["darwin", 8, false, []],
          ["linux", 8, false, []],
          ["win32", 1, false, []],
          ["win32", 8, false, ["-c", "checkout.workers=4"]],
          ["win32", 2, true, []],
        ] as const) {
          if (configured) yield* git(cwd, ["config", "checkout.workers", "1"]);
          const commands: string[][] = [];
          const driver = yield* makeGitVcsDriverCore({ platform, parallelism }).pipe(
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, {
              ...spawner,
              spawn: (command) => {
                if (command._tag === "StandardCommand") commands.push(command.args.map(String));
                return spawner.spawn(
                  ChildProcess.setEnv(command, {
                    GIT_CONFIG_GLOBAL: pathService.join(parent, "empty.gitconfig"),
                    GIT_CONFIG_NOSYSTEM: "1",
                  }),
                );
              },
            }),
          );
          const name = platform + parallelism;
          yield* driver.createWorktree({
            cwd,
            path: pathService.join(parent, name),
            refName: initialBranch,
            newRefName: name,
          });
          const args = commands.find((args) => args.includes("worktree") && args.includes("add"));
          assert.ok(args);
          assert.deepEqual(args.slice(0, args.indexOf("worktree")), [
            ...(platform === "win32" ? ["-c", "core.longpaths=true"] : []),
            ...expected,
          ]);
          assert.equal(
            commands.some((args) => args.includes("checkout.workers")),
            platform === "win32" && parallelism >= 2,
          );
        }
      }),
    );

    it.effect("creates and removes a worktree for a new refName", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const pathService = yield* Path.Path;
        const worktreePath = pathService.join(
          yield* makeTmpDir("git-worktrees-"),
          "feature-worktree",
        );
        const driver = yield* GitVcsDriver.GitVcsDriver;

        const created = yield* driver.createWorktree({
          cwd,
          path: worktreePath,
          refName: initialBranch,
          newRefName: "feature/worktree",
        });

        assert.equal(created.worktree.path, worktreePath);
        assert.equal(created.worktree.refName, "feature/worktree");
        assert.equal(yield* git(worktreePath, ["branch", "--show-current"]), "feature/worktree");

        // Installed dependencies nest deeper than the Windows MAX_PATH limit;
        // removal must still take the whole folder with it.
        const fileSystem = yield* FileSystem.FileSystem;
        const deepPath = pathService.join(
          worktreePath,
          "node_modules",
          ...Array.from({ length: 12 }, () => "a".repeat(40)),
        );
        yield* fileSystem.makeDirectory(deepPath, { recursive: true });
        yield* fileSystem.writeFileString(pathService.join(deepPath, "index.js"), "");

        yield* driver.removeWorktree({ cwd, path: worktreePath, force: true });
        assert.equal(yield* fileSystem.exists(worktreePath), false);
      }),
    );

    // "From main" means the latest main. When the upstream has moved on, the
    // new branch starts there; when the local branch has its own commits, the
    // user's local state wins. Either way the new branch tracks nothing.
    it.effect("starts a new worktree from the upstream when the local base is behind", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const remote = yield* makeTmpDir("git-vcs-driver-remote-");
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        yield* git(remote, ["init", "--bare"]);
        yield* git(cwd, ["remote", "add", "origin", remote]);
        yield* git(cwd, ["push", "-u", "origin", initialBranch]);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const pathService = yield* Path.Path;
        const fileSystem = yield* FileSystem.FileSystem;

        // Someone else lands a commit on the base branch.
        const peer = yield* makeTmpDir("git-vcs-driver-peer-");
        yield* git(peer, ["clone", "--branch", initialBranch, remote, "."]);
        yield* git(peer, ["config", "user.email", "test@test.com"]);
        yield* git(peer, ["config", "user.name", "Test"]);
        yield* writeTextFile(peer, "upstream.txt", "upstream\n");
        yield* git(peer, ["add", "."]);
        yield* git(peer, ["commit", "-m", "upstream commit"]);
        yield* git(peer, ["push", "origin", initialBranch]);

        const behind = yield* driver.resolveFreshWorktreeBase({ cwd, branch: initialBranch });
        assert.deepStrictEqual(behind, { refName: `origin/${initialBranch}`, isRemote: true });

        const worktreePath = pathService.join(yield* makeTmpDir("git-worktrees-"), "fresh");
        yield* driver.createWorktree({
          cwd,
          path: worktreePath,
          refName: behind.refName,
          newRefName: "threadlines/0123abcd",
        });
        assert.equal(
          yield* fileSystem.exists(pathService.join(worktreePath, "upstream.txt")),
          true,
        );
        const upstreamOfNewBranch = yield* git(worktreePath, [
          "rev-parse",
          "--abbrev-ref",
          "--symbolic-full-name",
          "@{upstream}",
        ]).pipe(Effect.orElseSucceed(() => "none"));
        assert.equal(upstreamOfNewBranch, "none");

        // A local commit on the base makes it diverge: the local branch wins.
        yield* writeTextFile(cwd, "local.txt", "local\n");
        yield* git(cwd, ["add", "."]);
        yield* git(cwd, ["commit", "-m", "local commit"]);
        const diverged = yield* driver.resolveFreshWorktreeBase({ cwd, branch: initialBranch });
        assert.deepStrictEqual(diverged, { refName: initialBranch, isRemote: false });
      }),
    );

    it.effect(
      "prefetchWorktreeBase warms the remote ref while still detecting local commits made after prefetch",
      () =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          const remote = yield* makeTmpDir("git-vcs-driver-prefetch-remote-");
          const { initialBranch } = yield* initRepoWithCommit(cwd);
          yield* git(remote, ["init", "--bare"]);
          yield* git(cwd, ["remote", "add", "origin", remote]);
          yield* git(cwd, ["push", "-u", "origin", initialBranch]);
          const driver = yield* GitVcsDriver.GitVcsDriver;

          const peer = yield* makeTmpDir("git-vcs-driver-prefetch-peer-");
          yield* git(peer, ["clone", "--branch", initialBranch, remote, "."]);
          yield* git(peer, ["config", "user.email", "test@test.com"]);
          yield* git(peer, ["config", "user.name", "Test"]);
          yield* writeTextFile(peer, "prefetched.txt", "from remote\n");
          yield* git(peer, ["add", "."]);
          yield* git(peer, ["commit", "-m", "remote commit"]);
          yield* git(peer, ["push", "origin", initialBranch]);

          // Prefetch fetches origin/main while the user is typing.
          yield* driver.prefetchWorktreeBase!({ cwd, branch: initialBranch });
          // Standby pre-warm reads the base commit without consuming the prefetch cache.
          const peeked = yield* driver.resolveFreshWorktreeBaseCommit!({
            cwd,
            branch: initialBranch,
            consumePrefetch: false,
          });
          const expectedRemoteSha = yield* git(cwd, [
            "rev-parse",
            `refs/remotes/origin/${initialBranch}`,
          ]);
          assert.deepStrictEqual(peeked, {
            refName: `origin/${initialBranch}`,
            isRemote: true,
            commitSha: expectedRemoteSha,
          });
          const resolved = yield* driver.resolveFreshWorktreeBase({ cwd, branch: initialBranch });
          assert.deepStrictEqual(resolved, { refName: `origin/${initialBranch}`, isRemote: true });

          // Prefetch again, then commit locally before resolving: live ancestry check must pick local.
          yield* driver.prefetchWorktreeBase!({ cwd, branch: initialBranch });
          yield* writeTextFile(cwd, "local-after-prefetch.txt", "local\n");
          yield* git(cwd, ["add", "."]);
          yield* git(cwd, ["commit", "-m", "local commit after prefetch"]);
          const afterLocalCommit = yield* driver.resolveFreshWorktreeBase({
            cwd,
            branch: initialBranch,
          });
          assert.deepStrictEqual(afterLocalCommit, { refName: initialBranch, isRemote: false });
        }),
    );

    it.effect(
      "branchExists excludes symbolic refs and findWorktreeByBranch reports matching and locked checkouts",
      () =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          const { initialBranch } = yield* initRepoWithCommit(cwd);
          const pathService = yield* Path.Path;
          const worktreePath = pathService.join(yield* makeTmpDir("git-worktrees-"), "lookup");
          const driver = yield* GitVcsDriver.GitVcsDriver;

          assert.equal(
            yield* driver.branchExists({ cwd, branchName: "threadlines/nonexistent" }),
            false,
          );
          assert.equal(yield* driver.branchExists({ cwd, branchName: initialBranch }), true);

          // Symbolic local branch alias must not be treated as a concrete local branch.
          yield* git(cwd, [
            "symbolic-ref",
            "refs/heads/threadlines/alias",
            `refs/heads/${initialBranch}`,
          ]);
          assert.equal(yield* driver.branchExists({ cwd, branchName: "threadlines/alias" }), false);

          // Packed local branches still resolve as present.
          yield* git(cwd, ["branch", "threadlines/packed", "HEAD"]);
          yield* git(cwd, ["pack-refs", "--all"]);
          assert.equal(yield* driver.branchExists({ cwd, branchName: "threadlines/packed" }), true);
          assert.equal(
            yield* driver.branchExists({ cwd, branchName: "threadlines/still-missing" }),
            false,
          );

          // findWorktreeByBranch returns null when absent, and preserves lockReason when present.
          assert.equal(
            yield* driver.findWorktreeByBranch({ cwd, branchName: "feature/lookup" }),
            null,
          );
          const created = yield* driver.createWorktree({
            cwd,
            path: worktreePath,
            refName: initialBranch,
            newRefName: "feature/lookup",
          });
          const found = yield* driver.findWorktreeByBranch({ cwd, branchName: "feature/lookup" });
          assert.isNotNull(found);
          assert.equal(found?.branch, "feature/lookup");
          assert.equal(found?.lockReason, undefined);

          yield* git(cwd, ["worktree", "lock", "--reason", "pinned", created.worktree.path]);
          const locked = yield* driver.findWorktreeByBranch({ cwd, branchName: "feature/lookup" });
          assert.equal(locked?.branch, "feature/lookup");
          assert.equal(locked?.lockReason, "pinned");
        }),
    );

    // A worktree whose folder was deleted out-of-band leaves its registration
    // behind, and `git worktree add` refuses to reuse the path. Recreating at
    // the same path is the recovery flow for a thread whose checkout was
    // deleted, so the driver clears the dead registration and retries.
    it.effect("recreates a worktree over a stale registration whose folder was deleted", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const pathService = yield* Path.Path;
        const worktreePath = pathService.join(yield* makeTmpDir("git-worktrees-"), "doomed");
        const driver = yield* GitVcsDriver.GitVcsDriver;

        yield* driver.createWorktree({
          cwd,
          path: worktreePath,
          refName: initialBranch,
          newRefName: "feature/doomed",
        });
        // Delete the folder directly, the way an agent or a terminal would —
        // not through removeWorktree — so the registration stays behind.
        const fileSystem = yield* FileSystem.FileSystem;
        yield* fileSystem.remove(worktreePath, { recursive: true });

        const reconnect = yield* takeOtherWorktreeOffline(cwd);
        const recreated = yield* driver.createWorktree({
          cwd,
          path: worktreePath,
          refName: "feature/doomed",
        });
        assert.equal(recreated.worktree.path, worktreePath);
        assert.equal(yield* git(worktreePath, ["branch", "--show-current"]), "feature/doomed");
        yield* reconnect;
      }),
    );

    describe("when git worktree add fails", () => {
      /** Makes every checkout in `cwd` run `script` as a smudge filter. */
      const filterCheckouts = (cwd: string, script: string) =>
        Effect.gen(function* () {
          const scriptPath = yield* Path.Path.pipe(
            Effect.map((pathService) => pathService.join(cwd, ".git", "checkout-filter.sh")),
          );
          const fileSystem = yield* FileSystem.FileSystem;
          yield* fileSystem.writeFileString(scriptPath, script);
          yield* git(cwd, ["config", "filter.cut.smudge", `sh '${scriptPath}'`]);
          yield* git(cwd, ["config", "filter.cut.required", "true"]);
          yield* writeTextFile(cwd, ".git/info/attributes", "* filter=cut\n");
        });

      const worktreePaths = (cwd: string) =>
        git(cwd, ["worktree", "list", "--porcelain"]).pipe(
          Effect.map((listing) =>
            listing.split("\n").filter((line) => line.startsWith("worktree ")),
          ),
        );

      it.effect("takes back the branch it cut", () =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          const { initialBranch } = yield* initRepoWithCommit(cwd);
          const pathService = yield* Path.Path;
          const worktreePath = pathService.join(yield* makeTmpDir("git-worktrees-"), "failed");
          yield* filterCheckouts(cwd, "exit 1\n");
          const driver = yield* GitVcsDriver.GitVcsDriver;

          const failed = yield* Effect.exit(
            driver.createWorktree({
              cwd,
              path: worktreePath,
              refName: initialBranch,
              newRefName: "feature/failed",
            }),
          );

          assert.isTrue(Exit.isFailure(failed));
          assert.equal(yield* git(cwd, ["branch", "--list", "feature/failed"]), "");
          assert.equal(yield* (yield* FileSystem.FileSystem).exists(worktreePath), false);
          assert.equal((yield* worktreePaths(cwd)).length, 1);
        }),
      );

      it.effect("says what a repository without commits needs", () =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          yield* git(cwd, ["init", "--initial-branch=trunk"]);
          const pathService = yield* Path.Path;
          const driver = yield* GitVcsDriver.GitVcsDriver;
          const cutFrom = (refName: string) =>
            Effect.gen(function* () {
              const path = pathService.join(yield* makeTmpDir("git-worktrees-"), "first");
              return yield* Effect.flip(
                driver.createWorktree({ cwd, path, refName, newRefName: "feature/first" }),
              );
            });

          assert.include((yield* cutFrom("trunk")).detail, "Make a first commit");
          // A branch that isn't there is still git's to explain.
          assert.include((yield* cutFrom("missing")).detail, "invalid reference: missing");
        }),
      );

      it.effect("leaves a folder that was already there, and a branch that was", () =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          const { initialBranch } = yield* initRepoWithCommit(cwd);
          const pathService = yield* Path.Path;
          const fileSystem = yield* FileSystem.FileSystem;
          const worktreePath = pathService.join(yield* makeTmpDir("git-worktrees-"), "taken");
          yield* writeTextFile(worktreePath, "someones-work.txt", "keep me\n");
          yield* git(cwd, ["branch", "feature/existing"]);
          const driver = yield* GitVcsDriver.GitVcsDriver;

          const intoTakenFolder = yield* Effect.exit(
            driver.createWorktree({
              cwd,
              path: worktreePath,
              refName: initialBranch,
              newRefName: "feature/new",
            }),
          );
          const onTakenBranch = yield* Effect.exit(
            driver.createWorktree({
              cwd,
              path: pathService.join(yield* makeTmpDir("git-worktrees-"), "other"),
              refName: initialBranch,
              newRefName: "feature/existing",
            }),
          );

          assert.isTrue(Exit.isFailure(intoTakenFolder));
          assert.isTrue(Exit.isFailure(onTakenBranch));
          assert.equal(
            yield* fileSystem.readFileString(pathService.join(worktreePath, "someones-work.txt")),
            "keep me\n",
          );
          assert.equal(yield* git(cwd, ["branch", "--list", "feature/new"]), "");
          assert.include(yield* git(cwd, ["branch", "--list", "feature/existing"]), "existing");
        }),
      );

      it.effect.skipIf(process.platform === "win32")("leaves nothing after it times out", () =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          const { initialBranch } = yield* initRepoWithCommit(cwd);
          const pathService = yield* Path.Path;
          const fileSystem = yield* FileSystem.FileSystem;
          const worktreePath = pathService.join(yield* makeTmpDir("git-worktrees-"), "slow");
          const marker = pathService.join(yield* makeTmpDir("git-marker-"), "checking-out");
          yield* filterCheckouts(cwd, `touch '${marker}'\nsleep 30\n`);
          const driver = yield* GitVcsDriver.GitVcsDriver;

          const fiber = yield* Effect.forkChild(
            Effect.exit(
              driver.createWorktree({
                cwd,
                path: worktreePath,
                refName: initialBranch,
                newRefName: "feature/slow",
              }),
            ),
          );
          while (!(yield* fileSystem.exists(marker))) {
            yield* Effect.promise(() => sleepRealTime(20));
          }
          yield* TestClock.adjust("301 seconds");
          const failed = yield* Fiber.join(fiber);

          assert.include(String(Exit.isFailure(failed) ? failed.cause : ""), "timed out");
          assert.equal(yield* fileSystem.exists(worktreePath), false);
          assert.equal((yield* worktreePaths(cwd)).length, 1);
          assert.equal(yield* git(cwd, ["branch", "--list", "feature/slow"]), "");
        }),
      );

      // A kill git can't clean up after, as a timeout's taskkill is on Windows.
      it.effect.skipIf(process.platform === "win32")(
        "removes the folder and lock an add killed outright left",
        () =>
          Effect.gen(function* () {
            const cwd = yield* makeTmpDir();
            const { initialBranch } = yield* initRepoWithCommit(cwd);
            const pathService = yield* Path.Path;
            const worktreePath = pathService.join(yield* makeTmpDir("git-worktrees-"), "killed");
            yield* filterCheckouts(
              cwd,
              [
                "pid=$$",
                'while [ "$pid" != "1" ]; do',
                '  pid=$(ps -o ppid= -p "$pid" | tr -d " ")',
                '  case "$(ps -o command= -p "$pid")" in',
                '    *"git worktree add"*) kill -9 "$pid"; break ;;',
                "  esac",
                "done",
                "sleep 30",
                "",
              ].join("\n"),
            );
            const driver = yield* GitVcsDriver.GitVcsDriver;

            const failed = yield* Effect.exit(
              driver.createWorktree({
                cwd,
                path: worktreePath,
                refName: initialBranch,
                newRefName: "feature/killed",
              }),
            );

            assert.isTrue(Exit.isFailure(failed));
            assert.equal(yield* (yield* FileSystem.FileSystem).exists(worktreePath), false);
            assert.equal((yield* worktreePaths(cwd)).length, 1);
            assert.equal(yield* git(cwd, ["branch", "--list", "feature/killed"]), "");
          }),
      );

      it.effect.skipIf(process.platform === "win32")(
        "leaves an empty folder that was there before, given as a relative path",
        () =>
          Effect.gen(function* () {
            const cwd = yield* makeTmpDir();
            const { initialBranch } = yield* initRepoWithCommit(cwd);
            const pathService = yield* Path.Path;
            const fileSystem = yield* FileSystem.FileSystem;
            const taken = pathService.join(cwd, "taken");
            yield* fileSystem.makeDirectory(taken);
            yield* filterCheckouts(
              cwd,
              [
                "pid=$$",
                'while [ "$pid" != "1" ]; do',
                '  pid=$(ps -o ppid= -p "$pid" | tr -d " ")',
                '  case "$(ps -o command= -p "$pid")" in',
                '    *"git worktree add"*) kill -9 "$pid"; break ;;',
                "  esac",
                "done",
                "sleep 30",
                "",
              ].join("\n"),
            );
            const driver = yield* GitVcsDriver.GitVcsDriver;

            const failed = yield* Effect.exit(
              driver.createWorktree({
                cwd,
                path: "taken",
                refName: initialBranch,
                newRefName: "feature/taken",
              }),
            );

            assert.isTrue(Exit.isFailure(failed));
            assert.equal(yield* fileSystem.exists(taken), true);
          }),
      );
    });

    // A removal that died halfway (a long-path failure, a kill mid-delete)
    // leaves the folder without its `.git` file. Git lists the registration
    // as prunable and refuses to remove it ("validation failed"), so the
    // driver has to prune the dead registration and delete the leftovers.
    it.effect("removes a half-deleted worktree whose .git file is gone", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const pathService = yield* Path.Path;
        const worktreePath = pathService.join(yield* makeTmpDir("git-worktrees-"), "half-gone");
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const fileSystem = yield* FileSystem.FileSystem;

        yield* driver.createWorktree({
          cwd,
          path: worktreePath,
          refName: initialBranch,
          newRefName: "feature/half-gone",
        });
        yield* fileSystem.remove(pathService.join(worktreePath, ".git"));
        assert.match(yield* git(cwd, ["worktree", "list", "--porcelain"]), /^prunable /mu);

        yield* driver.removeWorktree({ cwd, path: worktreePath, force: true });

        assert.equal(yield* fileSystem.exists(worktreePath), false);
        assert.notMatch(yield* git(cwd, ["worktree", "list", "--porcelain"]), /half-gone/u);
      }),
    );

    // A retry after a removal that did finish, or a list that was already out
    // of date, asks to remove what is gone. That is the outcome asked for.
    it.effect("treats removing an already-removed worktree as done", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const pathService = yield* Path.Path;
        const worktreePath = pathService.join(yield* makeTmpDir("git-worktrees-"), "twice");
        const driver = yield* GitVcsDriver.GitVcsDriver;

        yield* driver.createWorktree({
          cwd,
          path: worktreePath,
          refName: initialBranch,
          newRefName: "feature/twice",
        });
        yield* driver.removeWorktree({ cwd, path: worktreePath, force: true });
        yield* driver.removeWorktree({ cwd, path: worktreePath, force: true });

        assert.notMatch(yield* git(cwd, ["worktree", "list", "--porcelain"]), /twice/u);
      }),
    );

    // A lock usually means an agent is working in the checkout, so removal
    // only overrides it when the caller says so.
    it.effect("removes a locked worktree only when asked to unlock it", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const pathService = yield* Path.Path;
        const worktreePath = pathService.join(yield* makeTmpDir("git-worktrees-"), "pinned");
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const fileSystem = yield* FileSystem.FileSystem;

        yield* driver.createWorktree({
          cwd,
          path: worktreePath,
          refName: initialBranch,
          newRefName: "feature/pinned",
        });
        yield* git(cwd, ["worktree", "lock", worktreePath]);

        const refused = yield* driver
          .removeWorktree({ cwd, path: worktreePath, force: true })
          .pipe(Effect.flip);
        assert.match(refused.detail, /locked working tree/u);
        assert.equal(yield* fileSystem.exists(worktreePath), true);

        yield* driver.removeWorktree({ cwd, path: worktreePath, force: true, unlock: true });
        assert.equal(yield* fileSystem.exists(worktreePath), false);
      }),
    );
  });

  describe("commit context", () => {
    it.effect("discards tracked, staged, and untracked file changes", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const fileSystem = yield* FileSystem.FileSystem;
        const pathService = yield* Path.Path;

        yield* writeTextFile(cwd, "README.md", "# test\n\nmodified\n");
        yield* writeTextFile(cwd, "staged.txt", "staged\n");
        yield* git(cwd, ["add", "staged.txt"]);
        yield* writeTextFile(cwd, "untracked.txt", "untracked\n");

        const result = yield* driver.discardChanges({
          cwd,
          filePaths: ["README.md", "staged.txt", "untracked.txt"],
        });

        assert.deepStrictEqual(result.discardedPaths.toSorted(), [
          "README.md",
          "staged.txt",
          "untracked.txt",
        ]);
        const restoredReadme = yield* fileSystem.readFileString(pathService.join(cwd, "README.md"));
        assert.equal(restoredReadme.replaceAll("\r\n", "\n"), "# test\n");
        assert.equal(yield* fileSystem.exists(pathService.join(cwd, "staged.txt")), false);
        assert.equal(yield* fileSystem.exists(pathService.join(cwd, "untracked.txt")), false);
        assert.equal(yield* git(cwd, ["status", "--porcelain"]), "");
      }),
    );

    it.effect("discards staged files before the first commit", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const fileSystem = yield* FileSystem.FileSystem;
        const pathService = yield* Path.Path;

        yield* driver.initRepo({ cwd });
        yield* writeTextFile(cwd, "staged.txt", "staged\n");
        yield* git(cwd, ["add", "staged.txt"]);

        const result = yield* driver.discardChanges({ cwd, filePaths: ["staged.txt"] });

        assert.deepStrictEqual(result.discardedPaths, ["staged.txt"]);
        assert.equal(yield* fileSystem.exists(pathService.join(cwd, "staged.txt")), false);
        assert.equal(yield* git(cwd, ["status", "--porcelain"]), "");
      }),
    );

    it.effect("discards only unstaged changes when requested", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const fileSystem = yield* FileSystem.FileSystem;
        const pathService = yield* Path.Path;

        yield* writeTextFile(cwd, "README.md", "# test\n\nstaged\n");
        yield* git(cwd, ["add", "README.md"]);
        yield* writeTextFile(cwd, "README.md", "# test\n\nstaged\nunstaged\n");

        const result = yield* driver.discardChanges({
          cwd,
          filePaths: ["README.md"],
          scope: "unstaged",
        });

        assert.deepStrictEqual(result.discardedPaths, ["README.md"]);
        const restoredReadme = yield* fileSystem.readFileString(pathService.join(cwd, "README.md"));
        assert.equal(restoredReadme.replaceAll("\r\n", "\n"), "# test\n\nstaged\n");
        assert.equal(yield* git(cwd, ["diff", "--name-only"]), "");
        assert.equal(yield* git(cwd, ["diff", "--cached", "--name-only"]), "README.md");
      }),
    );

    it.effect("stages and unstages selected working tree files", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;

        yield* writeTextFile(cwd, "a.txt", "a\n");
        yield* writeTextFile(cwd, "b.txt", "b\n");

        const staged = yield* driver.stageChanges({ cwd, filePaths: ["a.txt"] });
        assert.deepStrictEqual(staged.stagedPaths, ["a.txt"]);
        assert.equal(yield* git(cwd, ["diff", "--cached", "--name-only"]), "a.txt");
        assert.include(yield* git(cwd, ["status", "--porcelain"]), "?? b.txt");

        const statusAfterStage = yield* driver.status({ cwd });
        const stagedA = statusAfterStage.workingTree.files.find((file) => file.path === "a.txt");
        assert.equal(stagedA?.indexStatus, "added");
        assert.equal(stagedA?.worktreeStatus, null);

        const unstaged = yield* driver.unstageChanges({ cwd, filePaths: ["a.txt"] });
        assert.deepStrictEqual(unstaged.unstagedPaths, ["a.txt"]);
        assert.equal(yield* git(cwd, ["diff", "--cached", "--name-only"]), "");
        assert.include(yield* git(cwd, ["status", "--porcelain"]), "?? a.txt");
      }),
    );

    /** Moves README.md to notes.md the way Git lists it as one unstaged rename. */
    const renameReadme = Effect.fnUntraced(function* (cwd: string) {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      yield* fs.rename(path.join(cwd, "README.md"), path.join(cwd, "notes.md"));
      yield* git(cwd, ["add", "-N", "notes.md"]);
    });

    it.effect("keeps unselected files in a folder that took the name of a renamed file", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const inRepo = (name: string) => path.join(cwd, name);
        yield* writeTextFile(cwd, ".git/info/exclude", "*.log\n");
        yield* renameReadme(cwd);
        yield* writeTextFile(cwd, "README.md/größe 1.md", "draft\n");
        const renamed = { cwd, filePaths: ["notes.md"] };
        const everything = { cwd, filePaths: ["notes.md", "README.md/größe 1.md"] };

        for (const scope of ["unstaged", "all"] as const) {
          const error = yield* driver.discardChanges({ ...renamed, scope }).pipe(Effect.flip);
          assert.include(error.detail, "README.md/größe 1.md, which isn't selected");
          assert.include(error.detail, "Move the folder README.md somewhere else");
        }
        assert.equal(yield* fs.readFileString(inRepo("README.md/größe 1.md")), "draft\n");
        assert.equal(yield* fs.readFileString(inRepo("notes.md")), "# test\n");

        yield* driver.stageChanges(renamed);
        const staged = yield* git(cwd, ["diff", "--cached", "--name-status"]);
        assert.equal(staged, "R100\tREADME.md\tnotes.md");
        yield* git(cwd, ["reset", "-q"]);
        yield* git(cwd, ["add", "-N", "notes.md"]);

        // Source doesn't list the ignored file, so nobody can have selected it.
        yield* writeTextFile(cwd, "README.md/debug.log", "ignored\n");
        yield* driver.discardChanges({ ...everything, scope: "unstaged" }).pipe(Effect.flip);
        assert.equal(yield* fs.readFileString(inRepo("README.md/debug.log")), "ignored\n");
        assert.equal(yield* fs.readFileString(inRepo("README.md/größe 1.md")), "draft\n");

        yield* fs.remove(inRepo("README.md/debug.log"));
        yield* driver.discardChanges({ ...everything, scope: "unstaged" });
        assert.equal(yield* fs.readFileString(inRepo("README.md")), "# test\n");
      }),
    );

    it.effect("keeps a repository in a folder that took the name of a renamed file", () =>
      Effect.gen(function* () {
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        for (const repository of ["README.md", "README.md/lib"]) {
          const cwd = yield* makeTmpDir();
          yield* initRepoWithCommit(cwd);
          yield* renameReadme(cwd);
          yield* fs.makeDirectory(path.join(cwd, repository), { recursive: true });
          yield* git(path.join(cwd, repository), ["init"]);
          yield* writeTextFile(cwd, `${repository}/work.txt`, "work\n");
          if (repository === "README.md/lib") {
            const inside = path.join(cwd, repository);
            yield* git(inside, ["add", "."]);
            const author = ["-c", "user.name=Test", "-c", "user.email=test@test.com"];
            yield* git(inside, [...author, "commit", "-m", "work"]);
          }
          const { workingTree } = yield* driver.statusDetailsLocal(cwd);
          const filePaths = workingTree.files.map((file) => file.path);
          yield* driver.discardChanges({ cwd, filePaths, scope: "unstaged" }).pipe(Effect.flip);
          assert.isTrue(yield* fs.exists(path.join(cwd, repository, ".git/HEAD")));
          assert.isTrue(yield* fs.exists(path.join(cwd, repository, "work.txt")));
        }
      }),
    );

    it.effect("goes by the file and not by the spelling where a disk ignores case", (context) =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        if (!(yield* fs.exists(path.join(cwd, "readme.md")))) return context.skip();
        yield* renameReadme(cwd);
        yield* writeTextFile(cwd, "readme.md/draft.md", "draft\n");

        const renamed = { cwd, filePaths: ["notes.md"], scope: "unstaged" as const };
        yield* driver.discardChanges(renamed).pipe(Effect.flip);
        assert.equal(yield* fs.readFileString(path.join(cwd, "readme.md/draft.md")), "draft\n");
        yield* driver.discardChanges({ ...renamed, filePaths: ["notes.md", "readme.md/draft.md"] });
        assert.equal(yield* fs.readFileString(path.join(cwd, "README.md")), "# test\n");
      }),
    );

    it.effect("stages a conflicted file that is gone without the folder that took its name", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        yield* git(cwd, ["checkout", "-b", "theirs"]);
        yield* writeTextFile(cwd, "README.md", "theirs\n");
        yield* git(cwd, ["commit", "-am", "theirs"]);
        yield* git(cwd, ["checkout", "-"]);
        yield* writeTextFile(cwd, "README.md", "ours\n");
        yield* git(cwd, ["commit", "-am", "ours"]);
        yield* git(cwd, ["merge", "theirs"]).pipe(Effect.ignore);
        yield* fs.remove(path.join(cwd, "README.md"));
        yield* writeTextFile(cwd, "README.md/draft.md", "draft\n");
        yield* writeTextFile(cwd, "README.md/picked.md", "picked\n");

        yield* driver.stageChanges({ cwd, filePaths: ["README.md"] });
        assert.equal(yield* git(cwd, ["ls-files"]), "");
        yield* driver.stageChanges({ cwd, filePaths: ["README.md/picked.md"] });
        assert.equal(yield* git(cwd, ["ls-files"]), "README.md/picked.md");
      }),
    );

    it.effect("keeps an unselected file that took the name of a folder", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        yield* writeTextFile(cwd, "tool/index.js", "old\n");
        yield* git(cwd, ["add", "."]);
        const commit = yield* git(cwd, ["rev-parse", "HEAD"]);
        yield* git(cwd, [
          "update-index",
          "--add",
          "--cacheinfo",
          `160000,${commit},libs/submodule`,
        ]);
        yield* git(cwd, ["commit", "-m", "tool"]);
        yield* fs.remove(path.join(cwd, "tool"), { recursive: true });
        yield* writeTextFile(cwd, "tool", "draft\n");

        const deleted = { cwd, filePaths: ["tool/index.js"], scope: "unstaged" as const };
        yield* driver.discardChanges(deleted).pipe(Effect.flip);
        assert.equal(yield* fs.readFileString(path.join(cwd, "tool")), "draft\n");

        yield* writeTextFile(cwd, "libs", "draft\n");
        yield* driver
          .discardChanges({ ...deleted, filePaths: ["libs/submodule"] })
          .pipe(Effect.flip);
        assert.equal(yield* fs.readFileString(path.join(cwd, "libs")), "draft\n");

        yield* driver.discardChanges({ ...deleted, filePaths: ["tool", "tool/index.js"] });
        assert.equal(yield* fs.readFileString(path.join(cwd, "tool/index.js")), "old\n");
      }),
    );

    it.effect("handles edits after a staged rename without staging a replacement", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const selection = { cwd, filePaths: ["notes.md"] };
        yield* git(cwd, ["mv", "README.md", "notes.md"]);

        yield* writeTextFile(cwd, "notes.md", "# test\none\n");
        yield* driver.stageChanges(selection);
        yield* writeTextFile(cwd, "notes.md", "# test\ntwo\n");
        yield* driver.discardChanges({ ...selection, scope: "unstaged" });
        assert.equal(yield* git(cwd, ["diff"]), "");
        assert.equal(yield* git(cwd, ["show", ":notes.md"]), "# test\none");

        yield* writeTextFile(cwd, "README.md", "unrelated\n");
        yield* writeTextFile(cwd, "notes.md", "# test\nkeep\n");
        yield* driver.stageChanges(selection);
        assert.equal(yield* git(cwd, ["show", ":notes.md"]), "# test\nkeep");
        assert.equal(yield* git(cwd, ["ls-files", "README.md"]), "");

        yield* driver.unstageChanges(selection);
        assert.equal(yield* git(cwd, ["diff", "--cached", "--name-only"]), "");
        assert.include(yield* git(cwd, ["diff", "README.md"]), "+unrelated");
      }),
    );

    it.effect("leaves the source of a copy alone when discarding and unstaging the copy", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* git(cwd, ["config", "status.renames", "copies"]);
        yield* writeTextFile(cwd, "copy.md", "# test\n");
        yield* writeTextFile(cwd, "README.md", "staged\n");
        yield* git(cwd, ["add", "."]);
        yield* writeTextFile(cwd, "README.md", "draft\n");
        yield* writeTextFile(cwd, "copy.md", "edit\n");
        assert.include(yield* git(cwd, ["status", "--porcelain"]), "CM README.md -> copy.md");
        const selection = { cwd, filePaths: ["copy.md"] };
        yield* driver.discardChanges({ ...selection, scope: "unstaged" });
        yield* driver.unstageChanges(selection);
        assert.equal(yield* git(cwd, ["show", ":README.md"]), "staged");
        assert.include(yield* git(cwd, ["diff"]), "+draft");
      }),
    );

    it.effect("uses existing staged changes when preparing a whole-tree commit context", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;

        yield* writeTextFile(cwd, "a.txt", "a\n");
        yield* git(cwd, ["add", "a.txt"]);
        yield* writeTextFile(cwd, "b.txt", "b\n");

        const context = yield* driver.prepareCommitContext(cwd);

        assert.include(context?.stagedSummary ?? "", "a.txt");
        assert.notInclude(context?.stagedSummary ?? "", "b.txt");
        assert.equal(yield* git(cwd, ["diff", "--cached", "--name-only"]), "a.txt");
        assert.include(yield* git(cwd, ["status", "--porcelain"]), "?? b.txt");
      }),
    );

    it.effect("stages selected files and commits only those files", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;

        yield* writeTextFile(cwd, "a.txt", "a\n");
        yield* writeTextFile(cwd, "b.txt", "b\n");

        const context = yield* driver.prepareCommitContext(cwd, ["a.txt"]);
        assert.include(context?.stagedSummary ?? "", "a.txt");
        assert.notInclude(context?.stagedSummary ?? "", "b.txt");

        const commit = yield* driver.commit(cwd, "Add a", "");
        assert.match(commit.commitSha, /^[a-f0-9]{40}$/);
        assert.equal(yield* git(cwd, ["log", "-1", "--pretty=%s"]), "Add a");

        const status = yield* git(cwd, ["status", "--porcelain"]);
        assert.include(status, "?? b.txt");
        assert.notInclude(status, "a.txt");
      }),
    );

    it.effect("previews commit context without mutating the real index", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;

        yield* writeTextFile(cwd, "a.txt", "a\n");
        yield* writeTextFile(cwd, "b.txt", "b\n");

        const context = yield* driver.previewCommitContext(cwd, ["a.txt"]);
        assert.include(context?.stagedSummary ?? "", "a.txt");
        assert.notInclude(context?.stagedSummary ?? "", "b.txt");

        const status = yield* git(cwd, ["status", "--porcelain"]);
        assert.include(status, "?? a.txt");
        assert.include(status, "?? b.txt");

        const staged = yield* git(cwd, ["diff", "--cached", "--name-only"]);
        assert.equal(staged, "");
      }),
    );

    it.effect("reads working tree diffs without mutating the real index", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;

        yield* writeTextFile(cwd, "a.txt", "a\n");
        yield* writeTextFile(cwd, "b.txt", "b\n");

        const result = yield* driver.workingTreeDiff({ cwd, filePaths: ["a.txt"] });

        assert.include(result.diff, "diff --git a/a.txt b/a.txt");
        assert.notInclude(result.diff, "b.txt");
        assert.equal(yield* git(cwd, ["diff", "--cached", "--name-only"]), "");
      }),
    );

    it.effect("reads colorless working tree diffs when git color is forced on", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;

        yield* git(cwd, ["config", "color.diff", "always"]);
        yield* writeTextFile(cwd, "README.md", "# changed\n");

        const result = yield* driver.workingTreeDiff({ cwd, filePaths: ["README.md"] });

        assert.include(result.diff, "diff --git a/README.md b/README.md");
        assert.notInclude(result.diff, "\u001B[");
      }),
    );
  });

  describe("commit graph", () => {
    it.effect("filters stash implementation commits from graph results", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;

        yield* writeTextFile(cwd, "README.md", "# stashed change\n");
        yield* writeTextFile(cwd, "untracked.txt", "untracked\n");
        yield* git(cwd, ["stash", "push", "--include-untracked", "-m", "graph backup"]);

        const graph = yield* driver.commitGraph({ cwd, limit: 5 });

        assert.deepStrictEqual(
          graph.commits.map((commit) => commit.subject),
          ["initial commit"],
        );
      }),
    );

    it.effect("filters T3 checkpoint commits from graph results", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;

        yield* writeTextFile(cwd, "checkpoint.txt", "checkpoint\n");
        yield* git(cwd, ["add", "."]);
        yield* git(cwd, [
          "commit",
          "-m",
          "threadlines checkpoint ref=refs/threadlines/checkpoints/example",
        ]);

        const graph = yield* driver.commitGraph({ cwd, limit: 5 });

        assert.notInclude(
          graph.commits.map((commit) => commit.subject),
          "threadlines checkpoint ref=refs/threadlines/checkpoints/example",
        );
        assert.include(
          graph.commits.map((commit) => commit.subject),
          "initial commit",
        );
      }),
    );

    it.effect("reads full commit details separately from graph subjects", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;

        yield* writeTextFile(cwd, "details.txt", "details\n");
        yield* git(cwd, ["add", "."]);
        yield* git(cwd, [
          "commit",
          "-m",
          "Add graph details",
          "-m",
          "Copy the complete commit message body from pinned graph details.",
        ]);
        yield* git(cwd, [
          "remote",
          "add",
          "origin",
          "https://github.com/threadlines/threadlines.git",
        ]);
        const sha = yield* git(cwd, ["rev-parse", "HEAD"]);

        const details = yield* driver.commitDetails({ cwd, sha });

        assert.strictEqual(details.subject, "Add graph details");
        assert.strictEqual(
          details.body,
          "Copy the complete commit message body from pinned graph details.",
        );
        assert.strictEqual(
          details.message,
          "Add graph details\n\nCopy the complete commit message body from pinned graph details.",
        );
        assert.strictEqual(
          details.commitUrl,
          `https://github.com/threadlines/threadlines/commit/${sha}`,
        );
      }),
    );

    it.effect("resolves commit URLs for GitLab and Azure DevOps remotes", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const sha = yield* git(cwd, ["rev-parse", "HEAD"]);

        yield* git(cwd, ["remote", "add", "origin", "git@gitlab.com:acme/platform/core/app.git"]);
        const gitlabDetails = yield* driver.commitDetails({ cwd, sha });
        assert.strictEqual(
          gitlabDetails.commitUrl,
          `https://gitlab.com/acme/platform/core/app/-/commit/${sha}`,
        );

        yield* git(cwd, [
          "remote",
          "set-url",
          "origin",
          "git@ssh.dev.azure.com:v3/acme/project/repo",
        ]);
        const azureDetails = yield* driver.commitDetails({ cwd, sha });
        assert.strictEqual(
          azureDetails.commitUrl,
          `https://dev.azure.com/acme/project/_git/repo/commit/${sha}`,
        );

        // When the current branch tracks a non-origin remote, prefer that remote over origin.
        const currentBranch = (yield* git(cwd, ["symbolic-ref", "--short", "HEAD"])).trim();
        yield* git(cwd, ["remote", "set-url", "origin", "https://github.com/acme/repo.git"]);
        yield* git(cwd, ["remote", "add", "upstream", "git@gitlab.com:acme/upstream/repo.git"]);
        yield* git(cwd, ["config", `branch.${currentBranch}.remote`, "upstream"]);
        const trackedDetails = yield* driver.commitDetails({ cwd, sha });
        assert.strictEqual(
          trackedDetails.commitUrl,
          `https://gitlab.com/acme/upstream/repo/-/commit/${sha}`,
        );
      }),
    );

    it.effect("omits symbolic remote HEAD decorations from graph refs", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const remote = yield* makeTmpDir("git-vcs-driver-remote-");
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;

        yield* git(remote, ["init", "--bare"]);
        yield* git(cwd, ["remote", "add", "origin", remote]);
        yield* git(cwd, ["push", "-u", "origin", initialBranch]);
        yield* git(cwd, [
          "symbolic-ref",
          "refs/remotes/origin/HEAD",
          `refs/remotes/origin/${initialBranch}`,
        ]);

        const graph = yield* driver.commitGraph({ cwd, limit: 5 });
        const initialCommit = graph.commits.find((commit) => commit.subject === "initial commit");

        assert.deepStrictEqual(
          initialCommit?.refs.filter((ref) => ref.toLowerCase().endsWith("/head")),
          [],
        );
      }),
    );

    it.effect("keeps current branch ancestry together before unrelated remote tips", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;

        yield* git(
          cwd,
          ["commit", "--amend", "--no-edit", "--date", "2026-05-29T00:00:00Z"],
          gitCommitDateEnv("2026-05-29T00:00:00Z"),
        );

        yield* writeTextFile(cwd, "main-parent.txt", "main parent\n");
        yield* git(cwd, ["add", "."]);
        yield* git(cwd, ["commit", "-m", "main parent"], gitCommitDateEnv("2026-05-29T01:00:00Z"));

        yield* writeTextFile(cwd, "main-tip.txt", "main tip\n");
        yield* git(cwd, ["add", "."]);
        yield* git(cwd, ["commit", "-m", "main tip"], gitCommitDateEnv("2026-05-29T03:00:00Z"));

        yield* git(cwd, ["checkout", "--orphan", "upstream-main"]);
        yield* git(cwd, ["rm", "-rf", "."]);
        yield* writeTextFile(cwd, "upstream.txt", "upstream\n");
        yield* git(cwd, ["add", "."]);
        yield* git(
          cwd,
          ["commit", "-m", "upstream remote tip"],
          gitCommitDateEnv("2026-05-29T02:00:00Z"),
        );
        yield* git(cwd, ["update-ref", "refs/remotes/upstream/main", "HEAD"]);
        yield* git(cwd, ["checkout", initialBranch]);
        yield* git(cwd, ["branch", "-D", "upstream-main"]);

        const graph = yield* driver.commitGraph({ cwd, limit: 3 });

        assert.deepStrictEqual(
          graph.commits.map((commit) => commit.subject),
          ["main tip", "main parent", "initial commit"],
        );
      }),
    );

    it.effect("shares forced status with listRefs and imports only missing graph tags", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const remote = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* git(remote, ["init", "--bare"]);
        yield* git(cwd, ["remote", "add", "origin", remote]);
        yield* git(cwd, ["push", "-u", "origin", initialBranch]);
        const original = yield* git(cwd, ["rev-parse", "HEAD"]);
        yield* git(remote, ["tag", "conflict", original]);
        yield* git(remote, ["tag", "new", original]);
        yield* git(cwd, ["commit", "--allow-empty", "-m", "local"]);
        const local = yield* git(cwd, ["rev-parse", "HEAD"]);
        yield* git(cwd, ["tag", "conflict"]);
        yield* git(cwd, ["tag", "local-only"]);
        yield* git(remote, ["branch", "conflict", original]);
        yield* git(cwd, ["config", "--add", "remote.origin.fetch", "+refs/heads/*:refs/tags/*"]);
        yield* git(cwd, ["config", "fetch.pruneTags", "true"]);
        yield* git(cwd, ["config", "fetch.prune", "true"]);

        const calls: string[] = [];
        const tracer = Tracer.make({
          span: (options) => {
            if (
              [
                "GitVcsDriver.fetchRemoteRefsForRemote",
                "GitVcsDriver.listRemoteTags",
                "GitVcsDriver.fetchRemoteTagsForRemote",
              ].includes(options.name)
            )
              calls.push(options.name);
            return new Tracer.NativeSpan(options);
          },
        });
        yield* Effect.gen(function* () {
          yield* Effect.all(
            Array.from({ length: 4 }, () =>
              driver.statusDetailsRemote(cwd, { forceRefresh: true }),
            ),
            { concurrency: "unbounded" },
          );
          assert.deepStrictEqual(calls, ["GitVcsDriver.fetchRemoteRefsForRemote"]);
          assert.equal(yield* git(cwd, ["tag", "--list", "new"]), "");
          yield* driver.listRefs({ cwd });
          yield* driver.commitGraph({ cwd });
          yield* waitForGitOutput(cwd, ["tag", "--list", "new"], (output) => output === "new");
          assert.deepStrictEqual(calls, [
            "GitVcsDriver.fetchRemoteRefsForRemote",
            "GitVcsDriver.listRemoteTags",
            "GitVcsDriver.fetchRemoteTagsForRemote",
          ]);
          assert.equal(yield* git(cwd, ["rev-parse", "conflict"]), local);
          assert.equal(yield* git(cwd, ["rev-parse", "local-only"]), local);
          assert.equal(yield* git(cwd, ["rev-parse", "new"]), original);
        }).pipe(Effect.withTracer(tracer));
      }),
    );

    it.effect("imports tags from a healthy remote even when another remote fails", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const remote = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* git(remote, ["init", "--bare"]);
        yield* git(cwd, ["remote", "add", "origin", remote]);
        yield* git(cwd, ["push", "-u", "origin", initialBranch]);
        yield* git(remote, ["tag", "reachable", yield* git(cwd, ["rev-parse", "HEAD"])]);
        yield* git(cwd, ["remote", "add", "missing", yield* makeTmpDir()]);
        yield* driver.commitGraph({ cwd });
        yield* waitForGitOutput(
          cwd,
          ["tag", "--list", "reachable"],
          (output) => output === "reachable",
        );
      }),
    );

    it.effect(
      "logs the remote, exit and safe stderr summary when a missing tag cannot be written",
      () => {
        const warnings: string[] = [];
        const logger = Logger.make(({ message }) => {
          const text = JSON.stringify(message);
          if (text.includes("Git tag refresh failed")) warnings.push(text);
        });
        return Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          const remote = yield* makeTmpDir();
          const { initialBranch } = yield* initRepoWithCommit(cwd);
          const driver = yield* GitVcsDriver.GitVcsDriver;
          yield* git(remote, ["init", "--bare"]);
          yield* git(cwd, ["remote", "add", "origin", remote]);
          yield* git(cwd, ["push", "-u", "origin", initialBranch]);
          yield* git(remote, [
            "tag",
            "release/private-name",
            yield* git(cwd, ["rev-parse", "HEAD"]),
          ]);
          yield* git(cwd, ["tag", "release"]);
          yield* driver.commitGraph({ cwd });
          for (let i = 0; i < 100 && !warnings.length; i++)
            yield* Effect.promise(() => sleepRealTime(50));
          assert.lengthOf(warnings, 1);
          assert.include(warnings[0]!, "origin");
          assert.match(
            warnings[0]!,
            /exit [1-9]\d*: (?:cannot lock ref|some local refs could not be updated)/iu,
          );
          assert.notInclude(warnings[0]!, "private-name");
          assert.isBelow(warnings[0]!.length, 300);
        }).pipe(Effect.provide(Logger.layer([logger], { mergeWithExisting: false })));
      },
    );

    it.effect("reads the graph immediately while refreshing remote refs in the background", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const remote = yield* makeTmpDir("git-vcs-driver-remote-");
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;

        yield* git(remote, ["init", "--bare"]);
        yield* git(cwd, ["remote", "add", "origin", remote]);
        yield* git(cwd, ["push", "-u", "origin", initialBranch]);
        yield* git(remote, ["symbolic-ref", "HEAD", `refs/heads/${initialBranch}`]);
        const refreshTagName = "graph-background-refresh-marker";
        const initialSha = yield* git(cwd, ["rev-parse", "HEAD"]);
        yield* git(remote, ["tag", refreshTagName, initialSha]);
        yield* pushRemoteBranchFromPeer({
          remote,
          baseBranch: initialBranch,
          branch: "claude-redesign",
          subject: "remote graph redesign",
          fileName: "graph-redesign.txt",
        });

        assert.equal(
          yield* git(cwd, ["branch", "--remotes", "--list", "origin/claude-redesign"]),
          "",
        );

        const initialGraph = yield* driver.commitGraph({ cwd, limit: 5 });

        assert.equal(
          initialGraph.commits.some((commit) => commit.subject === "remote graph redesign"),
          false,
        );

        yield* waitForGitOutput(cwd, ["tag", "--list", refreshTagName], (output) =>
          output.trim().includes(refreshTagName),
        );

        const graph = yield* driver.commitGraph({ cwd, limit: 5 });
        const remoteCommit = graph.commits.find(
          (commit) => commit.subject === "remote graph redesign",
        );
        assert.include(remoteCommit?.refs ?? [], "origin/claude-redesign");
      }),
    );

    it.effect(
      "reads graph decorations immediately while refreshing remote tags in the background",
      () =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          const remote = yield* makeTmpDir("git-vcs-driver-remote-");
          const { initialBranch } = yield* initRepoWithCommit(cwd);
          const driver = yield* GitVcsDriver.GitVcsDriver;
          const tagName = "v0.0.19-nightly.20260605.70";

          yield* git(remote, ["init", "--bare"]);
          yield* git(cwd, ["remote", "add", "origin", remote]);
          yield* git(cwd, ["push", "-u", "origin", initialBranch]);
          const initialSha = yield* git(cwd, ["rev-parse", "HEAD"]);
          yield* git(remote, ["tag", tagName, initialSha]);

          assert.equal(yield* git(cwd, ["tag", "--list", tagName]), "");

          const initialGraph = yield* driver.commitGraph({ cwd, limit: 5 });
          const initialCommit = initialGraph.commits.find(
            (commit) => commit.subject === "initial commit",
          );

          assert.notInclude(initialCommit?.refs ?? [], tagName);

          yield* waitForGitOutput(cwd, ["tag", "--list", tagName], (output) =>
            output.trim().includes(tagName),
          );

          const graph = yield* driver.commitGraph({ cwd, limit: 5 });
          const refreshedInitialCommit = graph.commits.find(
            (commit) => commit.subject === "initial commit",
          );

          assert.include(refreshedInitialCommit?.refs ?? [], tagName);
        }),
    );
  });

  describe("branch operations", () => {
    it.effect("merges a clean branch into the current branch", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;

        yield* driver.createRef({ cwd, refName: "feature/merge" });
        yield* driver.switchRef({ cwd, refName: "feature/merge" });
        yield* writeTextFile(cwd, "feature.txt", "feature\n");
        yield* git(cwd, ["add", "."]);
        yield* git(cwd, ["commit", "-m", "Add feature"]);
        yield* driver.switchRef({ cwd, refName: initialBranch });

        const result = yield* driver.mergeRef({ cwd, refName: "feature/merge" });

        assert.equal(result.refName, initialBranch);
        assert.equal(yield* git(cwd, ["log", "-1", "--pretty=%s"]), "Add feature");
      }),
    );
  });

  describe("remote operations", () => {
    it.effect("pushes with upstream setup and skips when already up to date", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const remote = yield* makeTmpDir("git-remote-");
        yield* initRepoWithCommit(cwd);
        yield* git(remote, ["init", "--bare"]);
        yield* git(cwd, ["remote", "add", "origin", remote]);
        yield* (yield* GitVcsDriver.GitVcsDriver).createRef({
          cwd,
          refName: "feature/push",
        });
        yield* (yield* GitVcsDriver.GitVcsDriver).switchRef({
          cwd,
          refName: "feature/push",
        });
        yield* writeTextFile(cwd, "feature.txt", "feature\n");
        yield* (yield* GitVcsDriver.GitVcsDriver).prepareCommitContext(cwd);
        yield* (yield* GitVcsDriver.GitVcsDriver).commit(cwd, "Add feature", "");

        const pushed = yield* (yield* GitVcsDriver.GitVcsDriver).pushCurrentBranch(cwd, null);
        assert.deepInclude(pushed, {
          status: "pushed",
          branch: "feature/push",
          setUpstream: true,
        });
        assert.equal(
          yield* git(cwd, ["rev-parse", "--abbrev-ref", "@{upstream}"]),
          "origin/feature/push",
        );

        const skipped = yield* (yield* GitVcsDriver.GitVcsDriver).pushCurrentBranch(cwd, null);
        assert.deepInclude(skipped, {
          status: "skipped_up_to_date",
          branch: "feature/push",
        });
      }),
    );

    it.effect("counts and pushes the first commits of a clone of an empty repository", () =>
      Effect.gen(function* () {
        const remote = yield* makeTmpDir();
        const parent = yield* makeTmpDir();
        const pathService = yield* Path.Path;
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* git(remote, ["init", "--bare", "--initial-branch=main"]);
        yield* git(parent, ["clone", remote, "copy"]);
        const cwd = pathService.join(parent, "copy");
        yield* git(cwd, ["config", "user.email", "test@test.com"]);
        yield* git(cwd, ["config", "user.name", "Test"]);
        yield* git(cwd, ["config", "commit.gpgsign", "false"]);
        assert.isTrue((yield* driver.statusDetailsRemote(cwd)).awaitsFirstPush);

        yield* writeTextFile(cwd, "README.md", "# one\n");
        yield* git(cwd, ["add", "."]);
        yield* git(cwd, ["commit", "-m", "First commit"]);

        const waiting = yield* driver.statusDetailsRemote(cwd);
        assert.equal(waiting.aheadCount, 1);
        assert.isFalse(waiting.hasUpstream);
        assert.isTrue(waiting.awaitsFirstPush);

        const pushed = yield* driver.pushCurrentBranch(cwd, null);
        assert.deepInclude(pushed, { status: "pushed", upstreamBranch: "origin/main" });
        assert.equal(yield* git(remote, ["log", "-1", "--pretty=%s", "main"]), "First commit");

        const done = yield* driver.statusDetailsRemote(cwd);
        assert.equal(done.aheadCount, 0);
        assert.isTrue(done.hasUpstream);
        assert.isUndefined(done.awaitsFirstPush);
      }),
    );

    it.effect("still counts the commits to push after a first push failed", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        yield* git(cwd, ["branch", "-M", initialBranch, "main"]);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* git(cwd, ["remote", "add", "origin", "/threadlines/no/such/remote.git"]);
        yield* driver.pushCurrentBranch(cwd, null).pipe(Effect.flip);

        const status = yield* driver.statusDetailsRemote(cwd);
        assert.equal(status.aheadCount, 1);
        assert.equal((yield* driver.statusDetails(cwd)).aheadCount, 1);
      }),
    );

    it.effect("fails fast on HTTPS auth challenges and classifies the failure", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const remote = yield* makeBasicAuthChallengeRemote;
        const driver = yield* GitVcsDriver.GitVcsDriver;

        const error = yield* driver
          .execute({
            operation: "GitVcsDriverCore.test.authChallengeFetch",
            cwd,
            // Reset credential helpers so the host machine's stored
            // credentials cannot satisfy the challenge.
            args: ["-c", "credential.helper=", "fetch", remote.url],
            timeoutMs: 15_000,
          })
          .pipe(Effect.flip);

        assert.instanceOf(error, GitCommandError);
        assert.deepStrictEqual(error.remoteAuth, {
          kind: "https_credentials_unavailable",
          scheme: "https",
          host: "127.0.0.1",
        });
      }),
    );

    it.effect("pulls the resolved upstream when branch config has extra merge refs", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const remote = yield* makeTmpDir("git-remote-");
        const upstreamCwd = yield* makeTmpDir("git-upstream-");
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* git(cwd, ["branch", "-M", "main"]);
        yield* git(remote, ["init", "--bare"]);
        yield* git(cwd, ["remote", "add", "origin", remote]);
        yield* git(cwd, ["push", "-u", "origin", "main"]);
        yield* git(cwd, ["branch", "other"]);
        yield* git(cwd, ["push", "origin", "other"]);
        yield* git(cwd, ["config", "--add", "branch.main.merge", "refs/heads/other"]);

        yield* git(cwd, ["clone", "--branch", "main", remote, upstreamCwd]);
        yield* git(upstreamCwd, ["config", "user.email", "test@example.com"]);
        yield* git(upstreamCwd, ["config", "user.name", "Test User"]);
        yield* writeTextFile(upstreamCwd, "remote.txt", "remote\n");
        yield* git(upstreamCwd, ["add", "."]);
        yield* git(upstreamCwd, ["commit", "-m", "Remote update"]);
        yield* git(upstreamCwd, ["push", "origin", "main"]);

        const plainPull = yield* driver.execute({
          operation: "GitVcsDriver.test.plainPullWithExtraMergeRef",
          cwd,
          args: ["pull", "--ff-only"],
          allowNonZeroExit: true,
          timeoutMs: 10_000,
        });
        assert.notEqual(plainPull.exitCode, 0);
        assert.match(plainPull.stderr, /Cannot fast-forward to multiple branches/);

        const result = yield* driver.pullCurrentBranch({ cwd });

        assert.deepEqual(result, {
          status: "pulled",
          refName: "main",
          upstreamRef: "origin/main",
        });
        assert.equal(yield* git(cwd, ["log", "-1", "--pretty=%s"]), "Remote update");
      }),
    );

    it.effect("pulls without reading or replacing existing multi-branch FETCH_HEAD", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const remote = yield* makeTmpDir("git-remote-");
        const upstreamCwd = yield* makeTmpDir("git-upstream-");
        const fileSystem = yield* FileSystem.FileSystem;
        const pathService = yield* Path.Path;
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* git(cwd, ["branch", "-M", "main"]);
        yield* git(remote, ["init", "--bare"]);
        yield* git(cwd, ["remote", "add", "origin", remote]);
        yield* git(cwd, ["push", "-u", "origin", "main"]);
        yield* git(cwd, ["branch", "other"]);
        yield* git(cwd, ["push", "origin", "other"]);
        yield* git(cwd, [
          "fetch",
          "--quiet",
          "--no-tags",
          "origin",
          "+refs/heads/*:refs/remotes/origin/*",
        ]);

        const fetchHeadPath = pathService.join(cwd, ".git", "FETCH_HEAD");
        const fetchHeadBefore = yield* fileSystem.readFileString(fetchHeadPath);
        assert.match(fetchHeadBefore, /branch 'main'/);
        assert.match(fetchHeadBefore, /branch 'other'/);

        yield* git(cwd, ["clone", "--branch", "main", remote, upstreamCwd]);
        yield* git(upstreamCwd, ["config", "user.email", "test@example.com"]);
        yield* git(upstreamCwd, ["config", "user.name", "Test User"]);
        yield* writeTextFile(upstreamCwd, "remote.txt", "remote\n");
        yield* git(upstreamCwd, ["add", "."]);
        yield* git(upstreamCwd, ["commit", "-m", "Remote update"]);
        yield* git(upstreamCwd, ["push", "origin", "main"]);

        const result = yield* driver.pullCurrentBranch({ cwd });

        assert.deepEqual(result, {
          status: "pulled",
          refName: "main",
          upstreamRef: "origin/main",
        });
        assert.equal(yield* git(cwd, ["log", "-1", "--pretty=%s"]), "Remote update");
        assert.equal(yield* fileSystem.readFileString(fetchHeadPath), fetchHeadBefore);
      }),
    );

    it.effect("creates and applies an exact stash while preserving index state", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const fileSystem = yield* FileSystem.FileSystem;
        const pathService = yield* Path.Path;
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;

        yield* writeTextFile(cwd, "README.md", "# staged\n");
        yield* git(cwd, ["add", "README.md"]);
        yield* writeTextFile(cwd, "README.md", "# staged\nunstaged\n");
        yield* writeTextFile(cwd, "untracked.txt", "untracked\n");

        const created = yield* driver.createStash({
          cwd,
          includeUntracked: true,
          message: "Explorer fix",
        });

        assert.match(created.stash.id, /^[0-9a-f]{40}$/u);
        assert.equal(created.stash.recoveryBranch, null);
        assert.equal(yield* git(cwd, ["status", "--porcelain"]), "");
        assert.equal(yield* fileSystem.exists(pathService.join(cwd, "untracked.txt")), false);
        assert.deepEqual((yield* driver.listStashes({ cwd })).stashes[0], created.stash);
        yield* git(cwd, [
          "update-ref",
          "refs/threadlines/recovery/stash/feature/explorer/recovery-operation",
          created.stash.id,
        ]);
        assert.equal(
          (yield* driver.listStashes({ cwd })).stashes[0]?.recoveryBranch,
          "feature/explorer",
        );

        const applied = yield* driver.applyStash({
          cwd,
          selector: created.stash.selector,
          expectedStashId: created.stash.id,
          dropAfterApply: false,
        });

        assert.deepEqual(applied, {
          status: "applied",
          stashId: created.stash.id,
          dropped: false,
          conflictedPaths: [],
        });
        assert.match(yield* git(cwd, ["diff", "--cached", "--", "README.md"]), /staged/u);
        assert.match(yield* git(cwd, ["diff", "--", "README.md"]), /unstaged/u);
        assert.equal(
          (yield* fileSystem.readFileString(pathService.join(cwd, "untracked.txt"))).replace(
            /\r\n/gu,
            "\n",
          ),
          "untracked\n",
        );

        yield* driver.dropStash({
          cwd,
          selector: created.stash.selector,
          expectedStashId: created.stash.id,
        });
        assert.deepEqual(yield* driver.listStashes({ cwd }), { stashes: [] });
      }),
    );

    it.effect("rejects a stash selector that moved to a different object", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;

        yield* writeTextFile(cwd, "first.txt", "first\n");
        const first = yield* driver.createStash({
          cwd,
          includeUntracked: true,
          message: "First",
        });
        yield* writeTextFile(cwd, "second.txt", "second\n");
        yield* driver.createStash({
          cwd,
          includeUntracked: true,
          message: "Second",
        });

        const error = yield* driver
          .dropStash({
            cwd,
            selector: first.stash.selector,
            expectedStashId: first.stash.id,
          })
          .pipe(Effect.flip);

        assert.match(error.detail, /selected stash changed/u);
        assert.equal((yield* driver.listStashes({ cwd })).stashes.length, 2);
      }),
    );

    it.effect("stashes, fast-forwards, and restores mixed local changes", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const remote = yield* makeTmpDir("git-remote-");
        const upstreamCwd = yield* makeTmpDir("git-upstream-");
        const fileSystem = yield* FileSystem.FileSystem;
        const pathService = yield* Path.Path;
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* git(cwd, ["branch", "-M", "main"]);
        yield* git(remote, ["init", "--bare"]);
        yield* git(cwd, ["remote", "add", "origin", remote]);
        yield* git(cwd, ["push", "-u", "origin", "main"]);
        yield* git(cwd, ["clone", "--branch", "main", remote, upstreamCwd]);
        yield* git(upstreamCwd, ["config", "user.email", "test@example.com"]);
        yield* git(upstreamCwd, ["config", "user.name", "Test User"]);
        yield* writeTextFile(upstreamCwd, "remote.txt", "remote\n");
        yield* git(upstreamCwd, ["add", "."]);
        yield* git(upstreamCwd, ["commit", "-m", "Remote update"]);
        yield* git(upstreamCwd, ["push", "origin", "main"]);

        yield* writeTextFile(cwd, "README.md", "# staged\n");
        yield* git(cwd, ["add", "README.md"]);
        yield* writeTextFile(cwd, "README.md", "# staged\nunstaged\n");
        yield* writeTextFile(cwd, "untracked.txt", "untracked\n");

        const result = yield* driver.pullCurrentBranch({ cwd, stashLocalChanges: true });

        assert.equal(result.status, "pulled_with_restored_changes");
        if (result.status !== "pulled_with_restored_changes") {
          return assert.fail("Expected protected pull to restore local changes.");
        }
        assert.equal(result.stashDropped, true);
        assert.equal(yield* git(cwd, ["log", "-1", "--pretty=%s"]), "Remote update");
        assert.match(yield* git(cwd, ["diff", "--cached", "--", "README.md"]), /staged/u);
        assert.match(yield* git(cwd, ["diff", "--", "README.md"]), /unstaged/u);
        assert.equal(
          (yield* fileSystem.readFileString(pathService.join(cwd, "untracked.txt"))).replace(
            /\r\n/gu,
            "\n",
          ),
          "untracked\n",
        );
        assert.deepEqual(yield* driver.listStashes({ cwd }), { stashes: [] });
        assert.equal(
          yield* git(cwd, [
            "for-each-ref",
            "--format=%(refname)",
            "refs/threadlines/recovery/stash",
          ]),
          "",
        );
      }),
    );

    it.effect("keeps the exact stash and recovery ref when restoration conflicts", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const remote = yield* makeTmpDir("git-remote-");
        const upstreamCwd = yield* makeTmpDir("git-upstream-");
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* git(cwd, ["branch", "-M", "main"]);
        yield* git(remote, ["init", "--bare"]);
        yield* git(cwd, ["remote", "add", "origin", remote]);
        yield* git(cwd, ["push", "-u", "origin", "main"]);
        yield* git(cwd, ["clone", "--branch", "main", remote, upstreamCwd]);
        yield* git(upstreamCwd, ["config", "user.email", "test@example.com"]);
        yield* git(upstreamCwd, ["config", "user.name", "Test User"]);
        yield* writeTextFile(upstreamCwd, "README.md", "remote\n");
        yield* git(upstreamCwd, ["add", "README.md"]);
        yield* git(upstreamCwd, ["commit", "-m", "Remote README"]);
        yield* git(upstreamCwd, ["push", "origin", "main"]);
        yield* writeTextFile(cwd, "README.md", "local\n");

        const result = yield* driver.pullCurrentBranch({ cwd, stashLocalChanges: true });

        assert.equal(result.status, "pulled_with_restore_conflicts");
        if (result.status !== "pulled_with_restore_conflicts") {
          return assert.fail("Expected protected pull restoration to conflict.");
        }
        assert.deepEqual(result.conflictedPaths, ["README.md"]);
        assert.equal(yield* git(cwd, ["rev-parse", result.recoveryRef]), result.stashId);
        assert.equal((yield* driver.listStashes({ cwd })).stashes[0]?.id, result.stashId);
        assert.match(yield* git(cwd, ["status", "--porcelain"]), /^UU README\.md$/mu);
      }),
    );

    it.effect("requires confirmation before following rewritten upstream history", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const remote = yield* makeTmpDir("git-remote-");
        const rewrittenCwd = yield* makeTmpDir("git-rewritten-");
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* git(cwd, ["branch", "-M", "main"]);
        yield* git(remote, ["init", "--bare"]);
        yield* git(cwd, ["remote", "add", "origin", remote]);
        yield* git(cwd, ["push", "-u", "origin", "main"]);
        const localSha = yield* git(cwd, ["rev-parse", "HEAD"]);

        yield* driver.initRepo({ cwd: rewrittenCwd });
        yield* git(rewrittenCwd, ["config", "user.email", "test@test.com"]);
        yield* git(rewrittenCwd, ["config", "user.name", "Test"]);
        yield* git(rewrittenCwd, ["branch", "-M", "main"]);
        yield* writeTextFile(rewrittenCwd, "README.md", "# test\n");
        yield* git(rewrittenCwd, ["add", "."]);
        yield* git(rewrittenCwd, ["commit", "-m", "sanitized initial commit"]);
        const equivalentUpstreamCommitSha = yield* git(rewrittenCwd, ["rev-parse", "HEAD"]);
        yield* writeTextFile(rewrittenCwd, "remote.txt", "remote\n");
        yield* git(rewrittenCwd, ["add", "."]);
        yield* git(rewrittenCwd, ["commit", "-m", "Remote update"]);
        const upstreamSha = yield* git(rewrittenCwd, ["rev-parse", "HEAD"]);
        yield* git(rewrittenCwd, ["remote", "add", "origin", remote]);
        yield* git(rewrittenCwd, ["push", "--force", "origin", "main"]);

        const required = yield* driver.pullCurrentBranch({ cwd });

        assert.deepEqual(required, {
          status: "requires_history_reconciliation",
          refName: "main",
          upstreamRef: "origin/main",
          localSha,
          upstreamSha,
          equivalentUpstreamCommitSha,
        });
        assert.equal(yield* git(cwd, ["rev-parse", "HEAD"]), localSha);

        if (required.status !== "requires_history_reconciliation") {
          return assert.fail("Expected history reconciliation to be required.");
        }
        const reconciled = yield* driver.pullCurrentBranch({
          cwd,
          historyReconciliation: {
            refName: required.refName,
            upstreamRef: required.upstreamRef,
            expectedLocalSha: required.localSha,
            expectedUpstreamSha: required.upstreamSha,
          },
        });

        assert.equal(reconciled.status, "reconciled");
        if (reconciled.status !== "reconciled") {
          return assert.fail("Expected history reconciliation to complete.");
        }
        assert.match(reconciled.recoveryRef, /^refs\/threadlines\/recovery\/main\//u);
        assert.equal(yield* git(cwd, ["rev-parse", reconciled.recoveryRef]), localSha);
        assert.equal(yield* git(cwd, ["rev-parse", "HEAD"]), upstreamSha);
        assert.equal(yield* git(cwd, ["status", "--porcelain"]), "");
      }),
    );

    it.effect("rejects stale rewritten-history confirmation without resetting HEAD", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const remote = yield* makeTmpDir("git-remote-");
        const rewrittenCwd = yield* makeTmpDir("git-rewritten-");
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* git(cwd, ["branch", "-M", "main"]);
        yield* git(remote, ["init", "--bare"]);
        yield* git(cwd, ["remote", "add", "origin", remote]);
        yield* git(cwd, ["push", "-u", "origin", "main"]);

        yield* driver.initRepo({ cwd: rewrittenCwd });
        yield* git(rewrittenCwd, ["config", "user.email", "test@test.com"]);
        yield* git(rewrittenCwd, ["config", "user.name", "Test"]);
        yield* git(rewrittenCwd, ["branch", "-M", "main"]);
        yield* writeTextFile(rewrittenCwd, "README.md", "rewritten\n");
        yield* git(rewrittenCwd, ["add", "."]);
        yield* git(rewrittenCwd, ["commit", "-m", "Sanitized history"]);
        yield* git(rewrittenCwd, ["remote", "add", "origin", remote]);
        yield* git(rewrittenCwd, ["push", "--force", "origin", "main"]);

        const required = yield* driver.pullCurrentBranch({ cwd });
        if (required.status !== "requires_history_reconciliation") {
          return assert.fail("Expected history reconciliation to be required.");
        }

        yield* writeTextFile(cwd, "local.txt", "local\n");
        yield* git(cwd, ["add", "."]);
        yield* git(cwd, ["commit", "-m", "Local commit after confirmation"]);
        const changedLocalSha = yield* git(cwd, ["rev-parse", "HEAD"]);

        const error = yield* driver
          .pullCurrentBranch({
            cwd,
            historyReconciliation: {
              refName: required.refName,
              upstreamRef: required.upstreamRef,
              expectedLocalSha: required.localSha,
              expectedUpstreamSha: required.upstreamSha,
            },
          })
          .pipe(Effect.flip);

        assert.match(error.detail, /Local HEAD changed/u);
        assert.equal(yield* git(cwd, ["rev-parse", "HEAD"]), changedLocalSha);
        assert.equal(
          yield* git(cwd, ["for-each-ref", "--format=%(refname)", "refs/threadlines/recovery"]),
          "",
        );
      }),
    );

    it.effect(
      "pushes upstream branches to the remote branch name, not the upstream shorthand",
      () =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          const remote = yield* makeTmpDir("git-remote-");
          yield* initRepoWithCommit(cwd);
          const driver = yield* GitVcsDriver.GitVcsDriver;
          yield* git(cwd, ["branch", "-M", "main"]);
          yield* git(remote, ["init", "--bare"]);
          yield* git(cwd, ["remote", "add", "origin", remote]);
          yield* git(cwd, ["push", "-u", "origin", "main"]);
          yield* writeTextFile(cwd, "upstream.txt", "upstream\n");
          yield* driver.prepareCommitContext(cwd);
          yield* driver.commit(cwd, "Add upstream update", "");

          const pushed = yield* driver.pushCurrentBranch(cwd, null);

          assert.deepInclude(pushed, {
            status: "pushed",
            branch: "main",
            upstreamBranch: "origin/main",
            setUpstream: false,
          });
          assert.equal(
            yield* git(remote, ["log", "-1", "--pretty=%s", "main"]),
            "Add upstream update",
          );
          const badBranch = yield* driver.execute({
            operation: "GitVcsDriver.test.showBadRemoteBranch",
            cwd: remote,
            args: ["show-ref", "--verify", "--quiet", "refs/heads/origin/main"],
            allowNonZeroExit: true,
            timeoutMs: 10_000,
          });
          assert.notEqual(badBranch.exitCode, 0);
        }),
    );

    it.effect("pushes to the requested remote instead of the primary remote", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const originRemote = yield* makeTmpDir("git-origin-remote-");
        const publishRemote = yield* makeTmpDir("git-publish-remote-");
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* git(cwd, ["branch", "-M", "main"]);
        yield* git(originRemote, ["init", "--bare"]);
        yield* git(publishRemote, ["init", "--bare"]);
        yield* git(cwd, ["remote", "add", "origin", originRemote]);
        yield* git(cwd, ["remote", "add", "origin-1", publishRemote]);

        const pushed = yield* driver.pushCurrentBranch(cwd, null, { remoteName: "origin-1" });

        assert.deepInclude(pushed, {
          status: "pushed",
          branch: "main",
          upstreamBranch: "origin-1/main",
          setUpstream: true,
        });
        assert.equal(
          yield* git(publishRemote, ["log", "-1", "--pretty=%s", "main"]),
          "initial commit",
        );
        const originMain = yield* driver.execute({
          operation: "GitVcsDriver.test.originMainMissing",
          cwd: originRemote,
          args: ["show-ref", "--verify", "--quiet", "refs/heads/main"],
          allowNonZeroExit: true,
          timeoutMs: 10_000,
        });
        assert.notEqual(originMain.exitCode, 0);
      }),
    );
  });
});

// Outside the layer-scoped suite above because it needs the real clock: the
// retry sleeps between attempts, which the test clock would never advance past.
it.live("waits for another process to release the index lock", () =>
  Effect.gen(function* () {
    const cwd = yield* makeTmpDir();
    yield* initRepoWithCommit(cwd);
    const driver = yield* GitVcsDriver.GitVcsDriver;
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;

    yield* writeTextFile(cwd, "locked.txt", "locked\n");
    const lockPath = path.join(cwd, ".git", "index.lock");
    yield* fileSystem.writeFileString(lockPath, "");
    const release = yield* Effect.forkChild(
      Effect.promise(() => sleepRealTime(250)).pipe(
        Effect.andThen(fileSystem.remove(lockPath, { force: true })),
      ),
    );

    const result = yield* driver.execute({
      operation: "GitVcsDriver.test.indexLock",
      cwd,
      args: ["add", "locked.txt"],
      timeoutMs: 10_000,
    });

    yield* Fiber.join(release);
    assert.equal(result.exitCode, 0);
    assert.equal(yield* git(cwd, ["diff", "--cached", "--name-only"]), "locked.txt");
  }).pipe(Effect.provide(TestLayer)),
);

// Thread deletion kills the worktree's terminals and removes the worktree at
// the same time. On Windows a shell whose working directory is the worktree
// pins the folder, so git unregisters the worktree but cannot delete it.
// Removal has to outlast the holder instead of failing. Real clock, because
// the retry delays between attempts must actually elapse.
it.live("removes a worktree that a process briefly holds as its working directory", () =>
  Effect.gen(function* () {
    const cwd = yield* makeTmpDir();
    const { initialBranch } = yield* initRepoWithCommit(cwd);
    const pathService = yield* Path.Path;
    const fileSystem = yield* FileSystem.FileSystem;
    const worktreePath = pathService.join(yield* makeTmpDir("git-worktrees-"), "held");
    const driver = yield* GitVcsDriver.GitVcsDriver;
    yield* driver.createWorktree({
      cwd,
      path: worktreePath,
      refName: initialBranch,
      newRefName: "feature/held",
    });

    // A process that sits in the worktree for a moment, then exits on its own.
    const holder = spawn(process.execPath, ["-e", "setTimeout(() => {}, 1500)"], {
      cwd: worktreePath,
      stdio: "ignore",
    });
    yield* Effect.addFinalizer(() => Effect.sync(() => holder.kill()));
    yield* Effect.promise(() => sleepRealTime(200));

    yield* driver.removeWorktree({ cwd, path: worktreePath, force: true });
    assert.equal(yield* fileSystem.exists(worktreePath), false);
    const worktrees = yield* driver.listWorktrees({ cwd });
    assert.isUndefined(worktrees.find((worktree) => worktree.branch === "feature/held"));
  }).pipe(Effect.scoped, Effect.provide(TestLayer)),
);

// Git drops the registration even when some files would not delete, which
// leaves a folder that no longer lists as a worktree. A retry once the files
// free up has to finish the removal rather than refuse an "unknown" folder.
// Read-only directories stand in for files another program holds open; they
// do not block root or Windows, so the test runs elsewhere.
it.live.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
  "finishes a removal on retry after files that would not delete free up",
  () =>
    Effect.gen(function* () {
      const cwd = yield* makeTmpDir();
      const { initialBranch } = yield* initRepoWithCommit(cwd);
      const pathService = yield* Path.Path;
      const fileSystem = yield* FileSystem.FileSystem;
      const worktreePath = pathService.join(yield* makeTmpDir("git-worktrees-"), "stuck");
      const driver = yield* GitVcsDriver.GitVcsDriver;
      yield* driver.createWorktree({
        cwd,
        path: worktreePath,
        refName: initialBranch,
        newRefName: "feature/stuck",
      });
      const pinnedDirectory = pathService.join(worktreePath, "pinned");
      yield* writeTextFile(worktreePath, "pinned/held.txt", "held\n");
      yield* fileSystem.chmod(pinnedDirectory, 0o555);
      yield* Effect.addFinalizer(() =>
        fileSystem.chmod(pinnedDirectory, 0o755).pipe(Effect.ignore),
      );

      // Only this test can unlock the directory. Run the real removal attempts
      // without the 250 ms gaps and leave Git's deadlines on the live clock.
      const live = yield* Clock.Clock;
      const removePinned = (path: string) =>
        Effect.gen(function* () {
          let retries = 0;
          const clock: Clock.Clock = Object.create(live);
          clock.sleep = (duration) => {
            if (Duration.toMillis(duration) !== 250) return live.sleep(duration);
            retries += 1;
            return Effect.yieldNow;
          };
          const refused = yield* driver
            .removeWorktree({ cwd, path, force: true })
            .pipe(Effect.provideService(Clock.Clock, clock), Effect.flip);
          assert.match(refused.detail, /failed to delete/u);
          assert.isAbove(retries, 0);
        });

      yield* removePinned(worktreePath);
      assert.equal(yield* fileSystem.exists(worktreePath), true);

      // The retry finds the same folder even when asked for it through a link.
      const link = pathService.join(yield* makeTmpDir(), "link");
      symlinkSync(pathService.dirname(worktreePath), link, "junction");
      yield* fileSystem.chmod(pinnedDirectory, 0o755);
      yield* driver.removeWorktree({ cwd, path: pathService.join(link, "stuck"), force: true });
      assert.equal(yield* fileSystem.exists(worktreePath), false);

      // Something else moved in at that path after the failure: a retry must
      // not take it for the leftovers.
      const replacedPath = pathService.join(yield* makeTmpDir("git-worktrees-"), "replaced");
      yield* driver.createWorktree({
        cwd,
        path: replacedPath,
        refName: initialBranch,
        newRefName: "feature/replaced",
      });
      const replacedPinned = pathService.join(replacedPath, "pinned");
      yield* writeTextFile(replacedPath, "pinned/held.txt", "held\n");
      yield* fileSystem.chmod(replacedPinned, 0o555);
      yield* removePinned(replacedPath);
      yield* fileSystem.chmod(replacedPinned, 0o755);
      yield* fileSystem.rename(replacedPath, `${replacedPath}-moved-away`);
      yield* writeTextFile(replacedPath, "unrelated.txt", "keep me\n");

      yield* driver.removeWorktree({ cwd, path: replacedPath, force: true }).pipe(Effect.flip);
      assert.equal(yield* fileSystem.exists(pathService.join(replacedPath, "unrelated.txt")), true);
    }).pipe(Effect.scoped, Effect.provide(TestLayer)),
  45_000,
);

it.effect("lets a push that takes minutes finish", () =>
  Effect.gen(function* () {
    const pushStarted = yield* Deferred.make<void>();
    const realSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const slowPushSpawner = ChildProcessSpawner.make((command) =>
      command._tag === "StandardCommand" && command.args[0] === "push"
        ? Deferred.succeed(pushStarted, undefined).pipe(
            Effect.as(
              ChildProcessSpawner.makeHandle({
                pid: ChildProcessSpawner.ProcessId(1),
                exitCode: Effect.sleep("20 minutes").pipe(
                  Effect.as(ChildProcessSpawner.ExitCode(0)),
                ),
                isRunning: Effect.succeed(true),
                kill: () => Effect.void,
                unref: Effect.succeed(Effect.void),
                stdin: Sink.drain,
                stdout: Stream.empty,
                stderr: Stream.empty,
                all: Stream.empty,
                getInputFd: () => Sink.drain,
                getOutputFd: () => Stream.empty,
              }),
            ),
          )
        : realSpawner.spawn(command),
    );
    yield* Effect.gen(function* () {
      const cwd = yield* makeTmpDir();
      yield* initRepoWithCommit(cwd);
      yield* git(cwd, ["remote", "add", "origin", "/threadlines/slow/remote.git"]);
      const driver = yield* GitVcsDriver.GitVcsDriver;
      const push = yield* driver.pushCurrentBranch(cwd, null).pipe(Effect.forkChild);
      yield* Deferred.await(pushStarted);
      yield* TestClock.adjust("21 minutes");
      assert.equal((yield* Fiber.join(push)).status, "pushed");
    }).pipe(
      Effect.provide(
        Layer.fresh(GitVcsDriver.layer).pipe(
          Layer.provide(ServerConfigLayer),
          Layer.provide(Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, slowPushSpawner)),
          Layer.provideMerge(NodeServices.layer),
        ),
      ),
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("pushes triangular branches to pushRemote without clobbering pull upstream", () =>
  Effect.gen(function* () {
    const cwd = yield* makeTmpDir();
    const upstreamDir = yield* makeTmpDir("git-upstream-");
    const forkDir = yield* makeTmpDir("git-fork-");
    const driver = yield* GitVcsDriver.GitVcsDriver;

    yield* git(upstreamDir, ["init", "--bare"]);
    yield* git(forkDir, ["init", "--bare"]);

    const { initialBranch } = yield* initRepoWithCommit(cwd);
    yield* git(cwd, ["remote", "add", "upstream", upstreamDir]);
    yield* git(cwd, ["remote", "add", "fork", forkDir]);
    yield* git(cwd, ["push", "-u", "upstream", initialBranch]);
    yield* git(cwd, ["config", "remote.pushDefault", "fork"]);
    yield* git(cwd, [
      "checkout",
      "-b",
      "feature/triangular",
      "--track",
      `upstream/${initialBranch}`,
    ]);
    yield* writeTextFile(cwd, "triangular.txt", "from triangular branch\n");
    yield* git(cwd, ["add", "triangular.txt"]);
    yield* git(cwd, ["commit", "-m", "Add triangular feature"]);

    const beforePush = yield* driver.statusDetails(cwd);
    assert.equal(beforePush.upstreamRef, `upstream/${initialBranch}`);
    assert.equal(beforePush.pushRef, null);
    assert.equal(beforePush.pushRemoteName, "fork");
    assert.equal(beforePush.aheadCount, 1);
    assert.equal(beforePush.pushAheadCount, 1);
    assert.equal(beforePush.pushBehindCount, 0);

    const pushed = yield* driver.pushCurrentBranch(cwd, "feature/triangular");
    assert.equal(pushed.status, "pushed");
    assert.equal(pushed.setUpstream, false);
    assert.equal(pushed.upstreamBranch, "fork/feature/triangular");

    // Pull upstream stays pinned to upstream/<initialBranch>, not overwritten to fork.
    assert.equal(
      yield* git(cwd, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"]),
      `upstream/${initialBranch}`,
    );

    const afterPush = yield* driver.statusDetails(cwd);
    assert.equal(afterPush.upstreamRef, `upstream/${initialBranch}`);
    assert.equal(afterPush.pushRef, "fork/feature/triangular");
    // Pull-upstream divergence stays accurate while push-remote divergence is zero.
    assert.equal(afterPush.aheadCount, 1);
    assert.equal(afterPush.pushAheadCount, 0);
    assert.equal(afterPush.pushBehindCount, 0);

    const secondPush = yield* driver.pushCurrentBranch(cwd, "feature/triangular");
    assert.equal(secondPush.status, "skipped_up_to_date");
    assert.equal(secondPush.upstreamBranch, "fork/feature/triangular");

    // A local branch whose name begins with another remote's name keeps its full name on push.
    yield* git(cwd, [
      "checkout",
      "-b",
      `upstream/${initialBranch}`,
      "--track",
      `upstream/${initialBranch}`,
    ]);
    yield* writeTextFile(cwd, "prefixed.txt", "prefixed branch\n");
    yield* git(cwd, ["add", "prefixed.txt"]);
    yield* git(cwd, ["commit", "-m", "Add commit on prefixed local branch"]);
    const prefixedPush = yield* driver.pushCurrentBranch(cwd, `upstream/${initialBranch}`);
    assert.equal(prefixedPush.status, "pushed");
    assert.equal(prefixedPush.upstreamBranch, `fork/upstream/${initialBranch}`);
    assert.equal(
      yield* git(forkDir, [
        "show-ref",
        "--verify",
        "--quiet",
        `refs/heads/upstream/${initialBranch}`,
      ]).pipe(
        Effect.as(true),
        Effect.catch(() => Effect.succeed(false)),
      ),
      true,
    );
  }).pipe(Effect.scoped, Effect.provide(TestLayer)),
);

it.effect(
  "commits selected files through a scratch index without disturbing unrelated staged work, merge metadata, or concurrent commits",
  () =>
    Effect.gen(function* () {
      const cwd = yield* makeTmpDir();
      const pathService = yield* Path.Path;
      const fileSystem = yield* FileSystem.FileSystem;
      const driver = yield* GitVcsDriver.GitVcsDriver;

      yield* initRepoWithCommit(cwd);
      yield* writeTextFile(cwd, "partial.txt", "line1\nline2\n");
      yield* writeTextFile(cwd, "delete-me.txt", "bye\n");
      yield* writeTextFile(cwd, "sub/selected.txt", "before\n");
      yield* git(cwd, ["add", "."]);
      yield* git(cwd, ["commit", "-m", "Seed fixtures"]);

      // Stage an unrelated new file and a partial hunk on partial.txt.
      yield* writeTextFile(cwd, "staged-unrelated.txt", "keep staged\n");
      yield* git(cwd, ["add", "staged-unrelated.txt"]);
      yield* writeTextFile(cwd, "partial.txt", "line1-staged\nline2\n");
      yield* git(cwd, ["add", "partial.txt"]);
      yield* writeTextFile(cwd, "partial.txt", "line1-staged\nline2-unstaged\n");

      // Modify, create (with bracketed pathspec characters), and delete selected files.
      yield* writeTextFile(cwd, "sub/selected.txt", "after\n");
      yield* writeTextFile(cwd, "routes/[id].tsx", "export const route = 1;\n");
      yield* fileSystem.remove(pathService.join(cwd, "delete-me.txt"));

      const result = yield* driver.commit(cwd, "Commit selected paths only", "", {
        filePaths: ["sub/selected.txt", "routes/[id].tsx", "delete-me.txt"],
      });
      assert.ok(result.commitSha.length > 0);

      const committedFiles = (yield* git(cwd, [
        "diff-tree",
        "--no-commit-id",
        "--name-only",
        "-r",
        result.commitSha,
      ]))
        .split("\n")
        .filter(Boolean)
        .toSorted();
      assert.deepStrictEqual(committedFiles, [
        "delete-me.txt",
        "routes/[id].tsx",
        "sub/selected.txt",
      ]);

      const statusLines = (yield* git(cwd, ["status", "--porcelain"])).split("\n").filter(Boolean);
      assert.deepStrictEqual(statusLines, ["MM partial.txt", "A  staged-unrelated.txt"]);
      assert.equal(yield* git(cwd, ["show", ":partial.txt"]), "line1-staged\nline2");

      // Overlapping selected-file commits serialize and preserve both files.
      yield* writeTextFile(cwd, "concurrent-a.txt", "a\n");
      yield* writeTextFile(cwd, "concurrent-b.txt", "b\n");
      yield* Effect.all(
        [
          driver.commit(cwd, "Commit A", "", { filePaths: ["concurrent-a.txt"] }),
          driver.commit(cwd, "Commit B", "", { filePaths: ["concurrent-b.txt"] }),
        ],
        { concurrency: "unbounded" },
      );
      const tracked = (yield* git(cwd, ["ls-tree", "-r", "--name-only", "HEAD"]))
        .split("\n")
        .filter(Boolean);
      assert.include(tracked, "concurrent-a.txt");
      assert.include(tracked, "concurrent-b.txt");

      // Previewing selected files during a merge must preserve MERGE_HEAD.
      const mergeCwd = yield* makeTmpDir("git-vcs-merge-preview-");
      const { initialBranch } = yield* initRepoWithCommit(mergeCwd);
      yield* git(mergeCwd, ["checkout", "-b", "merge-side"]);
      yield* writeTextFile(mergeCwd, "merge-side.txt", "side\n");
      yield* git(mergeCwd, ["add", "merge-side.txt"]);
      yield* git(mergeCwd, ["commit", "-m", "Side commit"]);
      yield* git(mergeCwd, ["checkout", initialBranch]);
      yield* git(mergeCwd, ["merge", "--no-ff", "--no-commit", "merge-side"]);
      const mergeHeadPath = pathService.join(mergeCwd, ".git", "MERGE_HEAD");
      assert.equal(yield* fileSystem.exists(mergeHeadPath), true);
      yield* driver.previewCommitContext(mergeCwd, ["merge-side.txt"]);
      assert.equal(yield* fileSystem.exists(mergeHeadPath), true);
    }).pipe(Effect.scoped, Effect.provide(TestLayer)),
);

it.effect(
  "reports exact Trace2 hook exit codes even when a failing pre-commit hook prints nothing",
  () =>
    Effect.gen(function* () {
      if (process.platform === "win32") {
        return;
      }
      const driver = yield* GitVcsDriver.GitVcsDriver;
      const fileSystem = yield* FileSystem.FileSystem;
      const pathService = yield* Path.Path;
      const cwd = yield* makeTmpDir("git-vcs-silent-hook-");
      yield* initRepoWithCommit(cwd);

      const hookPath = pathService.join(cwd, ".git", "hooks", "pre-commit");
      yield* fileSystem.writeFileString(hookPath, "#!/bin/sh\nexit 1\n");
      yield* fileSystem.chmod(hookPath, 0o755);

      yield* writeTextFile(cwd, "changed.txt", "updated\n");
      yield* git(cwd, ["add", "changed.txt"]);

      const startedHooks: string[] = [];
      const finishedHooks: Array<{ hookName: string; exitCode: number | null }> = [];
      const commitError = yield* driver
        .commit(cwd, "Should fail silently", "", {
          progress: {
            onHookStarted: (hookName) =>
              Effect.sync(() => {
                startedHooks.push(hookName);
              }),
            onHookFinished: ({ hookName, exitCode }) =>
              Effect.sync(() => {
                finishedHooks.push({ hookName, exitCode });
              }),
          },
        })
        .pipe(Effect.flip);

      assert.equal(commitError._tag, "GitCommandError");
      assert.deepStrictEqual(startedHooks, ["pre-commit"]);
      assert.deepStrictEqual(finishedHooks, [{ hookName: "pre-commit", exitCode: 1 }]);

      // Retrying with noVerify skips the hook and commits cleanly.
      const committed = yield* driver.commit(cwd, "Bypass silent hook", "", {
        noVerify: true,
      });
      assert.match(committed.commitSha, /^[0-9a-f]{40}$/u);
    }).pipe(Effect.scoped, Effect.provide(TestLayer)),
);

it.effect(
  "copies .worktreeinclude files by default and skips them when copyWorktreeInclude is false",
  () =>
    Effect.gen(function* () {
      const driver = yield* GitVcsDriver.GitVcsDriver;
      const fileSystem = yield* FileSystem.FileSystem;
      const pathService = yield* Path.Path;
      const cwd = yield* makeTmpDir("git-vcs-worktree-include-");
      const { initialBranch } = yield* initRepoWithCommit(cwd);

      yield* writeTextFile(cwd, ".gitignore", ".env\n");
      yield* writeTextFile(cwd, ".worktreeinclude", ".env\n");
      yield* git(cwd, ["add", ".gitignore", ".worktreeinclude"]);
      yield* git(cwd, ["commit", "-m", "Add worktreeinclude"]);
      yield* writeTextFile(cwd, ".env", "API_KEY=secret\n");

      const copied = yield* driver.createWorktree({
        cwd,
        path: null,
        refName: initialBranch,
        newRefName: "wt-include-on",
      });
      assert.equal(
        yield* fileSystem.readFileString(pathService.join(copied.worktree.path, ".env")),
        "API_KEY=secret\n",
      );

      const skipped = yield* driver.createWorktree({
        cwd,
        path: null,
        refName: initialBranch,
        newRefName: "wt-include-off",
        copyWorktreeInclude: false,
      });
      assert.equal(
        yield* fileSystem.exists(pathService.join(skipped.worktree.path, ".env")),
        false,
      );
    }).pipe(Effect.scoped, Effect.provide(TestLayer)),
);

it.effect(
  "keeps the created worktree and returns a warning when submodule initialization fails",
  () => {
    const settingsLayer = GitVcsDriver.layer.pipe(
      Layer.provideMerge(ServerSettingsService.layerTest({ worktreeSubmodules: "top-level" })),
      Layer.provideMerge(ServerConfigLayer),
      Layer.provideMerge(NodeServices.layer),
    );
    return Effect.gen(function* () {
      const driver = yield* GitVcsDriver.GitVcsDriver;
      const fileSystem = yield* FileSystem.FileSystem;
      const pathService = yield* Path.Path;
      const cwd = yield* makeTmpDir("git-vcs-submodules-");
      const { initialBranch } = yield* initRepoWithCommit(cwd);

      // Register a submodule pointing at a missing local repository so update fails deterministically.
      const subSource = yield* makeTmpDir("git-vcs-submodule-src-");
      yield* initRepoWithCommit(subSource);
      yield* git(cwd, [
        "-c",
        "protocol.file.allow=always",
        "submodule",
        "add",
        subSource,
        "deps/sub",
      ]);
      yield* git(cwd, ["commit", "-m", "Add submodule"]);

      // Removing the submodule origin makes submodule update fail in the new worktree.
      yield* fileSystem.remove(subSource, { recursive: true, force: true });

      const result = yield* driver.createWorktree({
        cwd,
        path: null,
        refName: initialBranch,
        newRefName: "wt-broken-submodule",
      });
      assert.equal(
        yield* fileSystem.exists(pathService.join(result.worktree.path, "README.md")),
        true,
      );
      assert.ok((result.warnings?.length ?? 0) > 0);
      assert.match(result.warnings?.[0] ?? "", /submodule/iu);
    }).pipe(Effect.scoped, Effect.provide(settingsLayer));
  },
);

it.effect("respects gitFetchPrune: false even when repository fetch.prune is enabled", () => {
  const noPruneLayer = GitVcsDriver.layer.pipe(
    Layer.provideMerge(ServerSettingsService.layerTest({ gitFetchPrune: false })),
    Layer.provideMerge(ServerConfigLayer),
    Layer.provideMerge(NodeServices.layer),
  );
  return Effect.gen(function* () {
    const driver = yield* GitVcsDriver.GitVcsDriver;
    const remoteDir = yield* makeTmpDir("git-vcs-no-prune-remote-");
    yield* git(remoteDir, ["init", "--bare"]);

    const repoDir = yield* makeTmpDir("git-vcs-no-prune-repo-");
    const { initialBranch } = yield* initRepoWithCommit(repoDir);
    yield* git(repoDir, ["remote", "add", "origin", remoteDir]);
    yield* git(repoDir, ["push", "-u", "origin", initialBranch]);
    yield* git(repoDir, ["checkout", "-b", "stale-remote"]);
    yield* writeTextFile(repoDir, "stale.txt", "stale\n");
    yield* git(repoDir, ["add", "stale.txt"]);
    yield* git(repoDir, ["commit", "-m", "Stale branch"]);
    yield* git(repoDir, ["push", "-u", "origin", "stale-remote"]);
    yield* git(repoDir, ["checkout", initialBranch]);

    // Turn on fetch.prune in repo config, then delete the remote branch.
    yield* git(repoDir, ["config", "fetch.prune", "true"]);
    yield* git(remoteDir, ["branch", "-D", "stale-remote"]);

    // Fetch via driver with gitFetchPrune: false must pass --no-prune and keep the remote ref.
    yield* driver.statusDetailsRemote(repoDir, { forceRefresh: true });
    const refsAfterNoPrune = yield* git(repoDir, [
      "for-each-ref",
      "--format=%(refname)",
      "refs/remotes/origin",
    ]);
    assert.include(refsAfterNoPrune, "refs/remotes/origin/stale-remote");
  }).pipe(Effect.scoped, Effect.provide(noPruneLayer));
});

it.effect(
  "creates worktrees in custom worktreesDirectory and tracks ownership via per-worktree admin marker",
  () =>
    Effect.gen(function* () {
      const customRoot = yield* makeTmpDir("git-vcs-custom-wt-root-");
      const settingsLayer = GitVcsDriver.layer.pipe(
        Layer.provideMerge(ServerSettingsService.layerTest({ worktreesDirectory: customRoot })),
        Layer.provideMerge(ServerConfigLayer),
        Layer.provideMerge(NodeServices.layer),
      );
      yield* Effect.gen(function* () {
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const pathService = yield* Path.Path;
        const fileSystem = yield* FileSystem.FileSystem;
        const repoDir = yield* makeTmpDir("git-vcs-custom-wt-repo-");
        const { initialBranch } = yield* initRepoWithCommit(repoDir);

        // User already has a manual worktree inside the same custom root.
        const manualWorktree = pathService.join(customRoot, "manual-user-wt");
        yield* git(repoDir, ["worktree", "add", "-b", "user/manual", manualWorktree]);

        // Threadlines creates a managed worktree inside customRoot.
        const created = yield* driver.createWorktree({
          cwd: repoDir,
          refName: initialBranch,
          newRefName: "feat/managed-custom",
          path: null,
        });
        assert.isTrue(created.worktree.path.startsWith(customRoot));

        // Working tree must remain completely clean (provenance lives in git admin dir).
        const status = yield* git(created.worktree.path, ["status", "--porcelain"]);
        assert.strictEqual(status, "");

        const listed = yield* driver.listWorktreeStatuses({ cwd: repoDir });
        const managedEntry = listed.worktrees.find((w) => w.refName === "feat/managed-custom");
        const manualEntry = listed.worktrees.find((w) => w.refName === "user/manual");
        assert.strictEqual(managedEntry?.managed, true);
        assert.strictEqual(manualEntry?.managed, false);

        // Manual worktree stays visible in "elsewhere" pickup scope; managed one stays hidden.
        const elsewhere = yield* driver.listWorktreeStatuses({ cwd: repoDir, scope: "elsewhere" });
        assert.deepStrictEqual(
          elsewhere.worktrees.map((w) => w.refName),
          ["user/manual"],
        );

        // Even if the managed worktree folder is deleted out of band, admin provenance persists.
        yield* fileSystem.remove(created.worktree.path, { recursive: true, force: true });
        const listedAfterMissing = yield* driver.listWorktreeStatuses({ cwd: repoDir });
        const missingManaged = listedAfterMissing.worktrees.find(
          (w) => w.refName === "feat/managed-custom",
        );
        assert.strictEqual(missingManaged?.missing, true);
        assert.strictEqual(missingManaged?.managed, true);
      }).pipe(Effect.scoped, Effect.provide(settingsLayer));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "saves recovery snapshots preserving staged, working-tree, binary, deleted, and .worktreeinclude policy",
  () => {
    const layer = GitVcsDriver.layer.pipe(
      Layer.provideMerge(ServerSettingsService.layerTest()),
      Layer.provideMerge(ServerConfigLayer),
      Layer.provideMerge(NodeServices.layer),
    );
    return Effect.gen(function* () {
      const driver = yield* GitVcsDriver.GitVcsDriver;
      const pathService = yield* Path.Path;
      const fileSystem = yield* FileSystem.FileSystem;
      const repoDir = yield* makeTmpDir("git-vcs-snapshot-repo-");
      const { initialBranch } = yield* initRepoWithCommit(repoDir);
      yield* git(repoDir, ["config", "core.longpaths", "false"]);
      yield* writeTextFile(repoDir, ".gitignore", ".env\n");
      yield* writeTextFile(repoDir, ".worktreeinclude", ".env\n");
      yield* writeTextFile(repoDir, "tracked.txt", "version-A\n");
      yield* writeTextFile(repoDir, "to-delete.txt", "goodbye\n");
      yield* git(repoDir, ["add", "."]);
      yield* git(repoDir, ["commit", "-m", "Add baseline files"]);
      yield* writeTextFile(repoDir, ".env", "SECRET_TOKEN=local-only\n");

      // Create a normal worktree (copyWorktreeInclude: true by default).
      const created = yield* driver.createWorktree({
        cwd: repoDir,
        refName: initialBranch,
        newRefName: "feat/recoverable",
        path: null,
      });
      const wtPath = created.worktree.path;
      assert.strictEqual(yield* fileSystem.exists(pathService.join(wtPath, ".env")), true);

      // Partially stage version B of tracked.txt, then edit disk to version C.
      yield* writeTextFile(wtPath, "tracked.txt", "version-B-staged\n");
      yield* git(wtPath, ["add", "tracked.txt"]);
      yield* writeTextFile(wtPath, "tracked.txt", "version-C-working\n");
      // Delete a tracked file, add a binary untracked file, and add a plain untracked file.
      yield* fileSystem.remove(pathService.join(wtPath, "to-delete.txt"));
      yield* writeTextFile(wtPath, "notes/new.txt", "brand new note\n");
      yield* writeTextFile(wtPath, deepNote, "unsaved draft\n");
      const binaryBytes = new Uint8Array([0, 1, 2, 255, 254, 128, 0, 42]);
      yield* fileSystem.writeFile(pathService.join(wtPath, "asset.bin"), binaryBytes);

      // Removing must save a snapshot without touching refs/stash.
      yield* driver.removeWorktree({ cwd: repoDir, path: wtPath, force: true });
      const stashList = yield* git(repoDir, ["stash", "list"]);
      assert.strictEqual(stashList, "");

      const { snapshots } = yield* driver.listWorktreeSnapshots({ cwd: repoDir });
      assert.strictEqual(snapshots.length, 1);
      const snapshot = snapshots[0]!;
      assert.strictEqual(snapshot.branch, "feat/recoverable");
      assert.strictEqual(snapshot.hasStagedChanges, true);
      assert.strictEqual(snapshot.hasWorkingTreeChanges, true);
      assert.strictEqual(snapshot.copyWorktreeInclude, true);
      assert.isTrue(snapshot.refName.startsWith("refs/threadlines/worktree-snapshots/"));

      // Snapshot commit must NOT contain gitignored .env.
      const snapshotTreeFiles = yield* git(repoDir, [
        "ls-tree",
        "-r",
        "--name-only",
        snapshot.commitSha,
      ]);
      assert.notInclude(snapshotTreeFiles, ".env");
      assert.include(snapshotTreeFiles, deepNote);

      // Pull-recovery ref under refs/threadlines/recovery/worktree/... must NEVER be deletable as a snapshot.
      const headSha = yield* git(repoDir, ["rev-parse", "HEAD"]);
      const pullRecoveryRef = "refs/threadlines/recovery/worktree/topic/abc";
      yield* git(repoDir, ["update-ref", pullRecoveryRef, headSha]);
      const badDelete = yield* driver
        .deleteWorktreeSnapshot({ cwd: repoDir, refName: pullRecoveryRef })
        .pipe(Effect.exit);
      assert.strictEqual(badDelete._tag, "Failure");

      // The checkout was recreated and deleted by hand since the snapshot.
      yield* git(repoDir, ["worktree", "add", wtPath, "feat/recoverable"]);
      yield* fileSystem.remove(wtPath, { recursive: true });
      const reconnect = yield* takeOtherWorktreeOffline(repoDir);

      // Restore the snapshot and verify BOTH index (B) and working tree (C) plus binary, delete, untracked, and .env!
      const restored = yield* driver.restoreWorktreeSnapshot({
        cwd: repoDir,
        refName: snapshot.refName,
      });
      assert.strictEqual(restored.worktree.refName, "feat/recoverable");
      assert.strictEqual(restored.restoredChanges, true);
      assert.strictEqual(restored.snapshotDeleted, true);
      yield* reconnect;

      const restoredPath = restored.worktree.path;
      const stagedTracked = yield* git(restoredPath, ["show", ":tracked.txt"]);
      assert.strictEqual(stagedTracked, "version-B-staged");
      const diskTracked = yield* fileSystem.readFileString(
        pathService.join(restoredPath, "tracked.txt"),
      );
      assert.strictEqual(diskTracked, "version-C-working\n");
      assert.strictEqual(
        yield* fileSystem.exists(pathService.join(restoredPath, "to-delete.txt")),
        false,
      );
      assert.strictEqual(
        yield* fileSystem.readFileString(pathService.join(restoredPath, "notes/new.txt")),
        "brand new note\n",
      );
      assert.strictEqual(
        yield* fileSystem.readFileString(pathService.join(restoredPath, deepNote)),
        "unsaved draft\n",
      );
      const restoredBinary = yield* fileSystem.readFile(
        pathService.join(restoredPath, "asset.bin"),
      );
      assert.deepStrictEqual(Array.from(restoredBinary), Array.from(binaryBytes));
      // Because copyWorktreeInclude was true on the original worktree, .env is restored too.
      assert.strictEqual(yield* fileSystem.exists(pathService.join(restoredPath, ".env")), true);

      // Verify PR worktree (copyWorktreeInclude: false) NEVER copies .env on restore!
      const prWorktree = yield* driver.createWorktree({
        cwd: repoDir,
        refName: initialBranch,
        newRefName: "pr/untrusted-1",
        path: null,
        copyWorktreeInclude: false,
      });
      assert.strictEqual(
        yield* fileSystem.exists(pathService.join(prWorktree.worktree.path, ".env")),
        false,
      );
      yield* writeTextFile(prWorktree.worktree.path, "pr-note.txt", "review note\n");
      yield* driver.removeWorktree({ cwd: repoDir, path: prWorktree.worktree.path, force: true });
      const prSnapshots = (yield* driver.listWorktreeSnapshots({ cwd: repoDir })).snapshots;
      const prSnap = prSnapshots.find((s) => s.branch === "pr/untrusted-1");
      assert.ok(prSnap);
      assert.strictEqual(prSnap!.copyWorktreeInclude, false);
      const prRestored = yield* driver.restoreWorktreeSnapshot({
        cwd: repoDir,
        refName: prSnap!.refName,
      });
      assert.strictEqual(
        yield* fileSystem.exists(pathService.join(prRestored.worktree.path, ".env")),
        false,
      );
      assert.strictEqual(
        yield* fileSystem.readFileString(pathService.join(prRestored.worktree.path, "pr-note.txt")),
        "review note\n",
      );
    }).pipe(Effect.scoped, Effect.provide(layer));
  },
);

it.effect(
  "restores detached-HEAD, moved-branch, and unborn-repo worktree snapshots cleanly",
  () => {
    const layer = GitVcsDriver.layer.pipe(
      Layer.provideMerge(ServerSettingsService.layerTest()),
      Layer.provideMerge(ServerConfigLayer),
      Layer.provideMerge(NodeServices.layer),
    );
    return Effect.gen(function* () {
      const driver = yield* GitVcsDriver.GitVcsDriver;
      const pathService = yield* Path.Path;
      const fileSystem = yield* FileSystem.FileSystem;

      // 1. Detached HEAD + moved branch
      const repoDir = yield* makeTmpDir("git-vcs-detached-snap-");
      const { initialBranch } = yield* initRepoWithCommit(repoDir);
      const created = yield* driver.createWorktree({
        cwd: repoDir,
        refName: initialBranch,
        newRefName: "feat/will-detach",
        path: null,
      });
      yield* git(created.worktree.path, ["checkout", "--detach", "HEAD"]);
      yield* writeTextFile(created.worktree.path, "detached.txt", "detached commit\n");
      yield* git(created.worktree.path, ["add", "detached.txt"]);
      yield* git(created.worktree.path, ["commit", "-m", "Detached commit"]);
      const detachedSha = yield* git(created.worktree.path, ["rev-parse", "HEAD"]);
      yield* driver.removeWorktree({ cwd: repoDir, path: created.worktree.path, force: true });

      const detachedSnap = (yield* driver.listWorktreeSnapshots({ cwd: repoDir })).snapshots[0];
      assert.ok(detachedSnap);
      assert.strictEqual(detachedSnap!.branch, null);
      assert.strictEqual(detachedSnap!.headSha, detachedSha);

      const restoredDetached = yield* driver.restoreWorktreeSnapshot({
        cwd: repoDir,
        refName: detachedSnap!.refName,
      });
      assert.strictEqual(
        yield* git(restoredDetached.worktree.path, ["rev-parse", "HEAD"]),
        detachedSha,
      );

      // 2. Unborn worktree snapshot & restore (--orphan)
      const unbornRepo = yield* makeTmpDir("git-vcs-unborn-snap-");
      yield* git(unbornRepo, ["init"]);
      yield* git(unbornRepo, ["config", "core.autocrlf", "false"]);
      const orphanPath = pathService.join(yield* makeTmpDir("git-vcs-unborn-wt-"), "orphan-wt");
      yield* git(unbornRepo, ["worktree", "add", "--orphan", "-b", "draft-init", orphanPath]);
      yield* writeTextFile(orphanPath, "draft.txt", "before first commit\n");
      yield* driver.removeWorktree({ cwd: unbornRepo, path: orphanPath, force: true });

      const unbornSnap = (yield* driver.listWorktreeSnapshots({ cwd: unbornRepo })).snapshots[0];
      assert.ok(unbornSnap);
      assert.strictEqual(unbornSnap!.headSha, null);
      assert.strictEqual(unbornSnap!.branch, "draft-init");

      const restoredUnborn = yield* driver.restoreWorktreeSnapshot({
        cwd: unbornRepo,
        refName: unbornSnap!.refName,
      });
      assert.strictEqual(
        yield* fileSystem.readFileString(
          pathService.join(restoredUnborn.worktree.path, "draft.txt"),
        ),
        "before first commit\n",
      );
    }).pipe(Effect.scoped, Effect.provide(layer));
  },
);

it.effect("restores a snapshot without taking its branch from an offline worktree", () =>
  Effect.gen(function* () {
    const driver = yield* GitVcsDriver.GitVcsDriver;
    const path = yield* Path.Path;
    const fs = yield* FileSystem.FileSystem;
    const cwd = yield* makeTmpDir();
    const { initialBranch } = yield* initRepoWithCommit(cwd);
    const wtPath = path.join(yield* makeTmpDir(), "wt");
    const saveSnapshot = Effect.gen(function* () {
      yield* writeTextFile(wtPath, "saved.txt", "saved");
      yield* driver.removeWorktree({ cwd, path: wtPath, force: true });
      return (yield* driver.listWorktreeSnapshots({ cwd })).snapshots[0]!.refName;
    });

    // The branch was checked out again on a drive that is now away.
    yield* driver.createWorktree({
      cwd,
      path: wtPath,
      refName: initialBranch,
      newRefName: "other",
    });
    const heldElsewhere = yield* saveSnapshot;
    const reconnect = yield* takeOtherWorktreeOffline(cwd, ["other"]);
    const beside = yield* driver.restoreWorktreeSnapshot({ cwd, refName: heldElsewhere });
    assert.equal(beside.worktree.refName, "feature/other-restored");
    assert.equal(yield* fs.readFileString(path.join(wtPath, "saved.txt")), "saved");

    // Leftovers of a half-deleted checkout keep the folder, not the branch.
    const halfDeleted = yield* saveSnapshot;
    yield* git(cwd, ["worktree", "add", wtPath, "feature/other-restored"]);
    yield* fs.remove(path.join(wtPath, ".git"));
    const moved = yield* driver.restoreWorktreeSnapshot({ cwd, refName: halfDeleted });
    assert.equal(moved.worktree.refName, "feature/other-restored");
    assert.notEqual(moved.worktree.path, beside.worktree.path);
    yield* reconnect;
  }).pipe(Effect.scoped, Effect.provide(TestLayer)),
);

it.effect("refuses removeWorktree with snapshot when a submodule has dirty local edits", () => {
  const layer = GitVcsDriver.layer.pipe(
    Layer.provideMerge(ServerSettingsService.layerTest({ worktreeSubmodules: "top-level" })),
    Layer.provideMerge(ServerConfigLayer),
    Layer.provideMerge(NodeServices.layer),
  );
  return Effect.gen(function* () {
    const driver = yield* GitVcsDriver.GitVcsDriver;
    const pathService = yield* Path.Path;
    const subSource = yield* makeTmpDir("git-vcs-dirty-sub-src-");
    yield* initRepoWithCommit(subSource);
    const repoDir = yield* makeTmpDir("git-vcs-dirty-sub-repo-");
    const { initialBranch } = yield* initRepoWithCommit(repoDir);
    yield* git(repoDir, [
      "-c",
      "protocol.file.allow=always",
      "submodule",
      "add",
      subSource,
      "deps/sub",
    ]);
    yield* git(repoDir, ["commit", "-m", "Add submodule"]);

    const created = yield* driver.createWorktree({
      cwd: repoDir,
      refName: initialBranch,
      newRefName: "feat/dirty-sub",
      path: null,
    });
    // Git 2.38+ blocks file:// submodule clones by default unless explicitly enabled.
    yield* git(created.worktree.path, [
      "-c",
      "protocol.file.allow=always",
      "submodule",
      "update",
      "--init",
    ]);
    yield* writeTextFile(
      pathService.join(created.worktree.path, "deps/sub"),
      "dirty.txt",
      "unsaved submodule edit\n",
    );

    const exit = yield* driver
      .removeWorktree({ cwd: repoDir, path: created.worktree.path, force: true })
      .pipe(Effect.exit);
    assert.strictEqual(exit._tag, "Failure");
  }).pipe(Effect.scoped, Effect.provide(layer));
});

it.effect(
  "transfers changes between local and worktree in both directions preserving staged state, binary bytes, and gitignored files",
  () => {
    const layer = GitVcsDriver.layer.pipe(
      Layer.provideMerge(ServerSettingsService.layerTest({ sourceControlBranchPrefix: "will/" })),
      Layer.provideMerge(ServerConfigLayer),
      Layer.provideMerge(NodeServices.layer),
    );
    return Effect.gen(function* () {
      const driver = yield* GitVcsDriver.GitVcsDriver;
      const pathService = yield* Path.Path;
      const fileSystem = yield* FileSystem.FileSystem;
      const repoDir = yield* makeTmpDir("git-vcs-handoff-repo-");
      const { initialBranch } = yield* initRepoWithCommit(repoDir);
      yield* writeTextFile(repoDir, ".gitignore", ".env\n");
      yield* writeTextFile(repoDir, ".worktreeinclude", ".env\n");
      yield* writeTextFile(repoDir, "app.ts", "export const v = 1;\n");
      yield* writeTextFile(repoDir, "remove-me.txt", "bye\n");
      yield* git(repoDir, ["add", "."]);
      yield* git(repoDir, ["commit", "-m", "Baseline"]);
      yield* writeTextFile(repoDir, ".env", "API_KEY=keep-me\n");

      // 1. Local -> New Worktree (move): partially staged + deleted + binary + untracked + gitignored .env
      yield* writeTextFile(repoDir, "app.ts", "export const v = 2;\n");
      yield* git(repoDir, ["add", "app.ts"]);
      yield* writeTextFile(repoDir, "app.ts", "export const v = 3;\n");
      yield* fileSystem.remove(pathService.join(repoDir, "remove-me.txt"));
      yield* writeTextFile(repoDir, "untracked/hello.txt", "hello\n");
      const rawBytes = new Uint8Array([0x80, 0x81, 0x00, 0xff, 0xfe]);
      yield* fileSystem.writeFile(pathService.join(repoDir, "raw.bin"), rawBytes);

      const moveToWt = yield* driver.handoffCheckout({
        cwd: repoDir,
        projectCwd: repoDir,
        direction: "local-to-worktree",
        mode: "move",
      });
      assert.isTrue(moveToWt.targetBranch?.startsWith("will/") ?? false);
      assert.isNotNull(moveToWt.snapshotRef);
      assert.strictEqual(moveToWt.transferredFileCount, 4);

      // Local must be clean of transferred changes while keeping gitignored .env intact!
      assert.strictEqual(yield* git(repoDir, ["status", "--porcelain"]), "");
      assert.strictEqual(
        yield* fileSystem.readFileString(pathService.join(repoDir, ".env")),
        "API_KEY=keep-me\n",
      );

      // New worktree must hold exact staged (2) + disk (3) + deleted + untracked + binary + .env!
      const wtPath = moveToWt.targetPath;
      assert.strictEqual(yield* git(wtPath, ["show", ":app.ts"]), "export const v = 2;");
      assert.strictEqual(
        yield* fileSystem.readFileString(pathService.join(wtPath, "app.ts")),
        "export const v = 3;\n",
      );
      assert.strictEqual(
        yield* fileSystem.exists(pathService.join(wtPath, "remove-me.txt")),
        false,
      );
      assert.strictEqual(
        yield* fileSystem.readFileString(pathService.join(wtPath, "untracked/hello.txt")),
        "hello\n",
      );
      assert.deepStrictEqual(
        Array.from(yield* fileSystem.readFile(pathService.join(wtPath, "raw.bin"))),
        Array.from(rawBytes),
      );
      assert.strictEqual(
        yield* fileSystem.readFileString(pathService.join(wtPath, ".env")),
        "API_KEY=keep-me\n",
      );

      // 2. Worktree -> Local refused when Local is dirty (zero mutation).
      yield* writeTextFile(repoDir, "dirty-local.txt", "dirty\n");
      const dirtyRefusal = yield* driver
        .handoffCheckout({
          cwd: wtPath,
          projectCwd: repoDir,
          direction: "worktree-to-local",
          mode: "copy",
        })
        .pipe(Effect.exit);
      assert.strictEqual(dirtyRefusal._tag, "Failure");
      yield* fileSystem.remove(pathService.join(repoDir, "dirty-local.txt"));

      // 3. Worktree -> Local (different commit) refuses partially staged overlapping file cleanly!
      yield* writeTextFile(repoDir, "other.txt", "local commit\n");
      yield* git(repoDir, ["add", "other.txt"]);
      yield* git(repoDir, ["commit", "-m", "Advance local"]);
      const mixedRefusal = yield* driver
        .handoffCheckout({
          cwd: wtPath,
          projectCwd: repoDir,
          direction: "worktree-to-local",
          mode: "copy",
        })
        .pipe(Effect.exit);
      assert.strictEqual(mixedRefusal._tag, "Failure");
      assert.strictEqual(yield* git(repoDir, ["status", "--porcelain"]), "");

      // Unstage app.ts in worktree so all changes are unstaged, then Move to Local on different commit!
      yield* git(wtPath, ["reset", "HEAD", "--", "app.ts"]);
      const moveToLocal = yield* driver.handoffCheckout({
        cwd: wtPath,
        projectCwd: repoDir,
        direction: "worktree-to-local",
        mode: "move",
      });
      assert.strictEqual(moveToLocal.targetBranch, initialBranch);
      assert.isNotNull(moveToLocal.snapshotRef);

      // Local receives all edits including binary bytes; worktree is cleaned while keeping its .env!
      assert.strictEqual(
        yield* fileSystem.readFileString(pathService.join(repoDir, "app.ts")),
        "export const v = 3;\n",
      );
      assert.strictEqual(
        yield* fileSystem.exists(pathService.join(repoDir, "remove-me.txt")),
        false,
      );
      assert.deepStrictEqual(
        Array.from(yield* fileSystem.readFile(pathService.join(repoDir, "raw.bin"))),
        Array.from(rawBytes),
      );
      assert.strictEqual(yield* git(wtPath, ["status", "--porcelain"]), "");
      assert.strictEqual(
        yield* fileSystem.readFileString(pathService.join(wtPath, ".env")),
        "API_KEY=keep-me\n",
      );
    }).pipe(Effect.scoped, Effect.provide(layer));
  },
);

it.effect(
  "preserves force-added ignored edits, respects git rm --cached on ignored files, and resolves relative removeWorktree paths",
  () => {
    const layer = GitVcsDriver.layer.pipe(
      Layer.provideMerge(ServerSettingsService.layerTest()),
      Layer.provideMerge(ServerConfigLayer),
      Layer.provideMerge(NodeServices.layer),
    );
    return Effect.gen(function* () {
      const driver = yield* GitVcsDriver.GitVcsDriver;
      const pathService = yield* Path.Path;
      const fileSystem = yield* FileSystem.FileSystem;
      const repoDir = yield* makeTmpDir("git-vcs-index-seed-repo-");
      const { initialBranch } = yield* initRepoWithCommit(repoDir);
      yield* writeTextFile(repoDir, ".gitignore", "*.secret\nforced.log\n");
      yield* writeTextFile(repoDir, "kept.secret", "tracked-secret\n");
      yield* git(repoDir, ["add", ".gitignore"]);
      yield* git(repoDir, ["add", "-f", "kept.secret"]);
      yield* git(repoDir, ["commit", "-m", "Add gitignore and tracked secret"]);

      const created = yield* driver.createWorktree({
        cwd: repoDir,
        refName: initialBranch,
        newRefName: "feat/index-seed",
        path: null,
      });
      const wtPath = created.worktree.path;

      // Force-add an ignored file, then edit it further on disk.
      yield* writeTextFile(wtPath, "forced.log", "staged-ignored\n");
      yield* git(wtPath, ["add", "-f", "forced.log"]);
      yield* writeTextFile(wtPath, "forced.log", "disk-ignored\n");
      // Untrack an ignored secret from the index while leaving it on disk.
      yield* git(wtPath, ["rm", "--cached", "kept.secret"]);

      // Remove using a relative path from repoDir to verify path resolution.
      const relativeWtPath = pathService.relative(repoDir, wtPath);
      yield* driver.removeWorktree({
        cwd: repoDir,
        path: relativeWtPath,
        force: true,
      });

      const { snapshots } = yield* driver.listWorktreeSnapshots({ cwd: repoDir });
      assert.strictEqual(snapshots.length, 1);
      const restored = yield* driver.restoreWorktreeSnapshot({
        cwd: repoDir,
        refName: snapshots[0]!.refName,
      });

      assert.strictEqual(
        yield* git(restored.worktree.path, ["show", ":forced.log"]),
        "staged-ignored",
      );
      assert.strictEqual(
        yield* fileSystem.readFileString(pathService.join(restored.worktree.path, "forced.log")),
        "disk-ignored\n",
      );
      assert.strictEqual(yield* git(restored.worktree.path, ["ls-files", "kept.secret"]), "");
      assert.strictEqual(
        yield* fileSystem.exists(pathService.join(restored.worktree.path, "kept.secret")),
        false,
      );
    }).pipe(Effect.scoped, Effect.provide(layer));
  },
);

it.effect(
  "refuses removeWorktree on embedded Git repos and ignores unverified snapshot path and include trailers",
  () => {
    const layer = GitVcsDriver.layer.pipe(
      Layer.provideMerge(ServerSettingsService.layerTest()),
      Layer.provideMerge(ServerConfigLayer),
      Layer.provideMerge(NodeServices.layer),
    );
    return Effect.gen(function* () {
      const driver = yield* GitVcsDriver.GitVcsDriver;
      const pathService = yield* Path.Path;
      const fileSystem = yield* FileSystem.FileSystem;
      const repoDir = yield* makeTmpDir("git-vcs-embedded-forged-repo-");
      const outsideDir = yield* makeTmpDir("git-vcs-forged-outside-");
      const { initialBranch } = yield* initRepoWithCommit(repoDir);
      yield* writeTextFile(repoDir, ".gitignore", ".env\n");
      yield* writeTextFile(repoDir, ".worktreeinclude", ".env\n");
      yield* git(repoDir, ["add", "."]);
      yield* git(repoDir, ["commit", "-m", "Add worktreeinclude"]);
      yield* writeTextFile(repoDir, ".env", "TOP_SECRET=do-not-leak\n");

      // 1. Untracked embedded Git repository must refuse removal rather than destroy its .git DB.
      const created = yield* driver.createWorktree({
        cwd: repoDir,
        refName: initialBranch,
        newRefName: "feat/embedded-repo",
        path: null,
      });
      const nestedRepoDir = pathService.join(created.worktree.path, "nested-repo");
      yield* fileSystem.makeDirectory(nestedRepoDir, { recursive: true });
      yield* initRepoWithCommit(nestedRepoDir);
      yield* writeTextFile(nestedRepoDir, "wip.txt", "nested work\n");

      const removeExit = yield* driver
        .removeWorktree({ cwd: repoDir, path: created.worktree.path, force: true })
        .pipe(Effect.exit);
      assert.strictEqual(removeExit._tag, "Failure");
      assert.strictEqual(
        yield* fileSystem.exists(pathService.join(nestedRepoDir, "wip.txt")),
        true,
      );

      // 2. Unverified/forged snapshot ref (absent from local provenance store) must
      // never reuse its trailer path or copy `.worktreeinclude` secrets.
      const headSha = yield* git(repoDir, ["rev-parse", "HEAD"]);
      const headTree = yield* git(repoDir, ["rev-parse", "HEAD^{tree}"]);
      const forgedPath = pathService.join(outsideDir, "forged-target");
      const forgedMessage = [
        "Threadlines worktree recovery snapshot",
        "",
        "Threadlines-Snapshot-Version: 1",
        "Threadlines-Snapshot-Id: forged-id",
        `Threadlines-Worktree-Path: ${forgedPath}`,
        "Threadlines-Branch: feat/forged",
        `Threadlines-Head-Sha: ${headSha}`,
        `Threadlines-Working-Tree: ${headTree}`,
        "Threadlines-Index-Tree: ",
        "Threadlines-Index-Commit: ",
        "Threadlines-Has-Working-Tree-Changes: false",
        "Threadlines-Has-Staged-Changes: false",
        "Threadlines-Changed-Files: 0",
        "Threadlines-Captured-At: 2026-12-06T12:00:00.000Z",
        "Threadlines-Copy-Worktree-Include: true",
      ].join("\n");
      const forgedCommit = yield* git(repoDir, [
        "commit-tree",
        headTree,
        "-p",
        headSha,
        "-m",
        forgedMessage,
      ]);
      const forgedRef = "refs/threadlines/worktree-snapshots/forged/20261206120000-forgedid";
      yield* git(repoDir, ["update-ref", forgedRef, forgedCommit]);

      const listed = yield* driver.listWorktreeSnapshots({ cwd: repoDir });
      const listedForged = listed.snapshots.find((entry) => entry.refName === forgedRef);
      assert.isDefined(listedForged);
      assert.strictEqual(listedForged.copyWorktreeInclude, false);

      const restored = yield* driver.restoreWorktreeSnapshot({
        cwd: repoDir,
        refName: forgedRef,
      });
      assert.notStrictEqual(restored.worktree.path, forgedPath);
      assert.strictEqual(yield* fileSystem.exists(forgedPath), false);
      assert.strictEqual(
        yield* fileSystem.exists(pathService.join(restored.worktree.path, ".env")),
        false,
      );
    }).pipe(Effect.scoped, Effect.provide(layer));
  },
);

it.effect(
  "classifies linked worktrees on the default branch accurately, marks bare roots as isRoot, and respects dirty submodules even when diff.ignoreSubmodules=all",
  () =>
    Effect.gen(function* () {
      const driver = yield* GitVcsDriver.GitVcsDriver;
      const pathService = yield* Path.Path;

      // 1. Repo with `main` (default) and a stale `master` branch; linked worktree on `main`.
      const repoDir = yield* makeTmpDir("git-vcs-default-wt-");
      yield* git(repoDir, ["init", "-b", "main"]);
      yield* git(repoDir, ["config", "user.email", "test@example.com"]);
      yield* git(repoDir, ["config", "user.name", "Test"]);
      yield* writeTextFile(repoDir, "a.txt", "v1\n");
      yield* git(repoDir, ["add", "."]);
      yield* git(repoDir, ["commit", "-m", "initial"]);
      yield* git(repoDir, ["branch", "master"]);
      yield* writeTextFile(repoDir, "a.txt", "v2\n");
      yield* git(repoDir, ["add", "."]);
      yield* git(repoDir, ["commit", "-m", "advance main"]);
      // Move root checkout onto a feature branch so a linked worktree can hold `main`.
      yield* git(repoDir, ["checkout", "-b", "root-feature"]);
      const mainWtPath = pathService.join(yield* makeTmpDir("git-vcs-default-wt-out-"), "wt-main");
      yield* git(repoDir, ["worktree", "add", mainWtPath, "main"]);

      // Also verify `gh-merge-base` is reported as baseBranchName.
      yield* git(repoDir, ["branch", "develop", "main"]);
      const devFeatPath = pathService.join(
        yield* makeTmpDir("git-vcs-default-wt-out-"),
        "wt-dev-feat",
      );
      yield* git(repoDir, ["worktree", "add", "-b", "feat/on-dev", devFeatPath, "develop"]);
      yield* writeTextFile(devFeatPath, "dev.txt", "work\n");
      yield* git(devFeatPath, ["add", "."]);
      yield* git(devFeatPath, ["commit", "-m", "dev feature commit"]);
      yield* git(repoDir, ["config", "branch.feat/on-dev.gh-merge-base", "develop"]);

      const listed = yield* driver.listWorktreeStatuses({ cwd: repoDir });
      const mainWt = listed.worktrees.find((wt) => wt.refName === "main");
      assert.isDefined(mainWt);
      assert.strictEqual(mainWt.isRoot, false);
      assert.strictEqual(mainWt.unmergedCommitCount, 0);
      assert.strictEqual(mainWt.baseBranchName, "main");
      assert.strictEqual(mainWt.prunable, false);

      const devFeatWt = listed.worktrees.find((wt) => wt.refName === "feat/on-dev");
      assert.isDefined(devFeatWt);
      assert.strictEqual(devFeatWt.unmergedCommitCount, 1);
      assert.strictEqual(devFeatWt.baseBranchName, "develop");

      // 2. Bare repo with linked worktree marks the bare entry as isRoot.
      const bareDir = yield* makeTmpDir("git-vcs-bare-");
      yield* git(bareDir, ["clone", "--bare", repoDir, bareDir]);
      const bareWtPath = pathService.join(yield* makeTmpDir("git-vcs-bare-wt-"), "wt-from-bare");
      yield* git(bareDir, ["worktree", "add", bareWtPath, "main"]);
      const bareListed = yield* driver.listWorktreeStatuses({ cwd: bareWtPath });
      const bareRootEntry = bareListed.worktrees.find((wt) => wt.isRoot);
      const bareChildEntry = bareListed.worktrees.find((wt) => !wt.isRoot);
      assert.isDefined(bareRootEntry);
      assert.isDefined(bareChildEntry);
      assert.strictEqual(bareChildEntry.refName, "main");

      // 3. Dirty submodule is still reported dirty when diff.ignoreSubmodules = all.
      const subSource = yield* makeTmpDir("git-vcs-sub-src-");
      yield* initRepoWithCommit(subSource);
      const subRepo = yield* makeTmpDir("git-vcs-sub-repo-");
      yield* initRepoWithCommit(subRepo);
      yield* git(subRepo, [
        "-c",
        "protocol.file.allow=always",
        "submodule",
        "add",
        subSource,
        "libs/sub",
      ]);
      yield* git(subRepo, ["commit", "-m", "Add submodule"]);
      yield* git(subRepo, ["config", "diff.ignoreSubmodules", "all"]);
      const subWtPath = pathService.join(yield* makeTmpDir("git-vcs-sub-wt-"), "wt-sub");
      yield* git(subRepo, ["worktree", "add", "-b", "feat/sub", subWtPath]);
      yield* git(subWtPath, ["-c", "protocol.file.allow=always", "submodule", "update", "--init"]);
      yield* writeTextFile(pathService.join(subWtPath, "libs/sub"), "dirty.txt", "local\n");
      const subListed = yield* driver.listWorktreeStatuses({ cwd: subRepo });
      const subWt = subListed.worktrees.find((wt) => wt.refName === "feat/sub");
      assert.isDefined(subWt);
      assert.strictEqual(subWt.dirty, true);
    }).pipe(Effect.scoped, Effect.provide(TestLayer)),
);

it.effect(
  "prunes only the targeted broken worktree without touching unrelated prunable registrations or unmanaged replacement folders",
  () =>
    Effect.gen(function* () {
      const cwd = yield* makeTmpDir("git-vcs-targeted-prune-");
      const { initialBranch } = yield* initRepoWithCommit(cwd);
      const pathService = yield* Path.Path;
      const fileSystem = yield* FileSystem.FileSystem;
      const driver = yield* GitVcsDriver.GitVcsDriver;

      const brokenManagedPath = pathService.join(
        yield* makeTmpDir("git-vcs-targeted-wt-"),
        "broken-managed",
      );
      const unrelatedMissingPath = pathService.join(
        yield* makeTmpDir("git-vcs-targeted-wt-"),
        "unrelated-missing",
      );
      const replacedExternalPath = pathService.join(
        yield* makeTmpDir("git-vcs-targeted-wt-"),
        "replaced-external",
      );

      yield* driver.createWorktree({
        cwd,
        path: brokenManagedPath,
        refName: initialBranch,
        newRefName: "feat/broken-managed",
      });
      yield* git(cwd, ["worktree", "add", "-b", "feat/unrelated-missing", unrelatedMissingPath]);
      yield* git(cwd, ["worktree", "add", "-b", "feat/replaced-external", replacedExternalPath]);

      // Break the managed worktree (.git deleted), delete unrelatedMissingPath,
      // and replace replacedExternalPath with an unrelated plain directory.
      yield* fileSystem.remove(pathService.join(brokenManagedPath, ".git"));
      yield* fileSystem.remove(unrelatedMissingPath, { recursive: true, force: true });
      yield* fileSystem.remove(replacedExternalPath, { recursive: true, force: true });
      yield* writeTextFile(replacedExternalPath, "keep-me.txt", "important user data\n");

      // Removing brokenManagedPath deletes its leftovers and registration,
      // while leaving unrelatedMissingPath's registration untouched.
      yield* driver.removeWorktree({ cwd, path: brokenManagedPath, force: true });
      assert.strictEqual(yield* fileSystem.exists(brokenManagedPath), false);
      const afterFirst = yield* git(cwd, ["worktree", "list", "--porcelain"]);
      assert.notMatch(afterFirst, /broken-managed/u);
      assert.match(afterFirst, /unrelated-missing/u);

      // Removing replacedExternalPath drops only the dead registration and does
      // not erase the unrelated replacement folder on disk.
      yield* driver.removeWorktree({ cwd, path: replacedExternalPath, force: true });
      assert.strictEqual(
        yield* fileSystem.exists(pathService.join(replacedExternalPath, "keep-me.txt")),
        true,
      );
      const afterSecond = yield* git(cwd, ["worktree", "list", "--porcelain"]);
      assert.notMatch(afterSecond, /replaced-external/u);
      assert.match(afterSecond, /unrelated-missing/u);
    }).pipe(Effect.scoped, Effect.provide(TestLayer)),
);

it.effect(
  "captures assume-unchanged edits in recovery snapshots, avoids phantom snapshots on locked worktrees, and safely deletes verified shipped branches",
  () =>
    Effect.gen(function* () {
      const cwd = yield* makeTmpDir("git-vcs-cleanup-safety-");
      const { initialBranch } = yield* initRepoWithCommit(cwd);
      const pathService = yield* Path.Path;
      const fileSystem = yield* FileSystem.FileSystem;
      const driver = yield* GitVcsDriver.GitVcsDriver;

      // 1. Locally edited file marked --assume-unchanged must NOT hit clean fast path.
      const assumePath = pathService.join(yield* makeTmpDir("git-vcs-wt-"), "assume-unchanged");
      yield* driver.createWorktree({
        cwd,
        path: assumePath,
        refName: initialBranch,
        newRefName: "feat/assume",
      });
      yield* git(assumePath, ["update-index", "--assume-unchanged", "README.md"]);
      yield* writeTextFile(assumePath, "README.md", "hidden local edit\n");
      yield* driver.removeWorktree({ cwd, path: assumePath, force: true });
      const assumeSnaps = yield* driver.listWorktreeSnapshots({ cwd });
      const assumeSnap = assumeSnaps.snapshots.find((entry) => entry.branch === "feat/assume");
      assert.isDefined(assumeSnap);
      const restoredAssume = yield* driver.restoreWorktreeSnapshot({
        cwd,
        refName: assumeSnap.refName,
      });
      assert.strictEqual(
        yield* fileSystem.readFileString(
          pathService.join(restoredAssume.worktree.path, "README.md"),
        ),
        "hidden local edit\n",
      );

      // 2. Locked dirty worktree fails fast without creating a phantom recovery snapshot.
      const lockedDirtyPath = pathService.join(yield* makeTmpDir("git-vcs-wt-"), "locked-dirty");
      yield* driver.createWorktree({
        cwd,
        path: lockedDirtyPath,
        refName: initialBranch,
        newRefName: "feat/locked-dirty",
      });
      yield* writeTextFile(lockedDirtyPath, "unsaved.txt", "draft\n");
      yield* git(cwd, ["worktree", "lock", "--reason", "agent", lockedDirtyPath]);
      const lockedErr = yield* driver
        .removeWorktree({ cwd, path: lockedDirtyPath, force: true })
        .pipe(Effect.flip);
      assert.match(lockedErr.detail, /locked working tree/iu);
      const snapsAfterLocked = yield* driver.listWorktreeSnapshots({ cwd });
      assert.isUndefined(
        snapsAfterLocked.snapshots.find((entry) => entry.branch === "feat/locked-dirty"),
      );
      yield* driver.removeWorktree({
        cwd,
        path: lockedDirtyPath,
        force: true,
        unlock: true,
        saveSnapshot: false,
      });

      // 3. deleteBranchName deletes a squash-merged branch, but refuses unshipped,
      // mismatched, or default branches (even with gh-merge-base set).
      const squashPath = pathService.join(yield* makeTmpDir("git-vcs-wt-"), "squash-shipped");
      yield* driver.createWorktree({
        cwd,
        path: squashPath,
        refName: initialBranch,
        newRefName: "feat/squash-shipped",
      });
      yield* writeTextFile(squashPath, "shipped.txt", "done\n");
      yield* git(squashPath, ["add", "."]);
      yield* git(squashPath, ["commit", "-m", "squash commit"]);
      yield* writeTextFile(cwd, "shipped.txt", "done\n");
      yield* git(cwd, ["add", "."]);
      yield* git(cwd, ["commit", "-m", "squash merged onto default"]);

      yield* driver.removeWorktree({
        cwd,
        path: squashPath,
        force: true,
        deleteBranchName: "feat/squash-shipped",
      });
      assert.strictEqual(
        yield* driver.branchExists({ cwd, branchName: "feat/squash-shipped" }),
        false,
      );

      // Unshipped branch is kept even when deleteBranchName matches.
      const unshippedPath = pathService.join(yield* makeTmpDir("git-vcs-wt-"), "unshipped");
      yield* driver.createWorktree({
        cwd,
        path: unshippedPath,
        refName: initialBranch,
        newRefName: "feat/unshipped",
      });
      yield* writeTextFile(unshippedPath, "wip.txt", "not shipped\n");
      yield* git(unshippedPath, ["add", "."]);
      yield* git(unshippedPath, ["commit", "-m", "unshipped work"]);
      yield* driver.removeWorktree({
        cwd,
        path: unshippedPath,
        force: true,
        deleteBranchName: "feat/unshipped",
      });
      assert.strictEqual(yield* driver.branchExists({ cwd, branchName: "feat/unshipped" }), true);

      // Default branch is never deleted even if gh-merge-base points at a branch containing it.
      yield* git(cwd, ["checkout", "-b", "release"]);
      yield* git(cwd, ["config", `branch.${initialBranch}.gh-merge-base`, "release"]);
      const defaultWtPath = pathService.join(yield* makeTmpDir("git-vcs-wt-"), "default-wt");
      yield* git(cwd, ["worktree", "add", defaultWtPath, initialBranch]);
      // Even with a stale gh-merge-base on the default branch, classification reports 0 on itself.
      const defaultStatus = (yield* driver.listWorktreeStatuses({ cwd })).worktrees.find(
        (wt) => wt.refName === initialBranch,
      );
      assert.isDefined(defaultStatus);
      assert.strictEqual(defaultStatus.unmergedCommitCount, 0);
      assert.strictEqual(defaultStatus.baseBranchName, initialBranch);

      yield* driver.removeWorktree({
        cwd,
        path: defaultWtPath,
        force: true,
        deleteBranchName: initialBranch,
      });
      assert.strictEqual(yield* driver.branchExists({ cwd, branchName: initialBranch }), true);

      // 4. Moving a Threadlines-created worktree away and placing a new folder at its old path
      // drops only the dead registration and never deletes the replacement folder.
      const managedReplacedPath = pathService.join(
        yield* makeTmpDir("git-vcs-wt-"),
        "managed-replaced",
      );
      yield* driver.createWorktree({
        cwd,
        path: managedReplacedPath,
        refName: initialBranch,
        newRefName: "feat/managed-replaced",
      });
      yield* fileSystem.rename(managedReplacedPath, `${managedReplacedPath}-moved`);
      yield* writeTextFile(managedReplacedPath, "user-replacement.txt", "do not delete\n");
      yield* driver.removeWorktree({ cwd, path: managedReplacedPath, force: true });
      assert.strictEqual(
        yield* fileSystem.exists(pathService.join(managedReplacedPath, "user-replacement.txt")),
        true,
      );

      // 5. A tag with the same name as the default branch pointing at an unshipped commit
      // must NOT make that unshipped branch look shipped or deletable.
      const tagSpoofPath = pathService.join(yield* makeTmpDir("git-vcs-wt-"), "tag-spoof");
      yield* driver.createWorktree({
        cwd,
        path: tagSpoofPath,
        refName: initialBranch,
        newRefName: "feat/tag-spoof",
      });
      yield* writeTextFile(tagSpoofPath, "tag-spoof.txt", "unshipped\n");
      yield* git(tagSpoofPath, ["add", "."]);
      yield* git(tagSpoofPath, ["commit", "-m", "unshipped commit"]);
      yield* git(cwd, ["tag", initialBranch, "refs/heads/feat/tag-spoof"]);
      const tagSpoofStatus = (yield* driver.listWorktreeStatuses({ cwd })).worktrees.find(
        (wt) => wt.refName === "feat/tag-spoof",
      );
      assert.isDefined(tagSpoofStatus);
      assert.strictEqual(tagSpoofStatus.unmergedCommitCount, 1);
      yield* driver.removeWorktree({
        cwd,
        path: tagSpoofPath,
        force: true,
        deleteBranchName: "feat/tag-spoof",
      });
      assert.strictEqual(yield* driver.branchExists({ cwd, branchName: "feat/tag-spoof" }), true);

      // 6. Bare repo with custom default branch `trunk` (no main/master/remote) protects `trunk`.
      const customSeed = yield* makeTmpDir("git-vcs-trunk-seed-");
      yield* git(customSeed, ["init", "-b", "trunk"]);
      yield* git(customSeed, ["config", "user.email", "test@example.com"]);
      yield* git(customSeed, ["config", "user.name", "Test"]);
      yield* writeTextFile(customSeed, "t.txt", "v1\n");
      yield* git(customSeed, ["add", "."]);
      yield* git(customSeed, ["commit", "-m", "init trunk"]);
      yield* git(customSeed, ["branch", "release"]);
      const customBare = yield* makeTmpDir("git-vcs-trunk-bare-");
      yield* git(customBare, ["clone", "--bare", customSeed, customBare]);
      yield* git(customBare, ["remote", "remove", "origin"]);
      yield* git(customBare, ["config", "branch.trunk.gh-merge-base", "release"]);
      const trunkWt = pathService.join(yield* makeTmpDir("git-vcs-trunk-wt-"), "wt-trunk");
      yield* git(customBare, ["worktree", "add", trunkWt, "trunk"]);
      yield* driver.removeWorktree({
        cwd: customBare,
        path: trunkWt,
        force: true,
        deleteBranchName: "trunk",
      });
      assert.strictEqual(
        yield* driver.branchExists({ cwd: customBare, branchName: "trunk" }),
        true,
      );

      // 7. Submodule file marked --assume-unchanged refuses removal instead of discarding edits.
      const subSrc = yield* makeTmpDir("git-vcs-sub-assume-src-");
      yield* initRepoWithCommit(subSrc);
      const subHost = yield* makeTmpDir("git-vcs-sub-assume-host-");
      yield* initRepoWithCommit(subHost);
      yield* git(subHost, [
        "-c",
        "protocol.file.allow=always",
        "submodule",
        "add",
        subSrc,
        "vendor/sub",
      ]);
      yield* git(subHost, ["commit", "-m", "Add submodule"]);
      const subWt = pathService.join(yield* makeTmpDir("git-vcs-sub-assume-wt-"), "wt-sub");
      yield* git(subHost, ["worktree", "add", "-b", "feat/sub-assume", subWt]);
      yield* git(subWt, ["-c", "protocol.file.allow=always", "submodule", "update", "--init"]);
      const subDir = pathService.join(subWt, "vendor/sub");
      yield* git(subDir, ["update-index", "--assume-unchanged", "README.md"]);
      yield* writeTextFile(subDir, "README.md", "hidden submodule edit\n");
      const subRefused = yield* driver
        .removeWorktree({ cwd: subHost, path: subWt, force: true })
        .pipe(Effect.flip);
      assert.match(subRefused.detail, /submodule/iu);
      assert.strictEqual(yield* fileSystem.exists(subWt), true);
    }).pipe(Effect.scoped, Effect.provide(TestLayer)),
);

it.effect(
  "re-reads branch-sensitive pushDefault config if HEAD switches during a background status fetch, and resolves gitCommonDir once for local-only trunk repos",
  () =>
    Effect.gen(function* () {
      const driver = yield* GitVcsDriver.GitVcsDriver;
      const fileSystem = yield* FileSystem.FileSystem;
      const pathService = yield* Path.Path;

      // 1. Local-only custom default branch (`trunk`): listWorktreeStatuses resolves commonDir once.
      const trunkRepo = yield* makeTmpDir("git-vcs-trunk-common-dir-");
      yield* git(trunkRepo, ["init", "-b", "trunk"]);
      yield* git(trunkRepo, ["config", "user.email", "test@example.com"]);
      yield* git(trunkRepo, ["config", "user.name", "Test"]);
      yield* writeTextFile(trunkRepo, "README.md", "trunk\n");
      yield* git(trunkRepo, ["add", "."]);
      yield* git(trunkRepo, ["commit", "-m", "initial"]);
      const trunkWt = pathService.join(yield* makeTmpDir("git-vcs-trunk-wt-"), "wt");
      yield* git(trunkRepo, ["worktree", "add", "-b", "feat/trunk-wt", trunkWt]);

      const trunkSpans: string[] = [];
      const trunkTracer = Tracer.make({
        span: (options) => {
          trunkSpans.push(options.name);
          return new Tracer.NativeSpan(options);
        },
      });
      yield* driver.listWorktreeStatuses({ cwd: trunkRepo }).pipe(Effect.withTracer(trunkTracer));
      const commonDirCalls = trunkSpans.filter(
        (name) =>
          name === "GitVcsDriver.listWorktreeStatuses.commonDir" ||
          name === "GitVcsDriver.resolveGitCommonDir",
      );
      assert.strictEqual(commonDirCalls.length, 1);

      // 2. Branch switch during background fetch re-reads `[includeIf "onbranch:release"]`.
      const originBare = yield* makeTmpDir("git-vcs-onbranch-origin-");
      const forkBare = yield* makeTmpDir("git-vcs-onbranch-fork-");
      yield* git(originBare, ["init", "--bare"]);
      yield* git(forkBare, ["init", "--bare"]);

      const repo = yield* makeTmpDir("git-vcs-onbranch-repo-");
      yield* initRepoWithCommit(repo);
      const mainBranch = yield* git(repo, ["rev-parse", "--abbrev-ref", "HEAD"]);
      yield* git(repo, ["remote", "add", "origin", originBare]);
      yield* git(repo, ["remote", "add", "fork", forkBare]);
      yield* git(repo, ["push", "-u", "origin", mainBranch]);
      yield* git(repo, ["checkout", "-b", "release"]);
      yield* git(repo, ["push", "-u", "origin", "release"]);
      yield* git(repo, ["push", "fork", "release"]);
      yield* git(repo, ["checkout", mainBranch]);

      const releaseCfg = pathService.join(repo, ".git", "release.gitconfig");
      yield* fileSystem.writeFileString(releaseCfg, "[remote]\n  pushDefault = fork\n");
      yield* git(repo, ["config", "includeIf.onbranch:release.path", releaseCfg]);

      let switched = false;
      const fetchTracer = Tracer.make({
        span: (options) => {
          if (options.name === "GitVcsDriver.fetchRemoteForStatus" && !switched) {
            switched = true;
            execFileSync("git", ["-C", repo, "checkout", "release"], { stdio: "ignore" });
          }
          return new Tracer.NativeSpan(options);
        },
      });

      const [, remoteAfterSwitch] = yield* Effect.all(
        [driver.statusDetailsLocal(repo), driver.statusDetailsRemote(repo)],
        { concurrency: "unbounded" },
      ).pipe(withPairedStatusReads, Effect.withTracer(fetchTracer));

      assert.isTrue(switched);
      assert.strictEqual(remoteAfterSwitch.branch, "release");
      assert.strictEqual(remoteAfterSwitch.pushRemoteName, "fork");
    }).pipe(Effect.scoped, Effect.provide(TestLayer)),
);
