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
    return code === "ENOENT" || code === "ENOTDIR" ? null : ({ kind: "other" } as const);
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
