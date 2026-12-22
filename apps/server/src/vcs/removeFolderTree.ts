/**
 * Deletes a folder that was renamed aside, and nothing outside it.
 *
 * Shared by everything the Storage page clears, so there is one place that
 * has to get links and mounted volumes right.
 */
// @effect-diagnostics nodeBuiltinImport:off
import { execFile } from "node:child_process";
import * as NodePath from "node:path";

import { isWorkspacePathAtOrInside } from "@threadlines/shared/worktreeUsage";

import { PlainFs } from "./plainFs.ts";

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
    execFile("/sbin/mount", { encoding: "utf8", timeout: 5_000 }, (error, stdout) => {
      if (error) reject(error);
      else resolve(parseMountPoints(stdout, platform));
    });
  });
}

const RM_OPTIONS = { recursive: true, force: true, maxRetries: 5, retryDelay: 100 } as const;
/** Node asks for a whole folder at once, and all other file work in the server waits behind it. */
const AT_ONCE = 8;

async function removeBitByBit(folder: string, volume: number): Promise<void> {
  // Windows lists a volume mounted in a folder like any other folder.
  if ((await PlainFs.lstat(folder)).dev !== volume) throw new Error("Another volume.");
  const files: string[] = [];
  for (const entry of await PlainFs.readdir(folder, { withFileTypes: true })) {
    const target = NodePath.join(folder, entry.name);
    if (entry.isDirectory()) await removeBitByBit(target, volume);
    else files.push(target);
  }
  for (let start = 0; start < files.length; start += AT_ONCE) {
    await Promise.all(
      files.slice(start, start + AT_ONCE).map((file) => PlainFs.rm(file, RM_OPTIONS)),
    );
  }
  await PlainFs.rm(folder, RM_OPTIONS);
}

/**
 * True once the folder is gone. Links inside it, junctions included, go without
 * being followed. False when it is a link itself, when another volume is
 * mounted in it or that can't be ruled out, and when something in it is locked.
 * It can then be half deleted, and is safe to try again.
 *
 * The caller has already made sure this is the folder it means to delete.
 */
export async function removeFolderTree(
  folder: string,
  readMounts: () => Promise<ReadonlyArray<string>> = readMountPoints,
): Promise<boolean> {
  const isGone = (cause: unknown) =>
    (cause as NodeJS.ErrnoException | null)?.code === "ENOENT" ? null : undefined;
  const info = await PlainFs.lstat(folder).catch(isGone);
  if (info === null) return true;
  if (info === undefined) return false;
  try {
    if (info.isSymbolicLink() || !info.isDirectory()) return false;
    const real = await PlainFs.realpath(folder);
    const mounts = await readMounts();
    if (mounts.some((mount) => isWorkspacePathAtOrInside(mount, real))) return false;
    await removeBitByBit(folder, info.dev);
    return true;
  } catch {
    return false;
  }
}
