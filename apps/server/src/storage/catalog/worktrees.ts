// @effect-diagnostics nodeBuiltinImport:off
/**
 * Worktrees: how much they hold and why each stays, packages and build files to
 * clear inside the idle ones, and in others the user picks, idle ones to put
 * away whole, and empty folders Git for Windows left behind.
 */
import { createHash } from "node:crypto";
import * as NodeFs from "node:fs/promises";
import * as NodePath from "node:path";

import type {
  StorageEntry,
  StoragePart,
  VcsRunWorktreeCleanupResult,
} from "@threadlines/contracts";
import { normalizeFilesystemPathForComparison } from "@threadlines/shared/path";
import { isWorkspacePathAtOrInside } from "@threadlines/shared/worktreeUsage";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";

import type {
  BuildFilesKind,
  WorktreeBuildFilesShape,
  WorktreeBuildFilesSurvey,
  WorktreeKeptFor,
} from "../../vcs/WorktreeBuildFiles.ts";
import type { FolderClearing } from "../folderClearing.ts";
import { HOLDING_PREFIX } from "../removeFolder.ts";
import {
  type ClearInput,
  type ClearOutcome,
  type Collected,
  failedOutcome,
  formatBytes,
  plural,
  skipped,
  type Sizes,
  type SourceItem,
  type SourceLine,
  type StorageSource,
  stillThere,
  sumBytes,
} from "./source.ts";

const BUILD = "worktree-build-files";
const RECENT_BUILD = "worktree-recent-build-files";
const IDLE = "worktree-idle";
const EMPTY = "worktree-empty-folders";
const PROJECTS = "project-build-files";

const LINE_RECENT = "worktrees:recent";
const LINE_IDLE_BUILD = "worktrees:idle-build";
const LINE_IDLE_REST = "worktrees:idle-rest";
const LINE_UNKNOWN = "worktrees:unknown";
const LINE_PROJECTS = "projects:build";

/** Why the others stay. What a line can't say for all of them, its entries do. */
const KEPT_LINES: ReadonlyArray<{
  readonly id: string;
  readonly keptFor: WorktreeKeptFor | null;
  readonly title: string;
  readonly notes: boolean;
}> = [
  { id: LINE_RECENT, keptFor: "recent", title: "used in the last 7 days", notes: false },
  { id: "worktrees:use", keptFor: "use", title: "still in use", notes: true },
  { id: "worktrees:changes", keptFor: "changes", title: "with uncommitted work", notes: false },
  { id: "worktrees:other", keptFor: "other", title: "kept for another reason", notes: true },
  { id: "worktrees:bare", keptFor: null, title: "idle, with nothing to clear", notes: false },
];
const SHOWN_ENTRIES = 10;
/** Less is not worth a line of its own. */
const WORTH_CLEARING_BYTES = 10_000_000;
const DAY_MS = 86_400_000;

const treeKey = (path: string) => `worktree:${path}`;
const strayKey = (path: string) => `stray:${path}`;
const projectKey = (path: string) => `project-build:${path}`;
const isOwn = (key: string) =>
  [treeKey(""), strayKey(""), projectKey("")].some((start) => key.startsWith(start));
const same = normalizeFilesystemPathForComparison;

/** What a client sends back to name one worktree or project. Paths never come from it. */
export const partIdOf = (path: string) =>
  createHash("sha256").update(path).digest("hex").slice(0, 24);

const titleOf = (tree: { readonly projectTitle: string; readonly branch: string | null }) =>
  tree.branch ? `${tree.projectTitle}, ${tree.branch}` : tree.projectTitle;

/** Nothing for one whose last use can't be told. */
const usedAt = ({ lastUsedMs }: WorktreeBuildFilesSurvey) =>
  lastUsedMs > 0 ? { usedAt: new Date(lastUsedMs).toISOString() } : {};

export interface IdleWorktree {
  readonly path: string;
  readonly projectTitle: string;
  readonly branch: string | null;
}

