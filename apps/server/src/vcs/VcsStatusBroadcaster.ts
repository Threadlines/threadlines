// @effect-diagnostics nodeBuiltinImport:off
import { stat } from "node:fs/promises";
import type { BigIntStats } from "node:fs";
import * as Context from "effect/Context";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Hash from "effect/Hash";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as RcMap from "effect/RcMap";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SynchronizedRef from "effect/SynchronizedRef";
import type {
  GitManagerServiceError,
  VcsStatusInput,
  VcsStatusLocalResult,
  VcsStatusRemoteResult,
  VcsStatusResult,
  VcsStatusStreamEvent,
} from "@threadlines/contracts";
import { recordSyncOperation } from "@threadlines/shared/syncOperationTracker";
import { mergeGitStatusParts } from "@threadlines/shared/git";

import * as GitWorkflowService from "../git/GitWorkflowService.ts";
import { withPairedStatusReads } from "./GitVcsDriverCore.ts";
import { checkoutPresence } from "./CheckoutPresence.ts";
import { resolveJjWatchRootsSync } from "./jjLayout.ts";
import { holdWorktree } from "./worktreeGate.ts";

const DEFAULT_VCS_STATUS_REFRESH_INTERVAL = Duration.minutes(2);
const REMOTE_REFRESH_CONCURRENCY = 4;
const VCS_STATUS_REFRESH_FAILURE_BASE_DELAY = Duration.minutes(2);
const VCS_STATUS_REFRESH_FAILURE_MAX_DELAY = Duration.minutes(15);
const VCS_STATUS_REFRESH_UNCHANGED_MAX_DELAY = Duration.minutes(10);
// Collapse the burst of git-dir events a single commit produces (index,
// COMMIT_EDITMSG, ref update, reflog append) into one refresh.
const GIT_DIR_WATCH_DEBOUNCE = Duration.millis(300);
const GIT_DIR_RESOLVE_RETRY_INTERVAL = Duration.seconds(30);
const GIT_DIR_WATCH_RETRY_INITIAL_DELAY = Duration.millis(500);
const GIT_DIR_WATCH_RETRY_MAX_DELAY = Duration.seconds(15);
const MAX_WATCH_BASELINES = 512;

type WatchStats = Pick<BigIntStats, "ino" | "size" | "mtimeNs" | "isDirectory" | "isFile">;

export const GitWatchMetadata = Context.Reference<{
  readonly platform: NodeJS.Platform;
  readonly stat: (target: string) => Effect.Effect<WatchStats | null>;
}>("threadlines/vcs/GitWatchMetadata", {
  defaultValue: () => ({
    platform: process.platform,
    stat: (target) =>
      Effect.tryPromise(() => stat(target, { bigint: true })).pipe(
        Effect.orElseSucceed(() => null),
      ),
  }),
});

const CRITICAL_WATCH_ROOT_KINDS: ReadonlySet<GitDirWatchRootKind> = new Set([
  "gitDir",
  "jjWorkingCopy",
]);

const cwdCacheKey = (cwd: string): string =>
  process.platform === "win32" ? cwd.replaceAll("\\", "/").toLowerCase() : cwd;

// Windows shares a watcher across case and separator variants. Stored worktrees
// still need the original spelling of the path when a checkout disappears.
class CheckoutPath implements Equal.Equal {
  readonly cwd: string;
  constructor(cwd: string) {
    this.cwd = cwd;
  }
  [Hash.symbol]() {
    return Hash.string(cwdCacheKey(this.cwd));
  }
  [Equal.symbol](other: Equal.Equal) {
    return other instanceof CheckoutPath && cwdCacheKey(other.cwd) === cwdCacheKey(this.cwd);
  }
}

// Matches GitManager's local status cache TTL: subscribe bursts still coalesce
// to at most one `git status` per second per cwd, while a freshly opened
// thread converges after a single status run instead of waiting out a longer
// staleness window (working-tree edits never touch the git dir, so the
// watcher cannot catch them).
const SNAPSHOT_LOCAL_REVALIDATE_AGE = Duration.seconds(1);
const SNAPSHOT_REMOTE_REVALIDATE_AGE = Duration.seconds(30);
// How often a watched checkout is confirmed to still be on disk. A single stat
// per subscribed cwd, so the cost is irrelevant next to the git commands the
// same monitor already runs.
const CHECKOUT_PRESENCE_POLL_INTERVAL = Duration.seconds(2);
// Git rewrites paths in place during ordinary operations, so a directory that
// reads as missing once is not news. It has to still be missing after this
// window before anyone is told about it.
const CHECKOUT_MISSING_CONFIRMATION_WINDOW = Duration.seconds(2);

/**
 * What a git metadata change can have moved. An index write changes only the
 * working-tree view (`local`); remote-tracking branch updates change only
 * upstream divergence (`remote`); HEAD, reflogs, local refs, remote symbolic
 * HEAD, config and packed-refs can move both (`full`).
 */
type GitDirChange = "local" | "remote" | "full";

/**
 * - `gitDir`: the checkout's own git dir (`.git`, or `.git/worktrees/<name>`
 *   for a linked worktree).
 * - `logs`: its reflog directory.
 * - `commonRoot`: a linked worktree's shared git dir. Next to the shared
 *   config and packed-refs it holds the main checkout's own HEAD, index and
 *   pseudo-refs, which mostly say nothing about this checkout. Reacting to all
 *   of it would wake every worktree of a repository for each change in any
 *   one. The exceptions are the files a commit, merge, reset or rebase in the
 *   main checkout leaves behind: those can move a branch this checkout tracks
 *   or measures against, even one whose slash-nested ref file no watch here
 *   can see.
 * - `commonLogs`: a linked worktree's view of the main checkout's reflogs.
 *   Its HEAD log moves with the same operations; the files above still catch
 *   them where reflogs are turned off.
 * - `sharedRefs`: loose branch and remote-tracking refs in the shared git dir.
 */
type GitDirWatchRootKind =
  | "gitDir"
  | "logs"
  | "commonRoot"
  | "commonLogs"
  | "sharedHeadRefs"
  | "sharedRemoteRefs"
  | "jjWorkingCopy"
  | "jjOpHeads"
  | "jjGitRefs";

interface GitDirWatchRoot {
  readonly path: string;
  readonly kind: GitDirWatchRootKind;
}

const COMMON_ROOT_ENTRIES_FOR_LINKED_WORKTREES: ReadonlySet<string> = new Set([
  // Shared by every worktree.
  "config",
  "packed-refs",
  "shallow",
]);
const GIT_DIR_FULL_REFRESH_ENTRIES: ReadonlySet<string> = new Set([
  // Branch, checkout, merge, rebase, cherry-pick, revert, and bisect state.
  "HEAD",
  "ORIG_HEAD",
  "MERGE_HEAD",
  "REBASE_HEAD",
  "CHERRY_PICK_HEAD",
  "REVERT_HEAD",
  "BISECT_START",
  "BISECT_LOG",
  "BISECT_NAMES",
  "rebase-merge",
  "rebase-apply",
  "sequencer",
  // Config (including worktree-local config) and shared ref metadata.
  "config",
  "config.worktree",
  "packed-refs",
  "shallow",
  // Commit/merge message markers written when reflogs are disabled.
  "COMMIT_EDITMSG",
  "MERGE_MSG",
  "SQUASH_MSG",
]);
const INDEX_ENTRY_PATTERN = /^(?:index|sharedindex\.[0-9a-f]+)$/;

