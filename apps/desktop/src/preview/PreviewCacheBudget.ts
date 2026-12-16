// @effect-diagnostics nodeBuiltinImport:off
/**
 * Disk-space budget for Electron's persistent HTTP `Cache` and V8 `Code Cache`.
 *
 * Each in-app browser partition keeps its own Chromium cache directories under
 * `<userData>/Partitions/<name>/`, and Electron's default session keeps its own
 * at `<userData>/`. Left uncapped on large disks, Chromium grows those caches
 * into multiple gigabytes across partitions.
 *
 * This service measures only `Cache` and `Code Cache` on disk and clears only
 * those caches via Electron's `Session` APIs (`clearCache` and
 * `clearCodeCaches`). It never touches cookies, IndexedDB, Local Storage,
 * Session Storage, Service Workers, GPUCache, or open-tab navigation state, and
 * never instantiates inactive sessions that are already within budget.
 */

import * as NodeFs from "node:fs/promises";
import * as NodePath from "node:path";

import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Electron from "electron";

import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopObservability from "../app/DesktopObservability.ts";
import * as ElectronApp from "../electron/ElectronApp.ts";
import * as PreviewProfiles from "./PreviewProfiles.ts";
import * as PreviewSession from "./PreviewSession.ts";
import { isPreviewPartition, LEGACY_PREVIEW_PARTITION } from "./previewPartitions.ts";

/** Prospective Chromium `--disk-cache-size` cap per session/partition (128 MiB). */
export const DEFAULT_DISK_CACHE_SIZE_BYTES = 128 * 1024 * 1024;
/** Combined HTTP `Cache` + `Code Cache` cap for any single preview partition (160 MiB). */
export const PER_PARTITION_CACHE_LIMIT_BYTES = 160 * 1024 * 1024;
/** Combined HTTP `Cache` + `Code Cache` cap across all preview partitions (512 MiB). */
export const TOTAL_PREVIEW_CACHE_BUDGET_BYTES = 512 * 1024 * 1024;
/** Combined HTTP `Cache` + `Code Cache` cap for Electron's root `defaultSession` (256 MiB). */
export const ROOT_SESSION_CACHE_LIMIT_BYTES = 256 * 1024 * 1024;

const INITIAL_DELAY = Duration.minutes(3);
const RUN_INTERVAL = Duration.hours(6);

const { logDebug, logInfo, logWarning } =
  DesktopObservability.makeComponentLogger("preview-cache-budget");

const cacheBudgetMaintenanceEnabled = () =>
  (process.env.THREADLINES_PREVIEW_CACHE_MAINTENANCE ?? "1") !== "0";

export interface DirectoryCacheMeasurement {
  readonly httpCacheBytes: number;
  readonly codeCacheBytes: number;
  readonly newestMtimeMs: number | null;
}

export interface PartitionCacheUsage extends DirectoryCacheMeasurement {
  readonly partition: string;
  readonly hasOpenTabs: boolean;
  readonly lastUsedAtMs: number | null;
}

export interface CacheBudgetLimits {
  readonly perPartitionLimitBytes: number;
  readonly totalPreviewBudgetBytes: number;
  readonly rootSessionLimitBytes: number;
}

export const DEFAULT_CACHE_BUDGET_LIMITS: CacheBudgetLimits = {
  perPartitionLimitBytes: PER_PARTITION_CACHE_LIMIT_BYTES,
  totalPreviewBudgetBytes: TOTAL_PREVIEW_CACHE_BUDGET_BYTES,
  rootSessionLimitBytes: ROOT_SESSION_CACHE_LIMIT_BYTES,
};

export interface PartitionCacheTrimDecision {
  readonly partition: string;
  readonly httpCache: boolean;
  readonly codeCache: boolean;
  readonly bytes: number;
  readonly reason: "per-partition-limit" | "total-budget";
}

/**
 * Appends Chromium's `--disk-cache-size` switch synchronously before Electron's
 * `"ready"` event unless the caller explicitly passed one on the command line.
 */
export function appendDiskCacheSizeSwitch(
  argv: ReadonlyArray<string>,
  appendSwitch: (switchName: string, value: string) => void,
): boolean {
  if (argv.some((arg) => arg === "--disk-cache-size" || arg.startsWith("--disk-cache-size="))) {
    return false;
  }
  appendSwitch("disk-cache-size", String(DEFAULT_DISK_CACHE_SIZE_BYTES));
  return true;
}