export interface WorktreeSourceDeps {
  readonly buildFiles: Pick<
    WorktreeBuildFilesShape,
    "survey" | "clear" | "surveyProjects" | "clearProject"
  >;
  readonly previewIdle: Effect.Effect<ReadonlyArray<IdleWorktree>, Error>;
  readonly storeIdle: (input: {
    readonly paths: ReadonlyArray<string>;
  }) => Effect.Effect<VcsRunWorktreeCleanupResult, Error>;
  /** The default worktree folder, and the chosen one. */
  readonly roots: Effect.Effect<{ readonly standard: string; readonly all: ReadonlyArray<string> }>;
  /** Paths recorded as worktrees of archived threads, without those any other thread has. */
  readonly archivedOnlyPaths: Effect.Effect<ReadonlyArray<string>, Error>;
  readonly clearing: FolderClearing;
  /** Whether a folder is on the drive the report describes. */
  readonly onMainDrive: (path: string) => Effect.Effect<boolean>;
}

const folders = (target: string) =>
  NodeFs.readdir(target, { withFileTypes: true }).then(
    (entries) =>
      entries
        .filter((entry) => entry.isDirectory() && !entry.name.startsWith(HOLDING_PREFIX))
        .map((entry) => NodePath.join(target, entry.name)),
    () => [] as string[],
  );

export interface LeftWorktree {
  readonly status: "skipped" | "failed";
  readonly reason: string;
}

/** "3 skipped: In use by a running program. 1 not finished: ..." from many answers. */
export function countReasons(left: ReadonlyArray<LeftWorktree>): string | undefined {
  const counts = new Map<string, number>();
  for (const { status, reason } of left) {
    // Settings shows some of these on their own, where they start this way.
    const words = reason.replace(/^Skipped because the /u, "The ").replace(/[.\s]+$/u, "");
    const line = `${status === "failed" ? "not finished" : "skipped"}: ${words}.`;
    counts.set(line, (counts.get(line) ?? 0) + 1);
  }
  if (counts.size === 0) return undefined;
  return [...counts]
    .sort((one, other) => other[1] - one[1])
    .slice(0, 3)
    .map(([line, count]) => `${count} ${line}`)
    .join(" ");
}

