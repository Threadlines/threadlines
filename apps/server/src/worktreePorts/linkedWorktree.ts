// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFs from "node:fs/promises";
import * as NodePath from "node:path";

import { areFilesystemPathsEqual } from "@threadlines/shared/path";

export interface LinkedWorktree {
  /** The worktree's folder, links resolved. */
  readonly root: string;
  /** The checkout it was made from, links resolved. Null where its files don't say. */
  readonly mainCheckout: string | null;
}

async function kindOf(path: string): Promise<"file" | "folder" | null> {
  try {
    const stat = await NodeFs.stat(path);
    return stat.isFile() ? "file" : stat.isDirectory() ? "folder" : null;
  } catch {
    return null;
  }
}

const checkoutOf = async (metadataDir: string | null, name: string) => {
  const checkout = metadataDir === null ? null : folderAbove(metadataDir, name);
  return checkout === null ? null : NodeFs.realpath(checkout).catch(() => checkout);
};

const folderAbove = (path: string, name: string) =>
  NodePath.basename(path) === name ? NodePath.dirname(path) : null;

/** Git's admin folder for a worktree is `<main>/.git/worktrees/<name>`. */
async function gitWorktreeAt(root: string): Promise<LinkedWorktree | null> {
  const pointer = await NodeFs.readFile(NodePath.join(root, ".git"), "utf8").catch(() => "");
  const target = /^gitdir:\s*(.+)$/mu.exec(pointer)?.[1]?.trim();
  if (!target) return null;
  const adminDir = NodePath.resolve(root, target);
  const gitDir = folderAbove(NodePath.dirname(adminDir), "worktrees");
  // A submodule's `.git` is a file too. Only a worktree's admin folder has a `commondir`.
  if (gitDir === null || (await kindOf(NodePath.join(adminDir, "commondir"))) !== "file") {
    return null;
  }
  return { root, mainCheckout: await checkoutOf(gitDir, ".git") };
}

/** Another workspace's `.jj/repo` is a file that names `<main>/.jj/repo`. */
async function jjWorkspaceAt(root: string): Promise<LinkedWorktree | null> {
  const pointer = await NodeFs.readFile(NodePath.join(root, ".jj", "repo"), "utf8").catch(() => "");
  if (pointer.trim().length === 0) return null;
  const jjDir = folderAbove(NodePath.resolve(root, ".jj", pointer.trim()), "repo");
  return { root, mainCheckout: await checkoutOf(jjDir, ".jj") };
}

/** The linked worktree or extra Jujutsu workspace `cwd` is in. Null anywhere else. */
export async function findLinkedWorktree(cwd: string): Promise<LinkedWorktree | null> {
  if (!NodePath.isAbsolute(cwd)) return null;
  let folder = await NodeFs.realpath(cwd).catch(() => null);
  while (folder !== null) {
    if ((await kindOf(NodePath.join(folder, ".jj", "repo"))) === "file") {
      return jjWorkspaceAt(folder);
    }
    const git = await kindOf(NodePath.join(folder, ".git"));
    if (git === "folder") return null;
    if (git === "file") {
      const worktree = await gitWorktreeAt(folder);
      if (worktree !== null) return worktree;
    }
    const parent = NodePath.dirname(folder);
    folder = areFilesystemPathsEqual(parent, folder) ? null : parent;
  }
  return null;
}
