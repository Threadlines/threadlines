// @effect-diagnostics nodeBuiltinImport:off
/**
 * Deletes one folder the catalog named, and nothing else: no links followed,
 * no other volume entered (docs/design/storage-page.md, rule 3).
 */
import { randomUUID } from "node:crypto";
import * as NodeFs from "node:fs/promises";
import * as NodePath from "node:path";

/**
 * Starts the name of every folder a clear set aside, on its way out: beside the
 * cache it was in, or beside its worktree.
 */
export const HOLDING_PREFIX = ".threadlines-clearing-";

export interface FolderIdentity {
  readonly dev: string;
  readonly ino: string;
}

export type SetAside =
  | { readonly ok: true; readonly holding: string; readonly identity: FolderIdentity }
  | { readonly ok: false; readonly reason: "missing" | "in-use" | "not-safe" };

const code = (cause: unknown) => (cause as { code?: string } | null)?.code;

async function identityOf(target: string): Promise<FolderIdentity | null> {
  const stat = await NodeFs.lstat(target, { bigint: true });
  if (stat.isSymbolicLink() || !stat.isDirectory()) return null;
  return { dev: String(stat.dev), ino: String(stat.ino) };
}

export const sameFolder = (left: FolderIdentity, right: FolderIdentity) =>
  left.dev === right.dev && left.ino === right.ino;

const inside = (parent: string, child: string) => {
  const relative = NodePath.relative(parent, child);
  return relative === "" || (!relative.startsWith("..") && !NodePath.isAbsolute(relative));
};

/**
 * Renames `root/name` aside, so that whoever uses it next starts a new one and
 * nobody sees it half deleted. `root` may itself be reached through a link, as
 * a cache moved to another drive is. `name` may not.
 */
export async function setAside(input: {
  readonly root: string;
  readonly name: string;
  /** The home folder, project folders and Threadlines' own. */
  readonly keep: ReadonlyArray<string>;
  /** Real paths where volumes are mounted. A clear never reaches into one. */
  readonly mounts: ReadonlyArray<string>;
  /** Told the holding name before the rename, to be found again after a crash. */
  readonly record: (holding: string, identity: FolderIdentity) => Promise<void>;
}): Promise<SetAside> {
  const parts = input.name.split(/[\\/]/u);
  if (parts.some((part) => part === "" || part === "." || part === "..")) {
    return { ok: false, reason: "not-safe" };
  }
  let root: string;
  let identity: FolderIdentity | null;
  try {
    root = await NodeFs.realpath(input.root);
    identity = await identityOf(NodePath.join(root, input.name));
  } catch (cause) {
    return { ok: false, reason: code(cause) === "ENOENT" ? "missing" : "not-safe" };
  }
  const target = NodePath.join(root, input.name);
  if (identity === null) return { ok: false, reason: "not-safe" };
  // A link anywhere below the root shows as a different real path.
  if ((await NodeFs.realpath(target)) !== target) return { ok: false, reason: "not-safe" };
  const parent = await identityOf(NodePath.dirname(target)).catch(() => null);
  if (parent === null || parent.dev !== identity.dev) return { ok: false, reason: "not-safe" };
  if (input.mounts.some((mount) => inside(target, mount))) return { ok: false, reason: "not-safe" };
  for (const kept of input.keep) {
    const real = await NodeFs.realpath(kept).catch(() => NodePath.resolve(kept));
    if (inside(target, real)) return { ok: false, reason: "not-safe" };
  }
  const holding = NodePath.join(NodePath.dirname(target), HOLDING_PREFIX + randomUUID());
  await input.record(holding, identity);
  try {
    await NodeFs.rename(target, holding);
  } catch (cause) {
    if (code(cause) === "ENOENT") return { ok: false, reason: "missing" };
    return { ok: false, reason: "in-use" };
  }
  const moved = await identityOf(holding).catch(() => null);
  if (moved === null || !sameFolder(moved, identity)) {
    // Something else took its place in between. Put that back.
    await NodeFs.rename(holding, target).catch(() => undefined);
    return { ok: false, reason: "not-safe" };
  }
  return { ok: true, holding, identity };
}

