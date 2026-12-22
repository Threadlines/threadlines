/**
 * Which ignored folders of a worktree can be cleared while the worktree stays
 * (docs/design/storage-page.md, "What may go").
 *
 * Stricter than `rebuildableIgnoredPaths.ts`, which answers for a worktree
 * that goes as a whole: a familiar name is not enough, the tool must have left
 * its own marker.
 */
// @effect-diagnostics nodeBuiltinImport:off
import { execFile } from "node:child_process";
import * as NodeFs from "node:fs/promises";
import * as NodePath from "node:path";

import { isWorkspacePathAtOrInside } from "@threadlines/shared/worktreeUsage";

import type { BuildFilesKind } from "./WorktreeBuildFiles.ts";
import { holdsPersonalFile, TOOL_FOLDERS } from "./rebuildableIgnoredPaths.ts";

/** What each package manager leaves in the `node_modules` it filled. */
export const NODE_PACKAGE_MARKERS: ReadonlyArray<string> = [
  ".modules.yaml",
  ".package-lock.json",
  ".yarn-integrity",
  ".yarn-state.yml",
];
const PYTHON_MARKERS: ReadonlyArray<string> = ["pyvenv.cfg"];

/** The files Cargo itself keeps at the top of `target`. */
const CARGO_FILES: ReadonlySet<string> = new Set([
  "CACHEDIR.TAG",
  ".rustc_info.json",
  ".rustdoc_fingerprint.json",
  ".future-incompat-report.json",
  ".cargo-lock",
  ".DS_Store",
]);

/** A person's own document. No tool keeps one at the top of its folder. */
const NOTE = /\.(?:md|markdown|txt|rtf|docx?|odt|pages|pdf|csv|xlsx?|numbers|key)$/iu;

const isGradleSettings = (name: string) => name.toLowerCase() === "gradle.properties";

/** A folder that needs installing again once it is gone, and how to see that it was. */
export interface PackageRoot {
  /** Relative to the worktree, with `/` between names. */
  readonly path: string;
  readonly markers: ReadonlyArray<string>;
}

export interface FoundFolder {
  /** Relative to the worktree, with `/` between names. */
  readonly path: string;
  readonly kind: BuildFilesKind;
  /** For packages: the folder whose marker shows an install finished. */
  readonly root: PackageRoot | null;
}

/** A folder that is really there, not a link to one. Null for anything else. */
export async function readRealFolderIdentity(folder: string): Promise<string | null> {
  try {
    const info = await NodeFs.lstat(folder, { bigint: true });
    if (!info.isDirectory() || info.isSymbolicLink()) return null;
    return `${info.dev}:${info.ino}:${info.birthtime.getTime()}`;
  } catch {
    return null;
  }
}

/** No link anywhere on the way down, and the same volume all along. */
async function isPlainFolderInside(worktreePath: string, relative: string): Promise<boolean> {
  const { dev } = await NodeFs.stat(worktreePath);
  let current = worktreePath;
  for (const part of relative.split("/")) {
    current = NodePath.join(current, part);
    if ((await readRealFolderIdentity(current)) === null) return false;
    if ((await NodeFs.stat(current)).dev !== dev) return false;
  }
  return true;
}

const exists = (target: string) =>
  NodeFs.lstat(target).then(
    () => true,
    () => false,
  );

async function firstMarker(
  folder: string,
  markers: ReadonlyArray<string>,
): Promise<string | undefined> {
  for (const name of markers) if (await exists(NodePath.join(folder, name))) return name;
  return undefined;
}

/** The files, links included, directly inside a folder. */
async function filesIn(folder: string): Promise<ReadonlyArray<string>> {
  const entries = await NodeFs.readdir(folder, { withFileTypes: true });
  return entries.filter((entry) => !entry.isDirectory()).map((entry) => entry.name);
}

async function holdsPatchEdits(nodeModules: string): Promise<boolean> {
  try {
    return (await NodeFs.readdir(NodePath.join(nodeModules, ".pnpm_patches"))).length > 0;
  } catch (cause) {
    return (cause as NodeJS.ErrnoException).code !== "ENOENT";
  }
}

const nameOf = (relative: string) => relative.slice(relative.lastIndexOf("/") + 1);
const parentOf = (relative: string) =>
  relative.includes("/") ? relative.slice(0, relative.lastIndexOf("/")) : "";

/**
 * The `node_modules` folders that may go, or none at all: with one that has to
 * stay, clearing the others would leave a monorepo with half its packages.
 */
async function findNodePackages(
  worktreePath: string,
  folders: ReadonlyArray<string>,
): Promise<ReadonlyArray<FoundFolder>> {
  const roots = new Map<string, PackageRoot>();
  for (const folder of folders) {
    const absolute = NodePath.join(worktreePath, folder);
    if (!(await isPlainFolderInside(worktreePath, folder))) return [];
    if (await holdsPatchEdits(absolute)) return [];
    // Git tracks something in the folder around it.
    if (parentOf(folder).split("/").includes("node_modules")) return [];
    // Package managers keep only hidden files next to the packages.
    const entries = await NodeFs.readdir(absolute, { withFileTypes: true });
    if (entries.some((entry) => entry.isFile() && /^[^.]/u.test(entry.name))) return [];
    if ((await firstMarker(absolute, NODE_PACKAGE_MARKERS)) !== undefined) {
      roots.set(parentOf(folder), { path: folder, markers: NODE_PACKAGE_MARKERS });
    }
  }
  const found: FoundFolder[] = [];
  for (const folder of folders) {
    let at = parentOf(folder);
    let root = roots.get(at);
    while (root === undefined && at !== "") {
      at = parentOf(at);
      root = roots.get(at);
    }
    // Nothing says a package manager filled this one.
    if (root === undefined) return [];
    found.push({ path: folder, kind: "packages", root });
  }
  return found;
}

