/**
 * Node/V8 compile cache for the Electron main process.
 *
 * Imported as the very first module in `main.ts` so `module.enableCompileCache`
 * takes effect before external dependencies (`effect`, `@effect/platform-node`,
 * `electron-updater`) are loaded from `app.asar`. Uses the programmatic API
 * only—never `NODE_COMPILE_CACHE`—so the spawned server, terminals, and
 * provider CLIs do not inherit it.
 *
 * Kept dependency-free so loading it adds virtually no startup cost.
 *
 * @module app/desktopCompileCache
 */
// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import {
  readDesktopUserDataConfigFromEnv,
  resolveDesktopUserDataLocation,
  resolveDesktopUserDataPath,
} from "./desktopUserData.ts";

const KEPT_BUILD_FOLDERS = 4;
const FLUSH_DELAY_MS = 10_000;

export function resolveDesktopCompileCacheRoot(input: {
  readonly platform: NodeJS.Platform;
  readonly env: NodeJS.ProcessEnv;
  readonly homeDirectory: string;
}): string {
  const userDataPath = resolveDesktopUserDataPath({
    location: resolveDesktopUserDataLocation({
      platform: input.platform,
      homeDirectory: input.homeDirectory,
      config: readDesktopUserDataConfigFromEnv(input.env),
      path: NodePath,
    }),
    path: NodePath,
    directoryExists: NodeFS.existsSync,
  });
  return NodePath.join(userDataPath, "caches", "compile-cache");
}

function buildFolderName(): string {
  const hash = NodeCrypto.createHash("sha256")
    .update(process.version)
    .update(process.versions.electron ?? "")
    .update(process.versions.v8 ?? "");
  const entryPath = process.argv[1];
  if (entryPath) {
    try {
      const stat = NodeFS.statSync(entryPath);
      hash.update(`${stat.size}:${stat.mtimeMs}`);
    } catch {
      // Ignore if argv[1] is not a readable file (e.g. packaged app.asar launch).
    }
  }
  const version = process.env.THREADLINES_APP_VERSION?.trim() || "desktop";
  return `${version}-${hash.digest("hex").slice(0, 12)}`;
}

async function pruneOldCompileCacheFolders(root: string, currentFolder: string): Promise<void> {
  let entries: ReadonlyArray<NodeFS.Dirent>;
  try {
    entries = await NodeFS.promises.readdir(root, { withFileTypes: true });
  } catch {
    return;
  }
  const siblings: Array<{ readonly path: string; readonly usedAt: number }> = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name === currentFolder) continue;
    const entryPath = NodePath.join(root, entry.name);
    try {
      const stat = await NodeFS.promises.stat(entryPath);
      siblings.push({ path: entryPath, usedAt: stat.mtimeMs });
    } catch {
      // Ignore vanished entries.
    }
  }
  siblings.sort((left, right) => right.usedAt - left.usedAt);
  await Promise.all(
    siblings
      .slice(KEPT_BUILD_FOLDERS - 1)
      .map((stale) =>
        NodeFS.promises.rm(stale.path, { recursive: true, force: true }).catch(() => {}),
      ),
  );
}

/** Enables V8 compile caching for the desktop main process and schedules a flush after startup settles. */
export function enableDesktopCompileCache(): void {
  if (!process.versions.electron) return;
  if ((process.env.NODE_V8_COVERAGE ?? "") !== "") return;
  const enableCompileCache = NodeModule.enableCompileCache;
  if (typeof enableCompileCache !== "function") return;
  try {
    const root = resolveDesktopCompileCacheRoot({
      platform: process.platform,
      env: process.env,
      homeDirectory: NodeOS.homedir(),
    });
    const folder = buildFolderName();
    const directory = NodePath.join(root, folder);
    const { status } = enableCompileCache(directory);
    if (status !== NodeModule.constants.compileCacheStatus.ENABLED) return;
    const now = new Date();
    void NodeFS.promises.utimes(directory, now, now).catch(() => {});
    void pruneOldCompileCacheFolders(root, folder);
    const flushCompileCache = NodeModule.flushCompileCache;
    if (typeof flushCompileCache === "function") {
      setTimeout(() => flushCompileCache(), FLUSH_DELAY_MS).unref();
    }
  } catch {
    // Compile cache is a best-effort optimization; never fail desktop startup.
  }
}

enableDesktopCompileCache();
