// @effect-diagnostics nodeBuiltinImport:off
/**
 * Worktrees: how much they hold, packages and build files to clear inside the
 * idle ones, idle ones to put away whole, and empty folders Git for Windows
 * left behind.
 */
import { createHash } from "node:crypto";
import * as NodeFs from "node:fs/promises";
import * as NodePath from "node:path";

import type { StoragePart, VcsRunWorktreeCleanupResult } from "@threadlines/contracts";
import { normalizeFilesystemPathForComparison } from "@threadlines/shared/path";
import * as Effect from "effect/Effect";

import type {
  BuildFilesKind,
  WorktreeBuildFilesShape,
  WorktreeBuildFilesSurvey,
} from "../../vcs/WorktreeBuildFiles.ts";
import type { FolderClearing } from "../folderClearing.ts";
import { HOLDING_PREFIX } from "../removeFolder.ts";
import {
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
  sumBytes,
} from "./source.ts";

const BUILD = "worktree-build-files";
const IDLE = "worktree-idle";
const EMPTY = "worktree-empty-folders";
const PROJECTS = "project-build-files";

const LINE_USED = "worktrees:used";
const LINE_IDLE_BUILD = "worktrees:idle-build";
const LINE_IDLE_REST = "worktrees:idle-rest";
const LINE_UNKNOWN = "worktrees:unknown";
const LINE_PROJECTS = "projects:build";

const treeKey = (path: string) => `worktree:${path}`;
const strayKey = (path: string) => `stray:${path}`;
const projectKey = (path: string) => `project-build:${path}`;
const same = normalizeFilesystemPathForComparison;

