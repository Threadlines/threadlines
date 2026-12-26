import { realpathSync, writeFileSync } from "node:fs";
import * as NodeFs from "node:fs/promises";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { GitCommandError, ProjectId, ThreadId } from "@threadlines/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";

import { ServerConfig } from "../config.ts";
import {
  ProjectionSnapshotQuery,
  type ProjectionSnapshotQueryShape,
} from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import { StandbyWorktreeRepositoryLive } from "../persistence/Layers/StandbyWorktrees.ts";
import { runMigrations } from "../persistence/Migrations.ts";
import * as NodeSqliteClient from "../persistence/NodeSqliteClient.ts";
import { StandbyWorktreeRepository } from "../persistence/Services/StandbyWorktrees.ts";
import {
  ProviderService,
  type ProviderServiceShape,
} from "../provider/Services/ProviderService.ts";
import * as GitVcsDriver from "./GitVcsDriver.ts";
import { makeScratchIndexes, SCRATCH_INDEX_CACHE_PREFIX } from "./scratchIndex.ts";
import { makeStandbyWorktreePool, type StandbyWorktreePoolOptions } from "./StandbyWorktreePool.ts";

/**
 * Whether a path git listed is this checkout. The test server's home sits in
 * the temp folder, which macOS reaches through /var -> /private/var, so a
 * lease path and git's path can name one folder two ways.
 */
const isSameFolder = (listedPath: string, leasePath: string): boolean => {
  const real = (target: string) => {
    try {
      return realpathSync(target);
    } catch {
      return target;
    }
  };
  return real(listedPath) === real(leasePath);
};

const makeTmpDir = (prefix = "standby-pool-test-") =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    // The real path: macOS's temp folder sits behind the /var -> /private/var
    // link, and git reports worktree paths with links resolved.
    const directory = yield* fileSystem.realPath(yield* fileSystem.makeTempDirectory({ prefix }));
    yield* Effect.addFinalizer(() =>
      fileSystem.remove(directory, { recursive: true, force: true }).pipe(Effect.ignore),
    );
    return directory;
  });

const runGit = (driver: GitVcsDriver.GitVcsDriverShape, cwd: string, args: ReadonlyArray<string>) =>
  driver
    .execute({
      operation: "StandbyWorktreePool.test.git",
      cwd,
      args,
      timeoutMs: 10_000,
    })
    .pipe(Effect.map((result) => result.stdout.trim()));

const initRepoWithCommit = (driver: GitVcsDriver.GitVcsDriverShape, repoDir: string) =>
  Effect.gen(function* () {
    yield* runGit(driver, repoDir, ["init", "-b", "main"]);
    yield* runGit(driver, repoDir, ["config", "user.email", "test@example.com"]);
    yield* runGit(driver, repoDir, ["config", "user.name", "Test User"]);
    yield* Effect.promise(() =>
      NodeFs.writeFile(NodePath.join(repoDir, "README.md"), "hello\n", "utf8"),
    );
    yield* Effect.promise(() =>
      NodeFs.writeFile(NodePath.join(repoDir, ".gitignore"), ".env\n", "utf8"),
    );
    yield* runGit(driver, repoDir, ["add", "."]);
    yield* runGit(driver, repoDir, ["commit", "-m", "initial"]);
    const headSha = yield* runGit(driver, repoDir, ["rev-parse", "HEAD"]);
    return { branch: "main", headSha };
  });

const makeHarness = (options?: {
  readonly poolOptions?: StandbyWorktreePoolOptions;
  readonly observeGit?: (input: GitVcsDriver.ExecuteGitInput) => void;
  readonly simulateLegacyGit?: boolean;
  /** Runs this operation for real, then reports it as timed out. */
  readonly timeOutAfter?: string;
  readonly gitEnv?: NodeJS.ProcessEnv;
  readonly activePaths?: () => ReadonlyArray<string>;
}) =>
  Effect.gen(function* () {
    const serverConfigLayer = ServerConfig.layerTest(process.cwd(), {
      prefix: "t3-standby-pool-test-",
    });
    const discardCalls: Array<{ readonly cwd: string; readonly keepThreadId?: ThreadId }> = [];
    const snapshotsStub = {
      isThreadWorkspacePathInUse: (target: string) =>
        Effect.sync(() => (options?.activePaths?.() ?? []).includes(target)),
      listActiveThreadWorkspacePaths: () => Effect.sync(() => options?.activePaths?.() ?? []),
    } as unknown as ProjectionSnapshotQueryShape;

    const providerStub = {
      discardStandbysForCwd: (cwd: string, opts?: { readonly keepThreadId?: ThreadId }) =>
        Effect.sync(() => {
          discardCalls.push({
            cwd,
            ...(opts?.keepThreadId ? { keepThreadId: opts.keepThreadId } : {}),
          });
        }),
    } as unknown as ProviderServiceShape;

    const baseLayer = Layer.mergeAll(
      GitVcsDriver.layer.pipe(Layer.provideMerge(serverConfigLayer)),
      StandbyWorktreeRepositoryLive.pipe(Layer.provideMerge(NodeSqliteClient.layerMemory())),
      Layer.succeed(ProjectionSnapshotQuery, snapshotsStub),
      Layer.succeed(ProviderService, providerStub),
    ).pipe(Layer.provideMerge(NodeServices.layer));

    const env = yield* Layer.build(baseLayer);
    yield* runMigrations().pipe(Effect.provide(env));

    const driver = yield* GitVcsDriver.GitVcsDriver.pipe(Effect.provide(env));
    const repository = yield* StandbyWorktreeRepository.pipe(Effect.provide(env));
    const poolScope = yield* Scope.make();
    /** Standby folders whose background index refresh finished. */
    const refreshedIndexes = new Set<string>();
    const pool = yield* makeStandbyWorktreePool(options?.poolOptions).pipe(
      Effect.provideService(GitVcsDriver.GitVcsDriver, {
        ...driver,
        execute: (input) => {
          options?.observeGit?.(input);
          if (
            options?.simulateLegacyGit &&
            input.operation === "StandbyWorktreePool.create.addLocked"
          ) {
            return driver.execute({ ...input, args: ["worktree", "add", "--unknown-reason"] });
          }
          return driver.execute({ ...input, env: { ...input.env, ...options?.gitEnv } }).pipe(
            Effect.tap(() =>
              Effect.sync(() => {
                if (input.operation === "StandbyWorktreePool.refreshIndex") {
                  refreshedIndexes.add(input.cwd);
                }
              }),
            ),
            Effect.tap(() =>
              input.operation === options?.timeOutAfter
                ? new GitCommandError({
                    operation: input.operation,
                    command: "git",
                    cwd: input.cwd,
                    detail: "timed out",
                  })
                : Effect.void,
            ),
          );
        },
      }),
      Effect.provide(env),
      Scope.provide(poolScope),
    );
    yield* Effect.addFinalizer(() => Scope.close(poolScope, Exit.void).pipe(Effect.ignore));

    return { env, driver, repository, pool, poolScope, discardCalls, refreshedIndexes };
  });

