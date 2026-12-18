import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import { ChildProcessSpawner } from "effect/process";
import { assert, it } from "@effect/vitest";

import { CheckpointRef, GitCommandError, VcsProcessExitError } from "@threadlines/contracts";
import { ServerConfig } from "../config.ts";
import * as GitVcsDriver from "./GitVcsDriver.ts";
import * as VcsDriverService from "./VcsDriver.ts";
import * as VcsProcess from "./VcsProcess.ts";
import { runVcsDriverContractSuite } from "./testing/VcsDriverContractHarness.ts";

const ServerConfigLayer = ServerConfig.layerTest(process.cwd(), {
  prefix: "t3-git-vcs-contract-",
});
const GitContractLayer = Layer.mergeAll(GitVcsDriver.vcsLayer, GitVcsDriver.layer).pipe(
  Layer.provide(ServerConfigLayer),
  Layer.provideMerge(VcsProcess.layer),
  Layer.provideMerge(NodeServices.layer),
);

const runGit = (cwd: string, args: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const driver = yield* GitVcsDriver.GitVcsDriver;
    yield* driver.execute({
      operation: "GitVcsDriver.contract.git",
      cwd,
      args,
      timeoutMs: 10_000,
    });
  });

type GitContractError = GitCommandError | PlatformError.PlatformError;

runVcsDriverContractSuite<GitVcsDriver.GitVcsDriver, GitContractError>({
  name: "Git",
  kind: "git",
  layer: GitContractLayer,
  fixture: {
    createRepo: (cwd) =>
      Effect.gen(function* () {
        yield* runGit(cwd, ["init"]);
        yield* runGit(cwd, ["config", "user.email", "test@test.com"]);
        yield* runGit(cwd, ["config", "user.name", "Test"]);
      }),
    writeFile: (cwd, relativePath, contents) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const absolutePath = path.join(cwd, relativePath);
        yield* fileSystem.makeDirectory(path.dirname(absolutePath), { recursive: true });
        yield* fileSystem.writeFileString(absolutePath, contents);
      }),
    trackFile: (cwd, relativePath) => runGit(cwd, ["add", relativePath]),
    commit: (cwd, message) => runGit(cwd, ["commit", "-m", message]),
    ignorePath: (cwd, pattern) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        yield* fileSystem.writeFileString(path.join(cwd, ".gitignore"), `${pattern}\n`);
      }),
  },
});

it.effect("GitVcsDriver forwards execute env to the VCS process", () => {
  let observedEnv: NodeJS.ProcessEnv | undefined;
  let observedAppendTruncationMarker: boolean | undefined;

  return Effect.gen(function* () {
    const driver = yield* GitVcsDriver.makeVcsDriverShape();

    yield* driver.execute({
      operation: "GitVcsDriver.test.env",
      cwd: "/repo",
      args: ["status"],
      env: {
        GIT_INDEX_FILE: "/tmp/threadlines-index",
      },
      appendTruncationMarker: true,
    });

    assert.deepStrictEqual(observedEnv, {
      // The driver always disables interactive credential prompts and optional locks.
      GIT_TERMINAL_PROMPT: "0",
      GIT_OPTIONAL_LOCKS: "0",
      GIT_INDEX_FILE: "/tmp/threadlines-index",
    });
    assert.strictEqual(observedAppendTruncationMarker, true);
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        NodeServices.layer,
        Layer.mock(VcsProcess.VcsProcess)({
          run: (input) =>
            Effect.sync(() => {
              observedEnv = input.env;
              observedAppendTruncationMarker = input.appendTruncationMarker;
              return {
                exitCode: ChildProcessSpawner.ExitCode(0),
                stdout: "",
                stderr: "",
                stdoutTruncated: false,
                stderrTruncated: false,
              };
            }),
        }),
      ),
    ),
  );
});

