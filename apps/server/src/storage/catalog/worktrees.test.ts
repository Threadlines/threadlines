// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFs from "node:fs";
import * as NodePath from "node:path";

import { GitCommandError } from "@threadlines/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import type {
  ClearWorktreeInput,
  ClearWorktreeResult,
  WorktreeBuildFilesSurvey,
} from "../../vcs/WorktreeBuildFiles.ts";
import type { FolderCleared } from "../folderClearing.ts";
import { afterClearing, composeReport, shrinkItems } from "../report.ts";
import {
  clearSource,
  describeSource,
  folderSize,
  GB,
  makeHome,
  put,
  recordingClearing,
  size,
} from "./testKit.ts";
import { countReasons, partIdOf, worktreeSource, type WorktreeSourceDeps } from "./worktrees.ts";

const noGit = new GitCommandError({
  operation: "test",
  command: "git worktree list",
  cwd: "/",
  detail: "no",
});

const setUp = (overrides?: (home: string) => Partial<WorktreeSourceDeps>, answer?: FolderCleared) =>
  Effect.gen(function* () {
    const home = yield* makeHome;
    const root = NodePath.join(home, "worktrees");
    const tree = (name: string, more: Partial<WorktreeBuildFilesSurvey> = {}) => {
      const path = NodePath.join(root, "app", name);
      NodeFs.mkdirSync(path, { recursive: true });
      return {
        path,
        projectTitle: "App",
        branch: `feat/${name}`,
        lastUsedMs: 0,
        folders: [
          { path: NodePath.join(path, "node_modules"), kind: "packages" },
          { path: NodePath.join(path, "target"), kind: "build" },
        ],
        blocked: null,
        ...more,
      } satisfies WorktreeBuildFilesSurvey;
    };
    const trees = [tree("a"), tree("b"), tree("used", { folders: [], blocked: "In use." })];
    const [a, b, used] = trees.map(({ path }) => path) as [string, string, string];
    const cleared: ClearWorktreeInput[] = [];
    const stored: string[] = [];
    const { asked, clearing } = recordingClearing(() => answer ?? "cleared");
    const deps: WorktreeSourceDeps = {
      buildFiles: {
        survey: Effect.succeed(trees),
        surveyProjects: Effect.succeed([]),
        clear: (input) =>
          Effect.sync((): ClearWorktreeResult => {
            cleared.push(input);
            return {
              status: "cleared",
              path: input.path,
              folders: trees
                .find(({ path }) => path === input.path)!
                .folders.filter(({ kind }) => input.kinds.includes(kind))
                .map(({ path }) => path),
            };
          }),
        clearProject: ({ path }) => Effect.succeed({ status: "skipped", path, reason: "no" }),
      },
      previewIdle: Effect.succeed([{ path: b, projectTitle: "App", branch: "feat/b" }]),
      storeIdle: ({ paths }) =>
        Effect.sync(() => {
          stored.push(...paths);
          return { removedCount: paths.length, deletedBranchCount: 0, skipped: [], failed: [] };
        }),
      roots: Effect.succeed({ standard: root, all: [root] }),
      archivedOnlyPaths: Effect.succeed([]),
      clearing,
      onMainDrive: () => Effect.succeed(true),
      ...overrides?.(home),
    };
    const built = (path: string) =>
      size(path, 10, {
        folders: [
          folderSize(NodePath.join(path, "node_modules"), 5),
          folderSize(NodePath.join(path, "target"), 3),
        ],
      });
    const sizes = new Map([
      [`worktree:${a}`, built(a)],
      [`worktree:${b}`, built(b)],
      [`worktree:${used}`, size(used, 20)],
    ]);
    return { home, root, a, b, used, cleared, stored, asked, sizes, source: worktreeSource(deps) };
  });