/** What an entry changing under a watch root means for the checkout, or null for nothing. */
const classifyGitDirEvent = (
  kind: GitDirWatchRootKind,
  relativePath: string,
  fileName: string,
): GitDirChange | null => {
  // Lock files churn while git commands run.
  if (fileName.endsWith(".lock")) {
    return null;
  }
  switch (kind) {
    case "gitDir":
      if (INDEX_ENTRY_PATTERN.test(fileName)) {
        return "local";
      }
      return GIT_DIR_FULL_REFRESH_ENTRIES.has(fileName) ? "full" : null;
    case "commonRoot":
      if (fileName === "COMMIT_EDITMSG" || fileName === "ORIG_HEAD") return "remote";
      return COMMON_ROOT_ENTRIES_FOR_LINKED_WORKTREES.has(fileName) ? "full" : null;
    case "commonLogs":
      return fileName === "HEAD" ? "remote" : null;
    case "sharedRemoteRefs": {
      // `refs/remotes/<remote>/HEAD` changes the default branch reported by
      // local status (`isDefaultRef`); all other remote-tracking ref updates
      // affect remote divergence only and do not require `git status`.
      const normalized = relativePath.replaceAll("\\", "/");
      return normalized === "HEAD" || normalized.endsWith("/HEAD") ? "full" : "remote";
    }
    case "logs":
    case "sharedHeadRefs":
    case "jjOpHeads":
    case "jjGitRefs":
      return "full";
    case "jjWorkingCopy":
      return fileName === "checkout" ? "local" : null;
  }
};

interface WatchChange {
  readonly change: GitDirChange;
  readonly headRef: string | null;
  readonly suppressed: number;
}

interface PendingRefresh {
  readonly kind: GitDirWatchRootKind | "multiple";
  readonly change: GitDirChange;
  readonly suppressed: number;
}

function watchFingerprint(info: WatchStats | null): string | null {
  if (info?.isFile()) return `file:${info.ino}:${info.size}:${info.mtimeNs}`;
  if (info?.isDirectory()) return `dir:${info.ino}:${info.mtimeNs}`;
  return null;
}

const mergeGitDirChanges = (pending: GitDirChange | null, next: GitDirChange): GitDirChange => {
  if (pending === null || pending === next) {
    return next;
  }
  return "full";
};

interface VcsStatusChange {
  readonly cwd: string;
  readonly event: VcsStatusStreamEvent;
}

/**
 * A freshly computed local status for a checkout, published on every refresh
 * regardless of whether it changed anything or which subscriber asked for it.
 *
 * Distinct from the subscriber-facing `streamStatus` feed, which only carries
 * *changes*: consumers that react to a standing condition ("this checkout has
 * no uncommitted work") need to see the observation that re-confirms it too.
 */
export interface VcsLocalStatusObservation {
  /** Normalized (real) path of the checkout the status was taken in. */
  readonly cwd: string;
  readonly local: VcsStatusLocalResult;
}

/**
 * A watched checkout that is confirmed gone from disk.
 *
 * Published once per disappearance, not once per check, so consumers can react
 * directly (a thread whose folder vanished needs to say so now, not when its
 * next turn crashes) without debouncing again themselves.
 */
export interface VcsCheckoutMissingObservation {
  /** Path that was being watched, as the subscriber asked for it. */
  readonly cwd: string;
}

interface CachedValue<T> {
  readonly fingerprint: string;
  readonly updatedAtMs: number;
  readonly value: T;
}

interface CachedRemoteValue extends CachedValue<VcsStatusRemoteResult | null> {
  /** Recompute divergence when a chat returns, even with automatic fetch disabled. */
  readonly refsChanged?: boolean;
  /** Timestamp of the last remote refresh that allowed an upstream fetch. */
  readonly fetchedAtMs: number | null;
  /** True when this remote value was computed without a pull request provider lookup. */
  readonly skippedPrLookup: boolean;
}

interface CachedVcsStatus {
  readonly local: CachedValue<VcsStatusLocalResult> | null;
  readonly remote: CachedRemoteValue | null;
}

interface CachedUpdate<T> {
  readonly changed: boolean;
  readonly value: T;
}

interface ActiveCwdMonitor {
  readonly fiber: Fiber.Fiber<void, never>;
  readonly subscriberCount: number;
  readonly interactiveSubscriberCount: number;
}

interface StreamStatusOptions {
  readonly automaticRemoteRefreshInterval?: Effect.Effect<Duration.Duration, never>;
  /**
   * True for unattended background fetch monitors (such as
   * `AutomaticGitFetchSupervisor`) that keep Git refs warm without rendering a
   * PR badge. While no interactive subscriber is attached, remote refreshes
   * skip PR provider lookups.
   */
  readonly backgroundOnly?: boolean;
}

export function remoteRefreshFailureDelay(
  consecutiveFailures: number,
  configuredInterval: Duration.Duration,
) {
  const exponent = Math.max(0, consecutiveFailures - 1);
  const backoffMs =
    Duration.toMillis(VCS_STATUS_REFRESH_FAILURE_BASE_DELAY) * Math.pow(2, exponent);
  const cappedBackoff = Duration.min(
    Duration.millis(backoffMs),
    VCS_STATUS_REFRESH_FAILURE_MAX_DELAY,
  );
  return Duration.max(configuredInterval, cappedBackoff);
}

export function remoteRefreshSuccessDelay(
  consecutiveUnchangedRefreshes: number,
  configuredInterval: Duration.Duration,
) {
  const exponent = Math.max(0, consecutiveUnchangedRefreshes - 1);
  const backoffMs = Duration.toMillis(configuredInterval) * Math.pow(2, exponent);
  return Duration.min(Duration.millis(backoffMs), VCS_STATUS_REFRESH_UNCHANGED_MAX_DELAY);
}

// Spread simultaneous subscriptions without polling faster than configured.
// Backoff caps limit the base delay. Jitter can only extend it.
export function monitorDelay(cwd: string, interval: Duration.Duration, delay = interval) {
  const ms = Math.max(Duration.toMillis(interval), Duration.toMillis(delay));
  const offset = (Hash.string(cwdCacheKey(cwd)) >>> 0) % 10_000;
  return Duration.millis(Math.round(ms + (ms * offset) / 50_000));
}

export interface VcsStatusBroadcasterShape {
  readonly getStatus: (
    input: VcsStatusInput,
  ) => Effect.Effect<VcsStatusResult, GitManagerServiceError>;
  readonly refreshLocalStatus: (
    cwd: string,
  ) => Effect.Effect<VcsStatusLocalResult, GitManagerServiceError>;
  readonly refreshStatus: (
    cwd: string,
    options?: { readonly skipUpstreamFetch: true },
  ) => Effect.Effect<VcsStatusResult, GitManagerServiceError>;
  /**
   * Reads the remote part again and sends it to every subscriber, fetching the
   * upstream unless it was fetched within `upstreamMaxAgeMs`: for a surface
   * about to show how far behind the remote the checkout is. A new PR can
   * appear without a push, so callers can recheck it without fetching refs.
   */
  readonly refreshRemoteStatus: (
    cwd: string,
    options:
      | { readonly upstreamMaxAgeMs: number }
      | { readonly skipUpstreamFetch: true; readonly allowRecentPullRequest: false },
  ) => Effect.Effect<void, GitManagerServiceError>;
  readonly streamStatus: (
    input: VcsStatusInput,
    options?: StreamStatusOptions,
  ) => Stream.Stream<VcsStatusStreamEvent, GitManagerServiceError>;
  /**
   * Every fresh local status this broadcaster computes, for consumers that
   * observe checkouts rather than render them. Hot: observations produced while
   * nothing is subscribed are dropped.
   */
  readonly observeLocalStatus: () => Stream.Stream<VcsLocalStatusObservation>;
  /**
   * Checkouts that disappeared while being watched. Hot, like
   * {@link observeLocalStatus}: a disappearance with no subscriber is dropped,
   * and the next turn's pre-flight catches it instead.
   */
  readonly observeMissingCheckouts: () => Stream.Stream<VcsCheckoutMissingObservation>;
}