it.layer(GitContractLayer)("GitVcsDriver.checkpoints.readRevisionFile", (it) => {
  it.effect("reads a picture as a snapshot or HEAD holds it, byte for byte", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const driver = yield* VcsDriverService.VcsDriver;
      const checkpoints = driver.checkpoints!;
      const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-revision-file-" });
      yield* runGit(cwd, ["init"]);
      yield* runGit(cwd, ["config", "user.email", "test@test.com"]);
      yield* runGit(cwd, ["config", "user.name", "Test"]);

      // Every byte value, so any text decoding on the way would show.
      const committed = Uint8Array.from({ length: 256 }, (_, index) => index);
      const edited = Uint8Array.from({ length: 300 }, (_, index) => 255 - (index % 256));
      yield* fileSystem.makeDirectory(path.join(cwd, "art"), { recursive: true });
      yield* fileSystem.writeFile(path.join(cwd, "art", "shot.png"), committed);
      yield* runGit(cwd, ["add", "art/shot.png"]);
      yield* runGit(cwd, ["commit", "-m", "picture"]);
      yield* fileSystem.writeFile(path.join(cwd, "art", "shot.png"), edited);
      const checkpointRef = CheckpointRef.make("refs/threadlines/checkpoints/test/turn/1");
      yield* checkpoints.captureCheckpoint({ cwd, checkpointRef });

      const read = (revision: CheckpointRef | "HEAD", file: string, maxBytes = 4096) =>
        checkpoints.readRevisionFile({ cwd, revision, path: file, maxBytes });

      const atHead = yield* read("HEAD", "art/shot.png");
      assert.deepEqual(
        atHead.kind === "file" ? Buffer.from(atHead.base64, "base64") : null,
        Buffer.from(committed),
      );
      const atSnapshot = yield* read(checkpointRef, "art/shot.png");
      assert.deepEqual(
        atSnapshot.kind === "file" ? Buffer.from(atSnapshot.base64, "base64") : null,
        Buffer.from(edited),
      );
      assert.deepEqual(yield* read("HEAD", "art/shot.png", 100), { kind: "too-large", size: 256 });
      assert.deepEqual(yield* read("HEAD", "art/none.png"), { kind: "missing" });
      // A folder is not a file.
      assert.deepEqual(yield* read("HEAD", "art"), { kind: "missing" });
    }),
  );

  it.effect(
    "publishCheckpointRefs preserves existing createOnlyRefs baselines while updating mutable refs",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const driver = yield* VcsDriverService.VcsDriver;
        const checkpoints = driver.checkpoints!;
        const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-publish-createonly-" });
        yield* runGit(cwd, ["init"]);
        yield* runGit(cwd, ["config", "user.email", "test@test.com"]);
        yield* runGit(cwd, ["config", "user.name", "Test"]);
        yield* fileSystem.writeFileString(path.join(cwd, "a.txt"), "v1\n");
        yield* runGit(cwd, ["add", "a.txt"]);
        yield* runGit(cwd, ["commit", "-m", "v1"]);

        const baselineRef = CheckpointRef.make("refs/threadlines/checkpoints/t-create/turn/0");
        const secondCreateOnlyRef = CheckpointRef.make(
          "refs/threadlines/checkpoints/t-create/turn/0-alt",
        );
        const preTurnRef = CheckpointRef.make("refs/threadlines/checkpoints/t-create/pre/turn/1");

        const firstStaged = yield* checkpoints.stageCheckpoint!({
          cwd,
          checkpointRef: baselineRef,
        });
        yield* checkpoints.publishCheckpointRefs!({
          cwd,
          commitOid: firstStaged.commitOid,
          checkpointRef: baselineRef,
          alsoCheckpointRefs: [preTurnRef],
          createOnlyRefs: [baselineRef],
        });
        assert.strictEqual(
          yield* checkpoints.resolveCheckpointCommit({ cwd, checkpointRef: baselineRef }),
          firstStaged.commitOid,
        );

        // Modify the checkout and publish again with [baselineRef, secondCreateOnlyRef] in
        // createOnlyRefs: baselineRef must stay pinned, secondCreateOnlyRef must be created,
        // and preTurnRef must update.
        yield* fileSystem.writeFileString(path.join(cwd, "a.txt"), "v2\n");
        const secondStaged = yield* checkpoints.stageCheckpoint!({
          cwd,
          checkpointRef: preTurnRef,
        });
        assert.notStrictEqual(secondStaged.commitOid, firstStaged.commitOid);
        yield* checkpoints.publishCheckpointRefs!({
          cwd,
          commitOid: secondStaged.commitOid,
          checkpointRef: baselineRef,
          alsoCheckpointRefs: [secondCreateOnlyRef, preTurnRef],
          createOnlyRefs: [baselineRef, secondCreateOnlyRef],
        });
        assert.strictEqual(
          yield* checkpoints.resolveCheckpointCommit({ cwd, checkpointRef: baselineRef }),
          firstStaged.commitOid,
        );
        assert.strictEqual(
          yield* checkpoints.resolveCheckpointCommit({ cwd, checkpointRef: secondCreateOnlyRef }),
          secondStaged.commitOid,
        );
        assert.strictEqual(
          yield* checkpoints.resolveCheckpointCommit({ cwd, checkpointRef: preTurnRef }),
          secondStaged.commitOid,
        );

        // captureCheckpoint also honors createOnlyRefs so the fallback path never overwrites baselines.
        yield* fileSystem.writeFileString(path.join(cwd, "a.txt"), "v3\n");
        yield* checkpoints.captureCheckpoint({
          cwd,
          checkpointRef: baselineRef,
          alsoCheckpointRefs: [preTurnRef],
          createOnlyRefs: [baselineRef],
        });
        assert.strictEqual(
          yield* checkpoints.resolveCheckpointCommit({ cwd, checkpointRef: baselineRef }),
          firstStaged.commitOid,
        );
        const thirdCommit = yield* checkpoints.resolveCheckpointCommit({
          cwd,
          checkpointRef: preTurnRef,
        });
        assert.notStrictEqual(thirdCommit, secondStaged.commitOid);
      }),
  );
});