describe("worktrees", () => {
  it.effect("split into lines that add up, and rows", () =>
    Effect.gen(function* () {
      const { b, source, sizes } = yield* setUp();
      const { lines, items } = yield* describeSource(source, sizes);
      assert.deepStrictEqual(
        lines.map(({ title, bytes }) => [title, (bytes ?? 0) / GB]),
        [
          ["1 in use, recent or kept", 20],
          ["2 idle, packages and build files", 16],
          ["2 idle, everything else", 4],
        ],
      );
      assert.deepStrictEqual(
        items.map(({ item }) => [
          item.title,
          (item.bytes ?? 0) / GB,
          item.parts.map(({ id, bytes }) => [id, (bytes ?? 0) / GB]),
        ]),
        [
          [
            "Packages and build files in 2 idle worktrees",
            16,
            [
              ["packages", 10],
              ["build", 6],
            ],
          ],
          ["1 idle worktree", 10, [[partIdOf(b), 10]]],
        ],
      );
    }),
  );

  it.effect("clear the kinds that were picked, and shrink the other row", () =>
    Effect.gen(function* () {
      const { a, b, cleared, source, sizes } = yield* setUp();
      const outcome = yield* clearSource(source, "worktree-build-files", sizes, ["build"]);
      assert.deepStrictEqual(cleared, [
        { path: a, kinds: ["build"] },
        { path: b, kinds: ["build"] },
      ]);
      assert.deepStrictEqual(outcome, {
        status: "done",
        freedBytes: 6 * GB,
        clearedPartIds: ["build"],
        alsoShrinks: [
          { itemId: "worktree-idle", partId: partIdOf(a), bytes: 3 * GB },
          { itemId: "worktree-idle", partId: partIdOf(b), bytes: 3 * GB },
        ],
        titles: { "worktree-build-files": "Packages in 2 idle worktrees" },
      });
    }),
  );

  it.effect("keep the row for the ones that were left alone", () =>
    Effect.gen(function* () {
      const { source, sizes } = yield* setUp((home) => {
        const kept = NodePath.join(home, "worktrees", "app", "b");
        return {
          buildFiles: {
            survey: Effect.succeed(
              ["a", "b"].map((name) => {
                const path = NodePath.join(home, "worktrees", "app", name);
                return {
                  path,
                  projectTitle: "App",
                  branch: name,
                  lastUsedMs: 0,
                  folders: [
                    { path: NodePath.join(path, "node_modules"), kind: "packages" as const },
                    { path: NodePath.join(path, "target"), kind: "build" as const },
                  ],
                  blocked: null,
                };
              }),
            ),
            surveyProjects: Effect.succeed([]),
            clear: ({ path }) =>
              Effect.succeed(
                path === kept
                  ? { status: "skipped", path, reason: "In use by a running program." }
                  : {
                      status: "cleared",
                      path,
                      folders: ["node_modules", "target"].map((name) => NodePath.join(path, name)),
                    },
              ),
            clearProject: ({ path }) => Effect.succeed({ status: "skipped", path, reason: "no" }),
          },
        };
      });
      const { items } = yield* describeSource(source, sizes);
      const before = composeReport({
        scanId: "scan",
        scannedAt: "2026-12-22T10:00:00.000Z",
        drive: { id: "/", name: "Disk", totalBytes: 900 * GB, freeBytes: 100 * GB, main: true },
        platform: "win32",
        described: [{ lines: [], items }],
        elsewhere: new Set(),
      });
      const outcome = (yield* clearSource(source, "worktree-build-files", sizes, [
        "packages",
        "build",
      ]))!;
      const after = shrinkItems(
        afterClearing(before, {
          itemId: "worktree-build-files",
          freedBytes: outcome.freedBytes,
          clearedPartIds: new Set(outcome.clearedPartIds),
          lineIds: [],
        }),
        outcome.alsoShrinks ?? [],
        outcome.titles,
      );
      const row = after.items.find(({ id }) => id === "worktree-build-files");
      assert.strictEqual(outcome.message, "1 skipped: In use by a running program.");
      assert.isUndefined(row?.cleared);
      assert.strictEqual(row?.title, "Packages and build files in 1 idle worktree");
      assert.strictEqual(row?.bytes, 8 * GB);
      assert.deepStrictEqual(
        row?.parts.map(({ id, bytes }) => [id, (bytes ?? 0) / GB]),
        [
          ["packages", 5],
          ["build", 3],
        ],
      );
    }),
  );

  it.effect("name their kind when only one can come free, and clear no more than that", () =>
    Effect.gen(function* () {
      const { a, b, cleared, source, sizes } = yield* setUp();
      // Packages whose files are all in use elsewhere too: nothing to gain.
      const built = new Map(
        [...sizes].map(([key, size]) => [
          key,
          {
            ...size,
            folders: size.folders?.map((folder) =>
              folder.path.endsWith("node_modules") ? { ...folder, bytes: 0 } : folder,
            ),
          },
        ]),
      );
      const { items } = yield* describeSource(source, built);
      const row = items.find(({ item }) => item.id === "worktree-build-files")!.item;
      assert.strictEqual(row.title, "Build files in 2 idle worktrees");
      const offered = row.parts.map(({ id }) => id);
      assert.deepStrictEqual(offered, ["build"]);
      yield* clearSource(source, "worktree-build-files", built, offered);
      assert.deepStrictEqual(cleared, [
        { path: a, kinds: ["build"] },
        { path: b, kinds: ["build"] },
      ]);
    }),
  );

  it.effect("say why some were left", () =>
    Effect.gen(function* () {
      const { source, sizes } = yield* setUp(() => ({
        buildFiles: {
          survey: Effect.succeed([]),
          surveyProjects: Effect.succeed([]),
          clear: ({ path }) => Effect.succeed({ status: "skipped", path, reason: "no" }),
          clearProject: ({ path }) => Effect.succeed({ status: "skipped", path, reason: "no" }),
        },
        previewIdle: Effect.succeed([]),
      }));
      assert.strictEqual(
        (yield* clearSource(source, "worktree-build-files", sizes, ["build"]))?.status,
        "skipped",
      );
      assert.strictEqual(
        (yield* clearSource(source, "worktree-idle", sizes, ["/gone"]))?.status,
        "skipped",
      );
      assert.strictEqual(
        countReasons([
          { status: "skipped", reason: "Locked in Git." },
          { status: "failed", reason: "Some files are still in use. Threadlines will try again." },
          { status: "skipped", reason: "Skipped because the branch has unmerged commits." },
          { status: "skipped", reason: "Locked in Git." },
        ]),
        "2 skipped: Locked in Git. 1 not finished: Some files are still in use. Threadlines will try again. 1 skipped: The branch has unmerged commits.",
      );
    }),
  );

  it.effect("put away only the idle ones that were picked", () =>
    Effect.gen(function* () {
      const { b, used, stored, source, sizes } = yield* setUp();
      const outcome = yield* clearSource(source, "worktree-idle", sizes, [b, used].map(partIdOf));
      assert.deepStrictEqual(stored, [b]);
      assert.strictEqual(outcome?.freedBytes, 10 * GB);
      assert.deepStrictEqual(outcome?.clearedPartIds, [partIdOf(b)]);
      assert.deepStrictEqual(outcome?.titles, {
        "worktree-build-files": "Packages and build files in 1 idle worktree",
      });
      assert.deepStrictEqual(
        outcome?.alsoShrinks?.map(({ partId, bytes }) => [partId, bytes / GB]),
        [
          ["packages", 5],
          ["build", 3],
        ],
      );
    }),
  );
});