export interface CacheBudgetTrimPlan {
  readonly perPartitionTrims: ReadonlyArray<PartitionCacheTrimDecision>;
  /**
   * Remaining non-empty preview partitions ordered LRU (inactive & legacy
   * before open-tab sessions). Execution walks this list while live remaining
   * preview bytes stay above `totalPreviewBudgetBytes`, so a failed clear falls
   * through to the next viable candidate instead of leaving the budget exceeded.
   */
  readonly totalBudgetCandidates: ReadonlyArray<PartitionCacheTrimDecision>;
  readonly trimRootSession: {
    readonly httpCache: boolean;
    readonly codeCache: boolean;
    readonly bytes: number;
  } | null;
  readonly totalPreviewBytesBefore: number;
  readonly rootBytesBefore: number;
}

export interface PreviewCacheBudgetReport {
  readonly scannedPartitions: number;
  readonly totalPreviewBytesBefore: number;
  readonly rootBytesBefore: number;
  readonly trimmedPartitions: number;
  readonly trimmedRootSession: boolean;
  readonly bytesClearedEstimate: number;
  readonly failedPartitions: number;
  readonly durationMillis: number;
}

export interface PreviewCacheBudgetShape {
  readonly runOnce: Effect.Effect<PreviewCacheBudgetReport>;
}

export class PreviewCacheBudget extends Context.Service<
  PreviewCacheBudget,
  PreviewCacheBudgetShape
>()("@threadlines/desktop/preview/PreviewCacheBudget") {}