/** Polls on real time: Git runs outside the test clock. */
const waitUntil = <E, R>(check: () => Effect.Effect<boolean, E, R>) =>
  Effect.gen(function* () {
    for (let attempt = 0; attempt < 250; attempt++) {
      if (yield* check()) return;
      yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 20)));
    }
    assert.fail("timed out waiting");
  });

/** A ready standby at one commit, then a second commit on its branch (null deletes a file). */
const prepareOutdatedStandby = (
  harness: Effect.Success<ReturnType<typeof makeHarness>>,
  files: Readonly<Record<string, string | null>>,
  options?: { readonly refreshIndex?: boolean; readonly hooksPath?: string },
) =>
  Effect.gen(function* () {
    const repoDir = yield* makeTmpDir("standby-outdated-");
    const { branch, headSha } = yield* initRepoWithCommit(harness.driver, repoDir);
    if (options?.hooksPath !== undefined) {
      yield* runGit(harness.driver, repoDir, ["config", "core.hooksPath", options.hooksPath]);
    }
    const lease = yield* harness.pool.ensureStandby({
      repoRoot: repoDir,
      baseBranch: branch,
      baseCommitSha: headSha,
    });
    if (lease === null) return assert.fail("no standby was prepared");
    if (options?.refreshIndex !== false) {
      yield* TestClock.adjust(Duration.seconds(2));
      yield* waitUntil(() => Effect.sync(() => harness.refreshedIndexes.has(lease.path)));
    }

    for (const [name, content] of Object.entries(files)) {
      const target = NodePath.join(repoDir, name);
      yield* Effect.promise(async () => {
        await NodeFs.mkdir(NodePath.dirname(target), { recursive: true });
        await (content === null
          ? NodeFs.rm(target)
          : NodeFs.writeFile(target, content, { mode: 0o755 }));
      });
    }
    yield* runGit(harness.driver, repoDir, ["add", "-A", "-f"]);
    yield* runGit(harness.driver, repoDir, ["commit", "-m", "commit B"]);
    const shaB = yield* runGit(harness.driver, repoDir, ["rev-parse", "HEAD"]);
    return {
      repoDir,
      lease,
      shaB,
      claimNewCommit: (claimantThreadId: ThreadId) =>
        harness.pool.claim({
          repoRoot: repoDir,
          baseBranch: branch,
          expectedBaseCommitSha: shaB,
          newBranch: "threadlines/from-b",
          claimantThreadId,
        }),
    };
  });

