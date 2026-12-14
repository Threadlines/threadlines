// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFs from "node:fs/promises";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { EnvironmentId, ProjectId } from "@threadlines/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";

import * as DesktopConfig from "../app/DesktopConfig.ts";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as PreviewCacheBudget from "./PreviewCacheBudget.ts";
import * as PreviewProfiles from "./PreviewProfiles.ts";
import * as PreviewSession from "./PreviewSession.ts";
import {
  LEGACY_PREVIEW_PARTITION,
  previewProfilePartition,
  previewSharedPartition,
} from "./previewPartitions.ts";

const envId = EnvironmentId.make("environment-1");
const partitionA = previewProfilePartition(envId, ProjectId.make("project-a"));
const partitionB = previewProfilePartition(envId, ProjectId.make("project-b"));
const partitionC = previewProfilePartition(envId, ProjectId.make("project-c"));
const sharedPartition = previewSharedPartition(envId);

const stripPersistPrefix = (partition: string) => partition.replace(/^persist:/, "");

const withTempDir = <A, E, R>(use: (baseDir: string) => Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const baseDir = yield* fileSystem.makeTempDirectoryScoped({
      prefix: "threadlines-preview-cache-budget-test-",
    });
    return yield* use(baseDir);
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped);

async function writeSizedFile(filePath: string, bytes: number) {
  await NodeFs.mkdir(NodePath.dirname(filePath), { recursive: true });
  await NodeFs.writeFile(filePath, Buffer.alloc(bytes, 0x61));
}