export async function previewPartitionDirectories(partitionsRoot: string) {
  try {
    const stat = await NodeFs.lstat(partitionsRoot);
    if (!stat.isDirectory()) return [];
    const entries = await NodeFs.readdir(partitionsRoot, { withFileTypes: true });
    return entries.filter(
      (entry) => entry.isDirectory() && isPreviewPartition(`persist:${entry.name}`),
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

export async function measureSubtree(
  rootPath: string,
  mode: "budget" | "storage" = "budget",
): Promise<{
  readonly bytes: number;
  readonly newestMtimeMs: number | null;
}> {
  let rootStat;
  try {
    rootStat = await NodeFs.lstat(rootPath);
  } catch (error) {
    if (mode === "storage" && (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return { bytes: 0, newestMtimeMs: null };
  }
  if (mode === "storage" && rootStat.isFile()) {
    return { bytes: rootStat.size, newestMtimeMs: rootStat.mtimeMs };
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    return { bytes: 0, newestMtimeMs: null };
  }

  let bytes = 0;
  let newestMtimeMs: number | null = null;
  const stack: string[] = [rootPath];

  while (stack.length > 0) {
    const current = stack.pop()!;
    let entries;
    try {
      entries = await NodeFs.readdir(current, { withFileTypes: true });
    } catch (error) {
      if (mode === "storage" && (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      continue;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) {
        continue;
      }
      const childPath = NodePath.join(current, entry.name);
      if (entry.isDirectory()) {
        stack.push(childPath);
        continue;
      }
      if (!entry.isFile()) {
        continue;
      }
      try {
        const stat = await NodeFs.lstat(childPath);
        if (stat.isSymbolicLink() || !stat.isFile()) {
          continue;
        }
        bytes += stat.size;
        if (newestMtimeMs === null || stat.mtimeMs > newestMtimeMs) {
          newestMtimeMs = stat.mtimeMs;
        }
      } catch (error) {
        if (mode === "storage" && (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        // Files inside active Chromium caches can disappear mid-scan.
      }
    }
  }

  return { bytes, newestMtimeMs };
}

/** Measures only `Cache` and `Code Cache` beneath `baseDir`. */
export async function measureSessionCacheDirectories(
  baseDir: string,
): Promise<DirectoryCacheMeasurement> {
  const [httpCache, codeCache] = await Promise.all([
    measureSubtree(NodePath.join(baseDir, "Cache")),
    measureSubtree(NodePath.join(baseDir, "Code Cache")),
  ]);
  const newestMtimeMs =
    httpCache.newestMtimeMs !== null && codeCache.newestMtimeMs !== null
      ? Math.max(httpCache.newestMtimeMs, codeCache.newestMtimeMs)
      : (httpCache.newestMtimeMs ?? codeCache.newestMtimeMs);
  return {
    httpCacheBytes: httpCache.bytes,
    codeCacheBytes: codeCache.bytes,
    newestMtimeMs,
  };
}

function effectiveRecencyMs(entry: PartitionCacheUsage): number {
  if (entry.partition === LEGACY_PREVIEW_PARTITION) {
    return Number.NEGATIVE_INFINITY;
  }
  return entry.lastUsedAtMs ?? entry.newestMtimeMs ?? 0;
}

/**
 * Pure cache-eviction planner: enforces per-partition limits first, then trims
 * least-recently-used preview partitions (inactive before open-tab sessions)
 * until total preview caches fit within `totalPreviewBudgetBytes`, and checks
 * the root default session independently.
 */
export function selectCacheBudgetTrims(
  snapshot: {
    readonly partitions: ReadonlyArray<PartitionCacheUsage>;
    readonly rootSession: DirectoryCacheMeasurement;
  },
  limits: CacheBudgetLimits = DEFAULT_CACHE_BUDGET_LIMITS,
): CacheBudgetTrimPlan {
  const perPartitionTrims: PartitionCacheTrimDecision[] = [];
  const remaining: Array<PartitionCacheUsage & { readonly totalBytes: number }> = [];
  let totalPreviewBytesBefore = 0;

  for (const entry of snapshot.partitions) {
    const totalBytes = entry.httpCacheBytes + entry.codeCacheBytes;
    totalPreviewBytesBefore += totalBytes;
    if (totalBytes === 0) {
      continue;
    }
    if (totalBytes > limits.perPartitionLimitBytes) {
      perPartitionTrims.push({
        partition: entry.partition,
        httpCache: entry.httpCacheBytes > 0,
        codeCache: entry.codeCacheBytes > 0,
        bytes: totalBytes,
        reason: "per-partition-limit",
      });
    } else {
      remaining.push({ ...entry, totalBytes });
    }
  }

  const totalBudgetCandidates: PartitionCacheTrimDecision[] = remaining
    .toSorted((left, right) => {
      if (left.hasOpenTabs !== right.hasOpenTabs) {
        return left.hasOpenTabs ? 1 : -1;
      }
      const leftRecency = effectiveRecencyMs(left);
      const rightRecency = effectiveRecencyMs(right);
      if (leftRecency !== rightRecency) {
        return leftRecency - rightRecency;
      }
      if (left.totalBytes !== right.totalBytes) {
        return right.totalBytes - left.totalBytes;
      }
      return left.partition.localeCompare(right.partition);
    })
    .map((entry) => ({
      partition: entry.partition,
      httpCache: entry.httpCacheBytes > 0,
      codeCache: entry.codeCacheBytes > 0,
      bytes: entry.totalBytes,
      reason: "total-budget",
    }));

  const rootBytesBefore = snapshot.rootSession.httpCacheBytes + snapshot.rootSession.codeCacheBytes;
  const trimRootSession =
    rootBytesBefore > limits.rootSessionLimitBytes
      ? {
          httpCache: snapshot.rootSession.httpCacheBytes > 0,
          codeCache: snapshot.rootSession.codeCacheBytes > 0,
          bytes: rootBytesBefore,
        }
      : null;

  return {
    perPartitionTrims,
    totalBudgetCandidates,
    trimRootSession,
    totalPreviewBytesBefore,
    rootBytesBefore,
  };
}

export interface PreviewCacheBudgetOptions {
  readonly limits?: CacheBudgetLimits;
  readonly clearRootSessionCaches?: (options: {
    readonly httpCache: boolean;
    readonly codeCache: boolean;
  }) => Effect.Effect<void, unknown>;
}

const clearDefaultElectronSessionCaches = (options: {
  readonly httpCache: boolean;
  readonly codeCache: boolean;
}): Effect.Effect<void, unknown> =>
  Effect.gen(function* () {
    const defaultSession = Electron.session.defaultSession;
    if (options.httpCache) {
      yield* Effect.tryPromise(() => defaultSession.clearCache());
    }
    if (options.codeCache) {
      yield* Effect.tryPromise(() => defaultSession.clearCodeCaches({}));
    }
  });

export const make = (options?: PreviewCacheBudgetOptions) =>
  Effect.gen(function* PreviewCacheBudgetMake() {
    const environment = yield* DesktopEnvironment.DesktopEnvironment;
    const previewProfiles = yield* PreviewProfiles.PreviewProfiles;
    const previewSession = yield* PreviewSession.PreviewSession;
    const limits = options?.limits ?? DEFAULT_CACHE_BUDGET_LIMITS;
    const clearRootSessionCaches =
      options?.clearRootSessionCaches ?? clearDefaultElectronSessionCaches;

    const runOnce: PreviewCacheBudgetShape["runOnce"] = Effect.gen(function* () {
      const startedAtMillis = yield* Clock.currentTimeMillis;
      const userDataPath = environment.userDataPath;
      const partitionsRoot = NodePath.join(userDataPath, "Partitions");

      const [profiles, activePartitions, previewDirs, rootSession] = yield* Effect.all([
        previewProfiles.list,
        previewSession.activePartitions,
        Effect.promise(() => previewPartitionDirectories(partitionsRoot).catch(() => [])),
        Effect.promise(() => measureSessionCacheDirectories(userDataPath)),
      ]);

      const lastUsedByPartition = new Map<string, number>();
      for (const profile of profiles) {
        const parsed = Date.parse(profile.lastUsedAt);
        if (Number.isFinite(parsed)) {
          lastUsedByPartition.set(profile.partition, parsed);
        }
      }

      const partitions: PartitionCacheUsage[] = [];
      for (const entry of previewDirs) {
        const partition = `persist:${entry.name}`;
        const measurement = yield* Effect.promise(() =>
          measureSessionCacheDirectories(NodePath.join(partitionsRoot, entry.name)),
        );
        partitions.push({
          partition,
          ...measurement,
          hasOpenTabs: activePartitions.has(partition),
          lastUsedAtMs: lastUsedByPartition.get(partition) ?? null,
        });
      }

      const plan = selectCacheBudgetTrims({ partitions, rootSession }, limits);

      let trimmedPartitions = 0;
      let failedPartitions = 0;
      let bytesClearedEstimate = 0;
      let remainingPreviewBytes = plan.totalPreviewBytesBefore;

      const tryTrimPartition = (decision: PartitionCacheTrimDecision) =>
        Effect.gen(function* () {
          const exit = yield* Effect.exit(
            previewSession.clearDiskCaches(decision.partition, {
              httpCache: decision.httpCache,
              codeCache: decision.codeCache,
            }),
          );
          if (Exit.isSuccess(exit)) {
            trimmedPartitions += 1;
            bytesClearedEstimate += decision.bytes;
            remainingPreviewBytes = Math.max(0, remainingPreviewBytes - decision.bytes);
            return true;
          }
          failedPartitions += 1;
          yield* logWarning("failed to trim browser partition disk caches", {
            partition: decision.partition,
            reason: decision.reason,
            bytes: decision.bytes,
            error: String(exit.cause),
          });
          return false;
        });

      for (const decision of plan.perPartitionTrims) {
        yield* tryTrimPartition(decision);
      }

      for (const candidate of plan.totalBudgetCandidates) {
        if (remainingPreviewBytes <= limits.totalPreviewBudgetBytes) {
          break;
        }
        yield* tryTrimPartition(candidate);
      }

      let trimmedRootSession = false;
      if (plan.trimRootSession !== null) {
        const exit = yield* Effect.exit(
          clearRootSessionCaches({
            httpCache: plan.trimRootSession.httpCache,
            codeCache: plan.trimRootSession.codeCache,
          }),
        );
        if (Exit.isSuccess(exit)) {
          trimmedRootSession = true;
          bytesClearedEstimate += plan.trimRootSession.bytes;
        } else {
          yield* logWarning("failed to trim default session disk caches", {
            bytes: plan.trimRootSession.bytes,
            error: String(exit.cause),
          });
        }
      }

      const endedAtMillis = yield* Clock.currentTimeMillis;
      const report: PreviewCacheBudgetReport = {
        scannedPartitions: partitions.length,
        totalPreviewBytesBefore: plan.totalPreviewBytesBefore,
        rootBytesBefore: plan.rootBytesBefore,
        trimmedPartitions,
        trimmedRootSession,
        bytesClearedEstimate,
        failedPartitions,
        durationMillis: Math.max(0, endedAtMillis - startedAtMillis),
      };

      if (trimmedPartitions > 0 || trimmedRootSession || failedPartitions > 0) {
        yield* logInfo("browser disk cache budget trimmed caches", { ...report });
      } else {
        yield* logDebug("browser disk cache budget within limits", { ...report });
      }

      return report;
    }).pipe(Effect.withSpan("PreviewCacheBudget.runOnce"));

    return PreviewCacheBudget.of({ runOnce });
  }).pipe(Effect.withSpan("PreviewCacheBudget.make"));

export const layer = Layer.effect(PreviewCacheBudget, make());

export const makeLayer = (options?: PreviewCacheBudgetOptions) =>
  Layer.effect(PreviewCacheBudget, make(options));

/**
 * Periodic driver: waits for Electron readiness plus an initial delay so it
 * never competes with startup, then enforces the cache budget every 6 hours.
 * Disable with `THREADLINES_PREVIEW_CACHE_MAINTENANCE=0`.
 */
export const daemonLayer = Layer.effectDiscard(
  Effect.gen(function* () {
    if (!cacheBudgetMaintenanceEnabled()) {
      yield* logInfo(
        "browser disk cache maintenance disabled via THREADLINES_PREVIEW_CACHE_MAINTENANCE=0",
      );
      return;
    }
    const electronApp = yield* ElectronApp.ElectronApp;
    const cacheBudget = yield* PreviewCacheBudget;

    yield* Effect.forkScoped(
      electronApp.whenReady.pipe(
        Effect.andThen(Effect.sleep(INITIAL_DELAY)),
        Effect.andThen(
          Effect.forever(
            cacheBudget.runOnce.pipe(Effect.asVoid, Effect.andThen(Effect.sleep(RUN_INTERVAL))),
          ),
        ),
      ),
    );
  }),
).pipe(Layer.provideMerge(layer));
