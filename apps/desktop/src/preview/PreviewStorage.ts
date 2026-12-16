// @effect-diagnostics nodeBuiltinImport:off
import { readdir } from "node:fs/promises";
import { join } from "node:path";

import type {
  DesktopPreviewClearCachesResult,
  DesktopPreviewStorageUsage,
} from "@threadlines/contracts";
import * as Effect from "effect/Effect";
import * as Electron from "electron";

import { measureSubtree, previewPartitionDirectories } from "./PreviewCacheBudget.ts";
import { PreviewSession } from "./PreviewSession.ts";

// The default session shares its folder with app files and the Partitions tree.
// Count only Chromium profile entries there. Each preview folder belongs entirely to Chromium.
const defaultProfileEntries = new Set([
  "DIPS",
  "DIPS-wal",
  "Trust Tokens",
  "Trust Tokens-journal",
  "Extension State",
  "GPUPersistentCache",
  "GraphiteDawnCache",
  "declarative_performance_observer.db",
  "declarative_performance_observer.db-journal",
  "Cookies",
  "Cookies-journal",
  "Network",
  "Local Storage",
  "Session Storage",
  "IndexedDB",
  "File System",
  "WebStorage",
  "Storage",
  "GPUCache",
  "DawnGraphiteCache",
  "DawnWebGPUCache",
  "Shared Dictionary",
  "SharedStorage",
  "SharedStorage-wal",
  "blob_storage",
  "Preferences",
  "QuotaManager",
  "QuotaManager-journal",
  "TransportSecurity",
  "Network Persistent State",
]);

async function measureStorage(root: string) {
  const partitionsRoot = join(root, "Partitions");
  const directories = await previewPartitionDirectories(partitionsRoot);
  const partitions: string[] = [];
  let httpCacheBytes = 0;
  let codeCacheBytes = 0;
  let siteCacheBytes = 0;
  let otherBytes = 0;

  for (const partition of [null, ...directories]) {
    const directory = partition === null ? root : join(partitionsRoot, partition.name);
    let entries;
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    // Opening a session for a deleted profile would recreate its folder.
    if (partition !== null) partitions.push(`persist:${partition.name}`);
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const size = async () => (await measureSubtree(join(directory, entry.name), "storage")).bytes;
      switch (entry.name) {
        case "Cache":
          httpCacheBytes += await size();
          break;
        case "Code Cache":
          codeCacheBytes += await size();
          break;
        case "Service Worker": // Includes CacheStorage and the worker script cache.
        case "CacheStorage":
          siteCacheBytes += await size();
          break;
        default:
          if (partition !== null || defaultProfileEntries.has(entry.name))
            otherBytes += await size();
      }
    }
  }
  const cacheBytes = httpCacheBytes + codeCacheBytes + siteCacheBytes;
  const usage: DesktopPreviewStorageUsage = {
    httpCacheBytes,
    codeCacheBytes,
    siteCacheBytes,
    otherBytes,
    totalBytes: cacheBytes + otherBytes,
  };
  return { usage, cacheBytes, partitions };
}

const snapshot = Effect.tryPromise(() => measureStorage(Electron.app.getPath("userData")));
export const inspect = snapshot.pipe(Effect.map(({ usage }) => usage));

export const clearCaches = Effect.gen(function* () {
  const sessions = yield* PreviewSession;
  const before = yield* snapshot;
  let failedSessions = 0;
  for (const partition of [null, ...before.partitions]) {
    const session =
      partition === null
        ? Electron.session.defaultSession
        : yield* sessions.getSession(partition).pipe(Effect.orElseSucceed(() => null));
    if (!session) {
      failedSessions++;
      continue;
    }
    const site = yield* Effect.isSuccess(
      Effect.tryPromise(() =>
        session.clearStorageData({ storages: ["cachestorage", "serviceworkers"] }),
      ),
    );
    const http = yield* Effect.isSuccess(Effect.tryPromise(() => session.clearCache()));
    const code = yield* Effect.isSuccess(Effect.tryPromise(() => session.clearCodeCaches({})));
    if (!site || !http || !code) failedSessions++;
  }
  const after = yield* snapshot;
  return {
    usage: after.usage,
    freedBytes: Math.max(0, before.cacheBytes - after.cacheBytes),
    failedSessions,
  } satisfies DesktopPreviewClearCachesResult;
}).pipe(Effect.withSpan("PreviewStorage.clearCaches"));
