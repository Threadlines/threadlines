// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFs from "node:fs";
import * as NodeOs from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { ServerConfig } from "../config.ts";
import * as GitVcsDriver from "./GitVcsDriver.ts";
import { makeGitVcsDriverCore } from "./GitVcsDriverCore.ts";

const TestLayer = GitVcsDriver.layer.pipe(
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "worktree-links-" })),
  Layer.provideMerge(NodeServices.layer),
);

/** Stands in for a git command: a Node script and its arguments. */
type Instead = readonly [script: string, ...args: string[]];

/**
 * A repository with one worktree, a folder outside both, and a driver that
 * removes worktrees the way it does on Windows. `onGit` sees every git command
 * before it runs, and can put a script in its place. `onRemove` sees every
 * folder the driver deletes whole, and answers whether to go on.
 */
const setUp = (
  onGit: (args: ReadonlyArray<string>) => Instead | undefined = () => undefined,
  onRemove: (target: string) => boolean = () => true,
) =>
  Effect.gen(function* () {
    const base = NodeFs.realpathSync.native(
      NodeFs.mkdtempSync(NodePath.join(NodeOs.tmpdir(), "worktree-links-")),
    );
    yield* Effect.addFinalizer(() =>
      Effect.sync(() =>
        NodeFs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }),
      ),
    );
    const repo = NodePath.join(base, "repo");
    const outside = NodePath.join(base, "outside");
    const worktree = NodePath.join(base, "worktrees", "feature");
    NodeFs.mkdirSync(repo);
    NodeFs.mkdirSync(outside);
    NodeFs.writeFileSync(NodePath.join(outside, "mine.txt"), "keep");

    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const fileSystem = yield* FileSystem.FileSystem;
    const driver = yield* makeGitVcsDriverCore({ platform: "win32", parallelism: 1 }).pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, {
        ...spawner,
        spawn: (command) => {
          const instead =
            command._tag === "StandardCommand" ? onGit(command.args.map(String)) : undefined;
          return spawner.spawn(
            instead ? ChildProcess.make(process.execPath, ["-e", ...instead]) : command,
          );
        },
      }),
      Effect.provideService(FileSystem.FileSystem, {
        ...fileSystem,
        remove: (target, options) =>
          Effect.suspend(() =>
            onRemove(target) ? fileSystem.remove(target, options) : Effect.void,
          ),
      }),
    );
    const git = (args: ReadonlyArray<string>) =>
      driver.execute({ operation: "test", cwd: repo, args, timeoutMs: 10_000 });
    yield* git(["init", "-b", "main"]);
    yield* git(["config", "user.email", "test@test.com"]);
    yield* git(["config", "user.name", "Test"]);
    NodeFs.writeFileSync(NodePath.join(repo, ".gitignore"), "node_modules/\n");
    yield* git(["add", "."]);
    yield* git(["commit", "-m", "initial"]);
    yield* driver.createWorktree({
      cwd: repo,
      path: worktree,
      refName: "main",
      newRefName: "feature",
    });
    return { repo, outside, worktree, driver, git };
  });

/** A junction on Windows, which any user can make; a symlink elsewhere. */
const link = (target: string, at: string) => {
  NodeFs.mkdirSync(NodePath.dirname(at), { recursive: true });
  NodeFs.symlinkSync(target, at, "junction");
};

/** What Git for Windows does from 2.54: unregister, leave folders with junctions, exit 0. */
const leaveFolder = (args: ReadonlyArray<string>): Instead => [
  `const fs = require("node:fs");
   const link = process.argv[1] + "/.git";
   fs.rmSync(fs.readFileSync(link, "utf8").slice("gitdir: ".length).trim(), { recursive: true });
   fs.rmSync(link);`,
  args.at(-1)!,
];

const isRemoval = (args: ReadonlyArray<string>) =>
  args.includes("worktree") && args.includes("remove");