describe("folders Git doesn't list", () => {
  const strays = (home: string) => {
    const root = NodePath.join(home, "worktrees", "app");
    const chosen = NodePath.join(home, "chosen", "app");
    const all = {
      archived: NodePath.join(root, "archived"),
      withFile: NodePath.join(root, "with-file"),
      unknown: NodePath.join(root, "unknown"),
      chosen: NodePath.join(chosen, "archived"),
      theirs: NodePath.join(chosen, "holiday"),
    };
    for (const path of Object.values(all)) {
      NodeFs.mkdirSync(NodePath.join(path, "node_modules"), { recursive: true });
    }
    put(NodePath.join(all.withFile, "notes.txt"));
    return all;
  };
  const withStrays = (home: string): Partial<WorktreeSourceDeps> => {
    const found = strays(home);
    const root = NodePath.join(home, "worktrees");
    return {
      roots: Effect.succeed({ standard: root, all: [root, NodePath.join(home, "chosen")] }),
      archivedOnlyPaths: Effect.succeed([found.archived, found.withFile, found.chosen]),
    };
  };
  const sizesOf = (paths: ReturnType<typeof strays>) =>
    new Map(
      Object.values(paths).map((path) => [
        `stray:${path}`,
        size(path, 1, { files: path === paths.withFile ? 1 : 0 }),
      ]),
    );

  it.effect("go only when an archived thread had them and they hold no file", () =>
    Effect.gen(function* () {
      const { home, asked, source, sizes } = yield* setUp(withStrays);
      const paths = strays(home);
      const all = new Map([...sizes, ...sizesOf(paths)]);
      const { requests } = yield* source.collect;
      assert.deepStrictEqual(
        requests.flatMap(({ key, path }) => (key.startsWith("stray:") ? [path] : [])).sort(),
        [paths.archived, paths.chosen, paths.unknown, paths.withFile].sort(),
      );
      const { items } = yield* describeSource(source, all);
      assert.include(
        items.map(({ item }) => item.title),
        "Empty folders from 1 deleted worktree",
      );
      yield* clearSource(source, "worktree-empty-folders", all);
      assert.deepStrictEqual(asked, [paths.archived]);
    }),
  );

  it.effect("stay when Git's list can't be read", () =>
    Effect.gen(function* () {
      const { home, asked, source } = yield* setUp((at) => ({
        ...withStrays(at),
        buildFiles: {
          survey: Effect.fail(noGit),
          surveyProjects: Effect.succeed([]),
          clear: () => assert.fail("cleared"),
          clearProject: () => assert.fail("cleared"),
        },
      }));
      const all = sizesOf(strays(home));
      const { items, notes } = yield* describeSource(source, all);
      assert.isFalse(items.some(({ item }) => item.id === "worktree-empty-folders"));
      assert.include(notes?.worktrees, "could not read the list of worktrees");
      yield* clearSource(source, "worktree-empty-folders", all);
      assert.deepStrictEqual(asked, []);
    }),
  );
});

