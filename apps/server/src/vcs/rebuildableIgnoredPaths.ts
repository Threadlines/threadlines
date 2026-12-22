// @effect-diagnostics nodeBuiltinImport:off
import * as NodePath from "node:path";

import { PlainFs } from "./plainFs.ts";

// Ignored folders that an install, build or test run writes again. They leave
// out names that people mostly use for their own files, such as `out` and `tmp`.

const PACKAGE_FOLDERS: ReadonlySet<string> = new Set([
  "node_modules",
  "bower_components",
  "Pods",
  ".venv",
  "venv",
]);

/** Build and test output under names people also pick, so these are looked through first. */
const PLAIN_OUTPUT_FOLDERS: ReadonlySet<string> = new Set([
  "dist",
  "dist-bundled",
  "dist-dev",
  "dist-electron",
  "dist-native",
  "dist-ssr",
  "build",
  "target",
  "coverage",
  "test-results",
]);

/** Folders only a tool writes to. */
export const TOOL_FOLDERS: ReadonlySet<string> = new Set([
  // Build output
  "cdk.out",
  "storybook-static",
  ".build",
  ".next",
  ".nuxt",
  ".output",
  ".svelte-kit",
  ".electron-runtime",
  "DerivedData",
  // Tool caches
  ".angular",
  ".astro",
  ".dart_tool",
  ".docusaurus",
  ".expo",
  ".gradle",
  ".nx",
  ".parcel-cache",
  ".tanstack",
  ".turbo",
  ".vite",
  "__pycache__",
  ".mypy_cache",
  ".pytest_cache",
  ".ruff_cache",
  ".tox",
  // Test output
  ".nyc_output",
  ".vitest",
  "__screenshots__",
  "blob-report",
  "playwright-report",
]);

/** Settings and signing keys: often the only copy, even inside a build folder. */
const SECRET_FILE =
  /^(?:\.env(?:\..+)?|.+\.(?:pem|key|p8|p12|pfx|jks|keystore|mobileprovision))$/iu;
const DATABASE_FILE = /\.(?:db|sqlite3?)$/iu;

const REBUILDABLE_FILE =
  /(?:^|\/)(?:[^/]+\.tsbuildinfo|\.eslintcache|\.stylelintcache|next-env\.d\.ts|\.DS_Store)$/u;

/** What `cap sync` copies into the native projects, as Capacitor's own templates ignore it. */
const CAPACITOR_SYNC_OUTPUT =
  /(?:^|\/)(?:android\/(?:capacitor-cordova-android-plugins\/|app\/src\/main\/(?:assets\/(?:public\/|capacitor\.(?:config|plugins)\.json)|res\/xml\/config\.xml))|ios\/(?:capacitor-cordova-ios-plugins\/|App\/App\/(?:public\/|capacitor\.config\.json|config\.xml)))$/u;

/**
 * Whether an ignored path, as git prints it (folders end in `/`), is only
 * packages, build output or a tool cache. Anything else may be the only copy
 * of something, such as `.env`.
 *
 * A folder counts only when git ignores the folder itself. A repository that
 * tracks part of `build/` lists the ignored files inside one by one, and one
 * of those can be a signing key.
 */
export function isRebuildableIgnoredPath(ignored: string): boolean {
  if (ignored.split("/").includes("node_modules")) return true;
  if (REBUILDABLE_FILE.test(ignored) || CAPACITOR_SYNC_OUTPUT.test(ignored)) return true;
  if (!ignored.endsWith("/")) return false;
  const folder = folderName(ignored);
  return (
    PACKAGE_FOLDERS.has(folder) || PLAIN_OUTPUT_FOLDERS.has(folder) || TOOL_FOLDERS.has(folder)
  );
}

/** Whether clearing these paths means the project's packages need installing again. */
export function includesPackages(ignored: ReadonlyArray<string>): boolean {
  return ignored.some(
    (entry) =>
      entry.split("/").includes("node_modules") ||
      (entry.endsWith("/") && PACKAGE_FOLDERS.has(folderName(entry))),
  );
}

