// @effect-diagnostics nodeBuiltinImport:off
import { execFileSync, spawnSync } from "node:child_process";
import { rmSync, symlinkSync } from "node:fs";
import path from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import * as Data from "effect/Data";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import { TestClock } from "effect/testing";
import * as Tracer from "effect/Tracer";
import * as PlatformError from "effect/PlatformError";
import { describe, expect } from "vite-plus/test";
import { VcsProcessTimeoutError } from "@threadlines/contracts";

import {
  attributeProbeMode,
  checkoutPathKey,
  makeScratchIndexes,
  SCRATCH_INDEX_CACHE_PREFIX,
  type ScratchIndexGit,
} from "./scratchIndex.ts";

/** A failure the code under test only passes along. */
class TestFailure extends Data.TaggedError("TestFailure")<{ readonly message: string }> {}

describe("makeScratchIndexes", () => {
  it("uses direct attribute probes through each platform's folder limit", () => {
    expect(attributeProbeMode(439, "win32")).toBe("direct");
    expect(attributeProbeMode(1_024, "win32")).toBe("direct");
    expect(attributeProbeMode(1_025, "win32")).toBe("check_ignore");
    expect(attributeProbeMode(2_000, "darwin")).toBe("direct");
    expect(attributeProbeMode(2_001, "linux")).toBe("check_ignore");
  });

  it.effect("checks ignored attribute candidates in one batch above the folder limit", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const cwd = yield* fs.makeTempDirectoryScoped();
      const { withScratchIndex } = yield* makeScratchIndexes;
      for (const count of [439, 2_001]) {
        const files = Array.from({ length: count - 1 }, (_, i) => `dir${i}/file.txt\0`).join("");
        const probes: string[] = [];
        yield* withScratchIndex({
          cwd,
          purpose: "checkpoint",
          tree: null,
          stageCheckout: true,
          precomputedDirs: {
            toplevel: cwd,
            gitDir: cwd,
            gitCommonDir: cwd,
            showPrefix: "",
            treeId: null,
          },
          git: (args, _env, options) =>
            Effect.sync(() => {
              if (args[0] === "check-ignore") {
                probes.push(options!.stdin!);
                expect(args).toEqual(["check-ignore", "--no-index", "-z", "--stdin"]);
              }
              return { stdout: args[0] === "ls-files" ? files : "" };
            }),
          use: () => Effect.void,
        });
        expect(probes).toHaveLength(count === 439 ? 0 : 1);
        if (count === 2_001) expect(probes[0]).toContain("dir1999/.gitattributes\0");
      }
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("keeps using its cache when a changed file is edited again", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const repo = yield* fileSystem.makeTempDirectoryScoped({ prefix: "scratch-index-test-" });
      const run = (args: ReadonlyArray<string>, env: NodeJS.ProcessEnv = {}) =>
        execFileSync("git", args, { cwd: repo, env: { ...process.env, ...env }, encoding: "utf8" });
      run(["init", "-q"]);
      run(["config", "user.email", "test@test.com"]);
      run(["config", "user.name", "Test"]);
      yield* fileSystem.writeFileString(path.join(repo, "file.txt"), "committed\n");
      run(["add", "."]);
      run(["commit", "-qm", "initial"]);

      const loads: Array<ReadonlyArray<string>> = [];
      const git: ScratchIndexGit<TestFailure> = (args, env) =>
        Effect.try({
          try: () => {
            // Loads of the scratch index itself, not of a listing's.
            if (args[0] === "read-tree" && env.GIT_INDEX_FILE?.includes("t3-checkpoint-index-")) {
              loads.push(args);
            }
            return { stdout: run(args, env) };
          },
          catch: (error) => new TestFailure({ message: String(error) }),
        });
      const { withScratchIndex } = yield* makeScratchIndexes;
      const snapshot = withScratchIndex({
        cwd: repo,
        purpose: "checkpoint",
        tree: "HEAD",
        git,
        use: (env) =>
          git(["add", "-A", "--", "."], env).pipe(Effect.andThen(git(["write-tree"], env))),
      });

      // The first snapshot builds the cache from a file that differs from HEAD.
      yield* fileSystem.writeFileString(path.join(repo, "file.txt"), "edit one\n");
      yield* snapshot;
      loads.length = 0;

      // Editing it again must not push the next snapshot onto the cold path.
      yield* fileSystem.writeFileString(path.join(repo, "file.txt"), "edit two\n");
      const tree = yield* snapshot;
      expect(loads).toEqual([["read-tree", "-m", "-i", "HEAD"]]);

      run(["add", "-A"]);
      expect(tree.stdout.trim()).toBe(run(["write-tree"]).trim());
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("stages a checkpoint over its cache to the same tree a cold one gets", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const repo = yield* fileSystem.makeTempDirectoryScoped({ prefix: "scratch-index-test-" });
      const write = (file: string, text: string) =>
        fileSystem.writeFileString(path.join(repo, file), text);
      const run = (args: ReadonlyArray<string>, env: NodeJS.ProcessEnv = {}) =>
        execFileSync("git", args, { cwd: repo, env: { ...process.env, ...env }, encoding: "utf8" });
      run(["init", "-q"]);
      run(["config", "user.email", "test@test.com"]);
      run(["config", "user.name", "Test"]);
      // Every time git reads a .dat file's bytes, the counter grows.
      const counter = path.join(repo, ".git", "reads");
      const script = `require("fs").appendFileSync(${JSON.stringify(counter)}, "x"); process.stdin.pipe(process.stdout)`;
      run(["config", "filter.count.clean", `node -e '${script}'`]);
      // As on Windows: a mode, and whether a path is a link, are whatever the index says.
      run(["config", "core.filemode", "false"]);
      run(["config", "core.symlinks", "false"]);
      // Making a link on Windows takes rights a test run may not have.
      const links = process.platform !== "win32";
      // `text=auto` reads a changed file's index blob to decide its line endings.
      yield* write(".gitattributes", "*.dat filter=count\n*.txt text=auto\n");
      yield* write(".gitignore", "*.log\n");
      yield* write("tracked.txt", "committed\n");
      yield* write("tool.sh", "echo hi\n");
      yield* write("kept.log", "tracked though ignored\n");
      yield* write("old.sh", "echo old\n");
      run(["add", "."]);
      run(["add", "-f", "kept.log"]);
      run(["update-index", "--chmod=+x", "old.sh"]);
      // Committed with Windows line endings, as text=auto would not store them.
      yield* write("crlf.txt", "one\r\n");
      const crlfBlob = run(["hash-object", "-w", "--no-filters", "crlf.txt"]).trim();
      run(["update-index", "--add", "--cacheinfo", `100644,${crlfBlob},crlf.txt`]);
      run(["commit", "-qm", "initial"]);
      // A submodule that is not checked out: only the commit it records.
      yield* fileSystem.makeDirectory(path.join(repo, "sub"));
      const firstCommit = run(["rev-parse", "HEAD"]).trim();
      run(["update-index", "--add", "--cacheinfo", `160000,${firstCommit},sub`]);
      run(["commit", "-qm", "submodule"]);
      const reads = () =>
        fileSystem.readFileString(counter).pipe(
          Effect.map((text) => text.length),
          Effect.orElseSucceed(() => 0),
        );

      const git: ScratchIndexGit<TestFailure> = (args, env, options) =>
        Effect.try({
          try: () => {
            const result = spawnSync("git", args, {
              cwd: repo,
              env: { ...process.env, ...env },
              encoding: "utf8",
              ...(options?.stdin !== undefined ? { input: options.stdin } : {}),
            });
            if (result.status !== 0 && options?.allowNonZeroExit !== true) {
              throw new Error(`git ${args.join(" ")} exited ${result.status}: ${result.stderr}`);
            }
            return {
              stdout: result.stdout,
              ...(result.status !== null ? { exitCode: result.status } : {}),
            };
          },
          catch: (error) => new TestFailure({ message: String(error) }),
        });
      const { withScratchIndex } = yield* makeScratchIndexes;
      const snapshot = withScratchIndex({
        cwd: repo,
        purpose: "checkpoint",
        tree: "HEAD",
        git,
        stageCheckout: true,
        use: (env) => git(["write-tree"], env).pipe(Effect.map((result) => result.stdout.trim())),
      });
      const coldTree = () => {
        const env = { GIT_INDEX_FILE: path.join(repo, ".git", "cold-index") };
        run(["read-tree", "HEAD"], env);
        run(["add", "-A", "--", "."], env);
        return run(["write-tree"], env).trim();
      };

      // Files never committed: one that stays, one that becomes ignored.
      yield* write("data.dat", "never committed\n");
      yield* write("draft.txt", "will be ignored\n");
      yield* write("notes.md", "renamed later by case alone\n");
      yield* write("crlf.txt", "two\n");
      if (links) {
        yield* fileSystem.symlink("tracked.txt", path.join(repo, "link.txt"));
      }
      // Before the tree has a docs folder, under any spelling.
      yield* fileSystem.makeDirectory(path.join(repo, "Docs"));
      yield* write("Docs/guide.md", "a guide\n");
      // A folder renamed later by case alone, and a nested repository that
      // later loses its .git.
      yield* fileSystem.makeDirectory(path.join(repo, "notesdir"));
      yield* write("notesdir/a.md", "in a folder\n");
      yield* fileSystem.makeDirectory(path.join(repo, "vendor"));
      yield* write("vendor/source.txt", "vendored\n");
      execFileSync("git", ["init", "-q"], { cwd: path.join(repo, "vendor") });
      execFileSync("git", ["add", "."], { cwd: path.join(repo, "vendor") });
      execFileSync(
        "git",
        ["-c", "user.email=t@t.com", "-c", "user.name=T", "commit", "-qm", "vendored"],
        { cwd: path.join(repo, "vendor") },
      );
      // Written well before the index, so git need not read it again to be
      // sure it did not change in the instant the index was written.
      const hourAgo = new Date(Date.now() - 3_600_000);
      yield* fileSystem.utimes(path.join(repo, "data.dat"), hourAgo, hourAgo);
      yield* snapshot;
      const readsAfterFirst = yield* reads();
      expect(readsAfterFirst).toBeGreaterThan(0);

      // The tree gains an ignored file, one never-committed file is now
      // ignored, a committed file changes and a new one appears.
      yield* write("added.log", "tracked though ignored, after the cache\n");
      run(["add", "-f", "added.log"]);
      // The tree also makes a file executable without touching its bytes,
      // and moves the submodule to another commit.
      run(["update-index", "--chmod=+x", "tool.sh"]);
      // The tree stops tracking an executable file that stays on disk, and
      // gains a docs folder spelled unlike the one on disk.
      run(["rm", "--cached", "-q", "old.sh"]);
      const indexBlob = run(["rev-parse", "HEAD:tracked.txt"]).trim();
      run(["update-index", "--add", "--cacheinfo", `100644,${indexBlob},docs/index.md`]);
      run(["update-index", "--cacheinfo", `160000,${run(["rev-parse", "HEAD"]).trim()},sub`]);
      run(["commit", "-qm", "second"]);
      yield* write(".gitignore", "*.log\ndraft.txt\n");
      yield* write("tracked.txt", "edited\n");
      yield* write("fresh.md", "new\n");
      yield* fileSystem.rename(path.join(repo, "notes.md"), path.join(repo, "NOTES.md"));
      yield* fileSystem.rename(path.join(repo, "notesdir"), path.join(repo, "NOTESDIR"));
      yield* write("NOTESDIR/b.md", "new in the renamed folder\n");
      yield* write("crlf.txt", "three\r\n");
      if (links) {
        // A file where a link was.
        yield* fileSystem.remove(path.join(repo, "link.txt"));
        yield* write("link.txt", "now a file\n");
      }
      // The same folder as Docs where names ignore case, another one elsewhere.
      yield* fileSystem.makeDirectory(path.join(repo, "docs"), { recursive: true });
      yield* write("docs/index.md", "committed\n");
      yield* fileSystem.remove(path.join(repo, "vendor", ".git"), { recursive: true });
      const tree = yield* snapshot;

      // The unchanged never-committed file was not read again.
      expect(yield* reads()).toBe(readsAfterFirst);
      expect(tree).toBe(coldTree());
      // Where the docs files land depends on whether the file system ignores case.
      const names = run(["ls-tree", "-r", "--name-only", tree])
        .trim()
        .split("\n")
        .filter((name) => !name.toLowerCase().startsWith("docs/") && name !== "link.txt");
      expect(names).toEqual([
        ".gitattributes",
        ".gitignore",
        "NOTES.md",
        "NOTESDIR/a.md",
        "NOTESDIR/b.md",
        "added.log",
        "crlf.txt",
        "data.dat",
        "fresh.md",
        "kept.log",
        "old.sh",
        "sub",
        "tool.sh",
        "tracked.txt",
        "vendor/source.txt",
      ]);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "uses onCleanTree on a clean warmed checkout and falls back on edits, untracked files, moved submodules, or rule drift",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const repo = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "scratch-index-clean-test-",
        });
        const subSource = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "scratch-index-sub-",
        });
        const runIn = (cwd: string, args: ReadonlyArray<string>, env: NodeJS.ProcessEnv = {}) =>
          execFileSync("git", args, { cwd, env: { ...process.env, ...env }, encoding: "utf8" });
        const run = (args: ReadonlyArray<string>, env: NodeJS.ProcessEnv = {}) =>
          runIn(repo, args, env);

        runIn(subSource, ["init", "-q"]);
        runIn(subSource, ["config", "user.email", "test@test.com"]);
        runIn(subSource, ["config", "user.name", "Test"]);
        yield* fileSystem.writeFileString(path.join(subSource, "sub.txt"), "v1\n");
        runIn(subSource, ["add", "."]);
        runIn(subSource, ["commit", "-qm", "sub v1"]);

        run(["init", "-q"]);
        run(["config", "user.email", "test@test.com"]);
        run(["config", "user.name", "Test"]);
        yield* fileSystem.writeFileString(path.join(repo, "file.txt"), "initial\n");
        run(["add", "."]);
        run(["-c", "protocol.file.allow=always", "submodule", "add", "-q", subSource, "sub"]);
        run(["config", "-f", ".gitmodules", "submodule.sub.ignore", "all"]);
        run(["add", "."]);
        run(["commit", "-qm", "initial with ignored submodule"]);

        const commands: Array<ReadonlyArray<string>> = [];
        const git: ScratchIndexGit<TestFailure> = (args, env, options) =>
          Effect.try({
            try: () => {
              commands.push(args);
              const result = spawnSync("git", args, {
                cwd: repo,
                env: { ...process.env, ...env },
                encoding: "utf8",
                ...(options?.stdin !== undefined ? { input: options.stdin } : {}),
              });
              if (result.status !== 0 && options?.allowNonZeroExit !== true) {
                throw new Error(`git ${args.join(" ")} exited ${result.status}: ${result.stderr}`);
              }
              return {
                stdout: result.stdout,
                ...(result.status !== null ? { exitCode: result.status } : {}),
              };
            },
            catch: (error) => new TestFailure({ message: String(error) }),
          });

        const coldTree = () => {
          const env = { GIT_INDEX_FILE: path.join(repo, ".git", "cold-index") };
          run(["read-tree", "HEAD"], env);
          run(["add", "-A", "--", "."], env);
          return run(["write-tree"], env).trim();
        };

        const { withScratchIndex, warmScratchIndex } = yield* makeScratchIndexes;
        let cleanHits = 0;
        const captureTree = (onCleanHook?: () => Effect.Effect<void>) =>
          withScratchIndex({
            cwd: repo,
            purpose: "checkpoint",
            tree: "HEAD",
            treeIsHead: true,
            git,
            stageCheckout: true,
            onCleanTree: (treeOid) =>
              Effect.gen(function* () {
                cleanHits += 1;
                if (onCleanHook !== undefined) {
                  yield* onCleanHook();
                }
                return treeOid;
              }),
            use: (env) => git(["write-tree"], env).pipe(Effect.map((r) => r.stdout.trim())),
          });

        // Pre-warm cache without writing commits or refs; second warm is a no-op.
        yield* warmScratchIndex({ cwd: repo, tree: "HEAD", git });
        commands.length = 0;
        yield* warmScratchIndex({ cwd: repo, tree: "HEAD", git });
        expect(commands.some((args) => args[0] === "add" || args[0] === "read-tree")).toBe(false);

        // Clean checkout with warm cache takes onCleanTree directly (no add -A / write-tree).
        commands.length = 0;
        const cleanTree = yield* captureTree();
        expect(cleanHits).toBe(1);
        expect(cleanTree).toBe(coldTree());
        expect(commands.some((args) => args[0] === "add" || args[0] === "write-tree")).toBe(false);

        // Dirty file inside the submodule does not change HEAD's gitlink tree,
        // matching git add -A, so onCleanTree still matches coldTree.
        yield* fileSystem.writeFileString(path.join(repo, "sub", "dirty.txt"), "inside sub\n");
        const subDirtyTree = yield* captureTree();
        expect(cleanHits).toBe(2);
        expect(subDirtyTree).toBe(coldTree());
        yield* fileSystem.remove(path.join(repo, "sub", "dirty.txt"));

        // Moving the submodule's HEAD commit MUST NOT take onCleanTree even with ignore=all.
        yield* fileSystem.writeFileString(path.join(repo, "sub", "sub.txt"), "v2\n");
        runIn(path.join(repo, "sub"), ["config", "user.email", "test@test.com"]);
        runIn(path.join(repo, "sub"), ["config", "user.name", "Test"]);
        runIn(path.join(repo, "sub"), ["add", "."]);
        runIn(path.join(repo, "sub"), ["commit", "-qm", "sub v2"]);
        const movedSubTree = yield* captureTree();
        expect(cleanHits).toBe(2);
        expect(movedSubTree).toBe(coldTree());
        run(["add", "--force", "sub"]);
        run(["commit", "-qm", "update submodule"]);
        yield* warmScratchIndex({ cwd: repo, tree: "HEAD", git });

        // Creating .gitattributes mid-flight during onCleanTree triggers cold rebuild.
        const driftedTree = yield* captureTree(() =>
          Effect.gen(function* () {
            // Let pending file reads finish before changing the rules.
            yield* fileSystem.readFileString(path.join(repo, "file.txt"));
            yield* fileSystem.writeFileString(
              path.join(repo, ".gitattributes"),
              "*.txt text=auto\n",
            );
          }).pipe(Effect.orDie),
        );
        expect(cleanHits).toBe(3);
        expect(driftedTree).toBe(coldTree());

        // Untracked file falls back to staging and matches coldTree.
        run(["add", ".gitattributes"]);
        run(["commit", "-qm", "add gitattributes"]);
        yield* warmScratchIndex({ cwd: repo, tree: "HEAD", git });
        const hitsBeforeUntracked = cleanHits;
        yield* fileSystem.writeFileString(path.join(repo, "new.txt"), "untracked\n");
        const untrackedTree = yield* captureTree();
        expect(cleanHits).toBe(hitsBeforeUntracked);
        expect(untrackedTree).toBe(coldTree());
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect.each(["joined", "timed_out", "warm_skipped", "interrupted", "tree_changed"] as const)(
    "coordinates a slow cold warm and foreground stage (%s)",
    (scenario) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const repo = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "scratch-index-join-test-",
        });
        const run = (args: ReadonlyArray<string>, env: NodeJS.ProcessEnv = {}) =>
          execFileSync("git", args, {
            cwd: repo,
            env: { ...process.env, ...env },
            encoding: "utf8",
          });
        run(["init", "-q"]);
        run(["config", "user.email", "test@test.com"]);
        run(["config", "user.name", "Test"]);
        yield* fileSystem.writeFileString(path.join(repo, "a.txt"), "hello\n");
        run(["add", "."]);
        run(["commit", "-qm", "initial"]);

        run(["config", "core.autocrlf", "true"]);
        const commands: Array<ReadonlyArray<string>> = [];
        const spans: Tracer.Span[] = [];
        const tracer = Tracer.make({
          span: (options) => {
            const span = new Tracer.NativeSpan(options);
            spans.push(span);
            return span;
          },
        });
        const addStarted = yield* Deferred.make<void>();
        const releaseAdd = yield* Deferred.make<void>();
        let addCount = 0;

        const git: ScratchIndexGit<TestFailure> = (args, env, options) =>
          Effect.gen(function* () {
            commands.push(args);
            if (args[0] === "add") {
              addCount += 1;
              if (addCount === 1) {
                yield* Deferred.succeed(addStarted, undefined);
                // A Windows process can take time to exit even after cancellation.
                yield* scenario === "timed_out" || scenario === "tree_changed"
                  ? Effect.uninterruptible(Deferred.await(releaseAdd))
                  : Deferred.await(releaseAdd);
              }
            }
            return yield* Effect.try({
              try: () => {
                const result = spawnSync("git", args, {
                  cwd: repo,
                  env: { ...process.env, ...env },
                  encoding: "utf8",
                  ...(options?.stdin !== undefined ? { input: options.stdin } : {}),
                });
                if (result.status !== 0 && options?.allowNonZeroExit !== true) {
                  throw new Error(
                    `git ${args.join(" ")} exited ${result.status}: ${result.stderr}`,
                  );
                }
                return {
                  stdout: result.stdout,
                  ...(result.status !== null ? { exitCode: result.status } : {}),
                };
              },
              catch: (error) => new TestFailure({ message: String(error) }),
            });
          });

        const { withScratchIndex, warmScratchIndex } = yield* makeScratchIndexes;
        let treeId = run(["rev-parse", "HEAD^{tree}"]).trim();
        const gitDir = path.join(repo, ".git");
        const input = {
          cwd: repo,
          tree: "HEAD",
          treeIsHead: true,
          git,
          precomputedDirs: { toplevel: repo, gitDir, gitCommonDir: gitDir, showPrefix: "", treeId },
        };
        const warm = warmScratchIndex(input).pipe(Effect.withTracer(tracer));
        const capture = withScratchIndex({
          ...input,
          purpose: "checkpoint",
          stageCheckout: true,
          onCleanTree: (oid) => Effect.succeed(oid),
          use: (env) => git(["write-tree"], env).pipe(Effect.map((r) => r.stdout.trim())),
          extractStagedTreeOid: (oid) => oid,
        }).pipe(Effect.withTracer(tracer));

        if (scenario === "interrupted") {
          const stage = yield* capture.pipe(Effect.forkChild);
          yield* Deferred.await(addStarted);
          yield* Fiber.interrupt(stage);
          yield* warm;
          expect(addCount).toBe(2);
        } else if (scenario === "tree_changed") {
          const warming = yield* warm.pipe(Effect.forkChild);
          yield* Deferred.await(addStarted);
          yield* fileSystem.writeFileString(path.join(repo, "a.txt"), "new head\n");
          run(["commit", "-qam", "move HEAD"]);
          treeId = run(["rev-parse", "HEAD^{tree}"]).trim();
          input.precomputedDirs.treeId = treeId;
          expect(yield* capture).toBe(treeId);
          yield* Deferred.succeed(releaseAdd, undefined);
          yield* Fiber.join(warming);
        } else if (scenario === "warm_skipped") {
          const stage = yield* capture.pipe(Effect.forkChild);
          yield* Deferred.await(addStarted);
          const before = commands.length;
          yield* warm;
          expect(commands).toHaveLength(before);
          yield* Deferred.succeed(releaseAdd, undefined);
          expect(yield* Fiber.join(stage)).toBe(treeId);
        } else {
          const pair = yield* Effect.all([warm, warm], { concurrency: 2 }).pipe(Effect.forkChild);
          yield* Deferred.await(addStarted);
          commands.length = 0;
          const stage = yield* capture.pipe(Effect.forkChild({ startImmediately: true }));
          yield* TestClock.adjust("6 seconds");
          expect(commands).toHaveLength(0);
          if (scenario === "joined") {
            yield* Deferred.succeed(releaseAdd, undefined);
          } else {
            yield* TestClock.adjust("10 seconds");
          }
          expect(yield* Fiber.join(stage)).toBe(treeId);
          if (scenario === "timed_out") {
            // The next capture must not need another clock advance to escape the same build.
            expect(yield* capture).toBe(treeId);
            yield* Deferred.succeed(releaseAdd, undefined);
          }
          yield* Fiber.join(pair);
          expect(commands.filter(([cmd]) => cmd === "write-tree")).toHaveLength(1);
          if (scenario === "joined") {
            expect(commands.some((args) => args.includes("status"))).toBe(true);
            expect(commands.some((args) => args.includes("-s"))).toBe(false);
          }
        }
        if (scenario !== "interrupted") {
          expect(addCount).toBe(scenario === "timed_out" || scenario === "tree_changed" ? 2 : 1);
          expect(
            spans.some((span) => span.attributes.get("scratchIndex.warm_join") === scenario),
          ).toBe(true);
        }
        expect(
          (yield* fileSystem.readDirectory(gitDir)).filter((name) =>
            /^t3-(checkpoint|preview)-index-/.test(name),
          ),
        ).toEqual([]);

        commands.length = 0;
        expect(yield* capture).toBe(treeId);
        expect(commands.some((args) => args.includes("status"))).toBe(true);
        expect(commands.some(([cmd]) => ["add", "ls-files", "write-tree"].includes(cmd!))).toBe(
          false,
        );
        yield* fileSystem.writeFileString(path.join(repo, "a.txt"), "edited after warm\n");
        commands.length = 0;
        expect(yield* capture).not.toBe(treeId);
        expect(commands.some(([cmd]) => cmd === "read-tree" || cmd === "ls-files")).toBe(false);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it("keys Windows drive and UNC aliases by the same checkout", () => {
    expect(checkoutPathKey("\\\\?\\C:\\Work\\Repo")).toBe(checkoutPathKey("c:/work/REPO/"));
    expect(checkoutPathKey("\\\\?\\UNC\\Server\\Share\\Repo")).toBe(
      checkoutPathKey("//server/share/repo"),
    );
  });

  it("ignores trailing POSIX separators but keeps the root and path case", () => {
    expect(checkoutPathKey("/Work/Repo///")).toBe(checkoutPathKey("/Work/Repo"));
    expect(checkoutPathKey("/")).toBe("/");
    expect(checkoutPathKey("/Work/Repo")).not.toBe(checkoutPathKey("/work/repo"));
  });

  it.effect.each([
    "clean",
    "lock",
    "foreground",
    "aliased worktree and common directory",
    "aliased git directory",
    "plain expired",
    "plain new commit",
    "plain same tree commit",
    "dirty",
    "untracked",
    "unmerged",
    "hook",
    "force ignored",
    "assume-unchanged",
    "skip-worktree",
    "staged",
    "staged then edited",
    "staged then restored",
    "mode",
    "info attributes",
    "root attributes",
    "nested ignored attributes",
    "autocrlf",
    "eol",
    "filter config",
    "filter",
    "forced text",
    "quoted pattern",
    "gitlink",
    "removed gitlink",
    "split",
    "sparse",
    "different head",
    "unrecorded",
    "expired",
  ] as const)("captures a fresh CRLF checkout like a cold index (%s)", (scenario) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "fresh-checkout-" });
      const cwd = path.join(root, "linked");
      const env = {
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_ATTR_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: path.join(root, "empty-global"),
        XDG_CONFIG_HOME: path.join(root, "empty-xdg"),
      };
      const run = (args: string[], dir = cwd, extra: NodeJS.ProcessEnv = {}) =>
        execFileSync("git", args, {
          cwd: dir,
          env: { ...process.env, ...env, ...extra },
          encoding: "utf8",
          stdio: "pipe",
        });
      const write = (name: string, text: string) => fs.writeFileString(path.join(cwd, name), text);
      const attrs = "* text=auto eol=lf\n*.dat -text\n";
      run(["init", "-q"], root);
      run(["config", "user.name", "Test"], root);
      run(["config", "user.email", "test@example.com"], root);
      const plain = scenario.startsWith("plain ");
      const aliased = scenario.startsWith("aliased ");
      run(["config", "core.autocrlf", plain ? "false" : "true"], root);
      yield* fs.makeDirectory(path.join(root, "nested"));
      if (!plain) {
        yield* fs.writeFileString(
          path.join(root, ".gitattributes"),
          attrs + (scenario === "filter" ? "a.txt filter=sample\n" : ""),
        );
      }
      if (aliased) {
        yield* fs.writeFileString(path.join(root, ".git/info/attributes"), "*.txt text=auto\n");
      }
      yield* fs.writeFileString(
        path.join(root, "nested/.gitignore"),
        "*.ignored\n.gitattributes\n",
      );
      if (scenario === "quoted pattern") {
        yield* fs.writeFileString(path.join(root, "my text=auto file.dat"), "quoted\r\n");
      }
      yield* fs.writeFileString(path.join(root, "nested/raw.dat"), "raw\r\n");
      yield* fs.writeFileString(path.join(root, "a.txt"), "before\n");
      yield* fs.writeFileString(path.join(root, "b.txt"), "delete\n");
      run(["add", "."], root);
      run(["commit", "-qm", "initial"], root);
      if (scenario === "filter") {
        run(["config", "filter.sample.smudge", "tr a-z A-Z"], root);
        run(["config", "filter.sample.clean", "cat"], root);
      }
      if (scenario === "hook") {
        yield* fs.writeFileString(
          path.join(root, ".git/hooks/post-checkout"),
          "#!/bin/sh\nexit 0\n",
        );
      }
      if (scenario === "forced text" || scenario === "quoted pattern") {
        yield* fs.writeFileString(
          path.join(root, ".gitattributes"),
          scenario === "forced text"
            ? "* text=auto eol=lf\n*.dat !text\n"
            : '"my text=auto file.dat" eol=lf\n',
        );
        run(["add", ".gitattributes"], root);
        run(["commit", "-qm", "force normalization"], root);
      }
      if (scenario === "gitlink") {
        run(
          [
            "update-index",
            "--add",
            "--cacheinfo",
            "160000",
            run(["rev-parse", "HEAD"], root).trim(),
            "sub",
          ],
          root,
        );
        run(["commit", "-qm", "add gitlink"], root);
      }
      run(["worktree", "add", "-q", "-b", "topic", cwd], root);
      const index = run(["rev-parse", "--git-path", "index"]).trim();
      let gitCwd = cwd;
      const commands: Array<ReadonlyArray<string>> = [];
      const git: ScratchIndexGit<TestFailure> = (args, extra, options) =>
        Effect.try({
          try: () => {
            if (args.includes("status") && args.includes("--no-renames")) {
              expect(extra.GIT_INDEX_FILE).toBeDefined();
              expect(extra.GIT_INDEX_FILE).not.toBe(index);
              expect(extra.GIT_OPTIONAL_LOCKS).toBe("1");
              expect(args).not.toContain("--no-optional-locks");
            }
            commands.push(args);
            const result = spawnSync("git", args, {
              cwd: gitCwd,
              env: { ...process.env, ...env, ...extra },
              encoding: "utf8",
              input: options?.stdin,
            });
            if (result.status !== 0 && !options?.allowNonZeroExit) throw new Error(result.stderr);
            return { stdout: result.stdout, exitCode: result.status ?? 1 };
          },
          catch: (error) => new TestFailure({ message: String(error) }),
        });
      if (scenario !== "unrecorded")
        yield* (yield* makeScratchIndexes).recordCheckout(cwd, git, env);
      yield* write("nested/secret.ignored", "secret");
      switch (scenario) {
        case "lock":
          yield* fs.writeFileString(index + ".lock", "user lock");
          break;
        case "dirty":
          yield* write("a.txt", "modified\n");
          yield* fs.remove(path.join(cwd, "b.txt"));
          yield* write("nested/new.txt", "new\n");
          break;
        case "untracked":
          yield* write("nested/new.txt", "untracked\n");
          break;
        case "unmerged": {
          const blob = run(["rev-parse", "HEAD:a.txt"]).trim();
          run(["update-index", "--force-remove", "a.txt"]);
          execFileSync("git", ["update-index", "--index-info"], {
            cwd,
            env: { ...process.env, ...env },
            input: "100644 " + blob + " 2\ta.txt\n",
          });
          break;
        }
        case "force ignored":
          run(["add", "-f", "nested/secret.ignored"]);
          break;
        case "assume-unchanged":
        case "skip-worktree":
          run(["update-index", "--" + scenario, "a.txt"]);
          yield* write("a.txt", "hidden edit\n");
          break;
        case "staged":
        case "staged then edited":
        case "staged then restored":
          yield* write("a.txt", "staged\n");
          run(["add", "a.txt"]);
          if (scenario !== "staged")
            yield* write("a.txt", scenario === "staged then edited" ? "later\n" : "before\n");
          break;
        case "mode":
          run(["update-index", "--chmod=+x", "a.txt"]);
          break;
        case "info attributes":
          yield* fs.writeFileString(path.join(root, ".git/info/attributes"), "*.dat text\n");
          break;
        case "root attributes":
          yield* write(".gitattributes", "* text=auto eol=lf\n*.dat text\n");
          break;
        case "nested ignored attributes":
          yield* write("nested/.gitattributes", "*.dat text\n");
          break;
        case "autocrlf":
          run(["config", "core.autocrlf", "false"]);
          break;
        case "eol":
          run(["config", "core.eol", "crlf"]);
          break;
        case "filter config":
          run(["config", "filter.example.clean", "cat"]);
          break;
        case "removed gitlink":
          run(["init", "-q", "sub"]);
          yield* write("sub/content", "nested\n");
          run(["-C", "sub", "add", "."]);
          run([
            "-C",
            "sub",
            "-c",
            "user.name=Test",
            "-c",
            "user.email=test@example.com",
            "commit",
            "-qm",
            "nested",
          ]);
          run(["add", "sub"]);
          yield* fs.remove(path.join(cwd, "sub/.git"), { recursive: true });
          break;
        case "split":
          run(["update-index", "--split-index"]);
          break;
        case "sparse":
          run(["config", "core.sparseCheckout", "true"]);
          break;
        case "different head":
        case "plain same tree commit":
          run(["commit", "--allow-empty", "-qm", "same tree"]);
          break;
        case "plain new commit":
          yield* write("a.txt", "committed\n");
          run(["commit", "-qam", "new tree"]);
          break;
        case "expired":
        case "plain expired":
          yield* TestClock.adjust("11 minutes");
          break;
      }
      const original = yield* fs.readFile(index);
      const scratch = yield* makeScratchIndexes;
      let precomputedDirs;
      if (aliased) {
        // Git normally resolves the alias itself. Supply the paths a caller can cache.
        const alias = path.join(yield* fs.makeTempDirectoryScoped(), "repo");
        symlinkSync(root, alias, "junction");
        gitCwd = path.join(alias, "linked");
        const gitCommonDir = path.join(alias, ".git");
        const gitDir = path.dirname(index);
        precomputedDirs = {
          toplevel: gitCwd,
          gitCommonDir,
          gitDir:
            scenario === "aliased git directory"
              ? path.join(gitCommonDir, "worktrees", path.basename(gitDir))
              : gitDir,
          showPrefix: "",
          treeId: run(["rev-parse", "HEAD^{tree}"]).trim(),
        };
      }
      const input = {
        cwd: gitCwd,
        git,
        env,
        tree: "HEAD",
        treeIsHead: true,
        ...(precomputedDirs !== undefined ? { precomputedDirs } : {}),
      };
      const capture = () =>
        scratch.withScratchIndex({
          ...input,
          purpose: "checkpoint",
          stageCheckout: true,
          onCleanTree: (oid) => Effect.succeed(oid),
          use: (extra) => git(["write-tree"], extra).pipe(Effect.map((r) => r.stdout.trim())),
        });
      commands.length = 0;
      const warmed = scenario === "clean" || scenario === "lock";
      const clean = warmed || scenario === "foreground" || aliased;
      if (warmed) {
        yield* scratch.warmScratchIndex(input);
        expect(
          commands.some(
            (args) => args.includes("--no-renames") && args.includes("--untracked-files=all"),
          ),
        ).toBe(true);
        expect(commands.some((args) => args.includes("-v") && args.includes("ls-files"))).toBe(
          true,
        );
        const cache = (yield* fs.readDirectory(path.dirname(index))).find((name) =>
          name.startsWith(SCRATCH_INDEX_CACHE_PREFIX),
        );
        expect(yield* fs.readFile(path.join(path.dirname(index), cache!))).toEqual(original);
        expect(commands.some((args) => ["add", "read-tree", "write-tree"].includes(args[0]!))).toBe(
          false,
        );
        commands.length = 0;
      }
      const spans: Tracer.Span[] = [];
      const actual = yield* capture().pipe(
        Effect.withTracer(
          Tracer.make({
            span: (options) => {
              const span = new Tracer.NativeSpan(options);
              spans.push(span);
              return span;
            },
          }),
        ),
      );
      const attributes = spans.find((span) => span.name === "scratchIndex.stage")?.attributes;
      if (!clean) expect(attributes?.get("scratchIndex.seed_reject_reason")).toBeTypeOf("string");
      if (scenario === "foreground" || aliased)
        expect(attributes?.get("scratchIndex.seed")).toBe("fresh_checkout");
      if (plain) {
        expect(attributes?.get("scratchIndex.checkout_elapsed_ms")).toBeTypeOf("number");
        expect(attributes?.get("scratchIndex.seed_reject_reason")).toBe("checkout_mismatch");
      }
      if (scenario === "expired" || scenario === "different head")
        expect(attributes?.get("scratchIndex.seed_reject_reason")).toBe("checkout_mismatch");
      if (scenario === "info attributes")
        expect(attributes?.get("scratchIndex.seed_reject_reason")).toBe("rules_mismatch");
      const coldEnv = { GIT_INDEX_FILE: path.join(root, ".git/cold-index") };
      run(["read-tree", "HEAD"], cwd, coldEnv);
      run(["add", "-A", "--", "."], cwd, coldEnv);
      expect(actual).toBe(run(["write-tree"], cwd, coldEnv).trim());
      expect(commands.some((args) => args[0] === "add")).toBe(!clean);
      expect(commands.some((args) => args[0] === "read-tree")).toBe(!clean);
      if (warmed)
        expect(commands.some((args) => args[0] === "write-tree" || args[0] === "ls-files")).toBe(
          false,
        );
      if (scenario.includes("attributes") || scenario === "forced text") {
        expect(run(["show", actual + ":nested/raw.dat"])).toBe("raw\n");
      }
      if (scenario === "quoted pattern")
        expect(run(["show", actual + ":my text=auto file.dat"])).toBe("quoted\n");
      if (scenario === "lock") expect(yield* fs.readFileString(index + ".lock")).toBe("user lock");
      expect(yield* fs.readFile(index)).toEqual(original);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "builds a cold checkpoint independently of stat-clean, hidden or staged user changes",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const repo = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "scratch-index-cold-seed-test-",
        });
        const isolatedGitEnv: NodeJS.ProcessEnv = {
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_CONFIG_GLOBAL: path.join(repo, ".empty-global-gitconfig"),
          GIT_ATTR_NOSYSTEM: "1",
        };
        const run = (args: ReadonlyArray<string>, env: NodeJS.ProcessEnv = {}) =>
          execFileSync("git", args, {
            cwd: repo,
            env: { ...process.env, ...isolatedGitEnv, ...env },
            encoding: "utf8",
          });

        run(["init", "-q"]);
        run(["config", "user.email", "test@test.com"]);
        run(["config", "user.name", "Test"]);
        run(["config", "filter.lfs.clean", "git-lfs clean -- %f"]);
        run(["config", "filter.lfs.process", "git-lfs filter-process"]);
        yield* fileSystem.writeFileString(path.join(repo, "a.txt"), "hello\n");
        yield* fileSystem.writeFileString(path.join(repo, "b.txt"), "world\n");
        run(["add", "."]);
        run(["commit", "-qm", "initial"]);

        const commands: Array<ReadonlyArray<string>> = [];
        const git: ScratchIndexGit<TestFailure> = (args, env, options) =>
          Effect.try({
            try: () => {
              commands.push(args);
              const result = spawnSync("git", args, {
                cwd: repo,
                env: { ...process.env, ...isolatedGitEnv, ...env },
                encoding: "utf8",
                ...(options?.stdin !== undefined ? { input: options.stdin } : {}),
              });
              if (result.status !== 0 && options?.allowNonZeroExit !== true) {
                throw new Error(`git ${args.join(" ")} exited ${result.status}: ${result.stderr}`);
              }
              return {
                stdout: result.stdout,
                ...(result.status !== null ? { exitCode: result.status } : {}),
              };
            },
            catch: (error) => new TestFailure({ message: String(error) }),
          });

        const coldTree = () => {
          const env = { GIT_INDEX_FILE: path.join(repo, ".git", "cold-index") };
          run(["read-tree", "HEAD"], env);
          run(["add", "-A", "--", "."], env);
          return run(["write-tree"], env).trim();
        };
        const clearCaches = Effect.gen(function* () {
          const names = yield* fileSystem.readDirectory(path.join(repo, ".git"));
          for (const name of names) {
            if (name.startsWith("t3-scratch-index-cache-")) {
              yield* fileSystem.remove(path.join(repo, ".git", name), { force: true });
            }
          }
        });

        const { withScratchIndex, warmScratchIndex } = yield* makeScratchIndexes;

        // The first capture fingerprints tracked folders and stages once.
        let cleanHits = 0;
        const capture = () =>
          withScratchIndex({
            extractStagedTreeOid: (oid: string) => oid,
            cwd: repo,
            purpose: "checkpoint",
            tree: "HEAD",
            treeIsHead: true,
            git,
            stageCheckout: true,
            onCleanTree: (treeOid) =>
              Effect.sync(() => {
                cleanHits += 1;
                return treeOid;
              }),
            use: (env) => git(["write-tree"], env).pipe(Effect.map((r) => r.stdout.trim())),
          });
        const firstTree = yield* capture();
        expect(cleanHits).toBe(0);
        expect(firstTree).toBe(coldTree());
        expect(commands.some((args) => args.includes("--others"))).toBe(false);
        expect(commands.filter(([cmd]) => cmd === "add")).toHaveLength(1);
        const cachesAfterCold = (yield* fileSystem.readDirectory(path.join(repo, ".git"))).filter(
          (name) => name.startsWith("t3-scratch-index-cache-"),
        );
        expect(cachesAfterCold.length).toBe(1);

        // Include an untracked folder with its own conversion rule. Warming
        // must cover it before add so the foreground can reuse the result.
        const extra = path.join(repo, "new-folder");
        yield* fileSystem.makeDirectory(extra);
        yield* fileSystem.writeFileString(
          path.join(extra, ".gitattributes"),
          "*.txt text eol=lf\n",
        );
        yield* fileSystem.writeFileString(path.join(extra, "new.txt"), "new\r\n");
        yield* clearCaches;
        commands.length = 0;
        yield* warmScratchIndex({ cwd: repo, tree: "HEAD", treeIsHead: true, git });
        expect(commands.some((args) => args.includes("--others"))).toBe(true);
        const warmedTree = yield* capture();
        expect(warmedTree).toBe(coldTree());
        expect(cleanHits).toBe(1);
        cleanHits = 0;
        expect(commands.filter(([cmd]) => cmd === "add")).toHaveLength(1);

        // A foreground miss still returns the staged tree. The next capture
        // must discover the new folder before trusting any conversion rules.
        yield* clearCaches;
        commands.length = 0;
        expect(yield* capture()).toBe(warmedTree);
        expect(commands.some((args) => args.includes("--others"))).toBe(false);
        yield* fileSystem.writeFileString(path.join(extra, ".gitattributes"), "*.txt -text\n");
        const changedRules = yield* capture();
        expect(changedRules).toBe(coldTree());
        expect(changedRules).not.toBe(warmedTree);
        expect(commands.some((args) => args.includes("--others"))).toBe(true);
        yield* fileSystem.remove(extra, { recursive: true });

        // Case 1: assume-unchanged hides a working-tree edit from .git/index.
        yield* clearCaches;
        run(["update-index", "--assume-unchanged", "a.txt"]);
        yield* fileSystem.writeFileString(path.join(repo, "a.txt"), "edited-hidden\n");
        const assumeTree = yield* capture();
        expect(cleanHits).toBe(0);
        expect(assumeTree).toBe(coldTree());
        run(["update-index", "--no-assume-unchanged", "a.txt"]);
        yield* fileSystem.writeFileString(path.join(repo, "a.txt"), "hello\n");

        // Case 2: skip-worktree flag bails out to cold build.
        yield* clearCaches;
        run(["update-index", "--skip-worktree", "b.txt"]);
        yield* fileSystem.writeFileString(path.join(repo, "b.txt"), "edited-skip\n");
        const skipTree = yield* capture();
        expect(cleanHits).toBe(0);
        expect(skipTree).toBe(coldTree());
        run(["update-index", "--no-skip-worktree", "b.txt"]);
        yield* fileSystem.writeFileString(path.join(repo, "b.txt"), "world\n");

        // Case 3: staged change in .git/index differs from HEAD.
        yield* clearCaches;
        yield* fileSystem.writeFileString(path.join(repo, "a.txt"), "staged-change\n");
        run(["add", "a.txt"]);
        const stagedTree = yield* capture();
        expect(cleanHits).toBe(0);
        expect(stagedTree).toBe(coldTree());
        run(["reset", "--hard", "-q", "HEAD"]);

        // Case 4: core.autocrlf=true forces cold build.
        yield* clearCaches;
        run(["config", "core.autocrlf", "true"]);
        commands.length = 0;
        const crlfTree = yield* capture();
        expect(cleanHits).toBe(0);
        expect(commands.some((args) => args[0] === "add")).toBe(true);
        expect(crlfTree).toBe(coldTree());
        // The checkout keeps CRLF bytes and looks clean to the user's index
        // even after the setting changes. A cold snapshot must read those bytes.
        yield* clearCaches;
        yield* fileSystem.remove(path.join(repo, "a.txt"));
        run(["checkout", "--", "a.txt"]);
        run(["config", "core.autocrlf", "false"]);
        expect(yield* fileSystem.readFileString(path.join(repo, "a.txt"))).toBe("hello\r\n");
        const flipped = yield* capture();
        expect(flipped).toBe(coldTree());
        expect(flipped).not.toBe(run(["rev-parse", "HEAD^{tree}"]).trim());
        run(["config", "--unset", "core.autocrlf"]);

        // Case 5: core.ignoreStat prevents warming.
        yield* clearCaches;
        run(["config", "core.ignoreStat", "true"]);
        commands.length = 0;
        yield* warmScratchIndex({ cwd: repo, tree: "HEAD", treeIsHead: true, git });
        expect(commands.some((args) => args[0] === "add")).toBe(false);
        expect(commands.some((args) => args[0] === "write-tree")).toBe(false);
        run(["config", "--unset", "core.ignoreStat"]);

        // Case 6: tracked .gitattributes forces cold build so un-renormalized files match coldTree.
        yield* clearCaches;
        yield* fileSystem.writeFileString(path.join(repo, "raw.txt"), "one\r\n");
        const rawBlob = run(["hash-object", "-w", "--no-filters", "raw.txt"]).trim();
        run(["update-index", "--add", "--cacheinfo", `100644,${rawBlob},raw.txt`]);
        yield* fileSystem.writeFileString(path.join(repo, ".gitattributes"), "*.txt text eol=lf\n");
        run(["add", ".gitattributes"]);
        run(["commit", "-qm", "crlf with tracked gitattributes"]);
        commands.length = 0;
        const attrTree = yield* capture();
        expect(cleanHits).toBe(0);
        expect(attrTree).toBe(coldTree());
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "skips ls-files on repeated clean turns via private inode parity cache and detects a replaced dirty cache index",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const repo = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "threadlines-scratch-inode-parity-",
        });
        const run = (args: ReadonlyArray<string>, extraEnv?: NodeJS.ProcessEnv) =>
          execFileSync("git", args, {
            cwd: repo,
            encoding: "utf8",
            env: { ...process.env, ...extraEnv },
          });
        run(["init", "-q"]);
        run(["config", "user.name", "Test"]);
        run(["config", "user.email", "test@example.com"]);
        yield* fileSystem.writeFileString(path.join(repo, "a.txt"), "one\n");
        yield* fileSystem.writeFileString(path.join(repo, "b.txt"), "two\n");
        run(["add", "-A"]);
        run(["commit", "-qm", "init"]);

        const commands: Array<ReadonlyArray<string>> = [];
        const git: ScratchIndexGit<TestFailure> = (args, env) =>
          Effect.try({
            try: () => {
              commands.push(args);
              return { stdout: run(args, env) };
            },
            catch: (error) => new TestFailure({ message: String(error) }),
          });
        const { withScratchIndex } = yield* makeScratchIndexes;
        const coldTree = () => {
          const tempIdx = path.join(repo, `.git/cold-inode-${Date.now()}-${Math.random()}`);
          try {
            const env = { GIT_INDEX_FILE: tempIdx };
            run(["read-tree", "HEAD"], env);
            run(["add", "-A"], env);
            return run(["write-tree"], env).trim();
          } finally {
            rmSync(tempIdx, { force: true });
          }
        };

        // Turn 1 builds and saves the clean scratch index cache.
        const tree1 = yield* withScratchIndex({
          cwd: repo,
          purpose: "checkpoint",
          tree: "HEAD",
          treeIsHead: true,
          git,
          stageCheckout: true,
          onCleanTree: (treeOid) => Effect.succeed(treeOid),
          use: (env) => git(["write-tree"], env).pipe(Effect.map((r) => r.stdout.trim())),
        });
        expect(tree1).toBe(coldTree());

        // Turn 2 verifies HEAD parity via ls-files once and records the private inode.
        let cleanHits = 0;
        commands.length = 0;
        const tree2 = yield* withScratchIndex({
          cwd: repo,
          purpose: "checkpoint",
          tree: "HEAD",
          treeIsHead: true,
          git,
          stageCheckout: true,
          onCleanTree: (treeOid) =>
            Effect.sync(() => {
              cleanHits += 1;
              return treeOid;
            }),
          use: (env) => git(["write-tree"], env).pipe(Effect.map((r) => r.stdout.trim())),
        });
        expect(tree2).toBe(coldTree());
        expect(cleanHits).toBe(1);

        // Turn 3 reuses the verified private inode without spawning `git ls-files -s -z`.
        commands.length = 0;
        const tree3 = yield* withScratchIndex({
          cwd: repo,
          purpose: "checkpoint",
          tree: "HEAD",
          treeIsHead: true,
          git,
          stageCheckout: true,
          onCleanTree: (treeOid) =>
            Effect.sync(() => {
              cleanHits += 1;
              return treeOid;
            }),
          use: (env) => git(["write-tree"], env).pipe(Effect.map((r) => r.stdout.trim())),
        });
        expect(tree3).toBe(coldTree());
        expect(cleanHits).toBe(2);
        expect(commands.some((args) => args[0] === "ls-files")).toBe(false);

        // Replace the cached scratch index file with a dirty index (new inode) and
        // edit the working tree: must NOT trust the old inode and must stage accurately.
        const gitDir = path.join(repo, ".git");
        const gitFiles = yield* fileSystem.readDirectory(gitDir);
        const indexCacheFile = gitFiles.find((name) => name.startsWith("t3-scratch-index-cache-"));
        expect(indexCacheFile).toBeDefined();
        const cachePath = path.join(gitDir, indexCacheFile!);
        const replacementPath = path.join(gitDir, "replaced-dirty.idx");
        yield* fileSystem.writeFileString(path.join(repo, "a.txt"), "mutated\n");
        run(["read-tree", "HEAD"], { GIT_INDEX_FILE: replacementPath });
        run(["add", "-A"], { GIT_INDEX_FILE: replacementPath });
        yield* fileSystem.rename(replacementPath, cachePath);
        yield* fileSystem.writeFileString(path.join(repo, "a.txt"), "one\n");

        commands.length = 0;
        const tree4 = yield* withScratchIndex({
          cwd: repo,
          purpose: "checkpoint",
          tree: "HEAD",
          treeIsHead: true,
          git,
          stageCheckout: true,
          onCleanTree: (treeOid) =>
            Effect.sync(() => {
              cleanHits += 1;
              return treeOid;
            }),
          use: (env) => git(["write-tree"], env).pipe(Effect.map((r) => r.stdout.trim())),
        });
        expect(tree4).toBe(coldTree());
        expect(commands.some((args) => args[0] === "ls-files")).toBe(true);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "stages root and nested .gitattributes on cold checkouts without speculative status",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const repo = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "threadlines-scratch-skip-status-",
        });
        const isolatedGitEnv: NodeJS.ProcessEnv = {
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_CONFIG_GLOBAL: path.join(repo, ".empty-global-gitconfig"),
          GIT_ATTR_NOSYSTEM: "1",
        };
        const run = (args: ReadonlyArray<string>, extraEnv?: NodeJS.ProcessEnv) =>
          execFileSync("git", args, {
            cwd: repo,
            encoding: "utf8",
            env: { ...process.env, ...isolatedGitEnv, ...extraEnv },
          });
        run(["init", "-q"]);
        run(["config", "user.name", "Test"]);
        run(["config", "user.email", "test@example.test"]);
        yield* fileSystem.writeFileString(
          path.join(repo, ".gitattributes"),
          "* text=auto eol=lf\n",
        );
        yield* fileSystem.writeFileString(path.join(repo, "a.txt"), "hello\n");
        run(["add", "-A"]);
        run(["commit", "-qm", "root gitattributes"]);

        const commands: Array<ReadonlyArray<string>> = [];
        const git: ScratchIndexGit<TestFailure> = (args, env, options) =>
          Effect.try({
            try: () => {
              commands.push(args);
              const result = spawnSync("git", args, {
                cwd: repo,
                env: { ...process.env, ...isolatedGitEnv, ...env },
                encoding: "utf8",
                ...(options?.stdin !== undefined ? { input: options.stdin } : {}),
              });
              if (result.status !== 0 && options?.allowNonZeroExit !== true) {
                throw new Error(`git ${args.join(" ")} exited ${result.status}: ${result.stderr}`);
              }
              return {
                stdout: result.stdout,
                ...(result.status !== null ? { exitCode: result.status } : {}),
              };
            },
            catch: (error) => new TestFailure({ message: String(error) }),
          });
        const coldTree = () => {
          const env = { GIT_INDEX_FILE: path.join(repo, ".git", "cold-skip-status-index") };
          run(["read-tree", "HEAD"], env);
          run(["add", "-A", "--", "."], env);
          return run(["write-tree"], env).trim();
        };
        const clearCaches = Effect.gen(function* () {
          const names = yield* fileSystem.readDirectory(path.join(repo, ".git"));
          for (const name of names) {
            if (name.startsWith("t3-scratch-index-cache-")) {
              yield* fileSystem.remove(path.join(repo, ".git", name), { force: true });
            }
          }
        });

        const { withScratchIndex } = yield* makeScratchIndexes;

        // Root .gitattributes skips speculative `git status` on cold build while matching coldTree().
        commands.length = 0;
        const rootAttrTree = yield* withScratchIndex({
          cwd: repo,
          purpose: "checkpoint",
          tree: "HEAD",
          treeIsHead: true,
          git,
          stageCheckout: true,
          onCleanTree: (treeOid) => Effect.succeed(treeOid),
          use: (env) => git(["write-tree"], env).pipe(Effect.map((r) => r.stdout.trim())),
        });
        expect(rootAttrTree).toBe(coldTree());
        expect(commands.some((args) => args.includes("status"))).toBe(false);

        // Nested .gitattributes (no root .gitattributes) also skips speculative `git status`.
        yield* fileSystem.remove(path.join(repo, ".gitattributes"));
        yield* fileSystem.makeDirectory(path.join(repo, "sub"), { recursive: true });
        yield* fileSystem.writeFileString(
          path.join(repo, "sub", ".gitattributes"),
          "*.txt text eol=lf\n",
        );
        run(["add", "-A"]);
        run(["commit", "-qm", "nested gitattributes"]);
        yield* clearCaches;

        commands.length = 0;
        const nestedAttrTree = yield* withScratchIndex({
          cwd: repo,
          purpose: "checkpoint",
          tree: "HEAD",
          treeIsHead: true,
          git,
          stageCheckout: true,
          onCleanTree: (treeOid) => Effect.succeed(treeOid),
          use: (env) => git(["write-tree"], env).pipe(Effect.map((r) => r.stdout.trim())),
        });
        expect(nestedAttrTree).toBe(coldTree());
        expect(commands.some((args) => args.includes("status"))).toBe(false);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "skips speculative git status and duplicate ls-files on repeated dirty turns, recovers clean fast path after revert, and handles rule drift on a dirty cache",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const repo = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "threadlines-scratch-dirty-turns-",
        });
        const isolatedGitEnv: NodeJS.ProcessEnv = {
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_CONFIG_GLOBAL: path.join(repo, ".git", "empty-global-gitconfig"),
          GIT_ATTR_NOSYSTEM: "1",
          XDG_CONFIG_HOME: path.join(repo, ".git", "empty-xdg-config"),
        };
        const run = (args: ReadonlyArray<string>, extraEnv?: NodeJS.ProcessEnv) =>
          execFileSync("git", args, {
            cwd: repo,
            encoding: "utf8",
            env: { ...process.env, ...isolatedGitEnv, ...extraEnv },
          });
        run(["init", "-q"]);
        run(["config", "user.name", "Test"]);
        run(["config", "user.email", "test@example.test"]);
        run(["config", "core.attributesfile", path.join(repo, ".git", "empty-gitattributes")]);
        yield* fileSystem.writeFileString(path.join(repo, "a.txt"), "one\n");
        yield* fileSystem.writeFileString(path.join(repo, "b.txt"), "two\n");
        run(["add", "-A"]);
        run(["commit", "-qm", "init"]);

        const commands: Array<ReadonlyArray<string>> = [];
        const git: ScratchIndexGit<TestFailure> = (args, env, options) =>
          Effect.try({
            try: () => {
              commands.push(args);
              const result = spawnSync("git", args, {
                cwd: repo,
                env: { ...process.env, ...isolatedGitEnv, ...env },
                encoding: "utf8",
                ...(options?.stdin !== undefined ? { input: options.stdin } : {}),
              });
              if (result.status !== 0 && options?.allowNonZeroExit !== true) {
                throw new Error(`git ${args.join(" ")} exited ${result.status}: ${result.stderr}`);
              }
              return {
                stdout: result.stdout,
                ...(result.status !== null ? { exitCode: result.status } : {}),
              };
            },
            catch: (error) => new TestFailure({ message: String(error) }),
          });
        const coldTree = () => {
          const env = { GIT_INDEX_FILE: path.join(repo, ".git", "cold-dirty-turns-index") };
          run(["read-tree", "HEAD"], env);
          run(["add", "-A", "--", "."], env);
          return run(["write-tree"], env).trim();
        };

        const { withScratchIndex } = yield* makeScratchIndexes;
        let cleanHits = 0;
        let changeConfig = false;
        const capture = () =>
          withScratchIndex({
            cwd: repo,
            purpose: "checkpoint",
            tree: "HEAD",
            treeIsHead: true,
            git,
            env: isolatedGitEnv,
            stageCheckout: true,
            onCleanTree: (treeOid) =>
              Effect.sync(() => {
                cleanHits += 1;
                if (changeConfig) run(["config", "core.autocrlf", "input"]);
                return treeOid;
              }),
            use: (env) => git(["write-tree"], env).pipe(Effect.map((r) => r.stdout.trim())),
          });

        const configPath = path.join(repo, ".git", "config");
        const old = new Date(Date.now() - 10000);
        yield* fileSystem.utimes(configPath, old, old);

        // Prime the trusted index before exercising the clean and dirty paths.
        expect(yield* capture()).toBe(coldTree());
        expect(cleanHits).toBe(0);
        expect(yield* capture()).toBe(coldTree());
        expect(cleanHits).toBe(1);

        // Turn 2 (first dirty turn): stages the edit and writes a dirty cache.
        yield* fileSystem.writeFileString(path.join(repo, "a.txt"), "edit-1\n");
        expect(yield* capture()).toBe(coldTree());
        expect(cleanHits).toBe(1);

        // Turn 3 (subsequent dirty turn): must NOT run speculative `git status`
        // and must only run `git ls-files -s -z` once (reused by stageOverCache).
        yield* fileSystem.writeFileString(path.join(repo, "a.txt"), "edit-2\n");
        yield* fileSystem.writeFileString(path.join(repo, "extra.txt"), "untracked\n");
        commands.length = 0;
        expect(yield* capture()).toBe(coldTree());
        expect(commands.some((args) => args.includes("status"))).toBe(false);
        expect(
          commands.filter((args) => args[0] === "ls-files" && args.includes("-s")).length,
        ).toBe(1);

        // Turn 4 (dirty cache + .gitattributes rule drift): discards the stale
        // hardlinked cache cleanly without EEXIST and matches coldTree().
        yield* fileSystem.writeFileString(path.join(repo, ".gitattributes"), "*.txt text=auto\n");
        yield* fileSystem.writeFileString(path.join(repo, "b.txt"), "two-edited\r\n");
        commands.length = 0;
        expect(yield* capture()).toBe(coldTree());
        expect(commands.some((args) => args.includes("status"))).toBe(false);

        // Revert back to HEAD: the next turn rebuilds a clean cache, and the
        // turn after that recovers the `onCleanTree` fast path.
        yield* fileSystem.remove(path.join(repo, ".gitattributes"));
        yield* fileSystem.remove(path.join(repo, "extra.txt"));
        run(["checkout", "--", "."]);
        expect(yield* capture()).toBe(coldTree());
        const hitsBeforeClean = cleanHits;
        expect(yield* capture()).toBe(coldTree());
        expect(cleanHits).toBe(hitsBeforeClean + 1);
        commands.length = 0;
        expect(yield* capture()).toBe(coldTree());
        expect(commands.filter(([cmd]) => cmd === "config")).toHaveLength(0);
        // A change inside the callback must force cold staging after it.
        changeConfig = true;
        expect(yield* capture()).toBe(coldTree());
        changeConfig = false;
        expect(commands.some(([cmd]) => cmd === "add")).toBe(true);
        run(["config", "--unset", "core.autocrlf"]);
        yield* fileSystem.utimes(configPath, old, old);
        expect(yield* capture()).toBe(coldTree());
        commands.length = 0;
        // A previously absent global config and a local change both invalidate.
        const global = isolatedGitEnv.GIT_CONFIG_GLOBAL!;
        yield* fileSystem.writeFileString(global, "[core]\n autocrlf = true\n");
        yield* fileSystem.utimes(global, old, old);
        expect(yield* capture()).toBe(coldTree());
        expect(commands.some(([cmd]) => cmd === "config")).toBe(true);
        commands.length = 0;
        run(["config", "index.skipHash", "true"]);
        expect(yield* capture()).toBe(coldTree());
        expect(commands.some(([cmd]) => cmd === "config")).toBe(true);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "propagates git timeouts without cascading fallbacks, recovers cold past a warm stage lock, handles check-ignore truncation, and preserves older caches on rename failure",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const repo = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "threadlines-scratch-win-hardening-",
        });
        const isolatedGitEnv: NodeJS.ProcessEnv = {
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_CONFIG_GLOBAL: path.join(repo, ".git", "empty-global-gitconfig"),
          GIT_ATTR_NOSYSTEM: "1",
          XDG_CONFIG_HOME: path.join(repo, ".git", "empty-xdg-config"),
        };
        const run = (args: ReadonlyArray<string>, extraEnv?: NodeJS.ProcessEnv) =>
          execFileSync("git", args, {
            cwd: repo,
            encoding: "utf8",
            env: { ...process.env, ...isolatedGitEnv, ...extraEnv },
          });
        run(["init", "-q"]);
        run(["config", "user.name", "Test"]);
        run(["config", "user.email", "test@example.test"]);
        run(["config", "core.attributesfile", path.join(repo, ".git", "empty-gitattributes")]);
        yield* fileSystem.writeFileString(path.join(repo, "a.txt"), "one\n");
        run(["add", "-A"]);
        run(["commit", "-qm", "init"]);

        const coldTree = () => {
          const env = { GIT_INDEX_FILE: path.join(repo, ".git", "cold-hardening-index") };
          run(["read-tree", "HEAD"], env);
          run(["add", "-A", "--", "."], env);
          return run(["write-tree"], env).trim();
        };

        const commands: Array<ReadonlyArray<string>> = [];
        let failStatusWithTimeout = false;
        let failFirstWarmAddWithLock = false;
        let failAddWithWorkspaceLocked = false;
        let truncateStageCheckIgnoreOnce = false;

        const git: ScratchIndexGit<TestFailure | VcsProcessTimeoutError> = (args, env, options) =>
          Effect.gen(function* () {
            commands.push(args);
            if (failStatusWithTimeout && args.includes("status")) {
              return yield* new VcsProcessTimeoutError({
                operation: "test",
                command: "git status",
                cwd: repo,
                timeoutMs: 30_000,
              });
            }
            if (failFirstWarmAddWithLock && args[0] === "add") {
              failFirstWarmAddWithLock = false;
              const indexFile = env.GIT_INDEX_FILE;
              if (indexFile) {
                yield* fileSystem
                  .writeFileString(`${indexFile}.lock`, "stale-lock")
                  .pipe(Effect.orDie);
              }
              return yield* new TestFailure({
                message: "fatal: unable to write new index file: Permission denied",
              });
            }
            if (failAddWithWorkspaceLocked && args[0] === "add") {
              return yield* new TestFailure({
                message:
                  "error: open(\"a.txt\"): Permission denied\nerror: unable to index file 'a.txt'\nfatal: adding files failed",
              });
            }
            if (
              truncateStageCheckIgnoreOnce &&
              args[0] === "check-ignore" &&
              env.GIT_INDEX_FILE !== undefined
            ) {
              truncateStageCheckIgnoreOnce = false;
              return { stdout: "extra.txt\0", stdoutTruncated: true, exitCode: 0 };
            }
            const result = spawnSync("git", args, {
              cwd: repo,
              env: { ...process.env, ...isolatedGitEnv, ...env },
              encoding: "utf8",
              ...(options?.stdin !== undefined ? { input: options.stdin } : {}),
            });
            if (result.status !== 0 && options?.allowNonZeroExit !== true) {
              return yield* new TestFailure({
                message: `git ${args.join(" ")} exited ${result.status}: ${result.stderr}`,
              });
            }
            return {
              stdout: result.stdout,
              ...(result.status !== null ? { exitCode: result.status } : {}),
            };
          });

        const { withScratchIndex } = yield* makeScratchIndexes;
        const capture = () =>
          withScratchIndex({
            cwd: repo,
            purpose: "checkpoint",
            tree: "HEAD",
            treeIsHead: true,
            git,
            stageCheckout: true,
            onCleanTree: (treeOid) => Effect.succeed(treeOid),
            use: (env) => git(["write-tree"], env).pipe(Effect.map((r) => r.stdout.trim())),
          });

        // 1. Seed a clean cache on turn 1.
        expect(yield* capture()).toBe(coldTree());

        // 2. A git timeout in wave1 `status` must propagate immediately without
        // falling through to `listUntracked` (`ls-files --others`) or cold `add -A`.
        failStatusWithTimeout = true;
        commands.length = 0;
        const timeoutResult = yield* capture().pipe(Effect.result);
        failStatusWithTimeout = false;
        expect(timeoutResult._tag).toBe("Failure");
        if (timeoutResult._tag === "Failure") {
          expect(timeoutResult.failure._tag).toBe("VcsProcessTimeoutError");
        }
        expect(commands.some((args) => args.includes("--others"))).toBe(false);
        expect(commands.some((args) => args[0] === "add")).toBe(false);

        // 3. When warm `add -A` fails due to an index error and leaves `<index>.lock`
        // behind, recovery must use a fresh scratch index path, succeed, and remove `.lock`.
        yield* fileSystem.writeFileString(path.join(repo, "a.txt"), "dirty-1\n");
        yield* fileSystem.writeFileString(path.join(repo, "extra.txt"), "untracked-1\n");
        failFirstWarmAddWithLock = true;
        expect(yield* capture()).toBe(coldTree());
        const gitDirEntriesAfterLock = yield* fileSystem.readDirectory(path.join(repo, ".git"));
        expect(gitDirEntriesAfterLock.some((name) => name.endsWith(".lock"))).toBe(false);
        expect(gitDirEntriesAfterLock.some((name) => name.startsWith("t3-checkpoint-index-"))).toBe(
          false,
        );

        // 4. Populate a dirty cache containing `extra.txt`, then verify truncated
        // post-stage `check-ignore` in `stageOverCache` falls back to cold build.
        expect(yield* capture()).toBe(coldTree());
        yield* fileSystem.writeFileString(path.join(repo, "a.txt"), "dirty-2\n");
        commands.length = 0;
        truncateStageCheckIgnoreOnce = true;
        expect(yield* capture()).toBe(coldTree());
        expect(commands.filter((args) => args[0] === "add").length).toBe(2);

        // 5. A locked workspace file (`unable to index file`) must fail fast without a cold retry.
        commands.length = 0;
        failAddWithWorkspaceLocked = true;
        const workspaceFail = yield* capture().pipe(Effect.result);
        failAddWithWorkspaceLocked = false;
        expect(workspaceFail._tag).toBe("Failure");
        expect(commands.filter((args) => args[0] === "add").length).toBe(1);

        // 6. If renaming the newly built cache fails on Windows, older caches must NOT be deleted.
        const sentinelCache = `${SCRATCH_INDEX_CACHE_PREFIX}sentinel-old-cache`;
        yield* fileSystem.writeFileString(path.join(repo, ".git", sentinelCache), "old-cache");
        const failingRenameLayer = Layer.succeed(FileSystem.FileSystem, {
          ...fileSystem,
          rename: (oldPath, newPath) =>
            path.basename(newPath).startsWith(SCRATCH_INDEX_CACHE_PREFIX)
              ? Effect.fail(
                  PlatformError.systemError({
                    _tag: "PermissionDenied",
                    module: "FileSystem",
                    method: "rename",
                    pathOrDescriptor: newPath,
                    description: "Simulated non-transient cache rename failure.",
                  }),
                )
              : fileSystem.rename(oldPath, newPath),
        });
        const { withScratchIndex: withFailingRename } = yield* makeScratchIndexes.pipe(
          Effect.provide(failingRenameLayer),
        );
        yield* fileSystem.writeFileString(path.join(repo, "a.txt"), "dirty-3\n");
        const treeAfterRenameFail = yield* withFailingRename({
          cwd: repo,
          purpose: "checkpoint",
          tree: "HEAD",
          treeIsHead: true,
          git,
          stageCheckout: true,
          use: (env) => git(["write-tree"], env).pipe(Effect.map((r) => r.stdout.trim())),
        });
        expect(treeAfterRenameFail).toBe(coldTree());
        expect(yield* fileSystem.exists(path.join(repo, ".git", sentinelCache))).toBe(true);

        // 7. A post-`use` `git config` timeout on a non-stageCheckout call (like
        // selected-file commit) must not fail the completed callback or re-run `use`.
        let useCount = 0;
        let timeoutConfigAfterUse = false;
        const postTimeoutGit: ScratchIndexGit<TestFailure | VcsProcessTimeoutError> = (
          args,
          env,
          options,
        ) =>
          Effect.gen(function* () {
            if (timeoutConfigAfterUse && args[0] === "config") {
              return yield* new VcsProcessTimeoutError({
                operation: "test",
                command: "git config",
                cwd: repo,
                timeoutMs: 30_000,
              });
            }
            return yield* git(args, env, options);
          });
        const commitValue = yield* withScratchIndex({
          cwd: repo,
          purpose: "commit",
          tree: "HEAD",
          git: postTimeoutGit,
          use: () =>
            Effect.sync(() => {
              useCount += 1;
              timeoutConfigAfterUse = true;
              return "committed-sha";
            }),
        });
        expect(commitValue).toBe("committed-sha");
        expect(useCount).toBe(1);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "reuses verified dirty staged trees via onCleanTree while guarding deleted-and-recreated ignored files and index.skipHash",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const repo = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "scratch-index-dirty-reuse-",
        });
        const run = (args: ReadonlyArray<string>, env: NodeJS.ProcessEnv = {}) =>
          execFileSync("git", args, {
            cwd: repo,
            env: { ...process.env, ...env },
            encoding: "utf8",
          });

        run(["init", "-q"]);
        run(["config", "user.email", "test@test.com"]);
        run(["config", "user.name", "Test"]);
        run(["config", "core.ignorecase", "false"]);
        yield* fileSystem.writeFileString(path.join(repo, ".gitignore"), "*.log\n");
        yield* fileSystem.writeFileString(path.join(repo, "file.txt"), "v1\n");
        yield* fileSystem.writeFileString(path.join(repo, "kept.log"), "tracked-v1\n");
        run(["add", "-f", ".gitignore", "file.txt", "kept.log"]);
        run(["commit", "-qm", "initial"]);

        const commands: Array<ReadonlyArray<string>> = [];
        const git: ScratchIndexGit<TestFailure> = (args, env, options) =>
          Effect.try({
            try: () => {
              commands.push(args);
              const result = spawnSync("git", args, {
                cwd: repo,
                env: { ...process.env, ...env },
                encoding: "utf8",
                ...(options?.stdin !== undefined ? { input: options.stdin } : {}),
              });
              if (result.status !== 0 && options?.allowNonZeroExit !== true) {
                throw new Error(`git ${args.join(" ")} exited ${result.status}: ${result.stderr}`);
              }
              return {
                stdout: result.stdout,
                ...(result.status !== null ? { exitCode: result.status } : {}),
              };
            },
            catch: (error) => new TestFailure({ message: String(error) }),
          });

        const coldTree = () => {
          const env = { GIT_INDEX_FILE: path.join(repo, ".git", "cold-dirty-reuse-index") };
          run(["read-tree", "HEAD"], env);
          run(["add", "-A", "--", "."], env);
          return run(["write-tree"], env).trim();
        };

        const { withScratchIndex } = yield* makeScratchIndexes;
        let fastHits = 0;
        const capture = () =>
          withScratchIndex({
            cwd: repo,
            purpose: "checkpoint",
            tree: "HEAD",
            treeIsHead: true,
            git,
            stageCheckout: true,
            onCleanTree: (treeOid) =>
              Effect.sync(() => {
                fastHits += 1;
                return treeOid;
              }),
            extractStagedTreeOid: (treeOid) => treeOid,
            use: (env) => git(["write-tree"], env).pipe(Effect.map((r) => r.stdout.trim())),
          });

        // 1. Modify a tracked file and add a new untracked file: first capture stages and caches.
        yield* fileSystem.writeFileString(path.join(repo, "file.txt"), "v2\n");
        yield* fileSystem.writeFileString(path.join(repo, "added.txt"), "new-file\n");
        const dirtyTree1 = yield* capture();
        expect(dirtyTree1).toBe(coldTree());
        expect(fastHits).toBe(0);

        // 2. Next capture with no changes reuses the staged tree via onCleanTree without add/write-tree,
        //    even under core.ignorecase=true when on-disk casing matches.
        commands.length = 0;
        const dirtyTree2 = yield* capture();
        expect(dirtyTree2).toBe(dirtyTree1);
        expect(fastHits).toBe(1);
        expect(commands.some((args) => args[0] === "add" || args[0] === "write-tree")).toBe(false);

        commands.length = 0;
        expect(yield* capture()).toBe(dirtyTree1);
        expect(commands.filter(([cmd]) => cmd === "check-ignore")).toHaveLength(1);
        expect(commands.some((args) => args.includes("status"))).toBe(true);
        expect(fastHits).toBe(2);

        // 2b. Case-only rename of an added file rejects reuse and captures the new spelling.
        const hitsBeforeCaseRename = fastHits;
        yield* fileSystem.rename(path.join(repo, "added.txt"), path.join(repo, "ADDED.txt"));
        const afterCaseRename = yield* capture();
        expect(afterCaseRename).toBe(coldTree());
        expect(afterCaseRename).not.toBe(dirtyTree1);
        expect(fastHits).toBe(hitsBeforeCaseRename);
        yield* fileSystem.rename(path.join(repo, "ADDED.txt"), path.join(repo, "added.txt"));
        const restoredCase = yield* capture();
        expect(restoredCase).toBe(dirtyTree1);

        // 3. Ignoring the previously added file via .git/info/exclude must reject reuse.
        yield* fileSystem.writeFileString(
          path.join(repo, ".git", "info", "exclude"),
          "added.txt\n",
        );
        const afterExclude = yield* capture();
        expect(afterExclude).toBe(coldTree());
        expect(fastHits).toBe(2);
        yield* fileSystem.writeFileString(path.join(repo, ".git", "info", "exclude"), "");

        const excludes = path.join(repo, ".git", "custom-excludes");
        run(["config", "core.excludesFile", excludes]);
        expect(yield* capture()).toBe(coldTree());
        yield* fileSystem.writeFileString(excludes, "added.txt\n");
        expect(yield* capture()).toBe(coldTree());
        yield* fileSystem.remove(excludes);
        run(["config", "--unset", "core.excludesFile"]);

        // 4. Delete tracked-but-ignored `kept.log`, checkpoint, then recreate it: must stage the recreated file.
        yield* fileSystem.remove(path.join(repo, "kept.log"));
        const deletedTree = yield* capture();
        expect(deletedTree).toBe(coldTree());
        const hitsBeforeRecreate = fastHits;
        yield* fileSystem.writeFileString(path.join(repo, "kept.log"), "recreated\n");
        const recreatedTree = yield* capture();
        expect(recreatedTree).toBe(coldTree());
        expect(fastHits).toBe(hitsBeforeRecreate);

        // 5. Newly added nested repository (staged gitlink) whose `.git` dir is later removed:
        //    must reject gitlink reuse and stage the ordinary files inside.
        const nestedDir = path.join(repo, "nested-repo");
        yield* fileSystem.makeDirectory(nestedDir, { recursive: true });
        execFileSync("git", ["init", "-q"], { cwd: nestedDir });
        execFileSync("git", ["config", "user.name", "Test"], { cwd: nestedDir });
        execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: nestedDir });
        yield* fileSystem.writeFileString(path.join(nestedDir, "inner.txt"), "nested-v1\n");
        execFileSync("git", ["add", "inner.txt"], { cwd: nestedDir });
        execFileSync("git", ["commit", "-q", "-m", "nested init"], { cwd: nestedDir });
        const withGitlinkTree = yield* capture();
        expect(withGitlinkTree).toBe(coldTree());
        const hitsBeforeUnnest = fastHits;
        yield* fileSystem.remove(path.join(nestedDir, ".git"), { recursive: true });
        const unnestedTree = yield* capture();
        expect(unnestedTree).toBe(coldTree());
        expect(unnestedTree).not.toBe(withGitlinkTree);
        expect(fastHits).toBe(hitsBeforeUnnest);

        // 6. Under `index.skipHash=true`, Git writes a zero trailing checksum; digest cache must not match.
        run(["config", "index.skipHash", "true"]);
        yield* fileSystem.writeFileString(path.join(repo, "file.txt"), "v3\n");
        const skipHash1 = yield* capture();
        expect(skipHash1).toBe(coldTree());
        const hitsBeforeSkipHash = fastHits;
        const skipHash2 = yield* capture();
        expect(skipHash2).toBe(coldTree());
        expect(fastHits).toBe(hitsBeforeSkipHash);
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});
