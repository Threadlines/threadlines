/**
 * What Git and Jujutsu checkouts share when a revert puts some files back and
 * takes others away.
 */
import * as NodePath from "node:path";

import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";

import { PlainFs } from "./plainFs.ts";
import type { VcsCheckpointRename, VcsWorktreePathKind } from "./VcsDriver.ts";

type PathAtHand = { readonly kind: VcsWorktreePathKind; readonly fileId?: string };

/** Null when nothing is there. Links are not followed: a link is not the file it leads to. */
async function look(path: string) {
  try {
    const info = await PlainFs.lstat(path, { bigint: true });
    const kind = info.isFile() ? "file" : info.isDirectory() ? "folder" : "other";
    return { kind, fileId: `${info.dev}:${info.ino}` } as const;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ENOENT" || code === "ENOTDIR"
      ? null
      : ({ kind: "other", fileId: undefined } as const);
  }
}

/**
 * What is at each path now, in order. A path whose folder has become a file or
 * a link is `other` and not `missing`: putting the path back would replace that.
 */
export const lookAtWorktreePaths = (toplevel: string, paths: ReadonlyArray<string>) =>
  Effect.promise(async () => {
    const folders = new Map<string, ReturnType<typeof look>>();
    const lookAtFolder = (folder: string) => {
      const known = folders.get(folder) ?? look(NodePath.join(toplevel, folder));
      folders.set(folder, known);
      return known;
    };
    const found: Array<PathAtHand> = [];
    for (const path of paths) {
      const names = path.split("/");
      let parent: VcsWorktreePathKind | "folder" = "folder";
      for (let depth = 1; depth < names.length && parent === "folder"; depth += 1) {
        parent = (await lookAtFolder(names.slice(0, depth).join("/")))?.kind ?? "missing";
      }
      const here = parent === "folder" ? await look(NodePath.join(toplevel, path)) : null;
      if (here?.kind === "file") found.push({ kind: "file", fileId: here.fileId });
      else if (here !== null || parent === "file" || parent === "other")
        found.push({ kind: "other" });
      else found.push({ kind: "missing" });
    }
    return found;
  });

/** Gives names the same form when they only differ in case or in how an accent is written. */
const foldName = (path: string) => path.normalize("NFC").toLowerCase();

/**
 * Git puts a file back by deleting whatever has its name now, a whole folder included. Returns
 * each of `paths` where that would delete a file that isn't in `selected`, with the first one
 * found. Goes by the disk, because Git doesn't list ignored files or what a repository inside the
 * folder holds. Whatever can't be read counts as not selected.
 */
export const findUnselectedInTheWay = (
  toplevel: string,
  paths: ReadonlyArray<string>,
  selected: ReadonlySet<string>,
) =>
  Effect.promise(async () => {
    const lookAt = (path: string) => look(NodePath.join(toplevel, path));
    let selectedByFoldedName: Map<string, string> | undefined;
    const isSelected = async (pathOnDisk: string) => {
      // The list of changes leaves out spaces around a name.
      const path = pathOnDisk.trim();
      if (selected.has(path)) return true;
      // macOS and Windows find one file under several spellings. On Linux those are several files.
      selectedByFoldedName ??= new Map([...selected].map((name) => [foldName(name), name]));
      const otherSpelling = selectedByFoldedName.get(foldName(path));
      if (otherSpelling === undefined) return false;
      const [found, other] = await Promise.all([lookAt(pathOnDisk), lookAt(otherSpelling)]);
      return found?.fileId !== undefined && found.fileId === other?.fileId;
    };
    const findInFolder = async (folder: string): Promise<string | null> => {
      const entries = await PlainFs.readdir(NodePath.join(toplevel, folder), {
        withFileTypes: true,
      }).catch(() => null);
      if (entries === null) return folder;
      for (const entry of entries) {
        const path = `${folder}/${entry.name}`;
        if (entry.name === ".git") return path;
        if (entry.isDirectory()) {
          const found = await findInFolder(path);
          if (found !== null) return found;
        } else if (!(await isSelected(path))) return path;
      }
      return null;
    };
    const parents = new Map<string, ReturnType<typeof look>>();
    const find = async (path: string) => {
      const names = path.split("/");
      for (let depth = 1; depth < names.length; depth += 1) {
        const parentPath = names.slice(0, depth).join("/");
        const parent = parents.get(parentPath) ?? lookAt(parentPath);
        parents.set(parentPath, parent);
        const kind = (await parent)?.kind;
        if (kind === undefined) return null;
        if (kind !== "folder") return (await isSelected(parentPath)) ? null : parentPath;
      }
      const here = await lookAt(path);
      if (here === null) return null;
      if (here.kind === "folder") return findInFolder(path);
      return (await isSelected(path)) ? null : path;
    };

    const inTheWay: Array<{ readonly path: string; readonly unselected: string }> = [];
    for (let start = 0; start < paths.length; start += 64) {
      const batch = paths.slice(start, start + 64);
      for (const [index, unselected] of (await Promise.all(batch.map(find))).entries()) {
        if (unselected !== null) inTheWay.push({ path: batch[index]!, unselected });
      }
    }
    return inTheWay;
  });

/**
 * Removes a file that a revert takes away, once the rest is restored. Where only
 * the case of a name changed, macOS and Windows find the restored file under
 * the new name too, so that file gets its old name back instead.
 */
export const removeRevertedFile = Effect.fn("removeRevertedFile")(function* (
  fileSystem: FileSystem.FileSystem,
  filePath: string,
  /** Every restored path, by its lower-case form. */
  restoredPaths: ReadonlyMap<string, string>,
) {
  const restoredPath = restoredPaths.get(filePath.toLowerCase());
  if (restoredPath !== undefined) {
    const [file, restored] = yield* Effect.promise(() =>
      Promise.all([look(filePath), look(restoredPath)]),
    );
    if (file?.kind === "file" && restored?.kind === "file" && file.fileId === restored.fileId) {
      return yield* fileSystem.rename(filePath, restoredPath);
    }
  }
  yield* fileSystem.remove(filePath, { force: true });
});

/**
 * Lists renames between two snapshots, a file that took the name of another one
 * (`--break-rewrites`) included.
 */
export const checkpointRenameArgs = (fromCommit: string, toCommit: string) => [
  "diff-tree",
  "-r",
  "-z",
  "--name-status",
  "--break-rewrites",
  "--find-renames",
  // One empty file is like any other.
  "--no-rename-empty",
  "--diff-filter=R",
  fromCommit,
  toCommit,
];

/** Parses it: "R<score>\0<old>\0<new>\0" for each rename. */
export function parseCheckpointRenames(stdout: string): VcsCheckpointRename[] {
  const tokens = stdout.split("\0");
  const renames: VcsCheckpointRename[] = [];
  for (let index = 0; index + 2 < tokens.length; index += 3) {
    const previousPath = tokens[index + 1];
    const path = tokens[index + 2];
    if (previousPath && path) renames.push({ path, previousPath });
  }
  return renames;
}