export class VcsStatusBroadcaster extends Context.Service<
  VcsStatusBroadcaster,
  VcsStatusBroadcasterShape
>()("threadlines/vcs/VcsStatusBroadcaster") {}

function fingerprintStatusPart(status: unknown): string {
  return JSON.stringify(status);
}

/**
 * Canonical cache/stream key for a checkout path.
 *
 * `realPath` alone is unstable across existence: on macOS `/tmp/x` resolves to
 * `/private/tmp/x` while the directory exists but stays `/tmp/x` once it is
 * deleted. A subscription opened while the checkout was missing would then key
 * differently from the statuses published after the folder is recreated — and
 * never hear them. When the leaf is gone, canonicalize the nearest existing
 * ancestor and reattach the missing remainder so the key survives
 * delete/recreate cycles.
 */
const normalizeCwd = (cwd: string) =>
  Effect.gen(function* () {
    const fs = yield* Effect.service(FileSystem.FileSystem);
    const path = yield* Effect.service(Path.Path);
    const resolved = yield* fs.realPath(cwd).pipe(Effect.orElseSucceed(() => null));
    if (resolved !== null) {
      return resolved;
    }
    let prefix = cwd.replace(/[/\\]+$/u, "");
    let suffix = "";
    while (true) {
      const cut = Math.max(prefix.lastIndexOf("/"), prefix.lastIndexOf("\\"));
      if (cut <= 0) {
        return path.normalize(cwd);
      }
      suffix = prefix.slice(cut) + suffix;
      prefix = prefix.slice(0, cut);
      const resolvedPrefix = yield* fs.realPath(prefix).pipe(Effect.orElseSucceed(() => null));
      if (resolvedPrefix !== null) {
        return path.normalize(resolvedPrefix + suffix);
      }
    }
  });