async function isCargoTarget(folder: string): Promise<boolean> {
  const files = await filesIn(folder);
  return (
    files.includes("CACHEDIR.TAG") &&
    files.includes(".rustc_info.json") &&
    files.every((name) => CARGO_FILES.has(name))
  );
}

async function hasNoPersonalFiles(folder: string): Promise<boolean> {
  return (
    !(await filesIn(folder)).some((name) => NOTE.test(name)) &&
    !(await holdsPersonalFile(folder, isGradleSettings))
  );
}

/**
 * The folders to clear among what git ignores in a worktree, as git prints it
 * (folders end in `/`). `node_modules` first, starting with the one at the
 * root. `mounts` are the places where other volumes are mounted.
 */
export async function findClearableFolders(
  worktreePath: string,
  ignored: ReadonlyArray<string>,
  mounts: ReadonlyArray<string>,
): Promise<ReadonlyArray<FoundFolder>> {
  const folders = ignored
    .filter((entry) => entry.endsWith("/"))
    .map((entry) => entry.slice(0, -1))
    .toSorted((left, right) => left.split("/").length - right.split("/").length);
  const holdsMount = (folder: string) =>
    mounts.some((mount) => isWorkspacePathAtOrInside(mount, NodePath.join(worktreePath, folder)));

  const nodeModules = folders.filter((folder) => nameOf(folder) === "node_modules");
  const found: FoundFolder[] = nodeModules.some(holdsMount)
    ? []
    : [...(await findNodePackages(worktreePath, nodeModules).catch(() => []))];
  for (const folder of folders) {
    const name = nameOf(folder);
    if (name === "node_modules" || folder.split("/").includes("node_modules")) continue;
    if (holdsMount(folder)) continue;
    const absolute = NodePath.join(worktreePath, folder);
    try {
      if (name === "target") {
        if (!(await isPlainFolderInside(worktreePath, folder))) continue;
        if (!(await isCargoTarget(absolute)) || !(await hasNoPersonalFiles(absolute))) continue;
        found.push({ path: folder, kind: "build", root: null });
      } else if (name === ".venv" || name === "venv") {
        if (!(await isPlainFolderInside(worktreePath, folder))) continue;
        if ((await firstMarker(absolute, PYTHON_MARKERS)) === undefined) continue;
        if (!(await hasNoPersonalFiles(absolute))) continue;
        found.push({
          path: folder,
          kind: "packages",
          root: { path: folder, markers: PYTHON_MARKERS },
        });
      } else if (TOOL_FOLDERS.has(name)) {
        if (!(await isPlainFolderInside(worktreePath, folder))) continue;
        if (!(await hasNoPersonalFiles(absolute))) continue;
        found.push({ path: folder, kind: "build", root: null });
      }
    } catch {
      // It changed or can't be read, so it stays.
    }
  }
  return found.toSorted(
    (left, right) => Number(right.kind === "packages") - Number(left.kind === "packages"),
  );
}

/** Where a worktree's packages are, for a record that has to notice them coming back. */
export async function findPackageRoots(
  worktreePath: string,
  ignored: ReadonlyArray<string>,
): Promise<ReadonlyArray<PackageRoot>> {
  const roots: PackageRoot[] = [];
  for (const entry of ignored) {
    if (!entry.endsWith("/")) continue;
    const folder = entry.slice(0, -1);
    const name = nameOf(folder);
    const markers =
      name === "node_modules"
        ? NODE_PACKAGE_MARKERS
        : name === ".venv" || name === "venv"
          ? PYTHON_MARKERS
          : name === "Pods"
            ? ["Manifest.lock"]
            : null;
    if (
      markers !== null &&
      (await firstMarker(NodePath.join(worktreePath, folder), markers)) !== undefined
    ) {
      roots.push({ path: folder, markers });
    }
  }
  return roots;
}

/**
 * The newest change to these folders and the two levels inside them, which
 * catches a build run from outside Threadlines. Stops early at anything newer
 * than `enough`. Infinity when something can't be read.
 */
export async function newestChangeInFolders(
  folders: ReadonlyArray<string>,
  enough: number,
): Promise<number> {
  let newest = 0;
  const visit = async (target: string, depth: number): Promise<void> => {
    if (newest > enough) return;
    const info = await NodeFs.lstat(target);
    newest = Math.max(newest, info.mtimeMs);
    if (depth === 0 || !info.isDirectory()) return;
    const names = await NodeFs.readdir(target);
    for (let start = 0; start < names.length; start += 64) {
      if (newest > enough) return;
      await Promise.all(
        names.slice(start, start + 64).map((name) => visit(NodePath.join(target, name), depth - 1)),
      );
    }
  };
  try {
    for (const folder of folders) await visit(folder, 2);
  } catch {
    return Infinity;
  }
  return newest;
}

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
 * Throws when that can't be read. Windows mounts a volume in a folder through a
 * reparse point, which deleting removes without going in.
 */
export async function readMountPoints(
  platform: NodeJS.Platform = process.platform,
): Promise<ReadonlyArray<string>> {
  if (platform === "win32") return [];
  if (platform === "linux") {
    return parseMountPoints(await NodeFs.readFile("/proc/self/mountinfo", "utf8"), platform);
  }
  return new Promise((resolve, reject) => {
    execFile("/sbin/mount", { encoding: "utf8", timeout: 5_000 }, (error, stdout) => {
      if (error) reject(error);
      else resolve(parseMountPoints(stdout, platform));
    });
  });
}