describe("project folders", () => {
  it.effect("offer only what the survey named", () =>
    Effect.gen(function* () {
      const project = (home: string, name: string): WorktreeBuildFilesSurvey => ({
        path: NodePath.join(home, name),
        projectTitle: name,
        branch: "main",
        lastUsedMs: 0,
        folders: [{ path: NodePath.join(home, name, "target"), kind: "build" }],
        blocked: null,
      });
      const asked: string[] = [];
      const { home, source } = yield* setUp((at) => ({
        buildFiles: {
          survey: Effect.succeed([]),
          surveyProjects: Effect.succeed([
            project(at, "one"),
            project(at, "two"),
            { ...project(at, "busy"), blocked: "cargo is running." },
          ]),
          clear: () => assert.fail("cleared"),
          clearProject: ({ path }) =>
            Effect.sync((): ClearWorktreeResult => {
              asked.push(path);
              return { status: "cleared", path, folders: [NodePath.join(path, "target")] };
            }),
        },
        previewIdle: Effect.succeed([]),
      }));
      const target = (name: string) => NodePath.join(home, name, "target");
      const sizes = new Map(
        ["one", "two", "busy"].map((name) => [
          `project-build:${target(name)}`,
          size(target(name), 7),
        ]),
      );
      const { items } = yield* describeSource(source, sizes);
      assert.deepStrictEqual(
        items.map(({ item }) => item.parts.map(({ title }) => title)),
        [["one", "two"]],
      );
      const one = NodePath.join(home, "one");
      const picked = [partIdOf(one)];
      assert.deepStrictEqual(yield* clearSource(source, "project-build-files", sizes, picked), {
        status: "done",
        freedBytes: 7 * GB,
        clearedPartIds: picked,
      });
      assert.deepStrictEqual(asked, [one]);
    }),
  );
});
