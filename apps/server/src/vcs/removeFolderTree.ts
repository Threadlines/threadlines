/**
 * Deletes a folder that was renamed aside, and nothing outside it.
 *
 * Shared by everything the Storage page clears, so there is one place that
 * has to get links and mounted volumes right.
 */
// @effect-diagnostics nodeBuiltinImport:off
import { execFile } from "node:child_process";

import { isWorkspacePathAtOrInside } from "@threadlines/shared/worktreeUsage";

import { type FolderIdentity, removeTree, type RemoveResult } from "../storage/removeFolder.ts";
import { PlainFs } from "./plainFs.ts";
import { isSameFolderIdentity } from "./worktreeRoots.ts";

/** Deletes a folder if it is still this one. The server has it done in another process. */
export type RemoveHolding = (target: string, identity: FolderIdentity) => Promise<RemoveResult>;

/** `mount` escapes nothing; `mountinfo` writes spaces and tabs in octal. */
export function parseMountPoints(output: string, platform: NodeJS.Platform): string[] {
  return output.split("\n").flatMap((line) => {
    if (platform === "linux") {
      const target = line.split(" ")[4];
      return target
        ? [target.replace(/\\([0-7]{3})/gu, (_, code) => String.fromCharCode(parseInt(code, 8)))]
        : [];
    }
    const target = / on (\/.*) \([^()]*\)$/u.exec(line)?.[1];
    return target ? [target] : [];
  });
}

/**
 * Every place another volume is mounted, so nothing is deleted through one.
 * Throws when that can't be read. Windows has no such list, and only deleting
 * notices one.
 */
export async function readMountPoints(
  platform: NodeJS.Platform = process.platform,
): Promise<ReadonlyArray<string>> {
  if (platform === "win32") return [];
  if (platform === "linux") {
    return parseMountPoints(await PlainFs.readFile("/proc/self/mountinfo", "utf8"), platform);
  }
  return new Promise((resolve, reject) => {
    execFile("/sbin/mount", { cwd: "/", encoding: "utf8", timeout: 5_000 }, (error, stdout) => {
      if (error) reject(error);
      else resolve(parseMountPoints(stdout, platform));
    });
  });
}

/** Whether deleting a folder would reach into another volume, or that can't be ruled out. */
export async function holdsMount(
  folder: string,
  readMounts: () => Promise<ReadonlyArray<string>> = readMountPoints,
): Promise<boolean> {
  try {
    const real = await PlainFs.realpath(folder);
    return (await readMounts()).some((mount) => isWorkspacePathAtOrInside(mount, real));
  } catch {
    return true;
  }
}

/**
 * True once the folder is gone. Links inside it, junctions included, go without
 * being followed. False when it is a link itself, when another volume is
 * mounted in it or that can't be ruled out, and when something in it is locked.
 * It can then be half deleted, and is safe to try again.
 *
 * `expected` is the `dev:ino:birthtimeMs` of the folder the caller means.
 */
export async function removeFolderTree(
  folder: string,
  expected: string,
  readMounts: () => Promise<ReadonlyArray<string>> = readMountPoints,
  remove: RemoveHolding = removeTree,
): Promise<boolean> {
  const isGone = (cause: unknown) =>
    (cause as NodeJS.ErrnoException | null)?.code === "ENOENT" ? null : undefined;
  const info = await PlainFs.lstat(folder, { bigint: true }).catch(isGone);
  if (info === null) return true;
  if (info === undefined) return false;
  try {
    if (info.isSymbolicLink() || !info.isDirectory()) return false;
    const found = `${info.dev}:${info.ino}:${info.birthtime.getTime()}`;
    if (!isSameFolderIdentity(expected, found)) return false;
    if (await holdsMount(folder, readMounts)) return false;
    const { left } = await remove(folder, { dev: String(info.dev), ino: String(info.ino) });
    return left === 0;
  } catch {
    return false;
  }
}
