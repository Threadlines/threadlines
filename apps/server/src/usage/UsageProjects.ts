// @effect-diagnostics nodeBuiltinImport:off
/**
 * UsageProjects - says which project each folder in the usage records is.
 *
 * Agents record the folder a conversation started in, and Threadlines gives
 * most conversations a worktree of their own, so one project's usage is spread
 * over hundreds of folders. Threadlines knows its own worktrees and projects;
 * the rest are looked up on disk the way the start screen does it, which leaves
 * folders macOS guards alone.
 *
 * @module UsageProjects
 */
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import type { ProjectId, UsageProject } from "@threadlines/contracts";
import {
  isFilesystemPathWithin,
  normalizeFilesystemPathForComparison,
} from "@threadlines/shared/path";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";

import { ServerConfig } from "../config.ts";
import { RepositoryIdentityResolver } from "../project/Services/RepositoryIdentityResolver.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { resolveActiveWorktreesDir } from "../vcs/worktreeRoots.ts";
import { makeRecordedFolders, type RecordedFoldersInput } from "../workspace/RecentAgentFolders.ts";

const LOOKUP_CONCURRENCY = 8;
/** A disk that doesn't answer (a network share gone away) must not hold up the page. */
const LOOKUP_TIMEOUT = Duration.millis(2_500);

export interface UsageProjectsResult {
  readonly list: readonly UsageProject[];
  /** Index into `list`, or undefined for a folder in no known project. */
  readonly projectOf: (folder: string) => number | undefined;
}

export interface UsageProjectsShape {
  readonly resolve: (folders: ReadonlySet<string>) => Effect.Effect<UsageProjectsResult, SqlError>;
}

export class UsageProjects extends Context.Service<UsageProjects, UsageProjectsShape>()(
  "threadlines/usage/UsageProjects",
) {}

interface ProjectRow {
  readonly projectId: ProjectId;
  readonly title: string;
  readonly workspaceRoot: string;
  readonly deletedAt: string | null;
}

/**
 * One spelling per folder. Windows and a Mac's disk don't tell cases apart, and
 * a Mac's `/tmp` and `/var` are really in `/private`.
 */
function folderKey(folder: string, platform: NodeJS.Platform): string {
  const plain =
    platform === "win32"
      ? folder.replace(/^\\\\\?\\UNC\\/iu, "\\\\").replace(/^\\\\\?\\(?=[a-z]:)/iu, "")
      : folder;
  const normalized = normalizeFilesystemPathForComparison(plain);
  return platform === "darwin"
    ? normalized.toLowerCase().replace(/^\/private(?=\/(?:tmp|var)(?:\/|$))/u, "")
    : normalized;
}

/** The folder and everything above it, nearest first. */
function* foldersUp(key: string): Generator<string> {
  for (let current = key; ;) {
    yield current;
    // Spelled like every other key: Windows ends a drive's or a share's root in "\".
    const parent = normalizeFilesystemPathForComparison(NodePath.dirname(current));
    if (parent === current) return;
    current = parent;
  }
}