describe("PreviewCacheBudget", () => {
  it("plans per-partition, LRU total-budget, and root-session trims while protecting open tabs", () => {
    const plan = PreviewCacheBudget.selectCacheBudgetTrims(
      {
        partitions: [
          {
            partition: partitionA,
            httpCacheBytes: 250,
            codeCacheBytes: 0,
            newestMtimeMs: 5_000,
            hasOpenTabs: true,
            lastUsedAtMs: 10_000,
          },
          {
            partition: partitionB,
            httpCacheBytes: 120,
            codeCacheBytes: 30,
            newestMtimeMs: 4_000,
            hasOpenTabs: true,
            lastUsedAtMs: 9_000,
          },
          {
            partition: partitionC,
            httpCacheBytes: 100,
            codeCacheBytes: 40,
            newestMtimeMs: 3_000,
            hasOpenTabs: false,
            lastUsedAtMs: 8_000,
          },
          {
            partition: LEGACY_PREVIEW_PARTITION,
            httpCacheBytes: 0,
            codeCacheBytes: 120,
            newestMtimeMs: 9_999,
            hasOpenTabs: false,
            lastUsedAtMs: null,
          },
        ],
        rootSession: {
          httpCacheBytes: 180,
          codeCacheBytes: 90,
          newestMtimeMs: 5_000,
        },
      },
      {
        perPartitionLimitBytes: 200,
        totalPreviewBudgetBytes: 200,
        rootSessionLimitBytes: 250,
      },
    );

    assert.equal(plan.totalPreviewBytesBefore, 660);
    assert.equal(plan.rootBytesBefore, 270);
    // partitionA exceeds per-partition limit (250 > 200); remaining candidates are ordered LRU:
    // legacy first, then inactive partitionC, then active partitionB last.
    assert.deepEqual(plan.perPartitionTrims, [
      {
        partition: partitionA,
        httpCache: true,
        codeCache: false,
        bytes: 250,
        reason: "per-partition-limit",
      },
    ]);
    assert.deepEqual(plan.totalBudgetCandidates, [
      {
        partition: LEGACY_PREVIEW_PARTITION,
        httpCache: false,
        codeCache: true,
        bytes: 120,
        reason: "total-budget",
      },
      {
        partition: partitionC,
        httpCache: true,
        codeCache: true,
        bytes: 140,
        reason: "total-budget",
      },
      {
        partition: partitionB,
        httpCache: true,
        codeCache: true,
        bytes: 150,
        reason: "total-budget",
      },
    ]);
    assert.deepEqual(plan.trimRootSession, {
      httpCache: true,
      codeCache: true,
      bytes: 270,
    });
  });

  it("appends --disk-cache-size unless explicitly overridden in argv", () => {
    const calls: Array<readonly [string, string]> = [];
    const append = (name: string, value: string) => {
      calls.push([name, value]);
    };
    assert.isTrue(PreviewCacheBudget.appendDiskCacheSizeSwitch(["electron", "app"], append));
    assert.deepEqual(calls, [
      ["disk-cache-size", String(PreviewCacheBudget.DEFAULT_DISK_CACHE_SIZE_BYTES)],
    ]);

    calls.length = 0;
    assert.isFalse(
      PreviewCacheBudget.appendDiskCacheSizeSwitch(["electron", "--disk-cache-size=4096"], append),
    );
    assert.isFalse(
      PreviewCacheBudget.appendDiskCacheSizeSwitch(
        ["electron", "--disk-cache-size", "4096"],
        append,
      ),
    );
    assert.deepEqual(calls, []);
  });

  it.effect(
    "measures only Cache and Code Cache, skips under-budget partitions, and continues past errors",
    () =>
      withTempDir((baseDir) =>
        Effect.gen(function* () {
          const userDataPath = NodePath.join(baseDir, "user-data");
          const partitionsDir = NodePath.join(userDataPath, "Partitions");

          // partitionA: over per-partition limit via Cache + Code Cache.
          // Also has large IndexedDB / Local Storage / Service Worker files that must not count or be touched.
          const dirA = NodePath.join(partitionsDir, stripPersistPrefix(partitionA));
          yield* Effect.promise(async () => {
            await writeSizedFile(NodePath.join(dirA, "Cache", "Cache_Data", "f_001"), 700);
            await writeSizedFile(NodePath.join(dirA, "Code Cache", "js", "index"), 500);
            await writeSizedFile(NodePath.join(dirA, "IndexedDB", "app.ldb"), 50_000);
            await writeSizedFile(
              NodePath.join(dirA, "Local Storage", "leveldb", "001.ldb"),
              50_000,
            );
            await writeSizedFile(
              NodePath.join(dirA, "Service Worker", "CacheStorage", "data"),
              50_000,
            );
            await writeSizedFile(NodePath.join(dirA, "Cookies"), 4_096);
          });

          // partitionB: fails to clear, over per-partition limit so we verify error isolation.
          const dirB = NodePath.join(partitionsDir, stripPersistPrefix(partitionB));
          yield* Effect.promise(async () => {
            await writeSizedFile(NodePath.join(dirB, "Cache", "Cache_Data", "f_001"), 1_200);
          });

          // sharedPartition: well under budget, must never be touched.
          const dirShared = NodePath.join(partitionsDir, stripPersistPrefix(sharedPartition));
          yield* Effect.promise(async () => {
            await writeSizedFile(NodePath.join(dirShared, "Cache", "Cache_Data", "f_001"), 100);
          });

          // Non-preview partition directory: must be completely ignored.
          const dirOther = NodePath.join(partitionsDir, "some-other-partition");
          yield* Effect.promise(async () => {
            await writeSizedFile(NodePath.join(dirOther, "Cache", "Cache_Data", "f_001"), 50_000);
          });

          // Root session: over rootSessionLimitBytes.
          yield* Effect.promise(async () => {
            await writeSizedFile(NodePath.join(userDataPath, "Cache", "Cache_Data", "root"), 900);
            await writeSizedFile(NodePath.join(userDataPath, "Code Cache", "wasm", "mod"), 400);
            await writeSizedFile(NodePath.join(userDataPath, "GPUCache", "shader"), 50_000);
          });

          const clearedPartitions: Array<{
            readonly partition: string;
            readonly httpCache: boolean;
            readonly codeCache: boolean;
          }> = [];
          const clearedRoot: Array<{ readonly httpCache: boolean; readonly codeCache: boolean }> =
            [];

          const previewSessionLayer = Layer.succeed(PreviewSession.PreviewSession, {
            getSession: () => Effect.die("unexpected getSession"),
            clearCache: () => Effect.die("unexpected clearCache"),
            clearBrowsingData: () => Effect.die("unexpected clearBrowsingData"),
            clearAllData: () => Effect.die("unexpected clearAllData"),
            storedPartitions: Effect.succeed([]),
            activePartitions: Effect.succeed(new Set([sharedPartition])),
            clearDiskCaches: (partition, opts) =>
              partition === partitionB
                ? Effect.fail(
                    new PreviewSession.PreviewSessionCreationError({
                      partition,
                      cause: new Error("simulated clear failure"),
                    }),
                  )
                : Effect.sync(() => {
                    clearedPartitions.push({ partition, ...opts });
                  }),
          });

          const previewProfilesLayer = Layer.succeed(PreviewProfiles.PreviewProfiles, {
            profileFor: () => Effect.die("unexpected profileFor"),
            list: Effect.succeed([
              {
                partition: partitionA,
                environmentId: envId,
                projectId: ProjectId.make("project-a"),
                lastUsedAt: "2026-12-14T00:00:00.000Z",
              },
              {
                partition: sharedPartition,
                environmentId: envId,
                lastUsedAt: "2026-12-14T01:00:00.000Z",
              },
            ]),
            forget: () => Effect.die("unexpected forget"),
            clearAll: Effect.die("unexpected clearAll"),
          });

          const environmentLayer = DesktopEnvironment.layer({
            dirname: "/repo/apps/desktop/src",
            homeDirectory: baseDir,
            userDataPath,
            platform: "darwin",
            processArch: "arm64",
            appVersion: "1.2.3",
            appPath: "/repo",
            isPackaged: true,
            resourcesPath: "/missing/resources",
            runningUnderArm64Translation: false,
          }).pipe(
            Layer.provide(
              Layer.mergeAll(
                NodeServices.layer,
                DesktopConfig.layerTest({ THREADLINES_HOME: baseDir }),
              ),
            ),
          );

          const testLayer = PreviewCacheBudget.makeLayer({
            limits: {
              perPartitionLimitBytes: 1_000,
              totalPreviewBudgetBytes: 2_000,
              rootSessionLimitBytes: 1_000,
            },
            clearRootSessionCaches: (opts) =>
              Effect.sync(() => {
                clearedRoot.push(opts);
              }),
          }).pipe(
            Layer.provide(
              Layer.mergeAll(previewSessionLayer, previewProfilesLayer, environmentLayer),
            ),
          );

          const report = yield* Effect.gen(function* () {
            const budget = yield* PreviewCacheBudget.PreviewCacheBudget;
            return yield* budget.runOnce;
          }).pipe(Effect.provide(testLayer));

          assert.equal(report.scannedPartitions, 3);
          assert.equal(report.totalPreviewBytesBefore, 2_500);
          assert.equal(report.rootBytesBefore, 1_300);
          assert.equal(report.trimmedPartitions, 1);
          assert.equal(report.failedPartitions, 1);
          assert.equal(report.trimmedRootSession, true);
          assert.equal(report.bytesClearedEstimate, 2_500);
          assert.deepEqual(clearedPartitions, [
            { partition: partitionA, httpCache: true, codeCache: true },
          ]);
          assert.deepEqual(clearedRoot, [{ httpCache: true, codeCache: true }]);

          // Non-cache site data remains completely intact on disk.
          const cookiesStat = yield* Effect.promise(() =>
            NodeFs.stat(NodePath.join(dirA, "Cookies")),
          );
          assert.equal(cookiesStat.size, 4_096);
        }),
      ),
  );

  it.effect(
    "ignores symlinked Cache/Code Cache/Partitions roots and falls through to the next LRU partition when the oldest eviction fails",
    () =>
      withTempDir((baseDir) =>
        Effect.gen(function* () {
          const userDataPath = NodePath.join(baseDir, "user-data");
          const partitionsDir = NodePath.join(userDataPath, "Partitions");

          // Partition A has a Cache symlink pointing to IndexedDB: must report 0 bytes and never clear.
          const dirA = NodePath.join(partitionsDir, stripPersistPrefix(partitionA));
          yield* Effect.promise(async () => {
            await writeSizedFile(NodePath.join(dirA, "IndexedDB", "site.ldb"), 50_000);
            await NodeFs.symlink(NodePath.join(dirA, "IndexedDB"), NodePath.join(dirA, "Cache"));
          });

          // Three inactive partitions of 120 bytes each (total 360 > budget 250, each <= 200).
          // Oldest (partitionB) fails to clear; fallback must clear partitionC so remaining drops to 240 <= 250.
          const partitionD = previewProfilePartition(envId, ProjectId.make("project-d"));
          for (const partition of [partitionB, partitionC, partitionD]) {
            const dir = NodePath.join(partitionsDir, stripPersistPrefix(partition));
            yield* Effect.promise(() =>
              writeSizedFile(NodePath.join(dir, "Cache", "Cache_Data", "f_001"), 120),
            );
          }

          const attempted: string[] = [];
          const cleared: string[] = [];

          const previewSessionLayer = Layer.succeed(PreviewSession.PreviewSession, {
            getSession: () => Effect.die("unexpected getSession"),
            clearCache: () => Effect.die("unexpected clearCache"),
            clearBrowsingData: () => Effect.die("unexpected clearBrowsingData"),
            clearAllData: () => Effect.die("unexpected clearAllData"),
            storedPartitions: Effect.succeed([]),
            activePartitions: Effect.succeed(new Set<string>()),
            clearDiskCaches: (partition) => {
              attempted.push(partition);
              if (partition === partitionB) {
                return Effect.fail(
                  new PreviewSession.PreviewSessionCreationError({
                    partition,
                    cause: new Error("locked"),
                  }),
                );
              }
              cleared.push(partition);
              return Effect.void;
            },
          });

          const previewProfilesLayer = Layer.succeed(PreviewProfiles.PreviewProfiles, {
            profileFor: () => Effect.die("unexpected profileFor"),
            list: Effect.succeed([
              {
                partition: partitionB,
                environmentId: envId,
                projectId: ProjectId.make("project-b"),
                lastUsedAt: "2026-12-01T00:00:00.000Z",
              },
              {
                partition: partitionC,
                environmentId: envId,
                projectId: ProjectId.make("project-c"),
                lastUsedAt: "2026-12-02T00:00:00.000Z",
              },
              {
                partition: partitionD,
                environmentId: envId,
                projectId: ProjectId.make("project-d"),
                lastUsedAt: "2026-12-03T00:00:00.000Z",
              },
            ]),
            forget: () => Effect.die("unexpected forget"),
            clearAll: Effect.die("unexpected clearAll"),
          });

          const environmentLayer = DesktopEnvironment.layer({
            dirname: "/repo/apps/desktop/src",
            homeDirectory: baseDir,
            userDataPath,
            platform: "darwin",
            processArch: "arm64",
            appVersion: "1.2.3",
            appPath: "/repo",
            isPackaged: true,
            resourcesPath: "/missing/resources",
            runningUnderArm64Translation: false,
          }).pipe(
            Layer.provide(
              Layer.mergeAll(
                NodeServices.layer,
                DesktopConfig.layerTest({ THREADLINES_HOME: baseDir }),
              ),
            ),
          );

          const testLayer = PreviewCacheBudget.makeLayer({
            limits: {
              perPartitionLimitBytes: 200,
              totalPreviewBudgetBytes: 250,
              rootSessionLimitBytes: 500,
            },
            clearRootSessionCaches: () => Effect.die("unexpected root clear"),
          }).pipe(
            Layer.provide(
              Layer.mergeAll(previewSessionLayer, previewProfilesLayer, environmentLayer),
            ),
          );

          const report = yield* Effect.gen(function* () {
            const budget = yield* PreviewCacheBudget.PreviewCacheBudget;
            return yield* budget.runOnce;
          }).pipe(Effect.provide(testLayer));

          assert.equal(report.totalPreviewBytesBefore, 360);
          assert.equal(report.failedPartitions, 1);
          assert.equal(report.trimmedPartitions, 1);
          assert.deepEqual(attempted, [partitionB, partitionC]);
          assert.deepEqual(cleared, [partitionC]);
        }),
      ),
  );
});