export const layer = Layer.effect(
  VcsStatusBroadcaster,
  Effect.gen(function* () {
    const workflow = yield* GitWorkflowService.GitWorkflowService;
    const metadata = yield* GitWatchMetadata;
    const windows = metadata.platform === "win32";
    const supportsRecursive = windows || metadata.platform === "darwin";
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const changesPubSub = yield* Effect.acquireRelease(
      PubSub.unbounded<VcsStatusChange>(),
      (pubsub) => PubSub.shutdown(pubsub),
    );
    const localObservationsPubSub = yield* Effect.acquireRelease(
      PubSub.unbounded<VcsLocalStatusObservation>(),
      (pubsub) => PubSub.shutdown(pubsub),
    );
    const missingCheckoutsPubSub = yield* Effect.acquireRelease(
      PubSub.unbounded<VcsCheckoutMissingObservation>(),
      (pubsub) => PubSub.shutdown(pubsub),
    );
    const broadcasterScope = yield* Effect.acquireRelease(Scope.make(), (scope) =>
      Scope.close(scope, Exit.void),
    );
    const cacheRef = yield* Ref.make(new Map<string, CachedVcsStatus>());
    const monitorsRef = yield* SynchronizedRef.make(new Map<string, ActiveCwdMonitor>());
    // Synchronous mirrors updated alongside `monitorsRef` and interactive remote
    // refreshes so background loops and git-dir handlers can check interactive
    // demand and detect superseded skipped-PR reads without extra locks.
    const interactiveCountByKey = new Map<string, number>();
    const interactiveRemoteGenerationByKey = new Map<string, number>();
    const hasInteractiveSubscriber = (key: string): boolean =>
      (interactiveCountByKey.get(key) ?? 0) > 0;

    const getCachedStatus = Effect.fn("VcsStatusBroadcaster.getCachedStatus")(function* (
      cwd: string,
    ) {
      const key = cwdCacheKey(cwd);
      return yield* Ref.get(cacheRef).pipe(Effect.map((cache) => cache.get(key) ?? null));
    });

    const updateCachedLocalStatus = Effect.fn("VcsStatusBroadcaster.updateCachedLocalStatus")(
      function* (cwd: string, local: VcsStatusLocalResult, options?: { publish?: boolean }) {
        const key = cwdCacheKey(cwd);
        const updatedAtMs = yield* Clock.currentTimeMillis;
        const nextLocal = {
          fingerprint: fingerprintStatusPart(local),
          updatedAtMs,
          value: local,
        } satisfies CachedValue<VcsStatusLocalResult>;
        const shouldPublish = yield* Ref.modify(cacheRef, (cache) => {
          const previous = cache.get(key) ?? { local: null, remote: null };
          const nextCache = new Map(cache);
          nextCache.set(key, {
            ...previous,
            local: nextLocal,
          });
          return [previous.local?.fingerprint !== nextLocal.fingerprint, nextCache] as const;
        });

        if (options?.publish && shouldPublish) {
          yield* PubSub.publish(changesPubSub, {
            cwd,
            event: {
              _tag: "localUpdated",
              local,
            },
          });
        }

        // Unconditional, unlike the change feed above: an observer waiting for
        // "this checkout is clean" has to see the refresh that keeps saying so,
        // not just the one that first said it.
        yield* PubSub.publish(localObservationsPubSub, { cwd, local });

        return local;
      },
    );

    const updateCachedRemoteStatus = Effect.fn("VcsStatusBroadcaster.updateCachedRemoteStatus")(
      function* (
        cwd: string,
        remote: VcsStatusRemoteResult | null,
        options?: {
          readonly publish?: boolean;
          readonly didAttemptFetch?: boolean;
          readonly skippedPrLookup?: boolean;
          readonly expectedInteractiveGeneration?: number;
          readonly startLocalFingerprint?: string | null | undefined;
        },
      ) {
        const key = cwdCacheKey(cwd);
        const updatedAtMs = yield* Clock.currentTimeMillis;
        const skippedPrLookup = options?.skippedPrLookup === true;
        const didAttemptFetch = options?.didAttemptFetch !== false;
        const fingerprint = fingerprintStatusPart(remote);
        const [shouldPublish, publishedValue] = yield* Ref.modify(cacheRef, (cache) => {
          const previous = cache.get(key) ?? { local: null, remote: null };
          const currentInteractiveGen = interactiveRemoteGenerationByKey.get(key) ?? 0;
          const supersededSkippedRead =
            skippedPrLookup &&
            options?.expectedInteractiveGeneration !== undefined &&
            currentInteractiveGen !== options.expectedInteractiveGeneration;
          if (supersededSkippedRead) {
            if (!didAttemptFetch || previous.remote === null) {
              return [[false, previous.remote?.value ?? null] as const, cache] as const;
            }
            const sameLocalState =
              options?.startLocalFingerprint === undefined ||
              previous.local?.fingerprint === options.startLocalFingerprint;
            if (sameLocalState && remote !== null && previous.remote.value !== null) {
              // Preserve the newer interactive PR result while keeping fresh
              // upstream divergence (ahead/behind/upstreamHeadSha) from the
              // completed background fetch.
              const mergedValue: VcsStatusRemoteResult = {
                ...remote,
                pr: previous.remote.value.pr,
              };
              const mergedFingerprint = fingerprintStatusPart(mergedValue);
              const nextRemote: CachedRemoteValue = {
                ...previous.remote,
                fingerprint: mergedFingerprint,
                updatedAtMs,
                fetchedAtMs: updatedAtMs,
                value: mergedValue,
              };
              const nextCache = new Map(cache);
              nextCache.set(key, {
                ...previous,
                remote: nextRemote,
              });
              return [
                [previous.remote.fingerprint !== mergedFingerprint, mergedValue] as const,
                nextCache,
              ] as const;
            }
            const nextCache = new Map(cache);
            nextCache.set(key, {
              ...previous,
              remote: {
                ...previous.remote,
                fetchedAtMs: updatedAtMs,
              },
            });
            return [[false, previous.remote.value] as const, nextCache] as const;
          }
          const nextRemote: CachedRemoteValue = {
            fingerprint,
            updatedAtMs,
            fetchedAtMs: didAttemptFetch ? updatedAtMs : (previous.remote?.fetchedAtMs ?? null),
            skippedPrLookup,
            value: remote,
          };
          const nextCache = new Map(cache);
          nextCache.set(key, {
            ...previous,
            remote: nextRemote,
          });
          return [
            [previous.remote?.fingerprint !== nextRemote.fingerprint, remote] as const,
            nextCache,
          ] as const;
        });

        if (options?.publish && shouldPublish) {
          yield* PubSub.publish(changesPubSub, {
            cwd,
            event: {
              _tag: "remoteUpdated",
              remote: publishedValue,
            },
          });
        }

        return {
          changed: shouldPublish,
          value: publishedValue,
        } satisfies CachedUpdate<VcsStatusRemoteResult | null>;
      },
    );

    const localStatusSemaphore = yield* Semaphore.make(process.platform === "win32" ? 3 : 6);

    const loadLocalStatus = Effect.fn("VcsStatusBroadcaster.loadLocalStatus")(function* (
      cwd: string,
    ) {
      const local = yield* localStatusSemaphore.withPermits(1)(workflow.localStatus({ cwd }));
      return yield* updateCachedLocalStatus(cwd, local);
    });

    const loadRemoteStatus = Effect.fn("VcsStatusBroadcaster.loadRemoteStatus")(function* (
      cwd: string,
    ) {
      const remote = yield* workflow.remoteStatus({ cwd });
      return (yield* updateCachedRemoteStatus(cwd, remote)).value;
    });

    const getOrLoadLocalStatus = Effect.fn("VcsStatusBroadcaster.getOrLoadLocalStatus")(function* (
      cwd: string,
    ) {
      const cached = yield* getCachedStatus(cwd);
      if (cached?.local) {
        return cached.local.value;
      }
      return yield* loadLocalStatus(cwd);
    });

    const getOrLoadRemoteStatus = Effect.fn("VcsStatusBroadcaster.getOrLoadRemoteStatus")(
      function* (cwd: string) {
        const cached = yield* getCachedStatus(cwd);
        if (cached?.remote && !cached.remote.refsChanged) {
          return cached.remote.value;
        }
        return yield* loadRemoteStatus(cwd);
      },
    );

    const withFileSystem = <A, E>(effect: Effect.Effect<A, E, FileSystem.FileSystem | Path.Path>) =>
      effect.pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, path),
      );

    const getStatus: VcsStatusBroadcasterShape["getStatus"] = Effect.fn(
      "VcsStatusBroadcaster.getStatus",
    )(function* (input) {
      const cwd = yield* withFileSystem(normalizeCwd(input.cwd));
      const [local, remote] = yield* Effect.all(
        [getOrLoadLocalStatus(cwd), getOrLoadRemoteStatus(cwd)],
        { concurrency: "unbounded" },
      );
      return mergeGitStatusParts(local, remote);
    });

    const refreshLocalStatus: VcsStatusBroadcasterShape["refreshLocalStatus"] = Effect.fn(
      "VcsStatusBroadcaster.refreshLocalStatus",
    )(function* (rawCwd) {
      const cwd = yield* withFileSystem(normalizeCwd(rawCwd));
      yield* workflow.invalidateLocalStatus(cwd);
      const local = yield* localStatusSemaphore.withPermits(1)(workflow.localStatus({ cwd }));
      return yield* updateCachedLocalStatus(cwd, local, { publish: true });
    });

    const refreshRemoteStatus = Effect.fn("VcsStatusBroadcaster.refreshRemoteStatus")(function* (
      cwd: string,
      options?: {
        readonly forceRefresh?: boolean;
        readonly upstreamMaxAgeMs?: number;
        readonly skipUpstreamFetch?: boolean;
        readonly skipPullRequestLookup?: boolean;
        readonly allowRecentPullRequest?: boolean;
      },
    ): Effect.fn.Return<CachedUpdate<VcsStatusRemoteResult | null>, GitManagerServiceError> {
      const key = cwdCacheKey(cwd);
      const skippedPrLookup = options?.skipPullRequestLookup === true;
      const didAttemptFetch = options?.forceRefresh === true || options?.skipUpstreamFetch !== true;
      const startInteractiveGeneration = interactiveRemoteGenerationByKey.get(key) ?? 0;
      const startLocalFingerprint = skippedPrLookup
        ? ((yield* getCachedStatus(cwd))?.local?.fingerprint ?? null)
        : undefined;
      if (!skippedPrLookup) {
        interactiveRemoteGenerationByKey.set(key, startInteractiveGeneration + 1);
      }
      yield* workflow.invalidateRemoteStatus(cwd);
      // Refreshes this broadcaster starts on its own may reuse a pull request
      // answer from the last minute; an explicit refresh asks the host.
      const remote = yield* workflow.remoteStatus(
        { cwd },
        options?.forceRefresh === true
          ? { forceRefresh: true }
          : {
              allowRecentPullRequest: options?.allowRecentPullRequest ?? true,
              ...(options?.upstreamMaxAgeMs === undefined
                ? {}
                : { upstreamMaxAgeMs: options.upstreamMaxAgeMs }),
              ...(options?.skipUpstreamFetch === true ? { skipUpstreamFetch: true } : {}),
              ...(skippedPrLookup ? { skipPullRequestLookup: true } : {}),
            },
      );
      const updated = yield* updateCachedRemoteStatus(cwd, remote, {
        publish: true,
        didAttemptFetch,
        skippedPrLookup,
        ...(skippedPrLookup
          ? {
              expectedInteractiveGeneration: startInteractiveGeneration,
              startLocalFingerprint,
            }
          : {}),
      });
      // If an interactive subscriber attached while this background-only read
      // was in flight, schedule an immediate PR lookup against local refs so
      // the badge populates without waiting for the next poll interval.
      if (
        skippedPrLookup &&
        hasInteractiveSubscriber(key) &&
        (interactiveRemoteGenerationByKey.get(key) ?? 0) === startInteractiveGeneration
      ) {
        yield* refreshRemoteStatus(cwd, { skipUpstreamFetch: true }).pipe(
          Effect.asVoid,
          Effect.ignoreCause({ log: true }),
          Effect.forkIn(broadcasterScope),
        );
      }
      return updated;
    });

    const refreshStatus: VcsStatusBroadcasterShape["refreshStatus"] = Effect.fn(
      "VcsStatusBroadcaster.refreshStatus",
    )(function* (rawCwd, options) {
      const cwd = yield* withFileSystem(normalizeCwd(rawCwd));
      const [local, remote] = yield* Effect.all(
        [
          refreshLocalStatus(cwd),
          refreshRemoteStatus(
            cwd,
            options?.skipUpstreamFetch
              ? { skipUpstreamFetch: true, allowRecentPullRequest: false }
              : { forceRefresh: true },
          ),
        ],
        { concurrency: "unbounded" },
      ).pipe(withPairedStatusReads);
      return mergeGitStatusParts(local, remote.value);
    });

    const remoteRefreshSemaphore = yield* Semaphore.make(REMOTE_REFRESH_CONCURRENCY);

    const refreshAfterGitDirChange = Effect.fn("VcsStatusBroadcaster.refreshAfterGitDirChange")(
      function* (cwd: string, { change, kind, suppressed }: PendingRefresh) {
        yield* Effect.annotateCurrentSpan({
          "vcs.watch.root_kind": kind,
          "vcs.watch.change": change,
          "vcs.watch.suppressed_atime": suppressed,
        });
        const key = cwdCacheKey(cwd);
        const runRemote = () =>
          remoteRefreshSemaphore.withPermits(1)(
            Effect.gen(function* () {
              if (!(yield* SynchronizedRef.get(monitorsRef)).has(key)) {
                // A push or branch switch makes the last chat snapshot stale.
                // The next interactive subscriber will read the new refs.
                yield* Ref.update(cacheRef, (cache) => {
                  const cached = cache.get(key);
                  if (!cached?.remote) return cache;
                  return new Map(cache).set(key, {
                    ...cached,
                    remote: {
                      ...cached.remote,
                      refsChanged: true,
                      value: null,
                      fingerprint: fingerprintStatusPart(null),
                    },
                  });
                });
                return;
              }
              yield* refreshRemoteStatus(cwd, {
                skipUpstreamFetch: true,
                ...(!hasInteractiveSubscriber(key) ? { skipPullRequestLookup: true } : {}),
              });
            }),
          );
        yield* Effect.all(
          change === "full"
            ? [refreshLocalStatus(cwd), runRemote()]
            : change === "remote"
              ? [runRemote()]
              : [refreshLocalStatus(cwd)],
          { concurrency: "unbounded" },
        ).pipe(withPairedStatusReads, Effect.asVoid, Effect.ignoreCause({ log: true }));
      },
    );

    // Resolves the git metadata directory for a worktree, following the
    // `gitdir:` pointer file used by linked worktrees.
    const resolveGitDir = Effect.fn("VcsStatusBroadcaster.resolveGitDir")(function* (cwd: string) {
      const dotGit = path.join(cwd, ".git");
      const info = yield* fs.stat(dotGit).pipe(Effect.orElseSucceed(() => null));
      if (info === null) {
        return null;
      }
      if (info.type === "Directory") {
        return dotGit;
      }
      if (info.type !== "File") {
        return null;
      }
      const contents = yield* fs.readFileString(dotGit).pipe(Effect.orElseSucceed(() => null));
      const pointer = contents?.match(/^gitdir:\s*(.+?)\s*$/m)?.[1];
      if (pointer === undefined) {
        return null;
      }
      return path.isAbsolute(pointer) ? pointer : path.resolve(cwd, pointer);
    });

    const directoryExists = (candidate: string) =>
      fs.stat(candidate).pipe(
        Effect.map((info) => info.type === "Directory"),
        Effect.orElseSucceed(() => false),
      );

    // Directories whose direct entries change on local git activity: HEAD,
    // index and reflog appends in the checkout's own git dir, plus shared
    // config, packed-refs and loose ref updates in the common git dir for
    // commits, branch moves, and pushes updating remote-tracking refs.
    // Linux watches only direct entries, so keep the main checkout's
    // commit markers to catch movement of slash-nested base branches.
    const resolveGitDirWatchRoots = Effect.fn("VcsStatusBroadcaster.resolveGitDirWatchRoots")(
      function* (cwd: string) {
        const gitDir = yield* resolveGitDir(cwd);
        const candidates: Array<GitDirWatchRoot> = [];
        if (gitDir !== null) {
          const commonDirPointer = yield* fs
            .readFileString(path.join(gitDir, "commondir"))
            .pipe(Effect.orElseSucceed(() => null));
          const trimmedCommonDirPointer = commonDirPointer?.trim();
          const commonDir = trimmedCommonDirPointer
            ? path.resolve(gitDir, trimmedCommonDirPointer)
            : gitDir;
          // In the main checkout the common dir is its own git dir, so the
          // `gitDir` and `logs` entries claim it and its reflogs. On Windows
          // and macOS, watching `refs/heads` and `refs/remotes` recursively
          // catches slash-nested branches and every remote with no extra handles.
          candidates.push(
            { path: gitDir, kind: "gitDir" },
            { path: path.join(gitDir, "logs"), kind: "logs" },
            { path: commonDir, kind: "commonRoot" },
            { path: path.join(commonDir, "logs"), kind: "commonLogs" },
            { path: path.join(commonDir, "refs", "heads"), kind: "sharedHeadRefs" },
            {
              path: supportsRecursive
                ? path.join(commonDir, "refs", "remotes")
                : path.join(commonDir, "refs", "remotes", "origin"),
              kind: "sharedRemoteRefs",
            },
          );
        }
        const start = performance.now();
        try {
          for (const jjRoot of resolveJjWatchRootsSync(cwd)) {
            candidates.push(jjRoot);
          }
        } finally {
          recordSyncOperation("vcs.resolveJjWatchRoots", start);
        }
        if (candidates.length === 0) {
          return [];
        }
        const seen = new Set<string>();
        const roots: GitDirWatchRoot[] = [];
        for (const candidate of candidates) {
          const dedupeKey = cwdCacheKey(candidate.path);
          if (seen.has(dedupeKey)) {
            continue;
          }
          seen.add(dedupeKey);
          if (yield* directoryExists(candidate.path)) {
            roots.push(candidate);
          }
        }
        return roots;
      },
    );

    const makeWatchBaselines = (root: GitDirWatchRoot) => {
      const fingerprints = new Map<string, string>();
      const seeding = new Set<string>();
      const remember = (name: string, fingerprint: string | null) => {
        seeding.delete(name);
        fingerprints.delete(name);
        if (fingerprint === null) return;
        if (fingerprints.size >= MAX_WATCH_BASELINES) {
          const oldest = fingerprints.keys().next().value;
          if (oldest !== undefined) fingerprints.delete(oldest);
        }
        fingerprints.set(name, fingerprint);
      };

      // Seed alongside installation so a large refs directory cannot delay
      // the watch. An event always wins over a seed read still in flight.
      const seed = Effect.gen(function* () {
        const startedNs = BigInt(yield* Clock.currentTimeMillis) * 1_000_000n;
        const entries = yield* fs.readDirectory(root.path).pipe(Effect.orElseSucceed(() => []));
        const names: string[] = [];
        for (const name of entries) {
          if (classifyGitDirEvent(root.kind, name, name) === null) continue;
          names.push(name);
          if (root.kind === "sharedRemoteRefs") names.push(name + "/HEAD");
          if (names.length >= MAX_WATCH_BASELINES) break;
        }
        yield* Effect.forEach(
          names,
          (name) =>
            Effect.gen(function* () {
              if (fingerprints.has(name)) return;
              seeding.add(name);
              const info = yield* metadata.stat(path.join(root.path, name));
              // A seed can see a concurrent write before its queued Update.
              // Only trust files and directories older than installation.
              if (seeding.delete(name) && info && info.mtimeNs < startedNs) {
                remember(name, watchFingerprint(info));
              }
            }),
          { concurrency: 8, discard: true },
        );
      });

      return {
        seed,
        clear: () => {
          fingerprints.clear();
          seeding.clear();
        },
        previous: (name: string) => {
          seeding.delete(name);
          return fingerprints.get(name);
        },
        remember,
      };
    };

    const watchGitDirRoot = (root: GitDirWatchRoot): Stream.Stream<WatchChange> => {
      const recursive =
        supportsRecursive && (root.kind === "sharedHeadRefs" || root.kind === "sharedRemoteRefs");
      const attemptWatch = (attempt: number): Stream.Stream<WatchChange> => {
        let sawHealthyEvent = false;
        // NodeFileSystem reads recursive just before calling node:fs.watch,
        // after its asynchronous stat. Timing the stream would include idle waits.
        let installingAt: number | undefined;
        const finishInstall = () => {
          if (installingAt === undefined) return;
          recordSyncOperation("vcs.watch", installingAt);
          installingAt = undefined;
        };
        const watchOptions: FileSystem.WatchOptions = {
          get recursive() {
            installingAt = performance.now();
            return recursive;
          },
          onReady: finishInstall,
        };
        const baselines = windows ? makeWatchBaselines(root) : null;
        let suppressed = 0;
        const emit = (change: GitDirChange, headRef: string | null = null): WatchChange => {
          const result = { change, headRef, suppressed };
          suppressed = 0;
          return result;
        };
        const onEvent = Effect.fnUntraced(function* (event: FileSystem.WatchEvent) {
          sawHealthyEvent = true;
          const name = windows ? event.path.replaceAll("\\", "/") : event.path;
          if (
            !name ||
            path.isAbsolute(name) ||
            name.split("/").some((part) => !part || part === "." || part === "..")
          ) {
            baselines?.clear();
            return emit("full");
          }
          const fileName = path.basename(name);
          const change = classifyGitDirEvent(root.kind, name, fileName);
          if (change === null) return null;
          const target = path.join(root.path, name);
          // macOS can report the watched directory itself during scratch index writes.
          if (
            metadata.platform === "darwin" &&
            root.kind === "gitDir" &&
            event._tag === "Update" &&
            name === path.basename(root.path) &&
            !(yield* fs.exists(target).pipe(Effect.orElseSucceed(() => true)))
          ) {
            return null;
          }

          let headRef: string | null = null;
          if (baselines || root.kind === "sharedHeadRefs") {
            const previous = baselines?.previous(name);
            const info = event._tag === "Remove" ? null : yield* metadata.stat(target);
            if (baselines) {
              const next = watchFingerprint(info);
              baselines.remember(name, next);
              // Node maps rename to Create or Remove. Only a change (Update)
              // with unchanged non-access metadata can be an NTFS read echo.
              if (event._tag === "Update" && next !== null && previous === next) {
                suppressed++;
                return null;
              }
            }
            if (root.kind === "sharedHeadRefs" && info?.isFile()) headRef = name;
          }
          return emit(change, headRef);
        });

        return Stream.unwrap(
          Effect.gen(function* () {
            if (baselines) yield* Effect.forkScoped(baselines.seed, { startImmediately: true });
            return fs.watch(root.path, watchOptions);
          }),
        ).pipe(
          Stream.tapCause(() => Effect.sync(finishInstall)),
          Stream.mapEffect(onEvent),
          Stream.filter((change): change is WatchChange => change !== null),
          // On Windows, ReadDirectoryChangesW can error with EPERM or overflow
          // its 64 KB buffer during large bursts (pnpm install, git gc, fetch
          // --prune). Instead of permanently dropping this watcher, emit a
          // synthetic `"full"` resync and re-attach with bounded backoff once
          // the directory is present.
          Stream.catch((error) =>
            Stream.unwrap(
              Effect.gen(function* () {
                const exists = yield* directoryExists(root.path);
                if (!exists && CRITICAL_WATCH_ROOT_KINDS.has(root.kind)) {
                  return Stream.make(emit("full"));
                }
                const nextAttempt = sawHealthyEvent ? 1 : attempt + 1;
                const delayMs = Math.min(
                  Duration.toMillis(GIT_DIR_WATCH_RETRY_MAX_DELAY),
                  Duration.toMillis(GIT_DIR_WATCH_RETRY_INITIAL_DELAY) *
                    Math.pow(2, Math.max(0, nextAttempt - 1)),
                );
                yield* Effect.logDebug("VCS dir watcher errored; resyncing and re-attaching", {
                  path: root.path,
                  kind: root.kind,
                  attempt: nextAttempt,
                  retryDelayMs: delayMs,
                  detail: String(error),
                });
                return Stream.concat(
                  Stream.make(emit("full")),
                  Stream.unwrap(
                    Effect.gen(function* () {
                      yield* Effect.sleep(Duration.millis(delayMs));
                      while (!(yield* directoryExists(root.path))) {
                        if (CRITICAL_WATCH_ROOT_KINDS.has(root.kind)) {
                          return Stream.empty;
                        }
                        yield* Effect.sleep(GIT_DIR_WATCH_RETRY_MAX_DELAY);
                      }
                      return attemptWatch(nextAttempt);
                    }),
                  ),
                );
              }),
            ),
          ),
        );
      };
      return attemptWatch(0);
    };

    // Share metadata reads and retries as well as the OS handle. Each checkout
    // below still decides whether the event affects its own working tree.
    const sharedWatches = yield* RcMap.make({
      lookup: ({ path, kind }: { path: CheckoutPath; kind: GitDirWatchRootKind }) =>
        Stream.share(watchGitDirRoot({ path: path.cwd, kind }), { capacity: 64 }),
    });
    const rootChanges = (root: GitDirWatchRoot) =>
      root.kind === "commonRoot" ||
      root.kind === "commonLogs" ||
      root.kind === "sharedHeadRefs" ||
      root.kind === "sharedRemoteRefs"
        ? Stream.unwrap(
            RcMap.get(sharedWatches, { path: new CheckoutPath(root.path), kind: root.kind }),
          )
        : watchGitDirRoot(root);

    // Keeps working-tree-affecting git activity (commits, stages, branch
    // switches, merges) flowing to subscribers without polling: watch the git
    // metadata directories and refresh on change. Loops so a cwd that is not
    // a repository yet (or loses its git dir) is picked up later.
    const makeGitDirWatchLoop = (cwd: string): Effect.Effect<void, never> =>
      Effect.gen(function* () {
        while (true) {
          const roots = yield* resolveGitDirWatchRoots(cwd).pipe(
            Effect.orElseSucceed((): ReadonlyArray<GitDirWatchRoot> => []),
          );
          if (roots.length > 0) {
            // The debounce keeps only the last event of a burst, so what the
            // burst touched is folded here first: an index write right after
            // a HEAD move must not shrink the refresh to local-only.
            const linked = roots.some((root) => root.kind === "commonRoot");
            const pendingChange = yield* Ref.make<PendingRefresh | null>(null);
            const changes = roots
              .map((root) =>
                rootChanges(root).pipe(
                  Stream.tap((event) =>
                    Effect.gen(function* () {
                      let change = event.change;
                      if (linked && event.headRef !== null) {
                        const local = (yield* Ref.get(cacheRef)).get(cwdCacheKey(cwd))?.local
                          ?.value;
                        const ref = local?.refName;
                        if (
                          ref &&
                          ref !== "HEAD" &&
                          ref.toLowerCase() !== event.headRef.toLowerCase()
                        ) {
                          change = "remote";
                        }
                      }
                      yield* Ref.update(pendingChange, (pending): PendingRefresh => ({
                        kind: pending && pending.kind !== root.kind ? "multiple" : root.kind,
                        change: mergeGitDirChanges(pending?.change ?? null, change),
                        suppressed: (pending?.suppressed ?? 0) + event.suppressed,
                      }));
                    }),
                  ),
                ),
              )
              .reduce((merged, stream) => Stream.merge(merged, stream))
              .pipe(
                // Keep draining shared watches while a slow refresh runs.
                // Only wakeups can slide. pendingChange retains the full burst.
                Stream.buffer({ capacity: 1, strategy: "sliding" }),
                Stream.debounce(GIT_DIR_WATCH_DEBOUNCE),
              );
            const refreshPending = Ref.getAndSet(pendingChange, null).pipe(
              Effect.flatMap((change) =>
                change === null ? Effect.void : refreshAfterGitDirChange(cwd, change),
              ),
            );
            yield* Stream.runForEach(changes, () => refreshPending).pipe(
              Effect.tapCause((cause) =>
                Effect.logWarning("VCS git dir watch failed", {
                  cwd,
                  detail: cause.toString(),
                }),
              ),
              Effect.ignore,
            );
          }
          // Not a repository yet, or the watch stream ended (git dir moved or
          // removed); wait before resolving the watch roots again.
          yield* Effect.sleep(GIT_DIR_RESOLVE_RETRY_INTERVAL);
        }
      });

    const makeRemoteRefreshLoop = (
      cwd: string,
      automaticRemoteRefreshInterval: Effect.Effect<Duration.Duration, never>,
    ) => {
      const key = cwdCacheKey(cwd);
      return Effect.gen(function* () {
        const consecutiveFailuresRef = yield* Ref.make(0);
        const consecutiveUnchangedRefreshesRef = yield* Ref.make(0);
        const refreshRemoteStatusIfEnabled = Effect.gen(function* () {
          const configuredInterval = yield* automaticRemoteRefreshInterval;
          const activeInterval = Duration.isZero(configuredInterval)
            ? DEFAULT_VCS_STATUS_REFRESH_INTERVAL
            : configuredInterval;
          if (Duration.isZero(configuredInterval)) {
            return activeInterval;
          }

          const cached = yield* getCachedStatus(cwd);
          const cachedRemoteFetchedAtMs = cached?.remote?.fetchedAtMs ?? null;
          if (cachedRemoteFetchedAtMs !== null) {
            const nowMs = yield* Clock.currentTimeMillis;
            const activeIntervalMs = Duration.toMillis(monitorDelay(key, activeInterval));
            const cacheAgeMs = Math.max(0, nowMs - cachedRemoteFetchedAtMs);
            if (cacheAgeMs < activeIntervalMs) {
              return Duration.millis(Math.max(1, activeIntervalMs - cacheAgeMs));
            }
          }

          const outcome = yield* remoteRefreshSemaphore.withPermits(1)(
            Effect.gen(function* () {
              // Re-check setting and fetch freshness after acquiring the permit so
              // disabling auto-fetch or a manual refresh cancels the queued poll.
              const recheckedInterval = yield* automaticRemoteRefreshInterval;
              if (Duration.isZero(recheckedInterval)) {
                return {
                  _tag: "skip" as const,
                  delay: DEFAULT_VCS_STATUS_REFRESH_INTERVAL,
                };
              }
              const latestCached = yield* getCachedStatus(cwd);
              const latestFetchedAtMs = latestCached?.remote?.fetchedAtMs ?? null;
              if (latestFetchedAtMs !== null) {
                const nowMs = yield* Clock.currentTimeMillis;
                const recheckedMs = Duration.toMillis(monitorDelay(key, recheckedInterval));
                const ageMs = Math.max(0, nowMs - latestFetchedAtMs);
                if (ageMs < recheckedMs) {
                  return {
                    _tag: "skip" as const,
                    delay: Duration.millis(Math.max(1, recheckedMs - ageMs)),
                  };
                }
              }
              const refreshExit = yield* refreshRemoteStatus(
                cwd,
                !hasInteractiveSubscriber(key) ? { skipPullRequestLookup: true } : undefined,
              ).pipe(Effect.exit);
              return { _tag: "ran" as const, exit: refreshExit, interval: recheckedInterval };
            }),
          );
          if (outcome._tag === "skip") {
            return outcome.delay;
          }
          const exit = outcome.exit;
          const runInterval = outcome.interval;
          if (Exit.isSuccess(exit)) {
            yield* Ref.set(consecutiveFailuresRef, 0);
            const consecutiveUnchangedRefreshes = exit.value.changed
              ? yield* Ref.set(consecutiveUnchangedRefreshesRef, 0).pipe(Effect.as(0))
              : yield* Ref.updateAndGet(consecutiveUnchangedRefreshesRef, (count) => count + 1);
            return monitorDelay(
              key,
              runInterval,
              remoteRefreshSuccessDelay(consecutiveUnchangedRefreshes, runInterval),
            );
          }

          const consecutiveFailures = yield* Ref.updateAndGet(
            consecutiveFailuresRef,
            (count) => count + 1,
          );
          const nextDelay = monitorDelay(
            key,
            runInterval,
            remoteRefreshFailureDelay(consecutiveFailures, runInterval),
          );
          yield* Effect.logWarning("VCS remote status refresh failed", {
            cwd,
            detail: exit.cause.toString(),
            consecutiveFailures,
            nextDelayMs: Duration.toMillis(nextDelay),
          });
          return nextDelay;
        });

        return yield* refreshRemoteStatusIfEnabled.pipe(
          Effect.repeat(
            Schedule.identity<Duration.Duration>().pipe(
              Schedule.addDelay(({ output: delay }) => Effect.succeed(delay)),
            ),
          ),
          Effect.asVoid,
        );
      });
    };

    /**
     * Notices when a watched checkout is deleted out from under Threadlines.
     *
     * The git-dir watcher cannot carry this: `fs.watch` handles die with the
     * directory they watch, and the deletion of a linked worktree touches the
     * shared git dir in ways that are indistinguishable from ordinary activity.
     * A stat every couple of seconds is both cheaper to reason about and the
     * only check that still works once the directory is gone.
     *
     * A single missing reading is never enough: git renames paths in place
     * during normal operations, so the path has to still be missing after the
     * confirmation window. One announcement per disappearance — the flag resets
     * only when the directory comes back, so recreating the worktree re-arms it.
     */
    const makeCheckoutPresenceLoop = (cwd: string): Effect.Effect<void, never> =>
      Effect.gen(function* () {
        let announced = false;
        while (true) {
          const presence = yield* checkoutPresence(cwd).pipe(withFileSystem);
          if (presence !== "missing") {
            if (announced && presence === "present") {
              announced = false;
              // The folder came back — recreated by the app or by hand. Push a
              // fresh status so the recovery surfaces clear now rather than at
              // the next scheduled refresh.
              yield* refreshLocalStatus(cwd).pipe(Effect.ignoreCause({ log: true }));
            }
            yield* Effect.sleep(CHECKOUT_PRESENCE_POLL_INTERVAL);
            continue;
          }
          if (announced) {
            yield* Effect.sleep(CHECKOUT_PRESENCE_POLL_INTERVAL);
            continue;
          }
          yield* Effect.sleep(CHECKOUT_MISSING_CONFIRMATION_WINDOW);
          // On Windows a clear moves the folder aside for a moment. Wait for it to end.
          const confirmed = yield* holdWorktree(cwd, checkoutPresence(cwd).pipe(withFileSystem));
          if (confirmed === "missing") {
            announced = true;
            yield* Effect.logWarning("VCS checkout disappeared", { cwd });
            yield* PubSub.publish(missingCheckoutsPubSub, { cwd });
            // Push the absence into the status feed too, so every open source
            // control surface stops claiming the folder just isn't a repo.
            yield* refreshLocalStatus(cwd).pipe(Effect.ignoreCause({ log: true }));
          }
          yield* Effect.sleep(CHECKOUT_PRESENCE_POLL_INTERVAL);
        }
      });

    // A sidebar row still needs clean-checkout and deletion events. Share
    // the local watchers with active chats, independently of remote demand.
    const localMonitors = yield* RcMap.make({
      lookup: ({ cwd }: CheckoutPath) =>
        Effect.all([makeGitDirWatchLoop(cwd), makeCheckoutPresenceLoop(cwd)], {
          concurrency: "unbounded",
        }).pipe(Effect.forkScoped),
    });

    const retainCwdMonitor = Effect.fn("VcsStatusBroadcaster.retainCwdMonitor")(function* (
      cwd: string,
      automaticRemoteRefreshInterval: Effect.Effect<Duration.Duration, never>,
      options?: { readonly backgroundOnly?: boolean },
    ) {
      const key = cwdCacheKey(cwd);
      const interactiveDelta = options?.backgroundOnly === true ? 0 : 1;
      return yield* SynchronizedRef.modifyEffect(monitorsRef, (activeMonitors) => {
        const existing = activeMonitors.get(key);
        if (existing) {
          const nextInteractiveCount = existing.interactiveSubscriberCount + interactiveDelta;
          const upgradedFromBackground =
            existing.interactiveSubscriberCount === 0 && nextInteractiveCount > 0;
          interactiveCountByKey.set(key, nextInteractiveCount);
          const nextMonitors = new Map(activeMonitors);
          nextMonitors.set(key, {
            ...existing,
            subscriberCount: existing.subscriberCount + 1,
            interactiveSubscriberCount: nextInteractiveCount,
          });
          return Effect.succeed([{ upgradedFromBackground }, nextMonitors] as const);
        }

        interactiveCountByKey.set(key, interactiveDelta);
        return makeRemoteRefreshLoop(cwd, automaticRemoteRefreshInterval).pipe(
          Effect.forkIn(broadcasterScope),
          Effect.map((fiber) => {
            const nextMonitors = new Map(activeMonitors);
            nextMonitors.set(key, {
              fiber,
              subscriberCount: 1,
              interactiveSubscriberCount: interactiveDelta,
            });
            return [{ upgradedFromBackground: false }, nextMonitors] as const;
          }),
        );
      });
    });

    const releaseCwdMonitor = Effect.fn("VcsStatusBroadcaster.releaseCwdMonitor")(function* (
      cwd: string,
      options?: { readonly backgroundOnly?: boolean },
    ) {
      const key = cwdCacheKey(cwd);
      const interactiveDelta = options?.backgroundOnly === true ? 0 : 1;
      const monitorToInterrupt = yield* SynchronizedRef.modify(monitorsRef, (activeMonitors) => {
        const existing = activeMonitors.get(key);
        if (!existing) {
          return [null, activeMonitors] as const;
        }

        if (existing.subscriberCount > 1) {
          const nextInteractiveCount = Math.max(
            0,
            existing.interactiveSubscriberCount - interactiveDelta,
          );
          if (nextInteractiveCount > 0) {
            interactiveCountByKey.set(key, nextInteractiveCount);
          } else {
            interactiveCountByKey.delete(key);
          }
          const nextMonitors = new Map(activeMonitors);
          nextMonitors.set(key, {
            ...existing,
            subscriberCount: existing.subscriberCount - 1,
            interactiveSubscriberCount: nextInteractiveCount,
          });
          return [null, nextMonitors] as const;
        }

        interactiveCountByKey.delete(key);
        const nextMonitors = new Map(activeMonitors);
        nextMonitors.delete(key);
        return [existing.fiber, nextMonitors] as const;
      });

      if (monitorToInterrupt) {
        yield* Fiber.interrupt(monitorToInterrupt).pipe(Effect.ignore);
      }
    });

    // The snapshot served to a new subscriber comes straight from the cache;
    // kick off a background refresh for parts that are old enough to have
    // drifted so freshly opened threads converge without a manual refresh.
    const revalidateStaleSnapshot = Effect.fn("VcsStatusBroadcaster.revalidateStaleSnapshot")(
      function* (
        cwd: string,
        cached: CachedVcsStatus | null,
        options?: { readonly forcePrLookup?: boolean; readonly localOnly?: boolean },
      ) {
        const needsPrLookup =
          options?.forcePrLookup === true ||
          (!options?.localOnly && cached?.remote?.refsChanged === true);
        if (cached === null && !needsPrLookup) {
          return;
        }
        const key = cwdCacheKey(cwd);
        const nowMs = yield* Clock.currentTimeMillis;
        const staleLocal =
          cached !== null &&
          cached.local !== null &&
          nowMs - cached.local.updatedAtMs >= Duration.toMillis(SNAPSHOT_LOCAL_REVALIDATE_AGE);
        const staleRemote =
          !options?.localOnly &&
          cached !== null &&
          cached.remote !== null &&
          !cached.remote.refsChanged &&
          nowMs - cached.remote.updatedAtMs >= Duration.toMillis(SNAPSHOT_REMOTE_REVALIDATE_AGE);
        if (!staleLocal && !staleRemote && !needsPrLookup) {
          return;
        }
        const skipPullRequestLookup = !hasInteractiveSubscriber(key);
        yield* Effect.all(
          [
            ...(staleLocal ? [refreshLocalStatus(cwd)] : []),
            ...(staleRemote || needsPrLookup
              ? [
                  refreshRemoteStatus(cwd, {
                    ...(skipPullRequestLookup ? { skipPullRequestLookup: true } : {}),
                    ...(!staleRemote && needsPrLookup ? { skipUpstreamFetch: true } : {}),
                  }),
                ]
              : []),
          ],
          { concurrency: "unbounded" },
        ).pipe(
          withPairedStatusReads,
          Effect.asVoid,
          Effect.ignoreCause({ log: true }),
          Effect.forkIn(broadcasterScope),
        );
      },
    );

    const streamStatus: VcsStatusBroadcasterShape["streamStatus"] = (input, options) =>
      Stream.unwrap(
        Effect.gen(function* () {
          const cwd = yield* withFileSystem(normalizeCwd(input.cwd));
          const subscription = yield* PubSub.subscribe(changesPubSub);
          const cached = yield* getCachedStatus(cwd);
          const initialLocal = cached?.local ? cached.local.value : yield* loadLocalStatus(cwd);
          const localOnly = input.localOnly === true;
          const initialRemote = localOnly ? null : (cached?.remote?.value ?? null);
          const cwdKey = cwdCacheKey(cwd);
          yield* RcMap.get(localMonitors, new CheckoutPath(cwd));
          const isBackgroundOnly = options?.backgroundOnly === true;
          const { upgradedFromBackground } = localOnly
            ? { upgradedFromBackground: false }
            : yield* retainCwdMonitor(
                cwd,
                options?.automaticRemoteRefreshInterval ??
                  Effect.succeed(DEFAULT_VCS_STATUS_REFRESH_INTERVAL),
                { backgroundOnly: isBackgroundOnly },
              );
          const release = localOnly
            ? Effect.void
            : releaseCwdMonitor(cwd, { backgroundOnly: isBackgroundOnly }).pipe(
                Effect.ignore,
                Effect.asVoid,
              );
          // Background monitors discard the snapshot. Only the periodic loop
          // should decide whether their next upstream fetch is due.
          if (!isBackgroundOnly) {
            yield* revalidateStaleSnapshot(cwd, cached, {
              localOnly,
              forcePrLookup:
                upgradedFromBackground &&
                (cached?.remote == null || cached.remote.skippedPrLookup === true),
            }).pipe(Effect.onError(() => release));
          }

          return Stream.concat(
            Stream.make({
              _tag: "snapshot" as const,
              local: initialLocal,
              remote: initialRemote,
            }),
            Stream.fromSubscription(subscription).pipe(
              Stream.filter(
                (event) =>
                  cwdCacheKey(event.cwd) === cwdKey &&
                  (!localOnly || event.event._tag === "localUpdated"),
              ),
              Stream.map((event) => event.event),
            ),
          ).pipe(Stream.ensuring(release));
        }),
      );

    const observeLocalStatus: VcsStatusBroadcasterShape["observeLocalStatus"] = () =>
      Stream.unwrap(
        PubSub.subscribe(localObservationsPubSub).pipe(Effect.map(Stream.fromSubscription)),
      );

    const observeMissingCheckouts: VcsStatusBroadcasterShape["observeMissingCheckouts"] = () =>
      Stream.unwrap(
        PubSub.subscribe(missingCheckoutsPubSub).pipe(Effect.map(Stream.fromSubscription)),
      );

    return VcsStatusBroadcaster.of({
      getStatus,
      refreshLocalStatus,
      refreshStatus,
      refreshRemoteStatus: (rawCwd, options) =>
        withFileSystem(normalizeCwd(rawCwd)).pipe(
          Effect.flatMap((cwd) => refreshRemoteStatus(cwd, options)),
          Effect.asVoid,
        ),
      streamStatus,
      observeLocalStatus,
      observeMissingCheckouts,
    });
  }),
);