export function worktreeSource(deps: WorktreeSourceDeps): StorageSource {
  const collect = Effect.gen(function* () {
    const [survey, projectSurvey, idleList, roots, archivedOnly] = yield* Effect.all(
      [
        deps.buildFiles.survey({ kept: true }).pipe(Effect.orElseSucceed(() => null)),
        deps.buildFiles.surveyProjects.pipe(Effect.orElseSucceed(() => null)),
        deps.previewIdle.pipe(Effect.orElseSucceed(() => null)),
        deps.roots,
        deps.archivedOnlyPaths.pipe(Effect.orElseSucceed(() => null)),
      ],
      { concurrency: 3 },
    );
    const nowMs = yield* Clock.currentTimeMillis;
    const allTrees = survey ?? [];
    const allProjects = projectSurvey ?? [];
    const allIdle = idleList ?? [];
    const known = new Set(allTrees.map((tree) => same(tree.path)));
    const archived = new Set((archivedOnly ?? []).map(same));
    // Threadlines keeps worktrees two levels down: project, then worktree.
    const allStrays = yield* Effect.promise(async () => {
      const found: Array<{ path: string; mayBeEmpty: boolean }> = [];
      for (const root of new Set([roots.standard, ...roots.all])) {
        const standard = root === roots.standard;
        for (const project of await folders(root)) {
          for (const path of await folders(project)) {
            if (known.has(same(path))) continue;
            const wasWorktree = archived.has(same(path));
            // A folder the user chose can hold their own things too.
            if (!standard && !wasWorktree) continue;
            // Without Git's list, any of them could be a worktree in use.
            found.push({ path, mayBeEmpty: standard && wasWorktree && survey !== null });
          }
        }
      }
      return found;
    });
    const elsewhere = new Set<string>();
    for (const { path } of [...allTrees, ...allStrays, ...allProjects]) {
      if (!(yield* deps.onMainDrive(path))) elsewhere.add(path);
    }
    const here = (tree: { readonly path: string }) => !elsewhere.has(tree.path);
    const folderNames = [
      ...new Set(
        allTrees.flatMap((tree) => tree.folders.map(({ path }) => NodePath.basename(path))),
      ),
    ];
    const idlePaths = new Set(allIdle.map((tree) => same(tree.path)));

    /** What the scan measured and is still there. Newer things wait for the next scan. */
    const measuredIn = (sizes: Sizes) => {
      const trees = allTrees.flatMap((tree) => {
        const size = sizes.get(treeKey(tree.path));
        if (!size) return [];
        const there = new Set(size.folders.map((folder) => same(folder.path)));
        return [{ ...tree, folders: tree.folders.filter(({ path }) => there.has(same(path))) }];
      });
      return {
        trees,
        clearable: trees.filter((tree) => tree.blocked === null && tree.folders.length > 0),
        // What the user may clear all the same: only the wait keeps them.
        recent: trees.filter(
          (tree) =>
            tree.keptFor === "recent" &&
            // Only its build files are recent. The row for idle ones has all of it.
            !idlePaths.has(same(tree.path)) &&
            (clearableBytes(sizes, [tree], ["packages", "build"]) ?? 0) >= WORTH_CLEARING_BYTES,
        ),
        idle: allIdle.filter((tree) => sizes.has(treeKey(tree.path))),
        strays: allStrays.filter((stray) => sizes.has(strayKey(stray.path))),
        projects: allProjects.map((project) => ({
          ...project,
          folders: project.folders.filter((folder) => sizes.has(projectKey(folder.path))),
        })),
      };
    };
    /** Git or the disk may fail to list something that a scan found. */
    const isIncomplete = (sizes: Sizes) => {
      const found = new Set([
        ...allTrees.map(({ path }) => treeKey(path)),
        ...allStrays.map(({ path }) => strayKey(path)),
      ]);
      return (
        idleList === null ||
        archivedOnly === null ||
        [...sizes].some(([key, { path }]) =>
          key.startsWith(projectKey(""))
            ? !allProjects.some((project) =>
                // One in use is listed without its folders.
                project.blocked !== null
                  ? isWorkspacePathAtOrInside(path, project.path)
                  : project.folders.some((folder) => folder.path === path),
              )
            : isOwn(key) && !found.has(key),
        )
      );
    };

    const folderBytes = (sizes: Sizes, tree: WorktreeBuildFilesSurvey) => {
      const measured = new Map(
        (sizes.get(treeKey(tree.path))?.folders ?? []).map((folder) => [same(folder.path), folder]),
      );
      return tree.folders.map((folder) => ({
        ...folder,
        size: measured.get(same(folder.path)) ?? null,
      }));
    };
    const clearableBytes = (
      sizes: Sizes,
      of: ReadonlyArray<WorktreeBuildFilesSurvey>,
      kinds: ReadonlyArray<BuildFilesKind>,
    ) =>
      sumBytes(
        of.flatMap((tree) =>
          folderBytes(sizes, tree)
            .filter((folder) => kinds.includes(folder.kind))
            .map((folder) => folder.size?.bytes),
        ),
      );
    /** What a row counted at the scan and leaves out by now, and why. */
    const blockedSince = (
      surveyed: ReadonlyArray<WorktreeBuildFilesSurvey>,
      counted: ReadonlyArray<string>,
    ): LeftWorktree[] => {
      const paths = new Set(counted.map(same));
      return surveyed.flatMap(({ path, blocked }) =>
        blocked !== null && paths.has(same(path)) ? [{ status: "skipped", reason: blocked }] : [],
      );
    };
    const emptyStrays = (sizes: Sizes) =>
      allStrays
        .filter((stray) => {
          const size = sizes.get(strayKey(stray.path));
          return (
            stray.mayBeEmpty &&
            size !== undefined &&
            !size.missing &&
            size.files === 0 &&
            size.unreadable === 0
          );
        })
        .map(({ path }) => path);

    /** The row for idle ones, or the one for those the user picked although used lately. */
    const clearBuildFiles = (
      kinds: ReadonlyArray<BuildFilesKind>,
      { paths, sizes, progress, partIds, scannedFromMs }: ClearInput,
      byUser: boolean,
    ) =>
      Effect.gen(function* () {
        const { trees } = measuredIn(sizes);
        const asked = byUser ? paths.filter((path) => partIds?.has(partIdOf(path))) : paths;
        const counted = new Set(asked.map(same));
        const mayGo = (tree: WorktreeBuildFilesSurvey) =>
          tree.blocked === null || (byUser && tree.keptFor === "recent");
        const targets = trees.filter(
          (tree) =>
            mayGo(tree) &&
            counted.has(same(tree.path)) &&
            tree.folders.some((folder) => kinds.includes(folder.kind)),
        );
        let freed = 0;
        const gonePaths: string[] = [];
        const left = blockedSince(
          trees.filter((tree) => !mayGo(tree)),
          asked,
        );
        for (const [index, tree] of targets.entries()) {
          yield* progress(`Worktree ${index + 1} of ${targets.length}`);
          const result = yield* deps.buildFiles.clear({
            path: tree.path,
            kinds,
            ...(byUser
              ? { folders: tree.folders.map(({ path }) => path), seenAtMs: scannedFromMs }
              : {}),
          });
          if (result.status !== "cleared") {
            left.push(result);
            continue;
          }
          gonePaths.push(tree.path);
          const gone = new Set(result.folders.map(same));
          const picked = folderBytes(sizes, tree).filter((folder) => kinds.includes(folder.kind));
          const deleted = picked.filter((folder) => gone.has(same(folder.path)));
          freed += sumBytes(deleted.map((folder) => folder.size?.bytes)) ?? 0;
          if (deleted.length < picked.length) {
            left.push({ status: "failed", reason: "Some build files could not be deleted." });
          }
        }
        const message = countReasons(left);
        if (gonePaths.length === 0) {
          return skipped(message ?? "Nothing left to clear. Scan again.");
        }
        return {
          status: "done",
          freedBytes: freed,
          clearedPartIds: byUser ? gonePaths.map(partIdOf) : left.length === 0 ? kinds : [],
          sizes: yield* stillThere(sizes, isOwn),
          ...(message ? { message } : {}),
        } satisfies ClearOutcome;
      });

    const storeIdle = ({ partIds, paths: counted, sizes }: ClearInput) =>
      Effect.gen(function* () {
        const picked = (path: string) => partIds === null || partIds.has(partIdOf(path));
        const paths = measuredIn(sizes)
          .idle.map((tree) => tree.path)
          .filter(picked);
        const usedSince = counted.filter((path) => picked(path) && !idlePaths.has(same(path)));
        if (paths.length === 0) return skipped("These worktrees are no longer idle. Scan again.");
        const result = yield* deps.storeIdle({ paths }).pipe(Effect.orElseSucceed(() => null));
        if (result === null) {
          return failedOutcome("Threadlines could not check these worktrees. Try again.");
        }
        const kept = new Set(
          [...result.skipped, ...result.failed].map((entry) => same(entry.path)),
        );
        const gone = paths.filter((path) => !kept.has(same(path)));
        const message = countReasons([
          ...usedSince.map(() => ({ status: "skipped" as const, reason: "No longer idle." })),
          ...result.skipped.map(({ reason }) => ({ status: "skipped" as const, reason })),
          ...result.failed.map(({ reason }) => ({ status: "failed" as const, reason })),
        ]);
        if (result.removedCount === 0) {
          return skipped(message ?? "Nothing left to delete. Scan again.");
        }
        // Windows can leave empty folders of one that is gone.
        const left = new Map(sizes);
        for (const path of gone) left.delete(treeKey(path));
        return {
          status: "done",
          freedBytes: sumBytes(gone.map((path) => sizes.get(treeKey(path))?.bytes)),
          clearedPartIds: gone.map(partIdOf),
          sizes: yield* stillThere(left, isOwn),
          ...(message ? { message } : {}),
        } satisfies ClearOutcome;
      });

    const clearEmpty = (sizes: Sizes) =>
      Effect.gen(function* () {
        let freed = 0;
        let kept = 0;
        for (const stray of emptyStrays(sizes)) {
          // Looks for files again itself, and puts the folder back if it finds one.
          const result = yield* deps.clearing.clear({
            root: NodePath.dirname(stray),
            name: NodePath.basename(stray),
            onlyLinks: true,
          });
          if (result === "cleared") freed += sizes.get(strayKey(stray))?.bytes ?? 0;
          else if (result !== "missing") kept += 1;
        }
        return {
          status: "done",
          freedBytes: freed,
          sizes: yield* stillThere(sizes, isOwn),
          ...(kept > 0
            ? {
                message: `${plural(kept, "folder")} could not be deleted, because of a file inside or a program using ${kept === 1 ? "it" : "them"}.`,
              }
            : {}),
        } satisfies ClearOutcome;
      });

    const clearProjects = ({ partIds, paths, sizes }: ClearInput) =>
      Effect.gen(function* () {
        const picked = (path: string) => partIds === null || partIds.has(partIdOf(path));
        const { projects } = measuredIn(sizes);
        let freed = 0;
        let cleared = 0;
        const clearedPartIds: string[] = [];
        const left = blockedSince(projects, paths.filter(picked));
        for (const project of projects) {
          if (project.blocked !== null || project.folders.length === 0) continue;
          if (!picked(project.path)) continue;
          const result = yield* deps.buildFiles.clearProject({
            path: project.path,
            folders: project.folders.map((folder) => folder.path),
          });
          if (result.status !== "cleared") {
            left.push(result);
            continue;
          }
          cleared += 1;
          const gone = new Set(result.folders.map(same));
          if (project.folders.some((folder) => !gone.has(same(folder.path)))) {
            left.push({ status: "failed", reason: "Some build files could not be deleted." });
          } else {
            clearedPartIds.push(partIdOf(project.path));
          }
          for (const folder of result.folders) {
            freed += sizes.get(projectKey(folder))?.bytes ?? 0;
          }
        }
        const message = countReasons(left);
        if (cleared === 0) return skipped(message ?? "Nothing left to delete. Scan again.");
        return {
          status: "done",
          freedBytes: freed,
          clearedPartIds,
          sizes: yield* stillThere(sizes, isOwn),
          ...(message ? { message } : {}),
        } satisfies ClearOutcome;
      });

    return {
      requests: [
        ...allTrees.map((tree) => ({
          key: treeKey(tree.path),
          path: tree.path,
          count: "freed" as const,
          ...(folderNames.length > 0 ? { folderNames } : {}),
        })),
        ...allStrays.map(({ path }) => ({ key: strayKey(path), path, count: "freed" as const })),
        ...allProjects.flatMap((project) =>
          project.folders.map((folder) => ({
            key: projectKey(folder.path),
            path: folder.path,
            count: "freed" as const,
          })),
        ),
      ],
      describe: (sizes: Sizes) => {
        const { trees, clearable, recent, idle, strays, projects } = measuredIn(sizes);
        const lines: SourceLine[] = [];
        const items: SourceItem[] = [];
        const bytesOf = (tree: { readonly path: string }) =>
          sizes.get(treeKey(tree.path))?.bytes ?? null;
        // Without the native Mac helper, files shared between worktrees count in full.
        const upTo = trees.some((tree) => sizes.get(treeKey(tree.path))?.exact === false);
        const estimate = upTo ? { upTo: true } : {};

        const idleTrees = trees.filter(
          (tree) => clearable.includes(tree) || idlePaths.has(same(tree.path)),
        );
        const keptHere = trees.filter((tree) => !idleTrees.includes(tree) && here(tree));
        const packages = clearableBytes(sizes, clearable, ["packages"]);
        const build = clearableBytes(sizes, clearable, ["build"]);
        const buildFiles = sumBytes([packages, build]);
        // The lines add up to this drive. The rows may reach other drives too.
        const idleHere = idleTrees.filter(here);
        const clearableHere = clearable.filter(here);
        const buildFilesHere = clearableBytes(sizes, clearableHere, ["packages", "build"]);
        const idleTotal = sumBytes(idleHere.map(bytesOf));
        const straysHere = strays.filter(here);
        const treesElsewhere = trees.filter((tree) => !here(tree));
        const bytesElsewhere = sumBytes(treesElsewhere.map(bytesOf));

        const line = (
          id: string,
          title: string,
          bytes: number | null,
          more: Pick<SourceLine, "entries" | "moreEntries"> = {},
        ) => {
          if (bytes === null || bytes < 1_000_000) return;
          lines.push({
            id,
            category: id === LINE_PROJECTS ? "other" : "worktrees",
            title,
            bytes,
            ...more,
          });
        };
        for (const { id, keptFor, title, notes } of KEPT_LINES) {
          const all = keptHere
            .filter((tree) => tree.keptFor === keptFor)
            .toSorted((left, right) => (bytesOf(right) ?? 0) - (bytesOf(left) ?? 0));
          const entries = all.slice(0, SHOWN_ENTRIES).map((tree): StorageEntry => ({
            id: partIdOf(tree.path),
            title: titleOf(tree),
            bytes: bytesOf(tree),
            ...usedAt(tree),
            ...(notes && tree.blocked ? { note: tree.blocked } : {}),
          }));
          line(id, `${all.length} ${title}`, sumBytes(all.map(bytesOf)), {
            entries,
            ...(all.length > entries.length ? { moreEntries: all.length - entries.length } : {}),
          });
        }
        line(
          LINE_IDLE_BUILD,
          `${clearableHere.length} idle, packages and build files`,
          buildFilesHere,
        );
        line(
          LINE_IDLE_REST,
          `${idleHere.length} idle, everything else`,
          idleTotal === null ? null : Math.max(0, idleTotal - (buildFilesHere ?? 0)),
        );
        line(
          LINE_UNKNOWN,
          `${plural(straysHere.length, "folder")} Git doesn't list`,
          sumBytes(straysHere.map(({ path }) => sizes.get(strayKey(path))?.bytes)),
        );

        if (buildFiles !== null && buildFiles >= 1_000_000) {
          const parts: StoragePart[] = [
            { id: "packages", title: "Installed packages", bytes: packages },
            { id: "build", title: "Build files", bytes: build },
          ]
            .filter((part) => part.bytes !== null && part.bytes > 0)
            .map((part) => ({ ...part, selectable: true }));
          const what = !packages ? "Build files" : build ? "Packages and build files" : "Packages";
          items.push({
            item: {
              id: BUILD,
              group: "safe",
              title: `${what} in ${plural(clearable.length, "idle worktree")}`,
              detail:
                "From worktrees nobody used for 7 days. The next setup or build makes them again.",
              bytes: buildFiles,
              // Also when there is one, so that a clear takes what the row named and no more.
              parts,
              ...estimate,
            },
            lineIds: [LINE_IDLE_BUILD],
            paths: clearable.map((tree) => tree.path),
          });
        }

        const recentBytes = clearableBytes(sizes, recent, ["packages", "build"]);
        if (recent.length > 0 && recentBytes !== null) {
          items.push({
            item: {
              id: RECENT_BUILD,
              group: "check",
              title: `Packages and build files in ${plural(recent.length, "recent worktree")}`,
              detail:
                "From worktrees used in the last 7 days, with nothing running. The next setup or build makes them again.",
              bytes: recentBytes,
              parts: recent
                .map((tree) => ({
                  id: partIdOf(tree.path),
                  title: titleOf(tree),
                  bytes: clearableBytes(sizes, [tree], ["packages", "build"]),
                  selectable: true,
                  ...usedAt(tree),
                  ...(nowMs - tree.lastUsedMs < DAY_MS ? { startsOff: true } : {}),
                }))
                .toSorted((left, right) => (right.bytes ?? 0) - (left.bytes ?? 0)),
              action: {
                label: "Clear",
                destructive: false,
                confirm: {
                  title: "Clear packages and build files?",
                  text: "Code, branches and chats stay. The next setup or build makes these files again. Changes you made by hand inside installed packages are lost.",
                },
              },
              ...estimate,
            },
            lineIds: [LINE_RECENT],
            paths: recent.map((tree) => tree.path),
          });
        }

        const empty = emptyStrays(sizes);
        if (empty.length > 0) {
          items.push({
            item: {
              id: EMPTY,
              group: "safe",
              title: `Empty folders from ${plural(empty.length, "deleted worktree")}`,
              detail: "Git left these behind. They hold no files, only folders and links.",
              bytes: sumBytes(empty.map((stray) => sizes.get(strayKey(stray))?.bytes)) ?? 0,
              parts: [],
            },
            lineIds: [LINE_UNKNOWN],
          });
        }

        const idleBytes = sumBytes(idle.map(bytesOf));
        if (idle.length > 0 && idleBytes !== null) {
          items.push({
            item: {
              id: IDLE,
              group: "check",
              title: plural(idle.length, "idle worktree"),
              detail:
                "Merged, with no uncommitted work. Branches stay, and the thread's next message restores the folder.",
              bytes: idleBytes,
              parts: idle
                .map((tree) => ({
                  id: partIdOf(tree.path),
                  title: titleOf(tree),
                  bytes: bytesOf(tree),
                  selectable: true,
                }))
                .sort((left, right) => (right.bytes ?? 0) - (left.bytes ?? 0)),
              action: {
                label: "Delete",
                destructive: true,
                confirm: {
                  // The list under it says which ones are picked.
                  title: "Delete idle worktrees?",
                  text: "Branches and chats stay, and a thread's next message restores its folder. Packages and build files inside are deleted too.",
                },
              },
              ...estimate,
            },
            lineIds: [LINE_IDLE_REST, LINE_IDLE_BUILD],
            paths: idle.map((tree) => tree.path),
          });
        }

        const offered = projects.filter(
          (project) => project.blocked === null && project.folders.length > 0,
        );
        const projectSize = (project: WorktreeBuildFilesSurvey) =>
          sumBytes(project.folders.map((folder) => sizes.get(projectKey(folder.path))?.bytes));
        const parts: StoragePart[] = offered.map((project) => ({
          id: partIdOf(project.path),
          title: project.projectTitle,
          bytes: projectSize(project),
          selectable: true,
        }));
        const projectBytes = sumBytes(parts.map((part) => part.bytes));
        if (projectBytes !== null && projectBytes >= 10_000_000) {
          line(
            LINE_PROJECTS,
            "Build files in your project folders",
            sumBytes(offered.filter(here).map(projectSize)),
          );
          items.push({
            item: {
              id: PROJECTS,
              group: "check",
              title: "Build files in your project folders",
              detail:
                "Rust target folders outside worktrees. Your next build there starts from scratch.",
              bytes: projectBytes,
              parts,
              action: {
                label: "Delete",
                destructive: true,
                confirm: {
                  title: "Delete build files in your project folders?",
                  text: "Only Cargo's target folders go. The next build there takes longer.",
                },
              },
            },
            lineIds: [LINE_PROJECTS],
            paths: offered.map((project) => project.path),
          });
        }
        const note =
          survey === null
            ? "Threadlines could not read the list of worktrees from Git. Scan again."
            : treesElsewhere.length > 0 && bytesElsewhere !== null
              ? `${plural(treesElsewhere.length, "worktree")} on another drive (${formatBytes(bytesElsewhere)}) ${treesElsewhere.length === 1 ? "is" : "are"} not counted here.`
              : null;
        return {
          lines,
          items,
          ...(note ? { notes: { worktrees: note } } : {}),
          ...(survey === null
            ? {}
            : {
                worktreeBuildFiles: {
                  bytes: clearableBytes(sizes, trees, ["packages", "build"]) ?? 0,
                  ...estimate,
                },
              }),
          incomplete: isIncomplete(sizes),
        };
      },
      clear: (input) => {
        const { partIds, sizes } = input;
        switch (input.itemId) {
          case BUILD: {
            const kinds = (["packages", "build"] as const).filter(
              (kind) => partIds?.has(kind) === true,
            );
            return clearBuildFiles(kinds, input, false);
          }
          case RECENT_BUILD:
            return clearBuildFiles(["packages", "build"], input, true);
          case IDLE:
            return storeIdle(input);
          case EMPTY:
            return clearEmpty(sizes);
          case PROJECTS:
            return clearProjects(input);
          default:
            return null;
        }
      },
    } satisfies Collected;
  });
  return { id: "worktrees", collect };
}