export interface RemoveResult {
  /** Entries that would not go. */
  readonly left: number;
}

/**
 * Deletes a tree without following links or entering another volume. With
 * `onlyLinks`, a tree that holds even one file is left whole.
 */
export async function removeTree(
  target: string,
  identity: FolderIdentity,
  options?: { readonly onlyLinks?: boolean },
): Promise<RemoveResult> {
  const found = await identityOf(target).catch((cause: unknown) => {
    if (code(cause) === "ENOENT") return undefined;
    throw cause;
  });
  if (found === undefined) return { left: 0 };
  if (found === null || !sameFolder(found, identity)) return { left: 1 };
  if (options?.onlyLinks && !(await holdsOnlyLinks(target, identity.dev))) return { left: 1 };
  return { left: await removeFolder(target, identity.dev, options?.onlyLinks === true) };
}

async function holdsOnlyLinks(folder: string, dev: string): Promise<boolean> {
  const pending = [folder];
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    let entries;
    try {
      entries = await NodeFs.readdir(next, { withFileTypes: true });
    } catch {
      return false;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      if (!entry.isDirectory()) return false;
      const child = NodePath.join(next, entry.name);
      if ((await identityOf(child).catch(() => null))?.dev !== dev) return false;
      pending.push(child);
    }
  }
  return true;
}

const PARALLEL = 16;

async function removeFolder(folder: string, dev: string, onlyLinks: boolean): Promise<number> {
  let entries;
  try {
    entries = await NodeFs.readdir(folder, { withFileTypes: true });
  } catch (cause) {
    if (code(cause) === "ENOENT") return 0;
    // Go's module cache and others mark folders read-only.
    await NodeFs.chmod(folder, 0o700).catch(() => undefined);
    entries = await NodeFs.readdir(folder, { withFileTypes: true }).catch(() => null);
    if (entries === null) return 1;
  }
  let left = 0;
  const files: string[] = [];
  for (const entry of entries) {
    const child = NodePath.join(folder, entry.name);
    if (!entry.isDirectory()) {
      if (onlyLinks && !entry.isSymbolicLink()) left += 1;
      else files.push(child);
      continue;
    }
    // Another volume can be mounted on it. On Windows that lists as a link
    // instead, and `unlink` refuses it.
    const identity = await identityOf(child).catch(() => null);
    if (identity === null) {
      // Replaced since it was listed.
      if (onlyLinks) left += 1;
      else files.push(child);
    } else if (identity.dev !== dev) left += 1;
    else left += await removeFolder(child, dev, onlyLinks);
  }
  for (let index = 0; index < files.length; index += PARALLEL) {
    const results = await Promise.all(files.slice(index, index + PARALLEL).map(removeEntry));
    left += results.filter((gone) => !gone).length;
  }
  if (left > 0) return left;
  return (await retry(() => NodeFs.rmdir(folder), folder)) ? 0 : 1;
}

const removeEntry = (target: string) => retry(() => NodeFs.unlink(target), target);

/** Windows refuses for a moment while a virus scanner looks, and always for read-only files. */
async function retry(remove: () => Promise<void>, target: string): Promise<boolean> {
  for (let attempt = 0; attempt < 4; attempt += 1) {
    try {
      await remove();
      return true;
    } catch (cause) {
      const reason = code(cause);
      if (reason === "ENOENT") return true;
      if (reason !== "EPERM" && reason !== "EACCES" && reason !== "EBUSY") return false;
      if (attempt === 0) {
        await NodeFs.chmod(NodePath.dirname(target), 0o700).catch(() => undefined);
        // Only Windows minds a read-only file. Elsewhere this would change the
        // file for whoever else has a hard link to it.
        const stat =
          process.platform === "win32" ? await NodeFs.lstat(target).catch(() => null) : null;
        if (stat && !stat.isSymbolicLink()) {
          await NodeFs.chmod(target, 0o700).catch(() => undefined);
        }
      } else {
        await new Promise((resolve) => setTimeout(resolve, 50 * attempt));
      }
    }
  }
  return false;
}
