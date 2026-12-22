// @effect-diagnostics nodeBuiltinImport:off
import { realpathSync } from "node:fs";
import path from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import { describe, expect } from "vite-plus/test";

import { ServerConfig } from "../config.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import { CodeSnapshots, CodeSnapshotsLive } from "./CodeSnapshots.ts";

const VcsProcessLayer = VcsProcess.layer.pipe(Layer.provide(NodeServices.layer));
const TestLayer = CodeSnapshotsLive.pipe(
  Layer.provide(VcsDriverRegistry.layer.pipe(Layer.provide(VcsProcessLayer))),
  Layer.provideMerge(VcsProcessLayer),
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "code-snapshots-test-" })),
  Layer.provideMerge(NodeServices.layer),
);

const git = (cwd: string, ...args: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const vcs = yield* VcsProcess.VcsProcess;
    const result = yield* vcs.run({
      operation: "CodeSnapshots.test.git",
      command: "git",
      cwd,
      args,
      timeoutMs: 10_000,
    });
    return result.stdout.trim();
  });

const write = (...segments: readonly [...Array<string>, string]) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const file = path.join(...segments.slice(0, -1));
    yield* fileSystem.makeDirectory(path.dirname(file), { recursive: true });
    yield* fileSystem.writeFileString(file, segments.at(-1) ?? "");
  });

/** A repository whose project is a folder inside it, with one commit. */
const makeRepository = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const base = realpathSync(yield* fileSystem.makeTempDirectoryScoped({ prefix: "snapshots-" }));
  const root = path.join(base, "repo");
  yield* write(root, "app", "main.ts", "one\n");
  yield* write(root, "shared.ts", "shared\n");
  yield* write(root, ".gitignore", "dist\n");
  yield* git(root, "init", "--initial-branch=main");
  yield* git(root, "config", "user.email", "test@test.com");
  yield* git(root, "config", "user.name", "Test");
  yield* git(root, "add", ".");
  yield* git(root, "commit", "-m", "first");
  return { base, root, app: path.join(root, "app"), head: yield* git(root, "rev-parse", "HEAD") };
});

