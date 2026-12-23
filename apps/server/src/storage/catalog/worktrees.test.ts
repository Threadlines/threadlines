// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFs from "node:fs";
import * as NodePath from "node:path";

import { GitCommandError } from "@threadlines/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";

import type {
  ClearWorktreeInput,
  ClearWorktreeResult,
  WorktreeBuildFilesSurvey,
} from "../../vcs/WorktreeBuildFiles.ts";
import type { FolderCleared } from "../folderClearing.ts";
import {
  clearSource,
  describeSource,
  folderSize,
  GB,
  makeHome,
  put,
  recordingClearing,
  SCANNED_FROM_MS,
  size,
} from "./testKit.ts";
import type { Described } from "./source.ts";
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
      for (const folder of ["node_modules", "target"]) {
        NodeFs.mkdirSync(NodePath.join(path, folder), { recursive: true });
      }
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
        keptFor: null,
        ...more,
      } satisfies WorktreeBuildFilesSurvey;
    };
    const trees: WorktreeBuildFilesSurvey[] = [
      tree("a"),
      tree("b"),
      tree("used", { folders: [], blocked: "In use.", keptFor: "use" }),
    ];
    const [a, b, used] = trees.map(({ path }) => path) as [string, string, string];
    /** Changes what the next look at the disk finds. */
    const now = (path: string, more: Partial<WorktreeBuildFilesSurvey> | null) => {
      const index = trees.findIndex((entry) => entry.path === path);
      trees.splice(index, 1, ...(more ? [{ ...trees[index]!, ...more }] : []));
    };
    /** Folders another program has something open in. */
    const stuck = new Set<string>();
    const cleared: ClearWorktreeInput[] = [];
    const stored: string[] = [];
    const { asked, clearing } = recordingClearing(() => answer ?? "cleared");
    const deps: WorktreeSourceDeps = {
      buildFiles: {
        survey: () => Effect.sync(() => [...trees]),
        surveyProjects: Effect.succeed([]),
        clear: (input) =>
          Effect.sync((): ClearWorktreeResult => {
            cleared.push(input);
            const { path } = input;
            const { folders } = trees.find((entry) => entry.path === path)!;
            const gone = folders.filter(
              ({ kind, path: folder }) =>
                input.kinds.includes(kind) &&
                !stuck.has(folder) &&
                (input.folders?.includes(folder) ?? true),
            );
            if (gone.length === 0) return { status: "skipped", path, reason: "In use by git." };
            for (const folder of gone) NodeFs.rmSync(folder.path, { recursive: true });
            return { status: "cleared", path, folders: gone.map((folder) => folder.path) };
          }),
        clearProject: ({ path }) => Effect.succeed({ status: "skipped", path, reason: "no" }),
      },
      previewIdle: Effect.sync(() => trees.filter(({ path }) => path === b)),
      storeIdle: ({ paths }) =>
        Effect.sync(() => {
          stored.push(...paths);
          for (const path of paths) NodeFs.rmSync(path, { recursive: true });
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
    const source = worktreeSource(deps);
    return { home, root, a, b, used, trees, now, stuck, cleared, stored, asked, sizes, source };
  });

/** Lines and rows as "title, GB", with the parts of the rows. */
const summary = ({ lines, items }: Described) => {
  const gb = (bytes: number | null) => (bytes ?? 0) / GB;
  return {
    lines: lines.map(({ title, bytes }) => `${title}, ${gb(bytes)}`),
    items: items.map(({ item }) => [
      `${item.title}, ${gb(item.bytes)}`,
      ...item.parts.map(({ title, bytes }) => `${title}, ${gb(bytes)}`),
    ]),
  };
};

describe("worktrees", () => {
  it.effect("split into lines that add up, and rows", () =>
    Effect.gen(function* () {
      const { source, sizes } = yield* setUp();
      assert.deepStrictEqual(summary(yield* describeSource(source, sizes)), {
        lines: [
          "1 still in use, 20",
          "2 idle, packages and build files, 16",
          "2 idle, everything else, 4",
        ],
        items: [
          [
            "Packages and build files in 2 idle worktrees, 16",
            "Installed packages, 10",
            "Build files, 6",
          ],
          ["1 idle worktree, 10", "App, feat/b, 10"],
        ],
      });
    }),
  );

  it.effect("clear the kinds that were picked, and count them nowhere after", () =>
    Effect.gen(function* () {
      const { a, b, cleared, source, sizes } = yield* setUp();
      const outcome = yield* clearSource(source, "worktree-build-files", sizes, ["build"]);
      assert.deepStrictEqual(cleared, [
        { path: a, kinds: ["build"] },
        { path: b, kinds: ["build"] },
      ]);
      assert.strictEqual(outcome?.freedBytes, 6 * GB);
      assert.isUndefined(outcome?.message);
      assert.deepStrictEqual(summary(yield* describeSource(source, outcome?.sizes)), {
        lines: [
          "1 still in use, 20",
          "2 idle, packages and build files, 10",
          "2 idle, everything else, 4",
        ],
        items: [
          ["Packages in 2 idle worktrees, 10", "Installed packages, 10"],
          ["1 idle worktree, 7", "App, feat/b, 7"],
        ],
      });
    }),
  );

  it.effect("keep the row for what was left alone, and say why", () =>
    Effect.gen(function* () {
      const { a, b, stuck, source, sizes } = yield* setUp();
      stuck.add(NodePath.join(a, "target"));
      stuck.add(NodePath.join(b, "node_modules")).add(NodePath.join(b, "target"));
      const kinds = ["packages", "build"];
      const outcome = yield* clearSource(source, "worktree-build-files", sizes, kinds);
      assert.strictEqual(outcome?.freedBytes, 5 * GB);
      assert.strictEqual(
        outcome?.message,
        "1 not finished: Some build files could not be deleted. 1 skipped: In use by git.",
      );
      assert.deepStrictEqual(summary(yield* describeSource(source, outcome?.sizes)).items[0], [
        "Packages and build files in 2 idle worktrees, 11",
        "Installed packages, 5",
        "Build files, 6",
      ]);
    }),
  );

  it.effect("say which ones got used since the scan", () =>
    Effect.gen(function* () {
      const { a, b, now, cleared, source, sizes } = yield* setUp();
      const { items } = yield* describeSource(source, sizes);
      const clear = (id: string, partIds: ReadonlyArray<string>) =>
        clearSource(source, id, sizes, partIds, items.find(({ item }) => item.id === id)?.paths);
      now(b, { blocked: "In use by a running program.", keptFor: "use" });
      const outcome = yield* clear("worktree-build-files", ["packages", "build"]);
      assert.deepStrictEqual(
        cleared.map(({ path }) => path),
        [a],
      );
      assert.strictEqual(outcome?.message, "1 skipped: In use by a running program.");
      now(b, null);
      assert.strictEqual((yield* clear("worktree-idle", [partIdOf(b)]))?.status, "skipped");
    }),
  );

  it.effect("go by what the scan measured, and say when some of it isn't listed now", () =>
    Effect.gen(function* () {
      const { b, now, trees, source, sizes } = yield* setUp();
      trees.push({ ...trees[0]!, path: NodePath.join(NodePath.dirname(b), "new") });
      const before = yield* describeSource(source, sizes);
      assert.strictEqual(
        before.items[0]?.item.title,
        "Packages and build files in 2 idle worktrees",
      );
      assert.isFalse(before.incomplete);
      now(b, null);
      assert.isTrue((yield* describeSource(source, sizes)).incomplete);
    }),
  );

  it.effect("clear only the ones the row counted at the scan", () =>
    Effect.gen(function* () {
      const { a, cleared, source, sizes } = yield* setUp();
      yield* clearSource(source, "worktree-build-files", sizes, ["packages"], [a]);
      assert.deepStrictEqual(cleared, [{ path: a, kinds: ["packages"] }]);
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
          survey: () => Effect.succeed([]),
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
      assert.deepStrictEqual(summary(yield* describeSource(source, outcome?.sizes)), {
        lines: [
          "1 still in use, 20",
          "1 idle, packages and build files, 8",
          "1 idle, everything else, 2",
        ],
        items: [
          [
            "Packages and build files in 1 idle worktree, 8",
            "Installed packages, 5",
            "Build files, 3",
          ],
        ],
      });
    }),
  );
});

describe("worktrees that stay", () => {
  const HOUR = 3_600_000;
  /** One for each reason, all with 8 GB of packages and build files, of 10. */
  const kept = Effect.gen(function* () {
    const all = yield* setUp();
    const { root, trees, sizes } = all;
    const now = yield* Clock.currentTimeMillis;
    const add = (name: string, more: Partial<WorktreeBuildFilesSurvey>, bytes = 10) => {
      const path = NodePath.join(root, "app", name);
      const names = ["node_modules", "target"].map((folder) => NodePath.join(path, folder));
      for (const folder of names) NodeFs.mkdirSync(folder, { recursive: true });
      trees.push({
        ...trees[0]!,
        path,
        branch: name,
        folders: [
          { path: names[0]!, kind: "packages" },
          { path: names[1]!, kind: "build" },
        ],
        ...more,
      });
      const folders = [folderSize(names[0]!, 5), folderSize(names[1]!, 3)];
      sizes.set(`worktree:${path}`, size(path, bytes, { folders }));
      return path;
    };
    const recent = { blocked: "Used in the last 7 days.", keptFor: "recent" } as const;
    return {
      ...all,
      now,
      today: add("today", { ...recent, lastUsedMs: now - 23 * HOUR }, 12),
      monday: add("monday", { ...recent, lastUsedMs: now - 70 * HOUR }),
      dirty: add("dirty", { blocked: "Uncommitted files.", keptFor: "changes" }),
    };
  });

  it.effect("say why, biggest first, and offer those that only wait", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(1_800_000_000_000);
      const { source, sizes, now, today, monday } = yield* kept;
      const { lines, items, worktreeBuildFiles } = yield* describeSource(source, sizes);
      const line = (id: string) => lines.find((entry) => entry.id === id);
      assert.strictEqual(line("worktrees:recent")?.title, "2 used in the last 7 days");
      assert.deepStrictEqual(line("worktrees:recent")?.entries, [
        {
          id: partIdOf(today),
          title: "App, today",
          bytes: 12 * GB,
          usedAt: new Date(now - 23 * HOUR).toISOString(),
        },
        {
          id: partIdOf(monday),
          title: "App, monday",
          bytes: 10 * GB,
          usedAt: new Date(now - 70 * HOUR).toISOString(),
        },
      ]);
      assert.strictEqual(line("worktrees:changes")?.title, "1 with uncommitted work");
      assert.strictEqual(line("worktrees:use")?.entries?.[0]?.note, "In use.");
      // What the size limit counts: the two idle ones and the one with changes too.
      assert.strictEqual(worktreeBuildFiles?.bytes, 40 * GB);

      const row = items.find(({ item }) => item.id === "worktree-recent-build-files")!;
      assert.deepInclude(row.item, { group: "check", bytes: 16 * GB });
      assert.deepStrictEqual(
        row.item.parts.map(({ title, bytes, startsOff }) => [title, bytes, startsOff]),
        [
          ["App, today", 8 * GB, true],
          ["App, monday", 8 * GB, undefined],
        ],
      );
    }),
  );

  it.effect("lose only what was picked, as the scan saw it", () =>
    Effect.gen(function* () {
      const { source, sizes, monday, today, dirty, cleared, trees } = yield* kept;
      const { items } = yield* describeSource(source, sizes);
      const row = items.find(({ item }) => item.id === "worktree-recent-build-files")!;
      // Another target since the scan is not among what was shown.
      const at = trees.findIndex(({ path }) => path === monday);
      const later = { path: NodePath.join(monday, "sub", "target"), kind: "build" } as const;
      const shown = trees[at]!.folders;
      trees[at] = { ...trees[at]!, folders: [...shown, later] };
      const pick = (...paths: string[]) =>
        clearSource(source, row.item.id, sizes, paths.map(partIdOf), row.paths);
      const outcome = yield* pick(monday, dirty);
      assert.deepStrictEqual(cleared, [
        {
          path: monday,
          kinds: ["packages", "build"],
          folders: shown.map(({ path }) => path),
          seenAtMs: SCANNED_FROM_MS,
        },
      ]);
      assert.deepStrictEqual(outcome?.clearedPartIds, [partIdOf(monday)]);
      assert.strictEqual(outcome?.freedBytes, 8 * GB);
      const after = yield* describeSource(source, outcome?.sizes);
      assert.deepStrictEqual(
        after.items
          .find(({ item }) => item.id === row.item.id)
          ?.item.parts.map((part) => part.title),
        ["App, today"],
      );
      // In use by now.
      const used = trees.findIndex(({ path }) => path === today);
      trees[used] = { ...trees[used]!, blocked: "In use by a program.", keptFor: "use" };
      assert.deepInclude(yield* pick(today), {
        status: "skipped",
        message: "1 skipped: In use by a program.",
      });
      assert.lengthOf(cleared, 1);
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
          survey: () => Effect.fail(noGit),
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
        keptFor: null,
      });
      const asked: string[] = [];
      const { home, source } = yield* setUp((at) => ({
        buildFiles: {
          survey: () => Effect.succeed([]),
          surveyProjects: Effect.succeed([
            project(at, "one"),
            {
              ...project(at, "two"),
              // The last one has no size: it is newer than the scan.
              folders: ["target", "sub/target", "new/target"].map((name) => ({
                path: NodePath.join(at, "two", name),
                kind: "build" as const,
              })),
            },
            { ...project(at, "busy"), blocked: "cargo is running.", keptFor: "use" },
          ]),
          clear: () => assert.fail("cleared"),
          clearProject: ({ path, folders }) =>
            Effect.sync((): ClearWorktreeResult => {
              asked.push(...folders);
              return { status: "cleared", path, folders: [NodePath.join(path, "target")] };
            }),
        },
        previewIdle: Effect.succeed([]),
      }));
      const target = (name: string) => NodePath.join(home, name, "target");
      const sizes = new Map(
        ["one", "two", "two/sub", "busy"].map((name) => [
          `project-build:${target(name)}`,
          size(target(name), 7),
        ]),
      );
      const { items } = yield* describeSource(source, sizes);
      assert.deepStrictEqual(
        items.map(({ item }) => item.parts.map(({ title }) => title)),
        [["one", "two"]],
      );
      const picked = [partIdOf(NodePath.join(home, "one"))];
      const outcome = yield* clearSource(source, "project-build-files", sizes, picked);
      assert.strictEqual(outcome?.freedBytes, 7 * GB);
      assert.deepStrictEqual(outcome?.clearedPartIds, picked);
      // One of its two folders would not move.
      const two = partIdOf(NodePath.join(home, "two"));
      const partly = yield* clearSource(source, "project-build-files", sizes, [two]);
      assert.deepStrictEqual(partly?.clearedPartIds, []);
      assert.strictEqual(partly?.message, "1 not finished: Some build files could not be deleted.");
      assert.deepStrictEqual(asked, ["one", "two", "two/sub"].map(target));
    }),
  );
});