describe("StandbyWorktreePool", () => {
  it.effect("uses the existing worker setting for both standby add attempts on Windows", () =>
    Effect.gen(function* () {
      const adds: string[][] = [];
      const harness = yield* makeHarness({
        poolOptions: { checkoutHost: { platform: "win32", parallelism: 3 } },
        simulateLegacyGit: true,
        gitEnv: {
          GIT_CONFIG_GLOBAL: NodePath.join(yield* makeTmpDir(), "empty.gitconfig"),
          GIT_CONFIG_NOSYSTEM: "1",
        },
        observeGit: ({ args }) => {
          if (args.includes("worktree") && args.includes("add")) adds.push([...args]);
        },
      });
      for (const configured of [false, true]) {
        const repoRoot = yield* makeTmpDir();
        const { branch, headSha } = yield* initRepoWithCommit(harness.driver, repoRoot);
        if (configured)
          yield* runGit(harness.driver, repoRoot, ["config", "checkout.workers", "1"]);
        const lease = yield* harness.pool.ensureStandby({
          repoRoot,
          baseBranch: branch,
          baseCommitSha: headSha,
        });
        assert.isNotNull(lease);
        assert.equal(adds.length, 2);
        for (const args of adds) {
          assert.deepEqual(args.slice(0, args.indexOf("worktree")), [
            "-c",
            "core.longpaths=true",
            ...(configured ? [] : ["-c", "checkout.workers=3"]),
          ]);
        }
        adds.length = 0;
      }
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("skips the worktreeinclude probe for empty pools and unrelated repositories", () =>
    Effect.gen(function* () {
      let probes = 0;
      const harness = yield* makeHarness({
        observeGit: ({ args }) => {
          if (args[0] === "cat-file" && args[1] === "-e") probes++;
        },
      });
      const repoRoot = yield* makeTmpDir();
      const { branch, headSha } = yield* initRepoWithCommit(harness.driver, repoRoot);
      const claim = () =>
        harness.pool.claim({
          repoRoot,
          baseBranch: branch,
          expectedBaseCommitSha: headSha,
          newBranch: "new",
          claimantThreadId: ThreadId.make("unrelated"),
        });
      assert.isNull(yield* claim());
      assert.equal(probes, 0);
      const other = yield* makeTmpDir();
      const base = yield* initRepoWithCommit(harness.driver, other);
      assert.isNotNull(
        yield* harness.pool.ensureStandby({
          repoRoot: other,
          baseBranch: base.branch,
          baseCommitSha: base.headSha,
        }),
      );
      assert.equal(probes, 1);
      assert.isNull(yield* claim());
      assert.equal(probes, 1);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("warms a detached CRLF standby from the verified checkout without staging again", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      const repoDir = yield* makeTmpDir("standby-checkpoint-");
      const { branch } = yield* initRepoWithCommit(harness.driver, repoDir);
      yield* runGit(harness.driver, repoDir, ["config", "core.autocrlf", "true"]);
      yield* Effect.promise(() =>
        NodeFs.writeFile(NodePath.join(repoDir, ".gitattributes"), "* text=auto eol=lf\n"),
      );
      yield* runGit(harness.driver, repoDir, ["add", ".gitattributes"]);
      yield* runGit(harness.driver, repoDir, ["commit", "-qm", "attributes"]);
      const head = yield* runGit(harness.driver, repoDir, ["rev-parse", "HEAD"]);
      const lease = yield* harness.pool.ensureStandby({
        projectId: ProjectId.make("proj-standby-index"),
        repoRoot: repoDir,
        baseBranch: branch,
        baseCommitSha: head,
      });
      assert.isNotNull(lease);
      const cwd = lease!.path;
      const commands: string[] = [];
      const scratch = yield* makeScratchIndexes;
      yield* scratch.warmScratchIndex({
        cwd,
        tree: head,
        treeIsHead: true,
        git: (args, env, options) =>
          Effect.suspend(() => {
            commands.push(args.includes("status") ? "status" : args[0]!);
            return harness.driver.execute({
              operation: "StandbyWorktreePool.test.warm",
              cwd,
              args,
              env,
              ...options,
            });
          }),
      });
      assert.include(commands, "status");
      for (const cmd of ["read-tree", "add", "write-tree"]) assert.notInclude(commands, cmd);
      // Model a cache written before the next timestamp tick. The pool's
      // refresh must also replace that copy, without changing its contents.
      const dir = yield* runGit(harness.driver, cwd, ["rev-parse", "--absolute-git-dir"]);
      const names = yield* Effect.promise(() => NodeFs.readdir(dir));
      const cache = NodePath.join(
        dir,
        names.find((name) => name.startsWith(SCRATCH_INDEX_CACHE_PREFIX))!,
      );
      const original = yield* Effect.promise(() => NodeFs.readFile(cache));
      const old = new Date(Date.now() - 60_000);
      yield* Effect.promise(() => NodeFs.utimes(cache, old, old));
      yield* TestClock.adjust(Duration.seconds(2));
      const claimed = yield* harness.pool.claim({
        repoRoot: repoDir,
        baseBranch: branch,
        expectedBaseCommitSha: head,
        newBranch: "threadlines/standby-index",
        claimantThreadId: ThreadId.make("standby-index"),
      });
      assert.isNotNull(claimed);
      const updated = yield* Effect.promise(() => NodeFs.stat(cache));
      assert.isAbove(updated.mtimeMs, old.getTime() + 1000);
      assert.deepStrictEqual(yield* Effect.promise(() => NodeFs.readFile(cache)), original);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "creates a locked detached standby, hides it from Cleanup and other servers' Pickup, and claims it cleanly without upstream tracking",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness();
        const repoDir = yield* makeTmpDir("standby-repo-");
        const { branch, headSha } = yield* initRepoWithCommit(harness.driver, repoDir);

        const lease = yield* harness.pool.ensureStandby({
          projectId: ProjectId.make("proj-1"),
          repoRoot: repoDir,
          baseBranch: branch,
          baseCommitSha: headSha,
        });
        assert.isNotNull(lease);

        // Persisted in SQLite ledger with exact lock reason and hidden from active paths.
        const rows = yield* harness.repository.listAll();
        assert.equal(rows.length, 1);
        assert.equal(rows[0]!.state, "ready");
        assert.isTrue(rows[0]!.lockReason.startsWith(GitVcsDriver.STANDBY_WORKTREE_LOCK_PREFIX));

        const activePaths = yield* harness.pool.activeStandbyPaths();
        assert.equal(activePaths.size, 1);

        // Worktree Cleanup omits this server's active standby when passed excludeRealPaths.
        const cleanupListed = yield* harness.driver.listWorktreeStatuses({
          cwd: repoDir,
          excludeRealPaths: activePaths,
        });
        assert.equal(
          cleanupListed.worktrees.some((wt) => isSameFolder(wt.path, lease!.path)),
          false,
        );

        // A second server calling scope: "elsewhere" (Worktree Pickup) skips threadlines-standby locked checkouts.
        const otherServerConfig = ServerConfig.layerTest(process.cwd(), {
          prefix: "t3-other-server-",
        });
        const otherServerDriverLayer = GitVcsDriver.layer.pipe(
          Layer.provide(otherServerConfig),
          Layer.provide(NodeServices.layer),
        );
        const otherServerPickup = yield* GitVcsDriver.GitVcsDriver.pipe(
          Effect.flatMap((otherDriver) =>
            otherDriver.listWorktreeStatuses({ cwd: repoDir, scope: "elsewhere" }),
          ),
          Effect.provide(otherServerDriverLayer),
        );
        assert.equal(
          otherServerPickup.worktrees.some((wt) => isSameFolder(wt.path, lease!.path)),
          false,
        );

        // Claim switches to new branch with --no-track, unlocks, and deletes the ledger row.
        const claimed = yield* harness.pool.claim({
          repoRoot: repoDir,
          baseBranch: branch,
          expectedBaseCommitSha: headSha,
          newBranch: "threadlines/first-send-abc",
          claimantThreadId: ThreadId.make("thread-1"),
        });
        assert.isNotNull(claimed);
        assert.equal(claimed!.path, lease!.path);
        assert.equal(claimed!.branch, "threadlines/first-send-abc");
        assert.equal((yield* harness.repository.listAll()).length, 0);

        const symHead = yield* runGit(harness.driver, claimed!.path, ["symbolic-ref", "HEAD"]);
        assert.equal(symHead, "refs/heads/threadlines/first-send-abc");
        const claimedHeadSha = yield* runGit(harness.driver, claimed!.path, ["rev-parse", "HEAD"]);
        assert.equal(claimedHeadSha, headSha);

        const upstream = yield* runGit(harness.driver, claimed!.path, [
          "rev-parse",
          "--abbrev-ref",
          "--symbolic-full-name",
          "@{upstream}",
        ]).pipe(Effect.catch(() => Effect.succeed("none")));
        assert.equal(upstream, "none");

        // Clean up the claimed worktree.
        yield* harness.driver.removeWorktree({ cwd: repoDir, path: claimed!.path, force: true });
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("moves an outdated standby to the new base commit when it is claimed", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      const { repoDir, lease, claimNewCommit, shaB } = yield* prepareOutdatedStandby(harness, {
        "b.txt": "commit B\n",
        "README.md": "changed\n",
        ".gitignore": null,
      });
      const claimant = ThreadId.make("thread-b");
      const agentStarted = yield* Deferred.make<void>();
      const agentStopped = yield* Deferred.make<void>();
      yield* harness.pool.runWarmUpForStandby({
        entryId: lease.entryId,
        draftThreadId: claimant,
        kind: "provider",
        run: Deferred.succeed(agentStarted, undefined).pipe(
          Effect.andThen(Effect.never),
          Effect.onInterrupt(() => Deferred.succeed(agentStopped, undefined).pipe(Effect.ignore)),
        ),
      });
      yield* Deferred.await(agentStarted);

      const claimed = yield* claimNewCommit(claimant);
      assert.isNotNull(claimed);
      assert.equal(claimed!.path, lease.path);
      assert.equal(yield* runGit(harness.driver, lease.path, ["rev-parse", "HEAD"]), shaB);
      assert.equal(
        yield* runGit(harness.driver, lease.path, ["symbolic-ref", "HEAD"]),
        "refs/heads/threadlines/from-b",
      );
      assert.equal(yield* runGit(harness.driver, lease.path, ["status", "--porcelain"]), "");
      const read = (name: string) =>
        Effect.promise(() => NodeFs.readFile(NodePath.join(lease.path, name), "utf8"));
      assert.equal(yield* read("b.txt"), "commit B\n");
      assert.equal(yield* read("README.md"), "changed\n");
      assert.notInclude(yield* Effect.promise(() => NodeFs.readdir(lease.path)), ".gitignore");
      assert.equal((yield* harness.repository.listAll()).length, 0);

      // The claimant's own agent goes too: it may have read the old files.
      yield* Deferred.await(agentStopped);
      assert.deepStrictEqual(harness.discardCalls, [{ cwd: lease.path }]);

      yield* harness.driver.removeWorktree({ cwd: repoDir, path: lease.path, force: true });
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect.each([
    { reason: "its index was not refreshed yet", files: { "b.txt": "B\n" }, refresh: false },
    { reason: "line-ending rules changed", files: { "sub/.gitattributes": "* text eol=lf\n" } },
    {
      reason: "the new commit adds a checkout hook",
      files: { ".githooks/post-checkout": "#!/bin/sh\nexit 0\n" },
      hooksPath: ".githooks",
    },
  ])("falls back and retires an outdated standby when $reason", (scenario) =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      const { lease, claimNewCommit } = yield* prepareOutdatedStandby(harness, scenario.files, {
        refreshIndex: scenario.refresh !== false,
        ...(scenario.hooksPath !== undefined ? { hooksPath: scenario.hooksPath } : {}),
      });
      assert.isNull(yield* claimNewCommit(ThreadId.make("thread-b")));
      // Retirement must happen even if nobody requests another standby.
      yield* waitUntil(() => Effect.map(harness.repository.listAll(), (rows) => rows.length === 0));
      assert.isFalse(yield* (yield* FileSystem.FileSystem).exists(lease.path));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect.each([
    {
      when: "before the claim checks it",
      name: "b.txt",
      during: "StandbyWorktreePool.verify.status",
    },
    { when: "right before the move", name: ".env", during: "StandbyWorktreePool.claim.switch" },
  ])("keeps a file added to an outdated standby $when", ({ name, during }) =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        observeGit: (input) => {
          if (input.operation === during) writeFileSync(NodePath.join(input.cwd, name), "mine\n");
        },
      });
      const { repoDir, lease, claimNewCommit } = yield* prepareOutdatedStandby(harness, {
        [name]: "from commit B\n",
      });

      assert.isNull(yield* claimNewCommit(ThreadId.make("thread-b")));
      const kept = yield* Effect.promise(() =>
        NodeFs.readFile(NodePath.join(lease.path, name), "utf8"),
      );
      assert.equal(kept, "mine\n");
      // Send makes a fresh worktree next, so the branch name has to be free.
      assert.equal(
        yield* runGit(harness.driver, repoDir, ["branch", "--list", "threadlines/*"]),
        "",
      );

      yield* harness.driver.removeWorktree({ cwd: repoDir, path: lease.path, force: true });
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  // ThreadBootstrap looks for this worktree when a claim fails.
  it.effect.each([
    { step: "switching", timeOutAfter: "StandbyWorktreePool.claim.switch" },
    { step: "checking the commit", timeOutAfter: "StandbyWorktreePool.claim.verifyCommit" },
  ])("leaves a usable worktree on the new branch when git stalls after $step", ({ timeOutAfter }) =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ timeOutAfter });
      const { repoDir, lease, shaB, claimNewCommit } = yield* prepareOutdatedStandby(harness, {
        "b.txt": "commit B\n",
      });

      assert.isNull(yield* claimNewCommit(ThreadId.make("thread-b")));
      const found = yield* harness.driver.findWorktreeByBranch({
        cwd: repoDir,
        branchName: "threadlines/from-b",
      });
      assert.isNotNull(found);
      assert.isTrue(isSameFolder(found!.path, lease.path));
      assert.isUndefined(found!.lockReason);
      assert.equal(yield* runGit(harness.driver, lease.path, ["rev-parse", "HEAD"]), shaB);
      assert.equal(yield* runGit(harness.driver, lease.path, ["status", "--porcelain"]), "");

      yield* harness.driver.removeWorktree({ cwd: repoDir, path: lease.path, force: true });
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "disowns and preserves user work (dirty file, ignored file, --assume-unchanged, --skip-worktree, detached commit) instead of deleting",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness();
        const repoDir = yield* makeTmpDir("standby-safety-");
        const { branch, headSha } = yield* initRepoWithCommit(harness.driver, repoDir);

        const cases: Array<{
          readonly name: string;
          readonly mutate: (wtPath: string) => Effect.Effect<void, GitCommandError>;
          readonly assertPreserved: (wtPath: string) => Effect.Effect<void, GitCommandError>;
        }> = [
          {
            name: "dirty tracked file",
            mutate: (wt) =>
              Effect.promise(() =>
                NodeFs.writeFile(NodePath.join(wt, "README.md"), "user edit\n", "utf8"),
              ),
            assertPreserved: (wt) =>
              Effect.promise(() => NodeFs.readFile(NodePath.join(wt, "README.md"), "utf8")).pipe(
                Effect.map((text) => assert.equal(text, "user edit\n")),
              ),
          },
          {
            name: "gitignored file",
            mutate: (wt) =>
              Effect.promise(() =>
                NodeFs.writeFile(NodePath.join(wt, ".env"), "SECRET=123\n", "utf8"),
              ),
            assertPreserved: (wt) =>
              Effect.promise(() => NodeFs.readFile(NodePath.join(wt, ".env"), "utf8")).pipe(
                Effect.map((text) => assert.equal(text, "SECRET=123\n")),
              ),
          },
          {
            name: "--assume-unchanged tracked edit",
            mutate: (wt) =>
              Effect.gen(function* () {
                yield* runGit(harness.driver, wt, [
                  "update-index",
                  "--assume-unchanged",
                  "README.md",
                ]);
                yield* Effect.promise(() =>
                  NodeFs.writeFile(NodePath.join(wt, "README.md"), "hidden edit\n", "utf8"),
                );
              }),
            assertPreserved: (wt) =>
              Effect.promise(() => NodeFs.readFile(NodePath.join(wt, "README.md"), "utf8")).pipe(
                Effect.map((text) => assert.equal(text, "hidden edit\n")),
              ),
          },
          {
            name: "--skip-worktree tracked edit",
            mutate: (wt) =>
              Effect.gen(function* () {
                yield* runGit(harness.driver, wt, ["update-index", "--skip-worktree", "README.md"]);
                yield* Effect.promise(() =>
                  NodeFs.writeFile(NodePath.join(wt, "README.md"), "skip-wt edit\n", "utf8"),
                );
              }),
            assertPreserved: (wt) =>
              Effect.promise(() => NodeFs.readFile(NodePath.join(wt, "README.md"), "utf8")).pipe(
                Effect.map((text) => assert.equal(text, "skip-wt edit\n")),
              ),
          },
          {
            name: "detached user commit (clean status)",
            mutate: (wt) =>
              Effect.gen(function* () {
                yield* Effect.promise(() =>
                  NodeFs.writeFile(NodePath.join(wt, "README.md"), "committed work\n", "utf8"),
                );
                yield* runGit(harness.driver, wt, ["add", "README.md"]);
                yield* runGit(harness.driver, wt, ["commit", "-m", "detached work"]);
              }),
            assertPreserved: (wt) =>
              Effect.gen(function* () {
                const msg = yield* runGit(harness.driver, wt, ["log", "-1", "--format=%s"]);
                assert.equal(msg, "detached work");
              }),
          },
        ];

        for (const testCase of cases) {
          const lease = yield* harness.pool.ensureStandby({
            repoRoot: repoDir,
            baseBranch: branch,
            baseCommitSha: headSha,
          });
          assert.isNotNull(lease, `expected lease for ${testCase.name}`);

          yield* testCase.mutate(lease!.path);
          yield* harness.pool.retireRepo(repoDir);

          // Folder and user edits MUST survive retirement, unlocked for Cleanup!
          yield* testCase.assertPreserved(lease!.path);
          const listed = yield* harness.driver.listWorktreeStatuses({ cwd: repoDir });
          const entry = listed.worktrees.find((wt) => isSameFolder(wt.path, lease!.path));
          assert.isDefined(
            entry,
            `expected disowned entry visible in Cleanup for ${testCase.name}`,
          );
          assert.isNull(entry?.lockReason, `expected unlocked entry for ${testCase.name}`);

          // Clean up manually after asserting preservation.
          yield* harness.driver.removeWorktree({ cwd: repoDir, path: lease!.path, force: true });
        }
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "refuses to touch or unlock a standby referenced via a symlink alias by an active thread",
    () =>
      Effect.gen(function* () {
        if (process.platform === "win32") return;
        let activeThreadPaths: Array<string> = [];
        const harness = yield* makeHarness({
          activePaths: () => activeThreadPaths,
        });
        const repoDir = yield* makeTmpDir("standby-symlink-");
        const linkParent = yield* makeTmpDir("standby-link-parent-");
        const { branch, headSha } = yield* initRepoWithCommit(harness.driver, repoDir);

        const lease = yield* harness.pool.ensureStandby({
          repoRoot: repoDir,
          baseBranch: branch,
          baseCommitSha: headSha,
        });
        assert.isNotNull(lease);

        const aliasPath = NodePath.join(linkParent, "thread-alias");
        yield* Effect.promise(() => NodeFs.symlink(lease!.path, aliasPath, "dir"));
        activeThreadPaths = [aliasPath];

        yield* harness.pool.retireRepo(repoDir);

        // Folder must remain intact AND stay locked (untouched).
        const exists = yield* Effect.promise(() =>
          NodeFs.stat(lease!.path).then(
            () => true,
            () => false,
          ),
        );
        assert.isTrue(exists);
        const listed = yield* harness.driver.listWorktreeStatuses({ cwd: repoDir });
        const entry = listed.worktrees.find((wt) => isSameFolder(wt.path, lease!.path));
        assert.isDefined(entry?.lockReason);

        // Clean up after verifying.
        yield* harness.driver.removeWorktree({
          cwd: repoDir,
          path: lease!.path,
          force: true,
          unlock: true,
        });
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "skips repos with post-checkout hooks, active smudge/process filters, submodule.recurse, sparseCheckout, or >maxTrackedFiles, while allowing global filter config unused by .gitattributes",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({ poolOptions: { maxTrackedFiles: 3 } });

        // 1. Repo with post-checkout hook -> skipped, hook NEVER executes.
        const hookRepo = yield* makeTmpDir("standby-hook-");
        const { branch: hookBranch, headSha: hookSha } = yield* initRepoWithCommit(
          harness.driver,
          hookRepo,
        );
        const markerFile = NodePath.join(hookRepo, "hook-ran.txt");
        const hookPath = NodePath.join(hookRepo, ".git", "hooks", "post-checkout");
        yield* Effect.promise(() =>
          NodeFs.writeFile(hookPath, `#!/bin/sh\necho ran > "${markerFile}"\n`, { mode: 0o755 }),
        );
        assert.isNull(
          yield* harness.pool.ensureStandby({
            repoRoot: hookRepo,
            baseBranch: hookBranch,
            baseCommitSha: hookSha,
          }),
        );
        const hookRan = yield* Effect.promise(() =>
          NodeFs.access(markerFile).then(
            () => true,
            () => false,
          ),
        );
        assert.isFalse(hookRan);

        // 2. Repo with configured smudge filter NOT referenced in .gitattributes -> ALLOWED!
        const filterRepo = yield* makeTmpDir("standby-filter-");
        const { branch: filterBranch, headSha: filterSha1 } = yield* initRepoWithCommit(
          harness.driver,
          filterRepo,
        );
        yield* runGit(harness.driver, filterRepo, ["config", "filter.myfilter.smudge", "cat"]);
        const allowedLease = yield* harness.pool.ensureStandby({
          repoRoot: filterRepo,
          baseBranch: filterBranch,
          baseCommitSha: filterSha1,
        });
        assert.isNotNull(allowedLease);
        yield* harness.pool.retireRepo(filterRepo);

        // 3. Same repo once `.gitattributes` commits `*.bin filter=myfilter` -> SKIPPED!
        yield* Effect.promise(() =>
          NodeFs.writeFile(NodePath.join(filterRepo, ".gitattributes"), "*.bin filter=myfilter\n"),
        );
        yield* runGit(harness.driver, filterRepo, ["add", ".gitattributes"]);
        yield* runGit(harness.driver, filterRepo, ["commit", "-m", "enable filter"]);
        const filterSha2 = yield* runGit(harness.driver, filterRepo, ["rev-parse", "HEAD"]);
        assert.isNull(
          yield* harness.pool.ensureStandby({
            repoRoot: filterRepo,
            baseBranch: filterBranch,
            baseCommitSha: filterSha2,
          }),
        );

        // 4. Repo with submodule.recurse=true -> SKIPPED!
        const subRepo = yield* makeTmpDir("standby-sub-");
        const { branch: subBranch, headSha: subSha } = yield* initRepoWithCommit(
          harness.driver,
          subRepo,
        );
        yield* runGit(harness.driver, subRepo, ["config", "submodule.recurse", "true"]);
        assert.isNull(
          yield* harness.pool.ensureStandby({
            repoRoot: subRepo,
            baseBranch: subBranch,
            baseCommitSha: subSha,
          }),
        );

        // 5. Repo exceeding maxTrackedFiles (3) -> SKIPPED!
        const bigRepo = yield* makeTmpDir("standby-big-");
        yield* initRepoWithCommit(harness.driver, bigRepo);
        for (let i = 0; i < 4; i += 1) {
          yield* Effect.promise(() =>
            NodeFs.writeFile(NodePath.join(bigRepo, `f${i}.txt`), `${i}\n`),
          );
        }
        yield* runGit(harness.driver, bigRepo, ["add", "."]);
        yield* runGit(harness.driver, bigRepo, ["commit", "-m", "more files"]);
        const bigSha = yield* runGit(harness.driver, bigRepo, ["rev-parse", "HEAD"]);
        assert.isNull(
          yield* harness.pool.ensureStandby({
            repoRoot: bigRepo,
            baseBranch: "main",
            baseCommitSha: bigSha,
          }),
        );
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "interrupts warm-up fibers and discards provider standbys on retire and cross-draft claim",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness();
        const repoDir = yield* makeTmpDir("standby-warmup-");
        const { branch, headSha } = yield* initRepoWithCommit(harness.driver, repoDir);

        const lease = yield* harness.pool.ensureStandby({
          repoRoot: repoDir,
          baseBranch: branch,
          baseCommitSha: headSha,
        });
        assert.isNotNull(lease);

        const draftA = ThreadId.make("draft-a");
        const draftB = ThreadId.make("draft-b");
        const draftAStarted = yield* Deferred.make<void>();
        const draftAInterrupted = yield* Deferred.make<void>();

        yield* harness.pool.runWarmUpForStandby({
          entryId: lease!.entryId,
          draftThreadId: draftA,
          kind: "provider",
          run: Deferred.succeed(draftAStarted, undefined).pipe(
            Effect.andThen(Effect.never),
            Effect.onInterrupt(() =>
              Deferred.succeed(draftAInterrupted, undefined).pipe(Effect.ignore),
            ),
          ),
        });
        yield* Deferred.await(draftAStarted);

        // Draft B claims the standby: Draft A's provider fiber is interrupted and
        // ProviderService.discardStandbysForCwd is called with keepThreadId = draftB.
        const claimed = yield* harness.pool.claim({
          repoRoot: repoDir,
          baseBranch: branch,
          expectedBaseCommitSha: headSha,
          newBranch: "threadlines/draft-b",
          claimantThreadId: draftB,
        });
        assert.isNotNull(claimed);
        yield* Deferred.await(draftAInterrupted);
        assert.equal(harness.discardCalls.length, 1);
        assert.equal(harness.discardCalls[0]!.cwd, lease!.path);
        assert.equal(harness.discardCalls[0]!.keepThreadId, draftB);

        yield* harness.driver.removeWorktree({ cwd: repoDir, path: claimed!.path, force: true });
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "startup recovery cleans up dead-boot clean standbys, preserves dirty ones, and leaves already-claimed checkouts untouched",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({ poolOptions: { ownerBootId: "boot-1" } });
        const repoDir = yield* makeTmpDir("standby-recovery-");
        const { branch, headSha } = yield* initRepoWithCommit(harness.driver, repoDir);

        // 1. Clean standby left by dead boot-1.
        const cleanLease = yield* harness.pool.ensureStandby({
          repoRoot: repoDir,
          baseBranch: branch,
          baseCommitSha: headSha,
        });
        assert.isNotNull(cleanLease);

        // 2. Simulate a crashed boot-2 row whose claim ALREADY switched git before crashing.
        const claimedPath = NodePath.join(yield* makeTmpDir("standby-claimed-"), "claimed-wt");
        yield* runGit(harness.driver, repoDir, [
          "worktree",
          "add",
          "--no-track",
          "-b",
          "threadlines/crashed-after-switch",
          claimedPath,
          headSha,
        ]);
        yield* harness.repository.insert({
          entryId: "claimed-row-1",
          repoRoot: repoDir,
          projectId: null,
          worktreePath: claimedPath,
          expectedEntryName: "claimed-wt",
          baseBranch: branch,
          baseCommitSha: headSha,
          lockReason: "threadlines-standby:deadbeef:claimed-row-1",
          ownerBootId: "boot-1",
          dirIdentity: null,
          indexSha256: null,
          state: "claiming",
          claimedByBranch: "threadlines/crashed-after-switch",
          folderExistedBeforeCreate: false,
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z",
        });

        // Boot a new pool instance ("boot-2") against the same DB and run recoverOrphans.
        const pool2Scope = yield* Scope.make();
        const pool2 = yield* makeStandbyWorktreePool({ ownerBootId: "boot-2" }).pipe(
          Effect.provide(harness.env),
          Scope.provide(pool2Scope),
        );
        yield* pool2.recoverOrphans();
        yield* Scope.close(pool2Scope, Exit.void);

        // Clean standby was removed; already-claimed checkout survived untouched; DB empty.
        assert.equal((yield* harness.repository.listAll()).length, 0);
        assert.isFalse(
          yield* Effect.promise(() =>
            NodeFs.stat(cleanLease!.path).then(
              () => true,
              () => false,
            ),
          ),
        );
        assert.isTrue(
          yield* Effect.promise(() =>
            NodeFs.stat(claimedPath).then(
              () => true,
              () => false,
            ),
          ),
        );

        yield* harness.driver.removeWorktree({ cwd: repoDir, path: claimedPath, force: true });
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "preserves user files in an initializing creating row, skips live-PID rows from another server, protects subdirectory effective_cwd threads, and skips relative core.hooksPath hooks committed only in target SHA",
    () =>
      Effect.gen(function* () {
        // 1. Subdirectory effective_cwd protects the enclosing standby checkout.
        let activeThreadPaths: Array<string> = [];
        const harness = yield* makeHarness({
          poolOptions: { ownerPid: process.pid, ownerBootId: "server-a" },
          activePaths: () => activeThreadPaths,
        });
        const repoDir = yield* makeTmpDir("standby-astra-fixes-");
        const { branch, headSha } = yield* initRepoWithCommit(harness.driver, repoDir);
        const subdirLease = yield* harness.pool.ensureStandby({
          repoRoot: repoDir,
          baseBranch: branch,
          baseCommitSha: headSha,
        });
        assert.isNotNull(subdirLease);
        const subDir = NodePath.join(subdirLease!.path, "packages", "sub");
        activeThreadPaths = [subDir];

        // 2. A second server process sharing the same DB skips server A's live-PID row.
        const poolBScope = yield* Scope.make();
        const poolB = yield* makeStandbyWorktreePool({
          ownerPid: process.pid,
          ownerBootId: "server-b",
        }).pipe(Effect.provide(harness.env), Scope.provide(poolBScope));
        yield* poolB.recoverOrphans();
        assert.equal((yield* harness.repository.listAll()).length, 1);

        // Retiring on server A refuses to touch the standby because a thread works in its subdirectory.
        yield* harness.pool.retireRepo(repoDir);
        assert.isTrue(
          yield* Effect.promise(() =>
            NodeFs.stat(subdirLease!.path).then(
              () => true,
              () => false,
            ),
          ),
        );
        activeThreadPaths = [];
        yield* harness.driver.removeWorktree({
          cwd: repoDir,
          path: subdirLease!.path,
          force: true,
          unlock: true,
        });

        // 3. Crashed `creating` row locked `initializing` with a user-added file must NEVER be force-deleted.
        const initPath = NodePath.join(yield* makeTmpDir("standby-init-dirty-"), "init-wt");
        yield* runGit(harness.driver, repoDir, [
          "worktree",
          "add",
          "--detach",
          "--lock",
          "--reason",
          GitVcsDriver.GIT_ADDING_LOCK_REASON,
          initPath,
          headSha,
        ]);
        yield* Effect.promise(() =>
          NodeFs.writeFile(NodePath.join(initPath, "precious.txt"), "do not delete\n", "utf8"),
        );
        yield* harness.repository.insert({
          entryId: "init-row-dirty",
          repoRoot: repoDir,
          projectId: null,
          worktreePath: initPath,
          expectedEntryName: "init-wt",
          baseBranch: branch,
          baseCommitSha: headSha,
          lockReason: "threadlines-standby:deadbeef:init-row-dirty",
          ownerBootId: "dead-boot-99",
          dirIdentity: null,
          indexSha256: null,
          state: "creating",
          claimedByBranch: null,
          folderExistedBeforeCreate: false,
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z",
        });
        yield* poolB.recoverOrphans();
        assert.equal(
          yield* Effect.promise(() =>
            NodeFs.readFile(NodePath.join(initPath, "precious.txt"), "utf8"),
          ),
          "do not delete\n",
        );
        yield* harness.driver.removeWorktree({
          cwd: repoDir,
          path: initPath,
          force: true,
          unlock: true,
        });
        yield* Scope.close(poolBScope, Exit.void);

        // 4. Relative core.hooksPath where post-checkout exists ONLY in target commit, not source checkout.
        const hookRepo = yield* makeTmpDir("standby-rel-hook-");
        const { headSha: baseSha } = yield* initRepoWithCommit(harness.driver, hookRepo);
        const markerFile = NodePath.join(hookRepo, "target-hook-ran.txt");
        yield* runGit(harness.driver, hookRepo, ["checkout", "-b", "with-hook"]);
        yield* Effect.promise(() =>
          NodeFs.mkdir(NodePath.join(hookRepo, ".githooks"), { recursive: true }),
        );
        yield* Effect.promise(() =>
          NodeFs.writeFile(
            NodePath.join(hookRepo, ".githooks", "post-checkout"),
            `#!/bin/sh\necho ran > "${markerFile}"\n`,
            { mode: 0o755 },
          ),
        );
        yield* runGit(harness.driver, hookRepo, ["add", ".githooks/post-checkout"]);
        yield* runGit(harness.driver, hookRepo, ["commit", "-m", "add post-checkout hook"]);
        const hookTargetSha = yield* runGit(harness.driver, hookRepo, ["rev-parse", "HEAD"]);
        // Switch source checkout back to baseSha (where .githooks/post-checkout does NOT exist on disk)
        // and configure relative core.hooksPath = .githooks.
        yield* runGit(harness.driver, hookRepo, ["checkout", "main"]);
        assert.equal(yield* runGit(harness.driver, hookRepo, ["rev-parse", "HEAD"]), baseSha);
        yield* runGit(harness.driver, hookRepo, ["config", "core.hooksPath", ".githooks"]);

        const leaseWithTargetHook = yield* harness.pool.ensureStandby({
          repoRoot: hookRepo,
          baseBranch: "with-hook",
          baseCommitSha: hookTargetSha,
        });
        assert.isNull(leaseWithTargetHook);
        const markerExists = yield* Effect.promise(() =>
          NodeFs.access(markerFile).then(
            () => true,
            () => false,
          ),
        );
        assert.isFalse(markerExists);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "evicts idle standbys on TTL expiry and retires remaining standbys on scope close",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({ poolOptions: { idleMs: 1_000 } });
        const repoDir = yield* makeTmpDir("standby-idle-");
        const { branch, headSha } = yield* initRepoWithCommit(harness.driver, repoDir);

        const lease = yield* harness.pool.ensureStandby({
          repoRoot: repoDir,
          baseBranch: branch,
          baseCommitSha: headSha,
        });
        assert.isNotNull(lease);

        // Advance test clock past idleMs -> standby is retired and deleted cleanly.
        yield* TestClock.adjust(Duration.millis(1_500));
        for (let attempt = 0; attempt < 50; attempt += 1) {
          if ((yield* harness.repository.listAll()).length === 0) break;
          yield* Effect.yieldNow;
          yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 20)));
        }
        assert.equal((yield* harness.repository.listAll()).length, 0);
        assert.isFalse(
          yield* Effect.promise(() =>
            NodeFs.stat(lease!.path).then(
              () => true,
              () => false,
            ),
          ),
        );

        // Re-create a standby, then close poolScope -> graceful shutdown deletes it cleanly.
        const lease2 = yield* harness.pool.ensureStandby({
          repoRoot: repoDir,
          baseBranch: branch,
          baseCommitSha: headSha,
        });
        assert.isNotNull(lease2);
        yield* Scope.close(harness.poolScope, Exit.void);
        assert.equal((yield* harness.repository.listAll()).length, 0);
        assert.isFalse(
          yield* Effect.promise(() =>
            NodeFs.stat(lease2!.path).then(
              () => true,
              () => false,
            ),
          ),
        );
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect.each([
    { project: "the repository root", folder: "." },
    // New worktrees read the root's file wherever the project sits.
    { project: "a subfolder", folder: "packages/app" },
  ])(
    "skips standby creation and claiming when .worktreeinclude is present for a project in $project",
    ({ folder }) =>
      Effect.gen(function* () {
        const harness = yield* makeHarness();
        const makeProject = Effect.gen(function* () {
          const repoDir = yield* makeTmpDir("standby-worktreeinclude-");
          const { branch, headSha } = yield* initRepoWithCommit(harness.driver, repoDir);
          const projectDir = NodePath.join(repoDir, folder);
          yield* Effect.promise(() => NodeFs.mkdir(projectDir, { recursive: true }));
          const addInclude = Effect.promise(() =>
            NodeFs.writeFile(NodePath.join(repoDir, ".worktreeinclude"), ".env\n", "utf8"),
          );
          return { projectDir, branch, headSha, addInclude };
        });

        // Warm a standby before .worktreeinclude exists.
        const warmed = yield* makeProject;
        const lease = yield* harness.pool.ensureStandby({
          repoRoot: warmed.projectDir,
          baseBranch: warmed.branch,
          baseCommitSha: warmed.headSha,
        });
        assert.isNotNull(lease);

        // Adding .worktreeinclude causes claim to fall back to gitWorkflow.createWorktree.
        yield* warmed.addInclude;
        const claimed = yield* harness.pool.claim({
          repoRoot: warmed.projectDir,
          baseBranch: warmed.branch,
          expectedBaseCommitSha: warmed.headSha,
          newBranch: "threadlines/with-include",
          claimantThreadId: ThreadId.make("thread-include"),
        });
        assert.isNull(claimed);

        // And fresh standby creation is skipped for a repo with .worktreeinclude.
        const included = yield* makeProject;
        yield* included.addInclude;
        const lease2 = yield* harness.pool.ensureStandby({
          repoRoot: included.projectDir,
          baseBranch: included.branch,
          baseCommitSha: included.headSha,
        });
        assert.isNull(lease2);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "skips standby creation and claiming for colocated Jujutsu repos unless .threadlines/vcs.json pins git",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness();
        const repoDir = yield* makeTmpDir("standby-colocated-jj-");
        const { branch, headSha } = yield* initRepoWithCommit(harness.driver, repoDir);

        // Warm a standby before the repo becomes colocated with Jujutsu.
        const lease = yield* harness.pool.ensureStandby({
          repoRoot: repoDir,
          baseBranch: branch,
          baseCommitSha: headSha,
        });
        assert.isNotNull(lease);

        // Once `.jj/repo` exists, claim refuses to hand out a plain Git worktree.
        yield* Effect.promise(async () => {
          await NodeFs.mkdir(NodePath.join(repoDir, ".jj", "repo", "store"), { recursive: true });
          await NodeFs.writeFile(
            NodePath.join(repoDir, ".jj", "repo", "store", "git_target"),
            "../../../.git\n",
            "utf8",
          );
        });
        const refusedClaim = yield* harness.pool.claim({
          repoRoot: repoDir,
          baseBranch: branch,
          expectedBaseCommitSha: headSha,
          newBranch: "threadlines/colocated-jj",
          claimantThreadId: ThreadId.make("thread-jj"),
        });
        assert.isNull(refusedClaim);

        // Fresh ensureStandby also skips colocated Jujutsu repos.
        const repoDir2 = yield* makeTmpDir("standby-colocated-jj-2-");
        const { branch: branch2, headSha: headSha2 } = yield* initRepoWithCommit(
          harness.driver,
          repoDir2,
        );
        yield* Effect.promise(async () => {
          await NodeFs.mkdir(NodePath.join(repoDir2, ".jj", "repo", "store"), { recursive: true });
          await NodeFs.writeFile(
            NodePath.join(repoDir2, ".jj", "repo", "store", "git_target"),
            "../../../.git\n",
            "utf8",
          );
        });
        const skippedLease = yield* harness.pool.ensureStandby({
          repoRoot: repoDir2,
          baseBranch: branch2,
          baseCommitSha: headSha2,
        });
        assert.isNull(skippedLease);

        // Explicitly pinning `.threadlines/vcs.json` to `"git"` re-enables Git standbys.
        yield* Effect.promise(async () => {
          await NodeFs.mkdir(NodePath.join(repoDir2, ".threadlines"), { recursive: true });
          await NodeFs.writeFile(
            NodePath.join(repoDir2, ".threadlines", "vcs.json"),
            JSON.stringify({ vcs: { kind: "git" } }),
            "utf8",
          );
        });
        const allowedLease = yield* harness.pool.ensureStandby({
          repoRoot: repoDir2,
          baseBranch: branch2,
          baseCommitSha: headSha2,
        });
        assert.isNotNull(allowedLease);
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});