it.layer(TestLayer)("CodeSnapshots", (it) => {
  describe("capture and compareCommit", () => {
    it.effect("match a commit only while every file is as committed", () =>
      Effect.gen(function* () {
        const { root, app, head } = yield* makeRepository;
        const snapshots = yield* CodeSnapshots;
        const compare = (tree: string, commit = head) =>
          snapshots.compareCommit({ cwd: app, commit, tree });

        const clean = yield* snapshots.capture(app);
        expect(clean?.headCommit).toBe(head);
        expect(yield* compare(clean!.tree)).toEqual({ kind: "same" });

        // Build output isn't code.
        yield* write(root, "dist", "out.js", "built\n");
        expect(yield* snapshots.capture(app)).toEqual(clean);

        // Edits count wherever they are, also outside the project's folder, and new files too.
        yield* write(root, "shared.ts", "edited\n");
        yield* write(root, "app", "new file.ts", "new\n");
        const edited = yield* snapshots.capture(app);
        expect(yield* compare(edited!.tree)).toEqual({
          kind: "different",
          paths: ["app/new file.ts", "shared.ts"],
        });

        // Committing what was checked doesn't change it.
        yield* git(root, "add", ".");
        yield* git(root, "commit", "-m", "second");
        const second = yield* git(root, "rev-parse", "HEAD");
        expect(yield* compare(edited!.tree, second)).toEqual({ kind: "same" });
        // A commit that isn't here can't be compared.
        expect(yield* compare(edited!.tree, "1".repeat(40))).toBeNull();
      }),
    );

    it.effect("say nothing while a file Git ignores is added but not committed", () =>
      Effect.gen(function* () {
        const { root, app } = yield* makeRepository;
        const snapshots = yield* CodeSnapshots;
        yield* write(root, "dist", "kept.js", "one\n");
        yield* write(root, "app", "new.ts", "new\n");
        yield* git(root, "add", "app/new.ts");
        expect(yield* snapshots.capture(app)).not.toBeNull();
        yield* git(root, "add", "--force", "dist/kept.js");
        expect(yield* snapshots.capture(app)).toBeNull();

        yield* git(root, "commit", "-m", "with an ignored file");
        const head = yield* git(root, "rev-parse", "HEAD");
        const committed = yield* snapshots.capture(app);
        expect(
          yield* snapshots.compareCommit({ cwd: app, commit: head, tree: committed!.tree }),
        ).toEqual({ kind: "same" });
        yield* write(root, "dist", "kept.js", "two\n");
        const edited = yield* snapshots.capture(app);
        expect(
          yield* snapshots.compareCommit({ cwd: app, commit: head, tree: edited!.tree }),
        ).toEqual({ kind: "different", paths: ["dist/kept.js"] });
      }),
    );

    it.effect("pathsInCommit finds the files a commit has, from the repository's root", () =>
      Effect.gen(function* () {
        const { app, head } = yield* makeRepository;
        const snapshots = yield* CodeSnapshots;
        const find = (commit: string, ...paths: ReadonlyArray<string>) =>
          snapshots.pathsInCommit({ cwd: app, commit, paths });
        expect(yield* find(head, "app/main.ts", "app/*.ts", "gone.ts", "shared.ts")).toEqual([
          "app/main.ts",
          "shared.ts",
        ]);
        expect(yield* find(head)).toEqual([]);
        expect(yield* find("1".repeat(40), "shared.ts")).toBeNull();
      }),
    );

    it.effect("say nothing outside a Git repository", () =>
      Effect.gen(function* () {
        const { base } = yield* makeRepository;
        const snapshots = yield* CodeSnapshots;
        expect(yield* snapshots.capture(base)).toBeNull();
        expect(yield* snapshots.pushedHead(base)).toBeNull();
      }),
    );
  });

  it.effect("pushedHead answers once a remote branch is on the commit", () =>
    Effect.gen(function* () {
      const { base, root, app, head } = yield* makeRepository;
      const snapshots = yield* CodeSnapshots;
      expect(yield* snapshots.pushedHead(app)).toBeNull();
      yield* git(base, "init", "--bare", "remote.git");
      yield* git(root, "remote", "add", "origin", path.join(base, "remote.git"));
      yield* git(root, "push", "origin", "main");
      expect(yield* snapshots.pushedHead(app)).toBe(head);
      yield* git(root, "commit", "--allow-empty", "-m", "not pushed");
      expect(yield* snapshots.pushedHead(app)).toBeNull();
    }),
  );

  it.effect("resolveFolder follows the agent to another worktree of the same repository", () =>
    Effect.gen(function* () {
      const { base, root, app } = yield* makeRepository;
      const other = yield* makeRepository;
      const moved = path.join(base, "moved");
      yield* git(root, "worktree", "add", moved, "-b", "feature");
      const snapshots = yield* CodeSnapshots;
      const resolve = (effectiveCwd: string | null, worktreePath: string | null = null) =>
        snapshots.resolveFolder({ projectCwd: app, worktreePath, effectiveCwd });
      const own = { cwd: app, worktreePath: null };

      expect(yield* resolve(null)).toEqual(own);
      // A folder deeper in the same checkout is no move.
      expect(yield* resolve(root)).toEqual(own);
      // The project's own folder in the other worktree, wherever in it the agent is.
      expect(yield* resolve(moved)).toEqual({ cwd: path.join(moved, "app"), worktreePath: moved });
      // Another repository, or none, is not where this project's checks belong.
      expect(yield* resolve(other.root)).toEqual(own);
      expect(yield* resolve(base)).toEqual(own);

      expect(yield* snapshots.sameCheckout(root, app)).toBe(true);
      expect(yield* snapshots.sameCheckout(moved, app)).toBe(false);
    }),
  );
});