it.effect(
  "GitVcsDriver.checkpoints.stageCheckpoint does not rebuild scratch index when commit-tree fails",
  () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const realProcess = yield* VcsProcess.VcsProcess;
      const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-commit-tree-fail-" });
      const runReal = (args: ReadonlyArray<string>) =>
        realProcess.run({
          operation: "GitVcsDriver.test.setup",
          command: "git",
          args: ["-C", cwd, ...args],
          cwd,
          spawnCwd: process.cwd(),
        });
      yield* runReal(["init"]);
      yield* runReal(["config", "user.email", "test@test.com"]);
      yield* runReal(["config", "user.name", "Test"]);
      yield* fileSystem.writeFileString(path.join(cwd, "a.txt"), "v1\n");
      yield* runReal(["add", "a.txt"]);
      yield* runReal(["commit", "-m", "v1"]);
      yield* fileSystem.writeFileString(path.join(cwd, "a.txt"), "v2\n");

      const observedSubcommands: Array<string> = [];
      let failCommitTree = false;
      const wrappedProcess = Layer.succeed(VcsProcess.VcsProcess, {
        run: (input) =>
          Effect.suspend(() => {
            const subcommand =
              input.args[2] === "--no-optional-locks" ? input.args[3] : input.args[2];
            if (subcommand) {
              observedSubcommands.push(subcommand);
            }
            if (failCommitTree && subcommand === "commit-tree") {
              return Effect.fail(
                new VcsProcessExitError({
                  operation: input.operation,
                  command: "git commit-tree",
                  cwd: input.cwd,
                  exitCode: 128,
                  detail: "fatal: unable to write commit object",
                }),
              );
            }
            return realProcess.run(input);
          }),
      });

      const driver = yield* GitVcsDriver.makeVcsDriverShape().pipe(Effect.provide(wrappedProcess));
      const checkpointRef = CheckpointRef.make("refs/threadlines/checkpoints/t-ct/pre/turn/1");
      // First stage warms the scratch index cache on this dirty repo.
      yield* driver.checkpoints!.stageCheckpoint!({ cwd, checkpointRef });

      // Second stage on the unchanged dirty repo reuses the staged tree via
      // onCleanTree (`git add` count = 0); a commit-tree failure must fail
      // immediately without triggering a cold rebuild.
      observedSubcommands.length = 0;
      failCommitTree = true;
      const unchangedResult = yield* driver.checkpoints!.stageCheckpoint!({
        cwd,
        checkpointRef,
      }).pipe(Effect.result);
      assert.strictEqual(unchangedResult._tag, "Failure");
      assert.strictEqual(observedSubcommands.filter((cmd) => cmd === "add").length, 0);
      assert.strictEqual(observedSubcommands.filter((cmd) => cmd === "commit-tree").length, 1);

      // Third stage after another edit uses the warm scratch index (`git add`
      // count = 1); a commit-tree failure still must not trigger a cold rebuild.
      yield* fileSystem.writeFileString(path.join(cwd, "a.txt"), "v3\n");
      observedSubcommands.length = 0;
      const editedResult = yield* driver.checkpoints!.stageCheckpoint!({
        cwd,
        checkpointRef,
      }).pipe(Effect.result);
      assert.strictEqual(editedResult._tag, "Failure");
      assert.strictEqual(observedSubcommands.filter((cmd) => cmd === "add").length, 1);
      assert.strictEqual(observedSubcommands.filter((cmd) => cmd === "commit-tree").length, 1);
    }).pipe(Effect.provide(VcsProcess.layer.pipe(Layer.provideMerge(NodeServices.layer)))),
);

