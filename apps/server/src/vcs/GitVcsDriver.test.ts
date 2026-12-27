import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Tracer from "effect/Tracer";
import { ChildProcessSpawner } from "effect/process";
import { assert, it } from "@effect/vitest";

import {
  CheckpointRef,
  GitCommandError,
  VcsProcessExitError,
  VcsProcessTimeoutError,
} from "@threadlines/contracts";
import { ServerConfig } from "../config.ts";
import { GIT_NOT_SET_UP_ON_MAC, GIT_SETUP_OPENED_ON_MAC } from "./gitLaunch.ts";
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

it.effect("warms the checkpoint cache from a worktree created by the separate Git driver", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.makeTempDirectoryScoped();
    const cwd = path.join(root, "linked");
    yield* runGit(root, ["init"]);
    yield* runGit(root, ["config", "user.email", "test@test.com"]);
    yield* runGit(root, ["config", "user.name", "Test"]);
    yield* runGit(root, ["config", "core.autocrlf", "true"]);
    yield* fs.writeFileString(path.join(root, ".gitattributes"), "* text=auto eol=lf\n");
    yield* fs.writeFileString(path.join(root, "file.txt"), "content\n");
    yield* runGit(root, ["add", "."]);
    yield* runGit(root, ["commit", "-qm", "base"]);
    const driver = yield* GitVcsDriver.GitVcsDriver;
    yield* driver.createWorktree({ cwd: root, path: cwd, refName: "HEAD", newRefName: "topic" });
    const checkpoints = (yield* VcsDriverService.VcsDriver).checkpoints!;
    const spans: Tracer.Span[] = [];
    const tracer = Tracer.make({
      span: (options) => {
        const span = new Tracer.NativeSpan(options);
        spans.push(span);
        return span;
      },
    });
    yield* checkpoints.warmScratchIndex!({ cwd }).pipe(Effect.withTracer(tracer));
    const warm = spans.find((span) => span.name === "scratchIndex.warm");
    assert.equal(warm?.attributes.get("scratchIndex.seed"), "fresh_checkout");
    assert.isNumber(warm?.attributes.get("scratchIndex.checkout_elapsed_ms"));
    yield* checkpoints.stageCheckpoint!({
      cwd,
      checkpointRef: CheckpointRef.make("refs/threadlines/checkpoints/test/turn/1"),
    }).pipe(Effect.withTracer(tracer));
    assert.equal(
      spans.find((span) => span.name === "scratchIndex.stage")?.attributes.get("scratchIndex.seed"),
      "cached_index",
    );
    assert.isFalse(
      spans.some((span) =>
        ["read-tree", "add", "write-tree"].includes(String(span.attributes.get("git.subcommand"))),
      ),
    );
  }).pipe(Effect.provide(GitContractLayer)),
);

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

