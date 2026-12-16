// @effect-diagnostics nodeBuiltinImport:off
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { Session } from "electron";
import { DesktopPreviewStorageUsageSchema, type DesktopBridge } from "@threadlines/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { previewClearCaches, previewStorageUsage } from "../ipc/methods/preview.ts";
import * as PreviewCacheBudget from "./PreviewCacheBudget.ts";
import { PreviewSession, type PreviewSessionShape } from "./PreviewSession.ts";
import {
  LEGACY_PREVIEW_PARTITION,
  previewProfilePartition,
  previewSharedPartition,
} from "./previewPartitions.ts";

const { getPath, expose, invoke, defaultSession } = vi.hoisted(() => ({
  getPath: vi.fn<(name: string) => string>(),
  expose: vi.fn<(key: string, bridge: DesktopBridge) => void>(),
  invoke: vi.fn(),
  defaultSession: {
    clearCache: vi.fn(async () => {}),
    clearCodeCaches: vi.fn(async () => {}),
    clearStorageData: vi.fn(async () => {}),
  },
}));
vi.mock("electron", () => ({
  app: { getPath },
  session: { defaultSession },
  contextBridge: { exposeInMainWorld: expose },
  ipcRenderer: { on: vi.fn(), invoke },
}));

const isUsage = Schema.is(DesktopPreviewStorageUsageSchema);
const project = previewProfilePartition("env", "project");
const shared = previewSharedPartition("env");
const folder = (partition: string) => join("Partitions", partition.slice("persist:".length));
let root: string;
async function file(path: string, bytes: number) {
  const target = join(root, path);
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, Buffer.alloc(bytes));
}

describe("Browser storage", () => {
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "preview-storage-"));
    getPath.mockReturnValue(root);
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
    vi.restoreAllMocks();
    vi.clearAllMocks();
  });

  it("counts default, legacy, project and shared profile bytes once and ignores links and unrelated data", async () => {
    await file("Code Cache/js/script", 1);
    await file("Cookies", 2);
    await file("Service Worker/CacheStorage/offline", 4);
    await file("Cache/http", 8);
    await file("logs/main", 999);
    await file("Partitions/another-app/Cache/http", 999);
    await file(join(folder(project), "Service Worker/CacheStorage/file"), 16);
    await file(join(folder(project), "Service Worker/ScriptCache/file"), 32);
    await file(join(folder(shared), "Code Cache/wasm/file"), 64);
    await file(join(folder(shared), "IndexedDB/site/db"), 128);
    await file(join(folder(LEGACY_PREVIEW_PARTITION), "Cache/file"), 256);
    await symlink(join(root, "logs"), join(root, folder(shared), "Cache"), "junction");
    await symlink(
      join(root, "logs"),
      join(root, folder(previewSharedPartition("other"))),
      "junction",
    );
    const usage = await Effect.runPromise(previewStorageUsage.handler(undefined));
    expect(getPath).toHaveBeenCalledWith("userData");
    expect(usage).toEqual({
      httpCacheBytes: 264,
      codeCacheBytes: 65,
      siteCacheBytes: 52,
      otherBytes: 130,
      totalBytes: 511,
    });
    expect(isUsage({ ...(usage as object), totalBytes: -1 })).toBe(false);
    expect(defaultSession.clearStorageData).not.toHaveBeenCalled();
  });

  it("skips a profile deleted between discovery and measurement without reopening it", async () => {
    await file("Cache/http", 8);
    await file(join(folder(project), "Cache/file"), 32);
    const directories = await PreviewCacheBudget.previewPartitionDirectories(
      join(root, "Partitions"),
    );
    expect(directories).toHaveLength(1);
    await rm(join(root, folder(project)), { recursive: true });
    vi.spyOn(PreviewCacheBudget, "previewPartitionDirectories").mockResolvedValueOnce(directories);
    const getSession = vi.fn(() => Effect.die("Unexpected session"));
    const result = await Effect.runPromise(
      previewClearCaches
        .handler(undefined)
        .pipe(
          Effect.provideService(PreviewSession, { getSession } as unknown as PreviewSessionShape),
        ),
    );
    expect(result).toMatchObject({ usage: { totalBytes: 8 }, failedSessions: 0 });
    expect(getSession).not.toHaveBeenCalled();
  });

  it("clears only caches, continues after a failure and measures the actual reduction", async () => {
    await file("Cache/http", 8);
    await file(join(folder(project), "Service Worker/CacheStorage/file"), 32);
    await file(join(folder(shared), "Local Storage/site"), 128);
    const preview = {
      clearStorageData: vi.fn(async () => {
        await rm(join(root, folder(project), "Service Worker"), { recursive: true, force: true });
      }),
      clearCodeCaches: vi.fn(async () => {}),
      clearCache: vi.fn(async () => {}),
      clearAuthCache: vi.fn(),
    };
    defaultSession.clearStorageData.mockRejectedValueOnce(new Error("busy"));
    defaultSession.clearCache.mockRejectedValueOnce(new Error("busy"));
    const getSession = vi.fn(() => Effect.succeed(preview as unknown as Session));
    const result = await Effect.runPromise(
      previewClearCaches.handler(undefined).pipe(
        Effect.provideService(PreviewSession, {
          getSession,
        } as unknown as PreviewSessionShape),
      ),
    );
    expect(result).toEqual({
      usage: {
        httpCacheBytes: 8,
        codeCacheBytes: 0,
        siteCacheBytes: 0,
        otherBytes: 128,
        totalBytes: 136,
      },
      failedSessions: 1,
      freedBytes: 32,
    });
    expect(getSession).toHaveBeenCalledWith(project);
    expect(getSession).toHaveBeenCalledWith(shared);
    for (const [session, count] of [
      [defaultSession, 1],
      [preview, 2],
    ] as const) {
      expect(session.clearStorageData.mock.calls).toEqual(
        Array.from({ length: count }, () => [{ storages: ["cachestorage", "serviceworkers"] }]),
      );
      expect(session.clearCache).toHaveBeenCalledTimes(count);
      expect(session.clearCodeCaches.mock.calls).toEqual(Array.from({ length: count }, () => [{}]));
    }
    expect(preview.clearAuthCache).not.toHaveBeenCalled();
  });

  it("wires the preload to separate no-argument methods", async () => {
    await import("../preload.ts");
    const bridge = expose.mock.calls.find(([key]) => key === "desktopBridge")?.[1];
    await bridge?.previewStorageUsage?.();
    await bridge?.previewClearCaches?.();
    expect(invoke.mock.calls).toEqual([
      [previewStorageUsage.channel],
      [previewClearCaches.channel],
    ]);
    expect(previewStorageUsage.channel).not.toBe(previewClearCaches.channel);
  });
});