export const makeUsageProjects = Effect.fnUntraced(function* (input: RecordedFoldersInput = {}) {
  const sql = yield* SqlClient.SqlClient;
  const config = yield* ServerConfig;
  const settingsService = yield* ServerSettingsService;
  const identities = yield* RepositoryIdentityResolver;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = input.platform ?? process.platform;
  const keyOf = (folder: string) => folderKey(folder, platform);

  const realPath = (folder: string) =>
    Effect.promise(() => NodeFSP.realpath(folder).catch(() => folder));

  const resolve: UsageProjectsShape["resolve"] = Effect.fn("UsageProjects.resolve")(
    function* (folders) {
      // Removed projects and deleted threads count too: their usage was real.
      const rows = yield* sql<ProjectRow>`
        SELECT project_id AS "projectId", title, workspace_root AS "workspaceRoot",
          deleted_at AS "deletedAt"
        FROM projection_projects
        ORDER BY deleted_at IS NULL ASC, created_at ASC, project_id ASC
      `;
      const worktrees = yield* sql<{ readonly projectId: ProjectId; readonly folder: string }>`
        SELECT DISTINCT project_id AS "projectId", worktree_path AS "folder"
        FROM projection_threads
        WHERE worktree_path IS NOT NULL
      `;

      // Live projects come last, so one added again after it was removed wins its folder.
      const projectsByRoot = new Map<string, ProjectRow>();
      for (const row of rows) projectsByRoot.set(keyOf(row.workspaceRoot), row);
      const projectsById = new Map(
        rows.map((row) => [row.projectId, projectsByRoot.get(keyOf(row.workspaceRoot)) ?? row]),
      );

      const projectsByFolder = new Map(projectsByRoot);
      const settings = yield* settingsService.getSettings.pipe(
        Effect.catch(() => Effect.succeed(null)),
      );
      const worktreesDirs = [
        config.worktreesDir,
        resolveActiveWorktreesDir(config.worktreesDir, settings?.worktreesDirectory),
      ];
      // Agents record real paths, and either of these can be reached through a link.
      // Not asked of removed projects: macOS may guard a folder nothing opens anymore.
      const aliases = new Map<string, string>();
      yield* Effect.forEach(
        [
          ...worktreesDirs,
          ...rows.flatMap((row) => (row.deletedAt === null ? [row.workspaceRoot] : [])),
        ],
        (folder) =>
          realPath(folder).pipe(
            Effect.map((real) => {
              aliases.set(keyOf(folder), keyOf(real));
            }),
          ),
        { concurrency: LOOKUP_CONCURRENCY, discard: true },
      ).pipe(Effect.timeoutOption(LOOKUP_TIMEOUT));
      const projectRoots = new Set(projectsByRoot.keys());
      for (const [root, row] of projectsByRoot) {
        const real = aliases.get(root);
        if (real === undefined || projectsByFolder.has(real)) continue;
        projectsByFolder.set(real, row);
        projectRoots.add(real);
      }
      const worktreeRoots = new Set(worktreesDirs.map(keyOf));
      for (const { projectId, folder } of worktrees) {
        const project = projectsById.get(projectId);
        if (project === undefined) continue;
        const key = keyOf(folder);
        projectsByFolder.set(key, project);
        for (const root of worktreeRoots) {
          const real = aliases.get(root) ?? root;
          if (real !== root && key.startsWith(`${root}${NodePath.sep}`)) {
            projectsByFolder.set(`${real}${key.slice(root.length)}`, project);
          }
        }
      }

      // Threadlines files worktrees as <worktrees>/<project folder's name>/<worktree>,
      // which still names the project after the thread itself is gone.
      const rowsByName = new Map<string, ProjectRow[]>();
      for (const [root, row] of projectsByRoot) {
        const name = NodePath.basename(root);
        rowsByName.set(name, [...(rowsByName.get(name) ?? []), row]);
      }
      /** Open projects before removed ones, and none when the name fits several. */
      const projectNamed = (name: string): ProjectRow | undefined => {
        const named = rowsByName.get(name) ?? [];
        const open = named.filter((row) => row.deletedAt === null);
        const candidates = open.length > 0 ? open : named;
        return candidates.length === 1 ? candidates[0] : undefined;
      };
      const worktreeParents = new Set(
        [...worktreeRoots].flatMap((root) => [root, aliases.get(root) ?? root]),
      );
      /** `sure` is false when only a folder somewhere above it is the project's. */
      const known = (
        folder: string,
      ): { readonly row: ProjectRow; readonly sure: boolean } | undefined => {
        let below: string | undefined;
        for (const current of foldersUp(keyOf(folder))) {
          const row = projectsByFolder.get(current);
          if (row !== undefined) {
            return { row, sure: below === undefined || !projectRoots.has(current) };
          }
          if (worktreeParents.has(current)) {
            const named = below === undefined ? undefined : projectNamed(NodePath.basename(below));
            return named ? { row: named, sure: true } : undefined;
          }
          below = current;
        }
        return undefined;
      };

      const list: UsageProject[] = [];
      const indexByKey = new Map<string, number>();
      const indexByFolder = new Map<string, number>();
      const place = (folder: string, key: string, project: () => UsageProject) => {
        let index = indexByKey.get(key);
        if (index === undefined) {
          index = list.length;
          list.push(project());
          indexByKey.set(key, index);
        }
        indexByFolder.set(folder, index);
      };
      const placeKnown = (folder: string, row: ProjectRow) =>
        place(folder, keyOf(row.workspaceRoot), () => ({
          projectId: row.deletedAt === null ? row.projectId : null,
          name: row.title,
          path: row.workspaceRoot,
        }));

      const unsure: string[] = [];
      for (const folder of folders) {
        const match = known(folder);
        if (match !== undefined) placeKnown(folder, match.row);
        if (match?.sure !== true) unsure.push(folder);
      }

      const { projectFolder } = yield* makeRecordedFolders(input).pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
      );
      const lookups = new Map<string, Effect.Success<ReturnType<typeof projectFolder>>>();
      yield* Effect.forEach(
        unsure,
        (folder) =>
          projectFolder(folder).pipe(
            Effect.map((found) => {
              lookups.set(folder, found);
            }),
          ),
        { concurrency: LOOKUP_CONCURRENCY, discard: true },
      ).pipe(Effect.timeoutOption(LOOKUP_TIMEOUT));

      const checked = new Set<string>();
      // In the order they were asked for: the disk answers in another one each time.
      for (const folder of unsure) {
        const found = lookups.get(folder);
        if (!found) continue;
        // A repository inside a project's folder is part of that project. Only
        // a worktree in there can belong to a repository somewhere else.
        const around = known(folder)?.row;
        if (around !== undefined) {
          const root = keyOf(around.workspaceRoot);
          const isInside = [root, aliases.get(root) ?? root].some((outer) =>
            isFilesystemPathWithin(keyOf(found.folder), outer),
          );
          if (isInside) continue;
        }
        // A worktree made outside Threadlines leads back to a project here,
        // or to the same app's folder in it when only that is a project.
        const match = known(NodePath.join(found.folder, found.inside));
        if (match !== undefined) {
          placeKnown(folder, match.row);
          continue;
        }
        const key = keyOf(found.folder);
        place(folder, key, () => ({
          projectId: null,
          // A drive or a share has no name but its path.
          name: NodePath.basename(found.folder) || found.folder,
          path: found.folder,
        }));
        if (found.checked) checked.add(key);
      }

      // The keys only match repositories across computers; the split stands without.
      const named = [...list];
      yield* Effect.forEach(
        list,
        (project, index) =>
          Effect.gen(function* () {
            if (project.projectId !== null) return;
            const key = keyOf(project.path);
            if (!checked.has(key)) {
              // A removed project was placed by its path alone. It may be looked
              // into only where macOS doesn't ask, and only if it is still there.
              const found = yield* projectFolder(project.path);
              if (found?.checked !== true || keyOf(found.folder) !== key) return;
            }
            const identity = yield* identities.resolve(project.path);
            // Git answers for a plain folder with a repository further up, such as
            // a home folder kept in git, which says nothing about this one.
            if (identity === null || identity.rootPath === undefined) return;
            if (keyOf(identity.rootPath) !== key) return;
            named[index] = { ...project, repositoryKey: identity.canonicalKey };
          }),
        { concurrency: LOOKUP_CONCURRENCY, discard: true },
      ).pipe(Effect.timeoutOption(LOOKUP_TIMEOUT));
      return { list: named, projectOf: (folder) => indexByFolder.get(folder) };
    },
  );

  return UsageProjects.of({ resolve });
});

export const UsageProjectsLive = Layer.effect(UsageProjects, makeUsageProjects());