/** What a client sends back to name one worktree or project. Paths never come from it. */
export const partIdOf = (path: string) =>
  createHash("sha256").update(path).digest("hex").slice(0, 24);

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
    const [survey, projects, idle, roots, archivedOnly] = yield* Effect.all(
      [
        deps.buildFiles.survey.pipe(Effect.orElseSucceed(() => null)),
        deps.buildFiles.surveyProjects.pipe(
          Effect.orElseSucceed(() => [] as ReadonlyArray<WorktreeBuildFilesSurvey>),
        ),
        deps.previewIdle.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<IdleWorktree>)),
        deps.roots,
        deps.archivedOnlyPaths.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<string>)),
      ],
      { concurrency: 3 },
    );
    const trees = survey ?? [];
    const known = new Set(trees.map((tree) => same(tree.path)));
    const archived = new Set(archivedOnly.map(same));
    // Threadlines keeps worktrees two levels down: project, then worktree.
    const strays = yield* Effect.promise(async () => {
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
    for (const { path } of [...trees, ...strays, ...projects]) {
      if (!(yield* deps.onMainDrive(path))) elsewhere.add(path);
    }
    const here = (tree: { readonly path: string }) => !elsewhere.has(tree.path);
    const folderNames = [
      ...new Set(trees.flatMap((tree) => tree.folders.map(({ path }) => NodePath.basename(path)))),
    ];
    const clearable = trees.filter((tree) => tree.blocked === null && tree.folders.length > 0);
    const idlePaths = new Set(idle.map((tree) => same(tree.path)));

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
      gone?: ReadonlySet<string>,
    ) =>
      sumBytes(
        of.flatMap((tree) =>
          folderBytes(sizes, tree)
            .filter((folder) => kinds.includes(folder.kind) && !gone?.has(same(folder.path)))
            .map((folder) => folder.size?.bytes),
        ),
      );
    const buildTitle = (
      sizes: Sizes,
      of: ReadonlyArray<WorktreeBuildFilesSurvey>,
      gone?: ReadonlySet<string>,
    ) => {
      const packages = clearableBytes(sizes, of, ["packages"], gone);
      const build = clearableBytes(sizes, of, ["build"], gone);
      const what = !packages ? "Build files" : build ? "Packages and build files" : "Packages";
      return `${what} in ${plural(of.length, "idle worktree")}`;
    };
    const idleTitle = (count: number) => plural(count, "idle worktree");
    const emptyStrays = (sizes: Sizes) =>
      strays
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

    const clearBuildFiles = (
      kinds: ReadonlyArray<BuildFilesKind>,
      sizes: Sizes,
      progress: (message: string) => Effect.Effect<void>,
    ) =>
      Effect.gen(function* () {
        const targets = clearable.filter((tree) =>
          tree.folders.some((folder) => kinds.includes(folder.kind)),
        );
        let freed = 0;
        let cleared = 0;
        const left: LeftWorktree[] = [];
        const alsoShrinks: Array<{ itemId: string; partId: string; bytes: number }> = [];
        const ownShrinks: typeof alsoShrinks = [];
        const allGone = new Set<string>();
        for (const [index, tree] of targets.entries()) {
          yield* progress(`Worktree ${index + 1} of ${targets.length}`);
          const result = yield* deps.buildFiles.clear({ path: tree.path, kinds });
          if (result.status !== "cleared") {
            left.push(result);
            continue;
          }
          cleared += 1;
          const gone = new Set(result.folders.map(same));
          for (const path of gone) allGone.add(path);
          let bytes = 0;
          for (const folder of folderBytes(sizes, tree)) {
            if (!gone.has(same(folder.path))) continue;
            const size = folder.size?.bytes ?? 0;
            bytes += size;
            ownShrinks.push({ itemId: BUILD, partId: folder.kind, bytes: size });
          }
          freed += bytes;
          alsoShrinks.push({ itemId: IDLE, partId: partIdOf(tree.path), bytes });
        }
        const message = countReasons(left);
        if (cleared === 0) return skipped(message ?? "Nothing left to clear.");
        const still = clearable.filter((tree) =>
          tree.folders.some((folder) => !allGone.has(same(folder.path))),
        );
        return {
          status: "done",
          freedBytes: freed,
          // With some left alone, the row stays for what those hold.
          clearedPartIds: left.length === 0 ? kinds : [],
          alsoShrinks: left.length === 0 ? alsoShrinks : [...alsoShrinks, ...ownShrinks],
          ...(still.length > 0 ? { titles: { [BUILD]: buildTitle(sizes, still, allGone) } } : {}),
          ...(message ? { message } : {}),
        } satisfies ClearOutcome;
      });

    const storeIdle = (partIds: ReadonlySet<string> | null, sizes: Sizes) =>
      Effect.gen(function* () {
        const paths = idle
          .map((tree) => tree.path)
          .filter((path) => partIds === null || partIds.has(partIdOf(path)));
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
          ...result.skipped.map(({ reason }) => ({ status: "skipped" as const, reason })),
          ...result.failed.map(({ reason }) => ({ status: "failed" as const, reason })),
        ]);
        if (result.removedCount === 0) return skipped(message ?? "Nothing left to delete.");
        const still = clearable.filter((tree) => !gone.includes(tree.path));
        return {
          status: "done",
          freedBytes: sumBytes(gone.map((path) => sizes.get(treeKey(path))?.bytes)),
          clearedPartIds: gone.map(partIdOf),
          alsoShrinks: clearable
            .filter((tree) => gone.includes(tree.path))
            .flatMap((tree) =>
              folderBytes(sizes, tree).map((folder) => ({
                itemId: BUILD,
                partId: folder.kind,
                bytes: folder.size?.bytes ?? 0,
              })),
            ),
          titles: {
            ...(idle.length > gone.length ? { [IDLE]: idleTitle(idle.length - gone.length) } : {}),
            ...(still.length > 0 ? { [BUILD]: buildTitle(sizes, still) } : {}),
          },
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
          ...(kept > 0
            ? {
                message: `${plural(kept, "folder")} could not be deleted, because of a file inside or a program using ${kept === 1 ? "it" : "them"}.`,
              }
            : {}),
        } satisfies ClearOutcome;
      });

    const clearProjects = (partIds: ReadonlySet<string> | null, sizes: Sizes) =>
      Effect.gen(function* () {
        let freed = 0;
        const clearedPartIds: string[] = [];
        const left: LeftWorktree[] = [];
        for (const project of projects) {
          if (project.blocked !== null || project.folders.length === 0) continue;
          if (partIds !== null && !partIds.has(partIdOf(project.path))) continue;
          const result = yield* deps.buildFiles.clearProject({ path: project.path });
          if (result.status !== "cleared") {
            left.push(result);
            continue;
          }
          clearedPartIds.push(partIdOf(project.path));
          for (const folder of result.folders) {
            freed += sizes.get(projectKey(folder))?.bytes ?? 0;
          }
        }
        const message = countReasons(left);
        if (clearedPartIds.length === 0) return skipped(message ?? "Nothing left to delete.");
        return {
          status: "done",
          freedBytes: freed,
          clearedPartIds,
          ...(message ? { message } : {}),
        } satisfies ClearOutcome;
      });

    return {
      requests: [
        ...trees.map((tree) => ({
          key: treeKey(tree.path),
          path: tree.path,
          count: "freed" as const,
          ...(folderNames.length > 0 ? { folderNames } : {}),
        })),
        ...strays.map(({ path }) => ({ key: strayKey(path), path, count: "freed" as const })),
        ...projects.flatMap((project) =>
          project.folders.map((folder) => ({
            key: projectKey(folder.path),
            path: folder.path,
            count: "freed" as const,
          })),
        ),
      ],
      describe: (sizes: Sizes) => {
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
        const inUse = trees.filter((tree) => !idleTrees.includes(tree) && here(tree));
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

        const line = (id: string, title: string, bytes: number | null) => {
          if (bytes === null || bytes < 1_000_000) return;
          lines.push({
            id,
            category: id === LINE_PROJECTS ? "other" : "worktrees",
            title,
            bytes,
          });
        };
        line(LINE_USED, `${inUse.length} in use, recent or kept`, sumBytes(inUse.map(bytesOf)));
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
          items.push({
            item: {
              id: BUILD,
              group: "safe",
              title: buildTitle(sizes, clearable),
              detail:
                "From worktrees nobody used for 7 days. The next setup or build makes them again.",
              bytes: buildFiles,
              // Also when there is one, so that a clear takes what the row named and no more.
              parts,
              ...estimate,
            },
            lineIds: [LINE_IDLE_BUILD],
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
              title: idleTitle(idle.length),
              detail:
                "Merged, with no uncommitted work. Branches stay, and the thread's next message restores the folder.",
              bytes: idleBytes,
              parts: idle
                .map((tree) => ({
                  id: partIdOf(tree.path),
                  title: tree.branch ? `${tree.projectTitle}, ${tree.branch}` : tree.projectTitle,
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
          });
        }
        const note =
          survey === null
            ? "Threadlines could not read the list of worktrees from Git. Scan again."
            : treesElsewhere.length > 0 && bytesElsewhere !== null
              ? `${plural(treesElsewhere.length, "worktree")} on another drive (${formatBytes(bytesElsewhere)}) ${treesElsewhere.length === 1 ? "is" : "are"} not counted here.`
              : null;
        return { lines, items, ...(note ? { notes: { worktrees: note } } : {}) };
      },
      clear: ({ itemId, partIds, sizes, progress }) => {
        switch (itemId) {
          case BUILD: {
            const kinds = (["packages", "build"] as const).filter(
              (kind) => partIds?.has(kind) === true,
            );
            return clearBuildFiles(kinds, sizes, progress);
          }
          case IDLE:
            return storeIdle(partIds, sizes);
          case EMPTY:
            return clearEmpty(sizes);
          case PROJECTS:
            return clearProjects(partIds, sizes);
          default:
            return null;
        }
      },
    } satisfies Collected;
  });
  return { id: "worktrees", collect };
}