describe("removing a worktree that holds links", () => {
  for (const { name, dirty, saveSnapshot } of [
    { name: "clean", dirty: false, saveSnapshot: true },
    { name: "with unsaved work", dirty: true, saveSnapshot: true },
    { name: "without a snapshot", dirty: true, saveSnapshot: false },
  ]) {
    it.live(`takes the links out before git sees them: ${name}`, () => {
      const linksGitSaw: string[] = [];
      let links: string[] = [];
      return Effect.gen(function* () {
        const { repo, outside, worktree, driver } = yield* setUp((args) => {
          if (isRemoval(args)) {
            linksGitSaw.push(
              ...links.filter((at) => NodeFs.lstatSync(at, { throwIfNoEntry: false })),
            );
          }
          return undefined;
        });
        links = [
          NodePath.join(worktree, "node_modules", "linked"),
          NodePath.join(worktree, "packages", "app", "node_modules", "linked"),
          ...(dirty ? [NodePath.join(worktree, "scratch", "linked")] : []),
        ];
        for (const at of links) link(outside, at);
        if (dirty) NodeFs.writeFileSync(NodePath.join(worktree, "scratch", "note.txt"), "draft");

        yield* driver.removeWorktree({ cwd: repo, path: worktree, force: true, saveSnapshot });

        assert.deepEqual(linksGitSaw, []);
        assert.isFalse(NodeFs.existsSync(worktree));
        assert.deepEqual(NodeFs.readdirSync(outside), ["mine.txt"]);
        const { snapshots } = yield* driver.listWorktreeSnapshots({ cwd: repo });
        assert.lengthOf(snapshots, dirty && saveSnapshot ? 1 : 0);
      }).pipe(Effect.scoped, Effect.provide(TestLayer));
    });
  }

  it.live("deletes what git left behind while reporting success", () =>
    Effect.gen(function* () {
      const { repo, outside, worktree, driver, git } = yield* setUp((args) =>
        isRemoval(args) ? leaveFolder(args) : undefined,
      );
      // Not forced, so nothing goes ahead of git: only the look afterwards helps.
      link(outside, NodePath.join(worktree, "node_modules", "linked"));

      yield* driver.removeWorktree({ cwd: repo, path: worktree, force: false });

      assert.isFalse(NodeFs.existsSync(worktree));
      assert.deepEqual(NodeFs.readdirSync(outside), ["mine.txt"]);
      assert.notInclude((yield* git(["worktree", "list"])).stdout, "feature");
    }).pipe(Effect.scoped, Effect.provide(TestLayer)),
  );

  it.live("leaves a folder that moved in between two attempts", () => {
    let worktreePath = "";
    return Effect.gen(function* () {
      const { repo, worktree, driver } = yield* setUp(
        (args) => (isRemoval(args) ? leaveFolder(args) : undefined),
        (target) => {
          if (target !== worktreePath) return true;
          // The first attempt deletes nothing, and the folder is swapped.
          NodeFs.renameSync(target, `${target}-old`);
          NodeFs.mkdirSync(target);
          NodeFs.writeFileSync(NodePath.join(target, "unrelated.txt"), "keep");
          return false;
        },
      );
      worktreePath = worktree;

      yield* driver.removeWorktree({ cwd: repo, path: worktree, force: true });

      assert.deepEqual(NodeFs.readdirSync(worktree), ["unrelated.txt"]);
    }).pipe(Effect.scoped, Effect.provide(TestLayer));
  });

  it.live("takes links out of submodules too", () => {
    let linkGitSaw = false;
    let inside = "";
    return Effect.gen(function* () {
      const { repo, outside, worktree, driver, git } = yield* setUp((args) => {
        if (isRemoval(args)) {
          linkGitSaw ||= NodeFs.lstatSync(inside, { throwIfNoEntry: false }) !== undefined;
        }
        return undefined;
      });
      const inWorktree = (args: ReadonlyArray<string>) => git(["-C", worktree, ...args]);
      yield* inWorktree(["-c", "protocol.file.allow=always", "submodule", "add", repo, "library"]);
      yield* inWorktree(["commit", "-m", "submodule"]);
      inside = NodePath.join(worktree, "library", "node_modules", "linked");
      link(outside, inside);

      yield* driver.removeWorktree({ cwd: repo, path: worktree, force: true });

      assert.isFalse(linkGitSaw);
      assert.isFalse(NodeFs.existsSync(worktree));
      assert.deepEqual(NodeFs.readdirSync(outside), ["mine.txt"]);
    }).pipe(Effect.scoped, Effect.provide(TestLayer));
  });

  it.live("keeps a file saved while it looks for links in the snapshot", () => {
    let late = "";
    return Effect.gen(function* () {
      const { repo, worktree, driver, git } = yield* setUp((args) => {
        if (args.includes("--ignored=matching")) NodeFs.writeFileSync(late, "unsaved");
        return undefined;
      });
      late = NodePath.join(worktree, "late.txt");
      NodeFs.writeFileSync(NodePath.join(worktree, ".gitignore"), "node_modules/\ndist/\n");

      yield* driver.removeWorktree({ cwd: repo, path: worktree, force: true });

      assert.isFalse(NodeFs.existsSync(worktree));
      const { snapshots } = yield* driver.listWorktreeSnapshots({ cwd: repo });
      assert.lengthOf(snapshots, 1);
      const saved = yield* git(["show", `${snapshots[0]!.refName}:late.txt`]);
      assert.equal(saved.stdout, "unsaved");
    }).pipe(Effect.scoped, Effect.provide(TestLayer));
  });

  for (const saveSnapshot of [true, false]) {
    it.live(`deletes nothing once the worktree is locked (snapshot: ${saveSnapshot})`, () =>
      Effect.gen(function* () {
        const { repo, outside, worktree, driver, git } = yield* setUp();
        const linked = NodePath.join(worktree, "node_modules", "linked");
        link(outside, linked);
        NodeFs.writeFileSync(NodePath.join(worktree, "draft.txt"), "unsaved");

        yield* driver
          .removeWorktree({
            cwd: repo,
            path: worktree,
            force: true,
            saveSnapshot,
            beforeRemove: () => git(["worktree", "lock", worktree]).pipe(Effect.asVoid),
          })
          .pipe(Effect.flip);

        assert.isTrue(NodeFs.existsSync(linked));
        assert.isTrue(NodeFs.existsSync(NodePath.join(worktree, "draft.txt")));
      }).pipe(Effect.scoped, Effect.provide(TestLayer)),
    );
  }

  it.live("leaves a folder that took the worktree's place", () =>
    Effect.gen(function* () {
      const { repo, worktree, driver } = yield* setUp();
      const kept = NodePath.join(worktree, "node_modules", "kept.txt");

      yield* driver
        .removeWorktree({
          cwd: repo,
          path: worktree,
          force: true,
          beforeRemove: () =>
            Effect.sync(() => {
              NodeFs.renameSync(worktree, `${worktree}-old`);
              NodeFs.mkdirSync(NodePath.dirname(kept), { recursive: true });
              NodeFs.writeFileSync(kept, "keep");
            }),
        })
        .pipe(Effect.ignore);

      assert.equal(NodeFs.readFileSync(kept, "utf8"), "keep");
    }).pipe(Effect.scoped, Effect.provide(TestLayer)),
  );

  it.live("leaves a main checkout alone when git can't list worktrees", () => {
    let listFails = false;
    return Effect.gen(function* () {
      const { repo, driver } = yield* setUp((args) =>
        listFails && args.includes("worktree") && args.includes("list")
          ? ["process.exit(1)"]
          : undefined,
      );
      const installed = NodePath.join(repo, "node_modules", "package", "index.js");
      const draft = NodePath.join(repo, "draft.txt");
      NodeFs.mkdirSync(NodePath.dirname(installed), { recursive: true });
      NodeFs.writeFileSync(installed, "ok");
      listFails = true;

      yield* driver.removeWorktree({ cwd: repo, path: repo, force: true }).pipe(Effect.flip);
      NodeFs.writeFileSync(draft, "unsaved");
      for (const saveSnapshot of [true, false]) {
        yield* driver
          .removeWorktree({ cwd: repo, path: repo, force: true, saveSnapshot })
          .pipe(Effect.flip);
      }

      assert.isTrue(NodeFs.existsSync(installed));
      assert.isTrue(NodeFs.existsSync(draft));
    }).pipe(Effect.scoped, Effect.provide(TestLayer));
  });
});