it.live(
  "GitVcsDriver.checkpoints.publishCheckpointRefs retries transient ref lock contention",
  () => {
    let attempts = 0;
    let observedEnv: NodeJS.ProcessEnv | undefined;
    return Effect.gen(function* () {
      const driver = yield* GitVcsDriver.makeVcsDriverShape();
      const ref = CheckpointRef.make("refs/threadlines/checkpoints/t-lock/pre/turn/1");
      yield* driver.checkpoints!.publishCheckpointRefs!({
        cwd: "/repo",
        commitOid: "1111111111111111111111111111111111111111",
        checkpointRef: ref,
      });
      assert.strictEqual(attempts, 3);
      assert.strictEqual(observedEnv?.LC_ALL, "C");
      assert.strictEqual(observedEnv?.LANGUAGE, "C");
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          NodeServices.layer,
          Layer.mock(VcsProcess.VcsProcess)({
            run: (input) =>
              Effect.suspend(() => {
                attempts += 1;
                observedEnv = input.env;
                if (attempts < 3) {
                  return Effect.fail(
                    new VcsProcessExitError({
                      operation: input.operation,
                      command: "git update-ref --stdin",
                      cwd: input.cwd,
                      exitCode: 128,
                      detail:
                        "fatal: cannot lock ref 'refs/threadlines/checkpoints/t-lock/pre/turn/1': Unable to create 'packed-refs.lock': File exists.",
                    }),
                  );
                }
                return Effect.succeed({
                  exitCode: ChildProcessSpawner.ExitCode(0),
                  stdout: "",
                  stderr: "",
                  stdoutTruncated: false,
                  stderrTruncated: false,
                });
              }),
          }),
        ),
      ),
    );
  },
);

it.live(
  "GitVcsDriver.listIgnoredTrackedPaths caches across unchanged index/gitignore and invalidates on new .gitignore",
  () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const realProcess = yield* VcsProcess.VcsProcess;
      const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-ignored-cache-" });
      const runReal = (args: ReadonlyArray<string>) =>
        realProcess.run({
          operation: "GitVcsDriver.test.setup",
          command: "git",
          args: ["-C", cwd, ...args],
          cwd,
          spawnCwd: process.cwd(),
        });
      yield* runReal(["init"]);
      yield* runReal(["config", "user.email", "test@test.com"]);
      yield* runReal(["config", "user.name", "Test"]);
      yield* fileSystem.makeDirectory(path.join(cwd, "nested"), { recursive: true });
      yield* fileSystem.writeFileString(path.join(cwd, ".gitignore"), "secret.txt\n");
      yield* fileSystem.writeFileString(path.join(cwd, "secret.txt"), "s\n");
      yield* fileSystem.writeFileString(path.join(cwd, "nested", "kept.txt"), "k\n");
      yield* runReal(["add", "-f", ".gitignore", "secret.txt", "nested/kept.txt"]);

      // Age git metadata + .gitignore past the 2-second racy stat window.
      const past = new Date(Date.now() - 10_000);
      for (const rel of [".git/index", ".git/config", ".git/info/exclude", ".gitignore"]) {
        yield* fileSystem.utimes(path.join(cwd, rel), past, past).pipe(Effect.ignore);
      }

      let ignoredSpawnCount = 0;
      const countingProcess = Layer.succeed(VcsProcess.VcsProcess, {
        run: (input) =>
          Effect.suspend(() => {
            if (input.operation === "GitVcsDriver.listIgnoredTrackedPaths") {
              ignoredSpawnCount += 1;
            }
            return realProcess.run(input);
          }),
      });

      const driver = yield* GitVcsDriver.makeVcsDriverShape().pipe(Effect.provide(countingProcess));
      // First pass populates gitignore paths + ignored-tracked cache.
      yield* driver.listWorkspaceFiles(cwd);
      const first = yield* driver.listIgnoredTrackedPaths!(cwd);
      assert.deepStrictEqual(first, ["secret.txt"]);
      assert.strictEqual(ignoredSpawnCount, 1);

      // Second pass without index/.gitignore changes hits the stat cache (no extra git spawn).
      yield* driver.listWorkspaceFiles(cwd);
      const second = yield* driver.listIgnoredTrackedPaths!(cwd);
      assert.deepStrictEqual(second, ["secret.txt"]);
      assert.strictEqual(ignoredSpawnCount, 1);

      // Adding a new untracked nested .gitignore invalidates the cache immediately.
      yield* fileSystem.writeFileString(path.join(cwd, "nested", ".gitignore"), "kept.txt\n");
      yield* driver.listWorkspaceFiles(cwd);
      const third = yield* driver.listIgnoredTrackedPaths!(cwd);
      assert.deepStrictEqual([...third].toSorted(), ["nested/kept.txt", "secret.txt"]);
      assert.strictEqual(ignoredSpawnCount, 2);
    }).pipe(Effect.provide(VcsProcess.layer.pipe(Layer.provideMerge(NodeServices.layer)))),
);