it.effect("opens Apple's installer only for a person who asked for git on this Mac", () => {
  const commands: string[] = [];
  return Effect.gen(function* () {
    const driver = yield* GitVcsDriver.makeVcsDriverShape();
    const background = yield* driver.initRepository({ cwd: "/repo" }).pipe(Effect.flip);
    assert.deepStrictEqual(commands, ["git"]);
    assert.include(background.message, GIT_NOT_SET_UP_ON_MAC);

    const asked = yield* driver
      .initRepository({ cwd: "/repo", offerGitSetup: true })
      .pipe(Effect.flip);
    assert.deepStrictEqual(commands, ["git", "git", "/usr/bin/xcode-select"]);
    assert.include(asked.message, GIT_SETUP_OPENED_ON_MAC);
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        NodeServices.layer,
        Layer.mock(VcsProcess.VcsProcess)({
          run: (input) =>
            Effect.suspend(() => {
              commands.push(input.command);
              return input.command === "git"
                ? Effect.fail(
                    new VcsProcessExitError({
                      operation: input.operation,
                      command: "git init",
                      cwd: input.cwd,
                      exitCode: 1,
                      detail: GIT_NOT_SET_UP_ON_MAC,
                    }),
                  )
                : Effect.succeed({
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

it.effect.each(["hit", "miss_dirty", "fallback_error", "scratch_failure", "timeout"] as const)(
  "validates the speculative checkpoint before accepting it (%s)",
  (scenario) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const real = yield* VcsProcess.VcsProcess;
      const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "private-checkpoint-" });
      const git = (...args: string[]) =>
        real
          .run({ operation: "setup", command: "git", args, cwd })
          .pipe(Effect.map((r) => r.stdout.trim()));
      yield* git("init");
      yield* git("config", "user.email", "test@test.com");
      yield* git("config", "user.name", "Test");
      // Include a conversion rule on a fresh checkout.
      yield* fs.writeFileString(path.join(cwd, ".gitattributes"), "*.txt text\n");
      yield* fs.writeFileString(path.join(cwd, "a.txt"), "before\n");
      yield* git("add", ".");
      yield* git("commit", "-m", "initial");
      const head = yield* git("rev-parse", "HEAD");
      const headTree = yield* git("rev-parse", "HEAD^{tree}");
      const dirty = scenario === "miss_dirty";
      if (dirty) yield* fs.writeFileString(path.join(cwd, "a.txt"), "after\n");

      const checkpointRef = CheckpointRef.make("refs/threadlines/checkpoints/private/turn/1");
      const writeStarted = yield* Deferred.make<void>();
      const commitStarted = yield* Deferred.make<void>();
      const trees: string[] = [];
      let interrupted = false;
      const spans: Tracer.Span[] = [];
      const tracer = Tracer.make({
        span: (options) => {
          const span = new Tracer.NativeSpan(options);
          spans.push(span);
          return span;
        },
      });
      const driver = yield* GitVcsDriver.makeVcsDriverShape({ speculativeCommitTree: true }).pipe(
        Effect.provideService(VcsProcess.VcsProcess, {
          run: (input) =>
            Effect.gen(function* () {
              const cmd = input.args[2];
              const failure = () =>
                new VcsProcessExitError({
                  operation: input.operation,
                  command: "git",
                  cwd,
                  exitCode: 128,
                  detail: "injected failure",
                });
              // Neither operation can finish until the other starts.
              if (cmd === "write-tree") {
                yield* Deferred.succeed(writeStarted, undefined);
                yield* Deferred.await(commitStarted);
                if (scenario === "scratch_failure") return yield* failure();
              }
              if (cmd === "commit-tree") {
                trees.push(input.args[3]!);
                if (trees.length === 1) {
                  yield* Deferred.await(writeStarted);
                  yield* Deferred.succeed(commitStarted, undefined);
                  if (dirty || scenario === "scratch_failure") {
                    return yield* Effect.never.pipe(
                      Effect.onInterrupt(() =>
                        Effect.sync(() => {
                          interrupted = true;
                        }),
                      ),
                    );
                  }
                  if (scenario === "fallback_error") return yield* failure();
                  if (scenario === "timeout") {
                    return yield* new VcsProcessTimeoutError({
                      operation: input.operation,
                      command: "git commit-tree",
                      cwd,
                      timeoutMs: 30_000,
                    });
                  }
                }
              }
              return yield* real.run(input);
            }),
        }),
      );
      const result = yield* driver.checkpoints!.stageCheckpoint!({ cwd, checkpointRef }).pipe(
        Effect.withTracer(tracer),
        Effect.result,
      );
      assert.strictEqual(trees[0], headTree);
      assert.strictEqual(yield* git("for-each-ref", "refs/threadlines/checkpoints"), "");
      assert.strictEqual(interrupted, dirty || scenario === "scratch_failure");
      if (scenario === "scratch_failure") {
        assert.strictEqual(result._tag, "Failure");
        assert.strictEqual(trees.length, 1);
        return;
      }
      assert.strictEqual(result._tag, "Success");
      if (result._tag !== "Success") return;
      const { commitOid, headCommit } = result.success;
      assert.strictEqual(headCommit, head);
      assert.strictEqual(trees.length, scenario === "hit" ? 1 : 2);
      assert.strictEqual(yield* git("show", `${commitOid}:a.txt`), dirty ? "after" : "before");
      assert.strictEqual(yield* git("rev-parse", `${commitOid}^{tree}`), trees.at(-1));
      const message = yield* git("log", "-1", "--format=%B", commitOid);
      assert.include(message, checkpointRef);
      assert.include(message, `threadlines-head: ${head}`);
      assert.include(message, "threadlines-checkout:");
      const stage = spans.find((span) => span.name === "GitVcsDriver.checkpoints.stageCheckpoint");
      assert.strictEqual(
        stage?.attributes.get("checkpoint.speculative_commit_tree"),
        scenario === "timeout" ? "fallback_error" : scenario,
      );
      const scratch = spans.find((span) => span.name === "scratchIndex.stage");
      assert.strictEqual(scratch?.attributes.get("scratchIndex.seed"), "cold");
      assert.strictEqual(scratch?.attributes.get("scratchIndex.attribute_probe"), "direct");
      assert.strictEqual(scratch?.attributes.get("scratchIndex.folder_count"), 1);
      const processes = spans.filter((span) => span.name === "VcsProcess.run");
      assert.isFalse(
        processes.some((span) => span.attributes.get("git.subcommand") === "ls-files"),
      );
      for (const cmd of ["read-tree", "add", "write-tree", "commit-tree"]) {
        assert.isTrue(
          processes.some(
            (span) =>
              span.attributes.get("git.subcommand") === cmd &&
              span.attributes.get("process.exit_code") === 0,
          ),
          cmd,
        );
      }
      for (const span of [...processes, stage!, scratch!]) {
        const values = JSON.stringify([...span.attributes]);
        for (const secret of [
          cwd,
          checkpointRef,
          headTree,
          "threadlines@users.noreply.github.com",
        ]) {
          assert.notInclude(values, secret);
        }
      }
    }).pipe(Effect.provide(VcsProcess.layer.pipe(Layer.provideMerge(NodeServices.layer)))),
);

it.effect(
  "reuses a warmed dirty tree and rebuilds only for a missing object on commit failure",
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

      const driver = yield* GitVcsDriver.makeVcsDriverShape({ speculativeCommitTree: false }).pipe(
        Effect.provide(wrappedProcess),
      );
      const checkpointRef = CheckpointRef.make("refs/threadlines/checkpoints/t-ct/pre/turn/1");
      const speculativeDriver = yield* GitVcsDriver.makeVcsDriverShape({
        speculativeCommitTree: true,
      }).pipe(Effect.provide(wrappedProcess));
      const checkpoints = speculativeDriver.checkpoints!;
      yield* checkpoints.warmScratchIndex!({ cwd });
      assert.include(observedSubcommands, "write-tree");
      assert.notInclude(observedSubcommands, "commit-tree");
      observedSubcommands.length = 0;
      const staged = yield* checkpoints.stageCheckpoint!({ cwd, checkpointRef });
      assert.strictEqual(
        (yield* runReal(["show", `${staged.commitOid}:a.txt`])).stdout.trim(),
        "v2",
      );
      assert.include(observedSubcommands, "status");
      for (const cmd of ["add", "ls-files", "write-tree"])
        assert.notInclude(observedSubcommands, cmd);

      observedSubcommands.length = 0;
      const repeated = yield* checkpoints.stageCheckpoint!({ cwd, checkpointRef });
      assert.strictEqual(
        (yield* runReal(["show", `${repeated.commitOid}:a.txt`])).stdout.trim(),
        "v2",
      );
      assert.strictEqual(observedSubcommands.filter((cmd) => cmd === "commit-tree").length, 1);
      assert.include(observedSubcommands, "status");
      assert.notInclude(observedSubcommands, "add");

      // No ref protects the dirty tree. Git can prune it between captures.
      yield* runReal(["prune", "--expire=now"]);
      observedSubcommands.length = 0;
      const rebuilt = yield* checkpoints.stageCheckpoint!({ cwd, checkpointRef });
      assert.strictEqual(
        (yield* runReal(["show", `${rebuilt.commitOid}:a.txt`])).stdout.trim(),
        "v2",
      );
      assert.strictEqual(observedSubcommands.filter((cmd) => cmd === "add").length, 1);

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

it.live("stages a checkout as it was at an earlier moment", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.makeTempDirectoryScoped();
    // A project can be a folder inside its repository.
    const cwd = path.join(root, "repo", "project");
    const driver = yield* GitVcsDriver.GitVcsDriver;
    const checkpoints = (yield* VcsDriverService.VcsDriver).checkpoints!;
    const git = (...args: ReadonlyArray<string>) =>
      driver
        .execute({ operation: "GitVcsDriver.test.asOf", cwd, args })
        .pipe(Effect.map((result) => result.stdout));
    const put = (name: string, contents: string) =>
      fs
        .makeDirectory(path.dirname(path.join(cwd, name)), { recursive: true })
        .pipe(Effect.andThen(fs.writeFileString(path.join(cwd, name), contents)));

    const before = [
      "turn.txt",
      "both.txt",
      "later.txt",
      "a/turn-deletes.txt",
      "b/later-deletes.txt",
    ];
    yield* fs.makeDirectory(cwd, { recursive: true });
    yield* git("init", "..");
    yield* Effect.forEach(before, (name) => put(name, "before"));
    yield* put("old/inner/file.txt", "before");
    yield* fs.rename(path.join(cwd, "old"), path.join(root, "old"));
    yield* fs.writeFileString(path.join(root, "old.txt"), "before");
    yield* put(".gitignore", "secret.env");
    yield* put("secret.env", "secret");
    yield* put("made/secret.env", "secret");
    yield* put("folder-to-file/file.txt", "before");
    yield* put("folder-to-link/file.txt", "before");
    yield* put("notes.txt", "before");
    yield* put("swapped/file.txt", "before");
    yield* put("named/file.txt", "before");
    yield* put("Case.txt", "before");
    yield* put("swapped-by-turn/file.txt", "before");
    for (const name of ["swapped", "swapped-by-turn"]) {
      yield* fs.makeDirectory(path.join(root, name));
      yield* fs.writeFileString(path.join(root, name, "file.txt"), "another");
    }
    // Windows may refuse to make one.
    const hasLinks = process.platform !== "win32";
    const swap = (name: string) =>
      fs
        .rename(path.join(cwd, name), path.join(root, `${name}-out`))
        .pipe(Effect.andThen(fs.rename(path.join(root, name), path.join(cwd, name))));
    const checkpointRef = CheckpointRef.make("refs/threadlines/checkpoints/as-of/turn/1");
    const earlier = yield* checkpoints.stageCheckpoint!({ cwd, checkpointRef });

    yield* Effect.sleep("20 millis");
    const sinceMs = yield* Clock.currentTimeMillis;
    yield* Effect.sleep("20 millis");
    yield* put("turn.txt", "turn");
    yield* put("both.txt", "turn");
    yield* put("made/by-turn.txt", "turn");
    yield* put("notes.txt", "turn");
    // Neither leaves a time on the file inside.
    yield* fs.rename(path.join(cwd, "named"), path.join(cwd, "renamed-by-turn"));
    yield* swap("swapped-by-turn");
    if (hasLinks) {
      // The name of the file that was in it still finds one.
      yield* fs.remove(path.join(cwd, "folder-to-link"), { recursive: true });
      yield* fs.symlink("swapped", path.join(cwd, "folder-to-link"));
    }
    yield* fs.rename(path.join(cwd, "Case.txt"), path.join(cwd, "case.txt"));
    yield* fs.remove(path.join(cwd, "a/turn-deletes.txt"));
    yield* Effect.sleep("20 millis");
    const timeMs = yield* Clock.currentTimeMillis;
    yield* Effect.sleep("20 millis");
    yield* put("both.txt", "later");
    yield* put("later.txt", "later");
    yield* put("added-later.txt", "later");
    // Taken for the turn's: nothing says when a file was removed.
    yield* fs.remove(path.join(cwd, "b/later-deletes.txt"));
    // Both keep the modification times they had long before.
    yield* fs.rename(path.join(root, "old.txt"), path.join(cwd, "moved-in.txt"));
    yield* fs.rename(path.join(root, "old"), path.join(cwd, "moved-in"));
    yield* swap("swapped");
    yield* fs.remove(path.join(cwd, "folder-to-file"), { recursive: true });
    yield* put("folder-to-file", "later");
    // Shows files that were there all along, and hides another.
    yield* put(".gitignore", "notes.txt");

    const staged = yield* checkpoints.stageCheckpoint!({
      cwd,
      checkpointRef,
      asOf: { sinceMs, timeMs, earlierCommit: earlier.commitOid },
    });
    const names = (yield* git("ls-tree", "-r", "--name-only", staged.commitOid)).trim().split("\n");
    const contents = yield* Effect.forEach(names, (name) =>
      git("show", `${staged.commitOid}:./${name}`).pipe(
        Effect.map((text) => [name, text] as const),
      ),
    );
    assert.deepEqual(Object.fromEntries(contents), {
      ".gitignore": "secret.env",
      "both.txt": "before",
      "case.txt": "before",
      "folder-to-file/file.txt": "before",
      ...(hasLinks ? { "folder-to-link": "swapped" } : { "folder-to-link/file.txt": "before" }),
      "later.txt": "before",
      "made/by-turn.txt": "turn",
      "notes.txt": "before",
      "renamed-by-turn/file.txt": "before",
      "swapped-by-turn/file.txt": "another",
      "swapped/file.txt": "before",
      "turn.txt": "turn",
    });
    // Still says where it was taken, which Undo checks.
    yield* checkpoints.publishCheckpointRefs!({ cwd, commitOid: staged.commitOid, checkpointRef });
    assert.deepEqual(
      yield* checkpoints.checkpointCheckouts({ cwd, checkpointRefs: [checkpointRef] }),
      ["here"],
    );
  }).pipe(Effect.scoped, Effect.provide(GitContractLayer)),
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