/**
 * Whether everything git ignores in a worktree can be made again. Reads the
 * disk too, because git names an ignored folder without saying what is in it.
 */
export async function canRebuildIgnoredPaths(
  worktreePath: string,
  ignored: ReadonlyArray<string>,
): Promise<boolean> {
  if (!ignored.every(isRebuildableIgnoredPath)) return false;
  for (const entry of ignored) {
    if (!entry.endsWith("/")) continue;
    const name = folderName(entry);
    const folder = NodePath.join(worktreePath, entry);
    if (name === "node_modules" && (await holdsPatchEdits(folder))) return false;
    if (entry.split("/").includes("node_modules")) continue;
    if (PLAIN_OUTPUT_FOLDERS.has(name) && (await holdsPersonalFile(folder))) return false;
    // Tools keep databases of their own in theirs, so only secrets count there.
    if (
      (TOOL_FOLDERS.has(name) || name === ".venv" || name === "venv") &&
      (await holdsFile(folder, (file) => SECRET_FILE.test(file) || isToolSettings(file)))
    ) {
      return false;
    }
  }
  return true;
}

/** Gradle's own settings file, which can hold passwords. */
export const isToolSettings = (name: string) => name.toLowerCase() === "gradle.properties";

/** Whether `pnpm patch` left packages here that someone is editing. */
export async function holdsPatchEdits(nodeModules: string): Promise<boolean> {
  try {
    return (await PlainFs.readdir(NodePath.join(nodeModules, ".pnpm_patches"))).length > 0;
  } catch (cause) {
    const { code } = cause as NodeJS.ErrnoException;
    return code !== "ENOENT" && code !== "ENOTDIR";
  }
}

/** A symlink, or a junction on Windows. */
async function isLink(target: string): Promise<boolean> {
  try {
    return (await PlainFs.lstat(target)).isSymbolicLink();
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw cause;
  }
}

function folderName(ignored: string): string {
  return ignored.split("/").at(-2) ?? "";
}

/** Installed or downloaded packages, which bring example keys, and Xcode's own build database. */
const isPackages = (parent: string, name: string) =>
  name === "node_modules" ||
  name === "site-packages" ||
  name === "XCBuildData" ||
  (name === "checkouts" && /^(?:\.build|SourcePackages)$/u.test(NodePath.basename(parent)));

/** True as well when the folder can't be read. */
export const holdsPersonalFile = (
  folder: string,
  alsoPersonal: (name: string) => boolean = () => false,
): Promise<boolean> =>
  holdsFile(
    folder,
    (name) => SECRET_FILE.test(name) || DATABASE_FILE.test(name) || alsoPersonal(name),
  );

async function holdsFile(folder: string, isKept: (name: string) => boolean): Promise<boolean> {
  let entries;
  try {
    entries = await PlainFs.readdir(folder, { withFileTypes: true });
  } catch {
    return true;
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) {
      if (isKept(entry.name)) return true;
      continue;
    }
    if (isPackages(folder, entry.name)) continue;
    if (await holdsFile(NodePath.join(folder, entry.name), isKept)) return true;
  }
  return false;
}

/**
 * Deletes ignored packages and build output ahead of git. Git for Windows can
 * follow a junction while deleting and empty the folder it points to, such as
 * a package linked from another project. Node removes the junction itself.
 *
 * Git also lists files through a junction, so a path can lead out of the
 * worktree. Only the link on the way there goes.
 */
export async function removeIgnoredPaths(
  worktreePath: string,
  ignored: ReadonlyArray<string>,
): Promise<void> {
  for (const entry of ignored) {
    let target = worktreePath;
    // Joined part by part, without the trailing slash that would make Node
    // follow a link.
    for (const part of entry.split("/").filter((name) => name.length > 0)) {
      target = NodePath.join(target, part);
      if (await isLink(target)) break;
    }
    await PlainFs.rm(target, { recursive: true, force: true, maxRetries: 3 });
  }
}
