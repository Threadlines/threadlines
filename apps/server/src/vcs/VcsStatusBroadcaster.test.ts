// @effect-diagnostics nodeBuiltinImport:off
import { assert, it, describe } from "@effect/vitest";
import * as NodeFS from "node:fs/promises";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import type {
  VcsStatusLocalResult,
  VcsStatusRemoteResult,
  VcsStatusResult,
  VcsStatusStreamEvent,
} from "@threadlines/contracts";

import * as VcsStatusBroadcaster from "./VcsStatusBroadcaster.ts";
import * as GitWorkflowService from "../git/GitWorkflowService.ts";
import { SCRATCH_INDEX_CACHE_PREFIX, scratchIndexFileName } from "./scratchIndex.ts";
import type { RemoteStatusReadOptions } from "../git/GitManager.ts";

const baseLocalStatus: VcsStatusLocalResult = {
  isRepo: true,
  sourceControlProvider: {
    kind: "github",
    name: "GitHub",
    baseUrl: "https://github.com",
  },
  hasPrimaryRemote: true,
  isDefaultRef: false,
  refName: "feature/status-broadcast",
  hasWorkingTreeChanges: false,
  workingTree: { files: [], insertions: 0, deletions: 0 },
};

const baseRemoteStatus: VcsStatusRemoteResult = {
  hasUpstream: true,
  aheadCount: 0,
  behindCount: 0,
  pr: null,
};

const baseStatus: VcsStatusResult = {
  ...baseLocalStatus,
  ...baseRemoteStatus,
};

function makeTestLayer(
  state: {
    currentLocalStatus: VcsStatusLocalResult;
    currentRemoteStatus: VcsStatusRemoteResult | null;
    localStatusCalls: number;
    remoteStatusCalls: number;
    localInvalidationCalls: number;
    remoteInvalidationCalls: number;
  },
  options?: {
    readonly onRemoteStatusOptions?: (options: RemoteStatusReadOptions | undefined) => void;
  },
) {
  return VcsStatusBroadcaster.layer.pipe(
    Layer.provideMerge(NodeServices.layer),
    Layer.provide(
      Layer.mock(GitWorkflowService.GitWorkflowService)({
        localStatus: () =>
          Effect.sync(() => {
            state.localStatusCalls += 1;
            return state.currentLocalStatus;
          }),
        remoteStatus: (_input, remoteOptions) =>
          Effect.sync(() => {
            options?.onRemoteStatusOptions?.(remoteOptions);
            state.remoteStatusCalls += 1;
            return state.currentRemoteStatus;
          }),
        invalidateLocalStatus: () =>
          Effect.sync(() => {
            state.localInvalidationCalls += 1;
          }),
        invalidateRemoteStatus: () =>
          Effect.sync(() => {
            state.remoteInvalidationCalls += 1;
          }),
      }),
    ),
  );
}

const common = "/main/.git";
const heads = common + "/refs/heads";
const remotes = common + "/refs/remotes";

function watchFixture(platform: "darwin" | "win32") {
  const watches = new Map<string, Queue.Queue<FileSystem.WatchEvent>>();
  const opened: string[] = [];
  const closed: string[] = [];
  const blockedLocal = new Set<string>();
  const local: string[] = [];
  const remote: string[] = [];
  const refs = new Map<string, string | null>([
    ["/a", "feature/x"],
    ["/b", "topic"],
  ]);
  const entries = new Map([
    [common, ["HEAD", "config", "index", "packed-refs"]],
    [heads, ["main", "feature"]],
    [remotes, ["origin"]],
  ]);
  const stats = { ino: 1n, size: 10n, mtimeNs: 1_000_000_000_000_000_000n };
  const statDelays = new Map<string, number>();
  let failStat = false;
  let aheadCount = 0;
  const fs = FileSystem.makeNoop({
    realPath: (cwd) => Effect.succeed(cwd),
    stat: (target) =>
      Effect.succeed({
        type: refs.has(target.slice(0, -5)) && target.endsWith("/.git") ? "File" : "Directory",
      } as FileSystem.File.Info),
    readFileString: (target) =>
      Effect.succeed(
        target.endsWith("/.git")
          ? "gitdir: " + common + "/worktrees" + target.slice(0, -5)
          : target.startsWith(common + "/worktrees/")
            ? "../.."
            : "",
      ),
    readDirectory: (target) => Effect.succeed(entries.get(target) ?? []),
    watch: (target) =>
      Stream.unwrap(
        Effect.gen(function* () {
          const queue = yield* Queue.unbounded<FileSystem.WatchEvent>();
          opened.push(target);
          watches.set(target, queue);
          return Stream.fromQueue(queue).pipe(
            Stream.ensuring(
              Effect.sync(() => {
                closed.push(target);
              }),
            ),
          );
        }),
      ),
  });
  const layer = VcsStatusBroadcaster.layer.pipe(
    Layer.provide(Path.layer),
    Layer.provide(Layer.succeed(FileSystem.FileSystem, fs)),
    Layer.provide(
      Layer.succeed(VcsStatusBroadcaster.GitWatchMetadata, {
        platform,
        stat: (target) =>
          Effect.gen(function* () {
            const dir = target === heads + "/feature" || target === remotes + "/origin";
            const result = failStat
              ? null
              : { ...stats, isDirectory: () => dir, isFile: () => !dir };
            const delay = statDelays.get(target);
            if (delay !== undefined) yield* Effect.sleep(delay);
            return result;
          }),
      }),
    ),
    Layer.provide(
      Layer.mock(GitWorkflowService.GitWorkflowService)({
        localStatus: ({ cwd }) =>
          Effect.gen(function* () {
            local.push(cwd);
            if (blockedLocal.has(cwd)) return yield* Effect.never;
            return { ...baseLocalStatus, refName: refs.get(cwd) ?? null };
          }),
        remoteStatus: ({ cwd }, options) =>
          Effect.sync(() => {
            remote.push(cwd);
            assert.isTrue(options?.skipUpstreamFetch);
            return { ...baseRemoteStatus, aheadCount };
          }),
        invalidateLocalStatus: () => Effect.void,
        invalidateRemoteStatus: () => Effect.void,
      }),
    ),
  );
  const updates: VcsStatusStreamEvent[] = [];
  const subscribe = (cwd: string, localOnly = false) =>
    Effect.gen(function* () {
      const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
      // Schedule the subscription and offers on TestClock so it waits for
      // the forked streams to settle before advancing through the debounce.
      const fiber = yield* broadcaster
        .streamStatus(
          { cwd, localOnly },
          { automaticRemoteRefreshInterval: Effect.succeed(Duration.zero) },
        )
        .pipe(
          Stream.runForEach((event) =>
            Effect.sync(() => {
              updates.push(event);
            }),
          ),
          Effect.delay(1),
          Effect.forkScoped,
        );
      yield* TestClock.adjust(1);
      return fiber;
    });
  const send = (root: string, path: string, _tag: FileSystem.WatchEvent["_tag"] = "Update") =>
    Effect.gen(function* () {
      local.length = remote.length = updates.length = 0;
      const queue = watches.get(root);
      assert.isDefined(queue, root);
      yield* Queue.offer(queue, { _tag, path }).pipe(Effect.delay(1), Effect.forkChild);
      yield* TestClock.adjust(350);
      return { local: local.toSorted(), remote: remote.toSorted() };
    });
  return {
    layer,
    opened,
    closed,
    blockedLocal,
    watches,
    local,
    subscribe,
    send,
    updates,
    stats,
    statDelays,
    entries,
    refs,
    fail: (value: boolean) => {
      failStat = value;
    },
    ahead: (value: number) => {
      aheadCount = value;
    },
  };
}

describe("VcsStatusBroadcaster", () => {
  it.effect("reuses the cached VCS status across repeated reads", () => {
    const state = {
      currentLocalStatus: baseLocalStatus,
      currentRemoteStatus: baseRemoteStatus,
      localStatusCalls: 0,
      remoteStatusCalls: 0,
      localInvalidationCalls: 0,
      remoteInvalidationCalls: 0,
    };

    return Effect.gen(function* () {
      const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;

      const first = yield* broadcaster.getStatus({ cwd: "/repo" });
      const second = yield* broadcaster.getStatus({ cwd: "/repo" });

      assert.deepStrictEqual(first, baseStatus);
      assert.deepStrictEqual(second, baseStatus);
      assert.equal(state.localStatusCalls, 1);
      assert.equal(state.remoteStatusCalls, 1);
      assert.equal(state.localInvalidationCalls, 0);
      assert.equal(state.remoteInvalidationCalls, 0);
    }).pipe(Effect.provide(makeTestLayer(state)));
  });

  it.effect("refreshes the cached snapshot after explicit invalidation", () => {
    const remoteStatusOptions: Array<RemoteStatusReadOptions | undefined> = [];
    const state = {
      currentLocalStatus: baseLocalStatus,
      currentRemoteStatus: baseRemoteStatus,
      localStatusCalls: 0,
      remoteStatusCalls: 0,
      localInvalidationCalls: 0,
      remoteInvalidationCalls: 0,
    };

    return Effect.gen(function* () {
      const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
      const initial = yield* broadcaster.getStatus({ cwd: "/repo" });

      state.currentLocalStatus = {
        ...baseLocalStatus,
        refName: "feature/updated-status",
      };
      state.currentRemoteStatus = {
        ...baseRemoteStatus,
        aheadCount: 2,
      };
      const refreshed = yield* broadcaster.refreshStatus("/repo");
      const cached = yield* broadcaster.getStatus({ cwd: "/repo" });

      assert.deepStrictEqual(initial, baseStatus);
      assert.deepStrictEqual(refreshed, {
        ...state.currentLocalStatus,
        ...state.currentRemoteStatus,
      });
      assert.deepStrictEqual(cached, {
        ...state.currentLocalStatus,
        ...state.currentRemoteStatus,
      });
      assert.equal(state.localStatusCalls, 2);
      assert.equal(state.remoteStatusCalls, 2);
      assert.equal(state.localInvalidationCalls, 1);
      assert.equal(state.remoteInvalidationCalls, 1);
      assert.deepStrictEqual(remoteStatusOptions, [undefined, { forceRefresh: true }]);

      state.currentLocalStatus = { ...baseLocalStatus, refName: "renamed" };
      state.currentRemoteStatus = { ...baseRemoteStatus, hasUpstream: false };
      yield* broadcaster.refreshStatus("/repo", { skipUpstreamFetch: true });
      assert.deepStrictEqual(yield* broadcaster.getStatus({ cwd: "/repo" }), {
        ...state.currentLocalStatus,
        ...state.currentRemoteStatus,
      });
      assert.deepStrictEqual(remoteStatusOptions.slice(2), [
        { skipUpstreamFetch: true, allowRecentPullRequest: false },
      ]);
    }).pipe(
      Effect.provide(
        makeTestLayer(state, {
          onRemoteStatusOptions: (options) => remoteStatusOptions.push(options),
        }),
      ),
    );
  });

  it.effect("refreshes only the cached local snapshot when requested", () => {
    const state = {
      currentLocalStatus: baseLocalStatus,
      currentRemoteStatus: baseRemoteStatus,
      localStatusCalls: 0,
      remoteStatusCalls: 0,
      localInvalidationCalls: 0,
      remoteInvalidationCalls: 0,
    };

    return Effect.gen(function* () {
      const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
      const initial = yield* broadcaster.getStatus({ cwd: "/repo" });

      state.currentLocalStatus = {
        ...baseLocalStatus,
        refName: "feature/local-only-refresh",
        hasWorkingTreeChanges: true,
      };

      const refreshedLocal = yield* broadcaster.refreshLocalStatus("/repo");
      const cached = yield* broadcaster.getStatus({ cwd: "/repo" });

      assert.deepStrictEqual(initial, baseStatus);
      assert.deepStrictEqual(refreshedLocal, state.currentLocalStatus);
      assert.deepStrictEqual(cached, {
        ...state.currentLocalStatus,
        ...baseRemoteStatus,
      });
      assert.equal(state.localStatusCalls, 2);
      assert.equal(state.remoteStatusCalls, 1);
      assert.equal(state.localInvalidationCalls, 1);
      assert.equal(state.remoteInvalidationCalls, 0);
    }).pipe(Effect.provide(makeTestLayer(state)));
  });

  it.effect("normalizes symlinked CWDs before cache lookup and workflow calls", () => {
    const seenCwds: string[] = [];
    const state = {
      currentLocalStatus: baseLocalStatus,
      currentRemoteStatus: baseRemoteStatus,
      localStatusCalls: 0,
      remoteStatusCalls: 0,
      localInvalidationCalls: 0,
      remoteInvalidationCalls: 0,
    };
    const testLayer = VcsStatusBroadcaster.layer.pipe(
      Layer.provideMerge(NodeServices.layer),
      Layer.provide(
        Layer.mock(GitWorkflowService.GitWorkflowService)({
          localStatus: (input) =>
            Effect.sync(() => {
              seenCwds.push(input.cwd);
              state.localStatusCalls += 1;
              return state.currentLocalStatus;
            }),
          remoteStatus: (input) =>
            Effect.sync(() => {
              seenCwds.push(input.cwd);
              state.remoteStatusCalls += 1;
              return state.currentRemoteStatus;
            }),
          invalidateLocalStatus: () =>
            Effect.sync(() => {
              state.localInvalidationCalls += 1;
            }),
          invalidateRemoteStatus: () =>
            Effect.sync(() => {
              state.remoteInvalidationCalls += 1;
            }),
        } satisfies Partial<GitWorkflowService.GitWorkflowServiceShape>),
      ),
    );

    return Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const realDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-vcs-status-real-",
      });
      const linkParent = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-vcs-status-link-",
      });
      const linkDir = path.join(linkParent, "repo-link");
      if (process.platform === "win32") {
        yield* Effect.promise(() => NodeFS.symlink(realDir, linkDir, "junction"));
      } else {
        yield* fileSystem.symlink(realDir, linkDir);
      }
      const realPath = yield* fileSystem.realPath(realDir);

      const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
      yield* broadcaster.getStatus({ cwd: linkDir });
      yield* broadcaster.getStatus({ cwd: realDir });

      assert.deepStrictEqual(seenCwds, [realPath, realPath]);
      assert.equal(state.localStatusCalls, 1);
      assert.equal(state.remoteStatusCalls, 1);
    }).pipe(Effect.provide(testLayer));
  });

  it.effect("streams a local snapshot first and remote updates later", () => {
    const state = {
      currentLocalStatus: baseLocalStatus,
      currentRemoteStatus: baseRemoteStatus,
      localStatusCalls: 0,
      remoteStatusCalls: 0,
      localInvalidationCalls: 0,
      remoteInvalidationCalls: 0,
    };

    return Effect.gen(function* () {
      const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
      const snapshotDeferred = yield* Deferred.make<VcsStatusStreamEvent>();
      const remoteUpdatedDeferred = yield* Deferred.make<VcsStatusStreamEvent>();
      yield* Stream.runForEach(broadcaster.streamStatus({ cwd: "/repo" }), (event) => {
        if (event._tag === "snapshot") {
          return Deferred.succeed(snapshotDeferred, event).pipe(Effect.ignore);
        }
        if (event._tag === "remoteUpdated") {
          return Deferred.succeed(remoteUpdatedDeferred, event).pipe(Effect.ignore);
        }
        return Effect.void;
      }).pipe(Effect.forkScoped);

      const snapshot = yield* Deferred.await(snapshotDeferred);
      yield* broadcaster.refreshStatus("/repo");
      const remoteUpdated = yield* Deferred.await(remoteUpdatedDeferred);

      assert.deepStrictEqual(snapshot, {
        _tag: "snapshot",
        local: baseLocalStatus,
        remote: null,
      } satisfies VcsStatusStreamEvent);
      assert.deepStrictEqual(remoteUpdated, {
        _tag: "remoteUpdated",
        remote: baseRemoteStatus,
      } satisfies VcsStatusStreamEvent);
    }).pipe(Effect.provide(makeTestLayer(state)));
  });

  it.effect("keeps a sidebar checkout local before and after a chat watches it", () => {
    const state = {
      currentLocalStatus: baseLocalStatus,
      currentRemoteStatus: baseRemoteStatus,
      localStatusCalls: 0,
      remoteStatusCalls: 0,
      localInvalidationCalls: 0,
      remoteInvalidationCalls: 0,
    };
    return Effect.gen(function* () {
      const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
      const ready = yield* Deferred.make<void>();
      const events: string[] = [];
      yield* Stream.runForEach(
        broadcaster.streamStatus({ cwd: "/repo", localOnly: true }),
        (event) => {
          events.push(event._tag);
          return Deferred.succeed(ready, undefined);
        },
      ).pipe(Effect.forkScoped);
      yield* Deferred.await(ready);
      yield* TestClock.adjust("3 minutes");
      assert.equal(state.remoteStatusCalls, 0);
      const chat = yield* Scope.make();
      const remote = yield* Deferred.make<void>();
      yield* Stream.runForEach(broadcaster.streamStatus({ cwd: "/repo" }), (event) =>
        event._tag === "remoteUpdated" ? Deferred.succeed(remote, undefined) : Effect.void,
      ).pipe(Effect.forkIn(chat));
      yield* Deferred.await(remote);
      yield* Scope.close(chat, Exit.void);
      state.currentLocalStatus = { ...baseLocalStatus, headSha: "abc" };
      yield* broadcaster.refreshLocalStatus("/repo");
      yield* TestClock.adjust("3 minutes");
      assert.deepStrictEqual(events, ["snapshot", "localUpdated"]);
      assert.equal(state.remoteStatusCalls, 1);
    }).pipe(Effect.scoped, Effect.provide(Layer.merge(makeTestLayer(state), TestClock.layer())));
  });

  it.effect("does not start automatic remote refreshes when disabled", () => {
    const state = {
      currentLocalStatus: baseLocalStatus,
      currentRemoteStatus: baseRemoteStatus,
      localStatusCalls: 0,
      remoteStatusCalls: 0,
      localInvalidationCalls: 0,
      remoteInvalidationCalls: 0,
    };

    return Effect.gen(function* () {
      const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
      const snapshot = yield* Stream.runHead(
        broadcaster.streamStatus(
          { cwd: "/repo" },
          { automaticRemoteRefreshInterval: Effect.succeed(Duration.zero) },
        ),
      );

      assert.isTrue(Option.isSome(snapshot));
      assert.equal(state.remoteStatusCalls, 0);
      assert.equal(state.remoteInvalidationCalls, 0);
    }).pipe(Effect.provide(makeTestLayer(state)));
  });

  it.effect(
    "does not fetch a stale chat snapshot when a staggered background monitor joins",
    () => {
      const state = {
        currentLocalStatus: baseLocalStatus,
        currentRemoteStatus: baseRemoteStatus,
        localStatusCalls: 0,
        remoteStatusCalls: 0,
        localInvalidationCalls: 0,
        remoteInvalidationCalls: 0,
      };
      return Effect.gen(function* () {
        const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
        yield* broadcaster.getStatus({ cwd: "/repo" });
        yield* TestClock.adjust("40 seconds");
        const ready = yield* Deferred.make<void>();
        yield* broadcaster
          .streamStatus(
            { cwd: "/repo" },
            {
              backgroundOnly: true,
              automaticRemoteRefreshInterval: Effect.succeed(Duration.zero),
            },
          )
          .pipe(
            Stream.runForEach(() => Deferred.succeed(ready, undefined)),
            Effect.forkScoped,
          );
        yield* Deferred.await(ready);
        yield* TestClock.adjust("1 second");
        assert.equal(state.remoteStatusCalls, 1);
        assert.equal(state.localStatusCalls, 1);
      }).pipe(Effect.scoped, Effect.provide(Layer.merge(makeTestLayer(state), TestClock.layer())));
    },
  );

  it.effect("does not immediately refresh automatic remote status when the cache is fresh", () => {
    const state = {
      currentLocalStatus: baseLocalStatus,
      currentRemoteStatus: baseRemoteStatus,
      localStatusCalls: 0,
      remoteStatusCalls: 0,
      localInvalidationCalls: 0,
      remoteInvalidationCalls: 0,
    };

    return Effect.gen(function* () {
      const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
      yield* broadcaster.getStatus({ cwd: "/repo" });

      const snapshotDeferred = yield* Deferred.make<VcsStatusStreamEvent>();
      const streamScope = yield* Scope.make();
      yield* Stream.runForEach(
        broadcaster.streamStatus(
          { cwd: "/repo" },
          { automaticRemoteRefreshInterval: Effect.succeed(Duration.seconds(5)) },
        ),
        (event) =>
          event._tag === "snapshot"
            ? Deferred.succeed(snapshotDeferred, event).pipe(Effect.ignore)
            : Effect.void,
      ).pipe(Effect.forkIn(streamScope));

      yield* Deferred.await(snapshotDeferred);
      yield* Effect.yieldNow;
      yield* Scope.close(streamScope, Exit.void);

      assert.equal(state.remoteStatusCalls, 1);
      assert.equal(state.remoteInvalidationCalls, 0);
    }).pipe(Effect.provide(makeTestLayer(state)));
  });

  it.effect("delays the automatic refresh by the remaining interval when cached", () => {
    const state = {
      currentLocalStatus: baseLocalStatus,
      currentRemoteStatus: baseRemoteStatus,
      localStatusCalls: 0,
      remoteStatusCalls: 0,
      localInvalidationCalls: 0,
      remoteInvalidationCalls: 0,
    };

    return Effect.gen(function* () {
      const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
      yield* broadcaster.getStatus({ cwd: "/repo" });
      const scope = yield* Scope.make();
      const snapshotDeferred = yield* Deferred.make<VcsStatusStreamEvent>();
      yield* Stream.runForEach(
        broadcaster.streamStatus(
          { cwd: "/repo" },
          { automaticRemoteRefreshInterval: Effect.succeed(Duration.minutes(1)) },
        ),
        (event) =>
          event._tag === "snapshot"
            ? Deferred.succeed(snapshotDeferred, event).pipe(Effect.ignore)
            : Effect.void,
      ).pipe(Effect.forkIn(scope));

      yield* Deferred.await(snapshotDeferred);
      assert.equal(state.remoteStatusCalls, 1);
      assert.equal(state.remoteInvalidationCalls, 0);

      const delay = VcsStatusBroadcaster.monitorDelay("/repo", Duration.minutes(1));
      yield* TestClock.adjust(Duration.millis(Duration.toMillis(delay) - 1));
      assert.equal(state.remoteStatusCalls, 1);

      yield* TestClock.adjust(Duration.millis(1));
      yield* Effect.yieldNow;
      assert.equal(state.remoteStatusCalls, 2);
      assert.equal(state.remoteInvalidationCalls, 1);

      yield* Scope.close(scope, Exit.void);
    }).pipe(Effect.provide(Layer.merge(makeTestLayer(state), TestClock.layer())));
  });

  it.effect("staggers simultaneous checkouts and leaves manual refresh immediate", () => {
    const state = {
      currentLocalStatus: baseLocalStatus,
      currentRemoteStatus: baseRemoteStatus,
      localStatusCalls: 0,
      remoteStatusCalls: 0,
      localInvalidationCalls: 0,
      remoteInvalidationCalls: 0,
    };
    return Effect.gen(function* () {
      const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
      const paths = ["/repo-a", "/repo-b", "/repo-c"];
      const interval = Duration.minutes(2);
      for (const cwd of paths) {
        yield* broadcaster.getStatus({ cwd });
        const ready = yield* Deferred.make<void>();
        yield* Stream.runForEach(broadcaster.streamStatus({ cwd }), () =>
          Deferred.succeed(ready, undefined),
        ).pipe(Effect.forkScoped);
        yield* Deferred.await(ready);
      }
      const times = (delay: Duration.Duration) =>
        paths
          .map((cwd) => Duration.toMillis(VcsStatusBroadcaster.monitorDelay(cwd, interval, delay)))
          .sort((a, b) => a - b);
      const slow = paths.map((cwd) =>
        Duration.toMillis(VcsStatusBroadcaster.monitorDelay(cwd, Duration.minutes(15))),
      );
      assert.equal(new Set(slow).size, paths.length);
      assert.isTrue(slow.every((ms) => ms >= 900_000 && ms <= 1_080_000));
      const capped = times(Duration.minutes(10));
      assert.equal(new Set(capped).size, paths.length);
      assert.isTrue(capped.every((ms) => ms >= 600_000 && ms <= 720_000));
      const failed = times(VcsStatusBroadcaster.remoteRefreshFailureDelay(20, interval));
      assert.equal(new Set(failed).size, paths.length);
      assert.isTrue(failed.every((ms) => ms >= 900_000 && ms <= 1_080_000));
      let elapsed = 0;
      for (const [index, at] of times(interval).entries()) {
        assert.isTrue(at >= 120_000 && at <= 144_000);
        yield* TestClock.adjust(Duration.millis(at - elapsed - 1));
        assert.equal(state.remoteStatusCalls, paths.length + index);
        yield* TestClock.adjust(Duration.millis(1));
        assert.equal(state.remoteStatusCalls, paths.length + index + 1);
        elapsed = at;
      }
      yield* broadcaster.refreshStatus("/repo-a");
      assert.equal(state.remoteStatusCalls, 7);
      if (process.platform === "win32") {
        assert.equal(
          Duration.toMillis(VcsStatusBroadcaster.monitorDelay("C:\\Repo\\Sub", interval)),
          Duration.toMillis(VcsStatusBroadcaster.monitorDelay("c:/repo/sub", interval)),
        );
      }
    }).pipe(Effect.scoped, Effect.provide(Layer.merge(makeTestLayer(state), TestClock.layer())));
  });

  it("backs off remote refresh failures exponentially and honors larger configured intervals", () => {
    assert.equal(
      Duration.toMillis(VcsStatusBroadcaster.remoteRefreshFailureDelay(1, Duration.seconds(1))),
      120_000,
    );
    assert.equal(
      Duration.toMillis(VcsStatusBroadcaster.remoteRefreshFailureDelay(2, Duration.seconds(1))),
      240_000,
    );
    assert.equal(
      Duration.toMillis(VcsStatusBroadcaster.remoteRefreshFailureDelay(3, Duration.seconds(1))),
      480_000,
    );
    assert.equal(
      Duration.toMillis(VcsStatusBroadcaster.remoteRefreshFailureDelay(1, Duration.minutes(5))),
      300_000,
    );
    assert.equal(
      Duration.toMillis(VcsStatusBroadcaster.remoteRefreshFailureDelay(20, Duration.seconds(1))),
      900_000,
    );
  });

  it("backs off unchanged successful remote refreshes up to ten minutes", () => {
    assert.equal(
      Duration.toMillis(VcsStatusBroadcaster.remoteRefreshSuccessDelay(0, Duration.minutes(2))),
      120_000,
    );
    assert.equal(
      Duration.toMillis(VcsStatusBroadcaster.remoteRefreshSuccessDelay(1, Duration.minutes(2))),
      120_000,
    );
    assert.equal(
      Duration.toMillis(VcsStatusBroadcaster.remoteRefreshSuccessDelay(2, Duration.minutes(2))),
      240_000,
    );
    assert.equal(
      Duration.toMillis(VcsStatusBroadcaster.remoteRefreshSuccessDelay(3, Duration.minutes(2))),
      480_000,
    );
    assert.equal(
      Duration.toMillis(VcsStatusBroadcaster.remoteRefreshSuccessDelay(4, Duration.minutes(2))),
      600_000,
    );
    assert.equal(
      Duration.toMillis(VcsStatusBroadcaster.remoteRefreshSuccessDelay(12, Duration.minutes(2))),
      600_000,
    );
  });

  it.effect("revalidates a stale cached snapshot in the background on subscribe", () => {
    const state = {
      currentLocalStatus: baseLocalStatus,
      currentRemoteStatus: baseRemoteStatus,
      localStatusCalls: 0,
      remoteStatusCalls: 0,
      localInvalidationCalls: 0,
      remoteInvalidationCalls: 0,
    };

    return Effect.gen(function* () {
      const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
      yield* broadcaster.getStatus({ cwd: "/repo" });
      assert.equal(state.localStatusCalls, 1);

      // Two seconds: past the one-second local revalidation age, but inside
      // the remote revalidation window.
      yield* TestClock.adjust(Duration.seconds(2));
      state.currentLocalStatus = {
        ...baseLocalStatus,
        refName: "feature/revalidated",
      };

      const localUpdatedDeferred = yield* Deferred.make<VcsStatusStreamEvent>();
      yield* Stream.runForEach(broadcaster.streamStatus({ cwd: "/repo" }), (event) =>
        event._tag === "localUpdated"
          ? Deferred.succeed(localUpdatedDeferred, event).pipe(Effect.ignore)
          : Effect.void,
      ).pipe(Effect.forkScoped);

      const localUpdated = yield* Deferred.await(localUpdatedDeferred);
      assert.deepStrictEqual(localUpdated, {
        _tag: "localUpdated",
        local: state.currentLocalStatus,
      } satisfies VcsStatusStreamEvent);
      assert.equal(state.localStatusCalls, 2);
      assert.equal(state.localInvalidationCalls, 1);
      // Two seconds is inside the remote revalidation window, so only the
      // local part refreshes.
      assert.equal(state.remoteStatusCalls, 1);
      assert.equal(state.remoteInvalidationCalls, 0);
    }).pipe(Effect.provide(Layer.merge(makeTestLayer(state), TestClock.layer())));
  });

  it.effect("filters only Windows Update echoes with identical nanosecond metadata", () => {
    const fixture = watchFixture("win32");
    const { send, stats } = fixture;
    const none = { local: [], remote: [] };
    const full = { local: ["/main"], remote: ["/main"] };
    return Effect.gen(function* () {
      yield* TestClock.setTime(1_800_000_000_000);
      yield* fixture.subscribe("/main");
      for (const name of ["HEAD", "config", "index", "packed-refs"]) {
        assert.deepStrictEqual(yield* send(common, name), none);
      }
      assert.deepStrictEqual(yield* send(remotes, "origin\\HEAD"), none);
      assert.deepStrictEqual(yield* send(heads, "feature"), none);
      stats.mtimeNs++;
      assert.deepStrictEqual(yield* send(common, "HEAD"), full);
      assert.deepStrictEqual(yield* send(heads, "feature"), full);
      stats.size++;
      assert.deepStrictEqual(yield* send(heads, "feature"), none);
      assert.deepStrictEqual(yield* send(common, "HEAD"), full);
      stats.ino++;
      assert.deepStrictEqual(yield* send(common, "HEAD"), full);
      assert.deepStrictEqual(yield* send(heads, "feature"), full);
      assert.deepStrictEqual(yield* send(common, "HEAD", "Create"), full);
      assert.deepStrictEqual(yield* send(common, "HEAD"), none);
      assert.deepStrictEqual(yield* send(common, "HEAD", "Remove"), full);
      assert.deepStrictEqual(yield* send(common, "HEAD"), full);
      assert.deepStrictEqual(yield* send(common, "HEAD"), none);
      assert.deepStrictEqual(yield* send(heads, "feature/x"), full);
      assert.deepStrictEqual(yield* send(heads, "feature\\x"), none);
      fixture.fail(true);
      assert.deepStrictEqual(yield* send(common, "HEAD"), full);
      fixture.fail(false);
      assert.deepStrictEqual(yield* send(common, "HEAD"), full);
      assert.deepStrictEqual(yield* send(common, ""), full);
      assert.deepStrictEqual(yield* send(common, "../HEAD"), full);
    }).pipe(Effect.scoped, Effect.provide(Layer.merge(fixture.layer, TestClock.layer())));
  });

  it.effect("keeps Windows baselines bounded and ignores a late seed after an update", () => {
    const fixture = watchFixture("win32");
    const { send } = fixture;
    const full = { local: ["/main"], remote: ["/main"] };
    const none = { local: [], remote: [] };
    return Effect.gen(function* () {
      fixture.entries.set(
        heads,
        Array.from({ length: 512 }, (_, i) => "branch-" + i),
      );
      fixture.statDelays.set(common + "/HEAD", 200);
      yield* TestClock.setTime(1_800_000_000_000);
      yield* fixture.subscribe("/main");
      fixture.statDelays.clear();
      fixture.stats.mtimeNs++;
      assert.deepStrictEqual(yield* send(common, "HEAD"), full);
      assert.deepStrictEqual(yield* send(common, "HEAD"), none);
      fixture.stats.mtimeNs--;
      assert.deepStrictEqual(yield* send(heads, "branch-511"), none);
      assert.deepStrictEqual(yield* send(heads, "new"), full);
      assert.deepStrictEqual(yield* send(heads, "branch-0"), full);
    }).pipe(Effect.scoped, Effect.provide(Layer.merge(fixture.layer, TestClock.layer())));
  });

  it.effect("does not suppress a queued Windows write that a seed has already observed", () => {
    const fixture = watchFixture("win32");
    return Effect.gen(function* () {
      yield* TestClock.setTime(1_000_000_000_000);
      fixture.stats.mtimeNs += 1_000_001n;
      yield* fixture.subscribe("/main");
      assert.deepStrictEqual(yield* fixture.send(common, "HEAD"), {
        local: ["/main"],
        remote: ["/main"],
      });
      assert.deepStrictEqual(yield* fixture.send(common, "HEAD"), { local: [], remote: [] });
    }).pipe(Effect.scoped, Effect.provide(Layer.merge(fixture.layer, TestClock.layer())));
  });

  it.effect("keeps draining shared events while one checkout is still refreshing", () => {
    const fixture = watchFixture("darwin");
    return Effect.gen(function* () {
      yield* fixture.subscribe("/a");
      yield* fixture.subscribe("/b");
      fixture.blockedLocal.add("/a");
      yield* fixture.send(heads, "feature/x");
      assert.deepStrictEqual(fixture.local, ["/a"]);
      const queue = fixture.watches.get(heads)!;
      yield* Effect.gen(function* () {
        for (let i = 0; i < 100; i++) {
          yield* Queue.offer(queue, { _tag: "Update", path: "branch-" + i });
          yield* Effect.sleep(1);
        }
        yield* Queue.offer(queue, { _tag: "Update", path: "topic" });
      }).pipe(Effect.forkChild);
      yield* TestClock.adjust(500);
      assert.deepStrictEqual(fixture.local, ["/a", "/b"]);
    }).pipe(Effect.scoped, Effect.provide(Layer.merge(fixture.layer, TestClock.layer())));
  });

  it.effect("shares common watches and refreshes local status only for affected siblings", () => {
    const fixture = watchFixture("darwin");
    const { send } = fixture;
    const full = { local: ["/a", "/b"], remote: ["/a"] };
    const remote = { local: [], remote: ["/a"] };
    return Effect.gen(function* () {
      const a = yield* fixture.subscribe("/a");
      const b = yield* fixture.subscribe("/b", true);
      const shared = [common, common + "/logs", heads, remotes];
      for (const root of shared) {
        assert.equal(fixture.opened.filter((path) => path === root).length, 1, root);
      }
      fixture.ahead(4);
      assert.deepStrictEqual(yield* send(heads, "main"), remote);
      assert.deepStrictEqual(fixture.updates, [
        { _tag: "remoteUpdated", remote: { ...baseRemoteStatus, aheadCount: 4 } },
      ]);
      assert.deepStrictEqual(yield* send(heads, "feature/x"), { local: ["/a"], remote: ["/a"] });
      assert.deepStrictEqual(yield* send(heads, "topic", "Create"), {
        local: ["/b"],
        remote: ["/a"],
      });
      assert.deepStrictEqual(yield* send(heads, "feature"), full);
      assert.deepStrictEqual(yield* send(heads, ""), full);
      assert.deepStrictEqual(yield* send(common, "COMMIT_EDITMSG"), remote);
      assert.deepStrictEqual(yield* send(common, "ORIG_HEAD"), remote);
      assert.deepStrictEqual(yield* send(common + "/logs", "HEAD"), remote);
      for (const name of ["config", "packed-refs", "shallow"]) {
        assert.deepStrictEqual(yield* send(common, name), full);
      }
      assert.deepStrictEqual(yield* send(remotes, "origin/HEAD"), full);
      fixture.refs.set("/a", null);
      assert.deepStrictEqual(yield* send(common + "/worktrees/a", "HEAD"), {
        local: ["/a"],
        remote: ["/a"],
      });
      assert.deepStrictEqual(yield* send(heads, "main"), { local: ["/a"], remote: ["/a"] });
      yield* Fiber.interrupt(a);
      for (const root of shared) assert.notInclude(fixture.closed, root);
      assert.deepStrictEqual(yield* send(common, "config"), { local: ["/b"], remote: [] });
      yield* Fiber.interrupt(b);
      for (const root of shared) assert.include(fixture.closed, root);
    }).pipe(Effect.scoped, Effect.provide(Layer.merge(fixture.layer, TestClock.layer())));
  });

  // Live clock: real fs.watch events have to flow through the debounce.
  it.live("refreshes the status when the git metadata directory changes", () => {
    const state = {
      currentLocalStatus: baseLocalStatus,
      currentRemoteStatus: baseRemoteStatus,
      localStatusCalls: 0,
      remoteStatusCalls: 0,
      localInvalidationCalls: 0,
      remoteInvalidationCalls: 0,
    };

    return Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const repoDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-vcs-status-watch-",
      });
      const gitDir = path.join(repoDir, ".git");
      yield* fileSystem.makeDirectory(gitDir);
      yield* fileSystem.writeFileString(path.join(gitDir, "HEAD"), "ref: refs/heads/main\n");

      const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
      const snapshotDeferred = yield* Deferred.make<VcsStatusStreamEvent>();
      const localUpdatedDeferred = yield* Deferred.make<VcsStatusStreamEvent>();
      yield* Stream.runForEach(broadcaster.streamStatus({ cwd: repoDir }), (event) => {
        if (event._tag === "snapshot") {
          return Deferred.succeed(snapshotDeferred, event).pipe(Effect.ignore);
        }
        if (event._tag === "localUpdated") {
          return Deferred.succeed(localUpdatedDeferred, event).pipe(Effect.ignore);
        }
        return Effect.void;
      }).pipe(Effect.forkScoped);

      yield* Deferred.await(snapshotDeferred);
      state.currentLocalStatus = {
        ...baseLocalStatus,
        refName: "feature/watched",
      };

      // The watcher registers asynchronously; keep touching the git dir
      // (spaced out beyond the debounce window) until the refresh lands.
      let attempt = 0;
      while (Option.isNone(yield* Deferred.poll(localUpdatedDeferred))) {
        attempt += 1;
        yield* fileSystem.writeFileString(
          path.join(gitDir, "HEAD"),
          `ref: refs/heads/feature/watched ${attempt}\n`,
        );
        yield* Effect.sleep(Duration.millis(500));
      }

      const localUpdated = yield* Deferred.await(localUpdatedDeferred);
      assert.deepStrictEqual(localUpdated, {
        _tag: "localUpdated",
        local: state.currentLocalStatus,
      } satisfies VcsStatusStreamEvent);
      assert.isAtLeast(state.localStatusCalls, 2);
    }).pipe(Effect.provide(makeTestLayer(state)));
  });

  // A repository's worktrees share one git dir. Each checkout reacts only to
  // its own changes, and staging refreshes the local half alone.
  it.live("refreshes a linked worktree only for changes that concern it", () => {
    const state = {
      currentLocalStatus: baseLocalStatus,
      currentRemoteStatus: baseRemoteStatus,
      localStatusCalls: 0,
      remoteStatusCalls: 0,
      localInvalidationCalls: 0,
      remoteInvalidationCalls: 0,
    };

    return Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const parent = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-vcs-status-linked-",
      });
      const commonDir = path.join(parent, "main", ".git");
      const worktreeGitDir = path.join(commonDir, "worktrees", "linked");
      const worktreeDir = path.join(parent, "linked");
      yield* fileSystem.makeDirectory(path.join(commonDir, "refs", "heads"), { recursive: true });
      yield* fileSystem.makeDirectory(path.join(commonDir, "logs"));
      yield* fileSystem.makeDirectory(path.join(worktreeGitDir, "logs"), { recursive: true });
      yield* fileSystem.makeDirectory(worktreeDir);
      yield* fileSystem.writeFileString(path.join(commonDir, "HEAD"), "ref: refs/heads/main\n");
      yield* fileSystem.writeFileString(path.join(worktreeGitDir, "HEAD"), "ref: refs/heads/wt\n");
      yield* fileSystem.writeFileString(path.join(worktreeGitDir, "commondir"), "../..\n");
      yield* fileSystem.writeFileString(
        path.join(worktreeDir, ".git"),
        `gitdir: ${worktreeGitDir}\n`,
      );
      // macOS can report writes made just before a watch starts; let the
      // setup writes above age out first.
      yield* Effect.sleep(Duration.millis(500));

      const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
      const snapshotDeferred = yield* Deferred.make<void>();
      yield* Stream.runForEach(
        broadcaster.streamStatus(
          { cwd: worktreeDir },
          { automaticRemoteRefreshInterval: Effect.succeed(Duration.zero) },
        ),
        (event) =>
          event._tag === "snapshot"
            ? Deferred.succeed(snapshotDeferred, undefined).pipe(Effect.ignore)
            : Effect.void,
      ).pipe(Effect.forkScoped);
      yield* Deferred.await(snapshotDeferred);

      // The watcher registers asynchronously, so keep writing the worktree's
      // index until a refresh lands, then let stray events settle (macOS can
      // report the setup writes above late).
      const localCallsAtSubscribe = state.localStatusCalls;
      let attempt = 0;
      while (state.localStatusCalls === localCallsAtSubscribe) {
        attempt += 1;
        yield* fileSystem.writeFileString(path.join(worktreeGitDir, "index"), `index ${attempt}`);
        yield* Effect.sleep(Duration.millis(500));
      }
      yield* Effect.sleep(Duration.millis(600));
      const remoteCallsBeforeNoise = state.remoteStatusCalls;
      const localCallsBeforeNoise = state.localStatusCalls;

      // The main checkout's own index and HEAD, and our scratch index files,
      // say nothing about this worktree. Staging in the worktree itself, last,
      // refreshes only its local half, and shows the events were delivered.
      yield* fileSystem.writeFileString(path.join(commonDir, "index"), "main index");
      yield* fileSystem.writeFileString(path.join(commonDir, "HEAD"), "ref: refs/heads/other\n");
      yield* fileSystem.writeFileString(
        path.join(commonDir, scratchIndexFileName("checkpoint")),
        "",
      );
      yield* fileSystem.writeFileString(
        path.join(worktreeGitDir, scratchIndexFileName("preview")),
        "",
      );
      yield* fileSystem.writeFileString(
        path.join(worktreeGitDir, `${SCRATCH_INDEX_CACHE_PREFIX}0123456789abcdef`),
        "",
      );
      // On macOS this produces the directory update seen during scratch
      // writes. On Linux a timestamp change can arrive as a rename instead.
      if (process.platform === "darwin") {
        const now = new Date();
        yield* fileSystem.utimes(worktreeGitDir, now, now);
      }
      yield* fileSystem.writeFileString(path.join(worktreeGitDir, "index"), "staged");
      const noiseStartedAtMs = Date.now();
      while (
        state.localStatusCalls === localCallsBeforeNoise &&
        Date.now() - noiseStartedAtMs < 10_000
      ) {
        yield* Effect.sleep(Duration.millis(100));
      }
      yield* Effect.sleep(Duration.millis(600));
      assert.isAbove(state.localStatusCalls, localCallsBeforeNoise);
      assert.equal(state.remoteStatusCalls, remoteCallsBeforeNoise);

      // A branch switch followed at once by an index write is one burst; the
      // index write must not shrink it to a local-only refresh.
      yield* fileSystem.writeFileString(path.join(worktreeGitDir, "HEAD"), "ref: refs/heads/wt2\n");
      yield* fileSystem.writeFileString(path.join(worktreeGitDir, "index"), "switched");
      const waitForRemoteRefreshAfter = (remoteCalls: number) =>
        Effect.gen(function* () {
          const startedAtMs = Date.now();
          while (state.remoteStatusCalls === remoteCalls && Date.now() - startedAtMs < 10_000) {
            yield* Effect.sleep(Duration.millis(100));
          }
        });
      yield* waitForRemoteRefreshAfter(remoteCallsBeforeNoise);
      assert.isAbove(state.remoteStatusCalls, remoteCallsBeforeNoise);

      // A commit in the main checkout can move a branch this worktree tracks.
      // It shows in the HEAD reflog, and in COMMIT_EDITMSG where reflogs are off.
      for (const mainCommitTrace of [
        path.join(commonDir, "logs", "HEAD"),
        path.join(commonDir, "COMMIT_EDITMSG"),
      ]) {
        yield* Effect.sleep(Duration.millis(600));
        const remoteCallsBeforeMainCommit = state.remoteStatusCalls;
        yield* fileSystem.writeFileString(mainCommitTrace, "main commit\n");
        yield* waitForRemoteRefreshAfter(remoteCallsBeforeMainCommit);
        assert.isAbove(state.remoteStatusCalls, remoteCallsBeforeMainCommit, mainCommitTrace);
      }
    }).pipe(Effect.provide(makeTestLayer(state)));
  });

  // Deleting a checkout out of band (an agent's own `git worktree remove`, or
  // the user in a terminal) used to be discovered only when the next turn
  // crashed inside the provider SDK. The watcher reports it directly.
  it.live("reports a watched checkout that disappears", () => {
    const state = {
      currentLocalStatus: baseLocalStatus,
      currentRemoteStatus: baseRemoteStatus,
      localStatusCalls: 0,
      remoteStatusCalls: 0,
      localInvalidationCalls: 0,
      remoteInvalidationCalls: 0,
    };

    return Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const parent = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-vcs-checkout-gone-",
      });
      const resolvedParent = yield* fileSystem.realPath(parent);
      const repoDir = path.join(parent, "worktree");
      yield* fileSystem.makeDirectory(path.join(repoDir, ".git"), { recursive: true });
      yield* fileSystem.writeFileString(
        path.join(repoDir, ".git", "HEAD"),
        "ref: refs/heads/main\n",
      );

      const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
      const missing = yield* Deferred.make<{ readonly cwd: string }>();
      yield* Stream.runForEach(broadcaster.observeMissingCheckouts(), (observation) =>
        Deferred.succeed(missing, observation).pipe(Effect.ignore),
      ).pipe(Effect.forkScoped);
      // Subscribing is what starts the per-cwd monitor that watches presence.
      yield* Stream.runForEach(broadcaster.streamStatus({ cwd: repoDir }), () => Effect.void).pipe(
        Effect.forkScoped,
      );
      yield* Effect.sleep(Duration.millis(200));

      // Nothing is reported while the checkout is still there.
      assert.isTrue(Option.isNone(yield* Deferred.poll(missing)));

      yield* Effect.promise(() => NodeFS.rm(repoDir, { recursive: true, force: true }));

      const observed = yield* Deferred.await(missing).pipe(Effect.timeout(Duration.seconds(20)));
      // Monitors are keyed by the resolved real path (temp dirs are symlinked
      // on macOS), so compare against that rather than the path as handed in.
      assert.strictEqual(observed.cwd, path.join(resolvedParent, "worktree"));
    }).pipe(Effect.provide(makeTestLayer(state)));
  });

  // A subscription opened while the checkout is already gone must share its
  // cache/stream key with the statuses published once the folder is recreated.
  // `realPath` alone can't provide that: it resolves /tmp/x to /private/tmp/x
  // only while the directory exists, so a missing-at-subscribe path would key
  // on its raw form and never hear another update after recreation.
  it.live("keys a checkout that is missing at subscribe time like one that exists", () => {
    const state = {
      currentLocalStatus: baseLocalStatus,
      currentRemoteStatus: baseRemoteStatus,
      localStatusCalls: 0,
      remoteStatusCalls: 0,
      localInvalidationCalls: 0,
      remoteInvalidationCalls: 0,
    };

    return Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      // The temp parent is symlinked on macOS, which is exactly the class of
      // path this guards: the canonical form differs from the requested one.
      const parent = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-vcs-checkout-key-",
      });
      const resolvedParent = yield* fileSystem.realPath(parent);
      const repoDir = path.join(parent, "worktree");

      const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
      const missing = yield* Deferred.make<{ readonly cwd: string }>();
      yield* Stream.runForEach(broadcaster.observeMissingCheckouts(), (observation) =>
        Deferred.succeed(missing, observation).pipe(Effect.ignore),
      ).pipe(Effect.forkScoped);
      // Subscribe while the directory does not exist yet.
      yield* Stream.runForEach(broadcaster.streamStatus({ cwd: repoDir }), () => Effect.void).pipe(
        Effect.forkScoped,
      );
      yield* Effect.sleep(Duration.millis(200));

      // Create the checkout, let a presence poll see it, then delete it: the
      // announced key must be the canonical path, proving the monitor key did
      // not stick to the raw form from the missing-at-subscribe moment.
      yield* fileSystem.makeDirectory(path.join(repoDir, ".git"), { recursive: true });
      yield* fileSystem.writeFileString(
        path.join(repoDir, ".git", "HEAD"),
        "ref: refs/heads/main\n",
      );
      yield* Effect.sleep(Duration.seconds(3));
      yield* Effect.promise(() => NodeFS.rm(repoDir, { recursive: true, force: true }));

      const observed = yield* Deferred.await(missing).pipe(Effect.timeout(Duration.seconds(20)));
      assert.strictEqual(observed.cwd, path.join(resolvedParent, "worktree"));
    }).pipe(Effect.provide(makeTestLayer(state)));
  });

  // Git renames paths in place during ordinary operations. A directory that
  // reads as missing for an instant must not be announced as deleted.
  it.live("does not report a checkout that reappears inside the confirmation window", () => {
    const state = {
      currentLocalStatus: baseLocalStatus,
      currentRemoteStatus: baseRemoteStatus,
      localStatusCalls: 0,
      remoteStatusCalls: 0,
      localInvalidationCalls: 0,
      remoteInvalidationCalls: 0,
    };

    return Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const parent = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-vcs-checkout-blip-",
      });
      const repoDir = path.join(parent, "worktree");
      const makeCheckout = Effect.gen(function* () {
        yield* fileSystem.makeDirectory(path.join(repoDir, ".git"), { recursive: true });
        yield* fileSystem.writeFileString(
          path.join(repoDir, ".git", "HEAD"),
          "ref: refs/heads/main\n",
        );
      });
      yield* makeCheckout;

      const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
      const missing = yield* Deferred.make<{ readonly cwd: string }>();
      yield* Stream.runForEach(broadcaster.observeMissingCheckouts(), (observation) =>
        Deferred.succeed(missing, observation).pipe(Effect.ignore),
      ).pipe(Effect.forkScoped);
      yield* Stream.runForEach(broadcaster.streamStatus({ cwd: repoDir }), () => Effect.void).pipe(
        Effect.forkScoped,
      );
      yield* Effect.sleep(Duration.millis(200));

      // Gone and back well inside the confirmation window.
      yield* Effect.promise(() => NodeFS.rm(repoDir, { recursive: true, force: true }));
      yield* Effect.sleep(Duration.millis(150));
      yield* makeCheckout;

      // Past a full poll plus confirmation window with nothing announced.
      yield* Effect.sleep(Duration.seconds(6));
      assert.isTrue(Option.isNone(yield* Deferred.poll(missing)));
    }).pipe(Effect.provide(makeTestLayer(state)));
  });

  it.effect("stops the remote poller after the last stream subscriber disconnects", () => {
    const state = {
      currentLocalStatus: baseLocalStatus,
      currentRemoteStatus: baseRemoteStatus,
      localStatusCalls: 0,
      remoteStatusCalls: 0,
      localInvalidationCalls: 0,
      remoteInvalidationCalls: 0,
    };
    let remoteInterruptedDeferred: Deferred.Deferred<void, never> | null = null;
    let remoteStartedDeferred: Deferred.Deferred<void, never> | null = null;
    const testLayer = VcsStatusBroadcaster.layer.pipe(
      Layer.provideMerge(NodeServices.layer),
      Layer.provide(
        Layer.mock(GitWorkflowService.GitWorkflowService)({
          localStatus: () =>
            Effect.sync(() => {
              state.localStatusCalls += 1;
              return state.currentLocalStatus;
            }),
          remoteStatus: () =>
            Effect.sync(() => {
              state.remoteStatusCalls += 1;
            }).pipe(
              Effect.andThen(
                remoteStartedDeferred
                  ? Deferred.succeed(remoteStartedDeferred, undefined).pipe(Effect.ignore)
                  : Effect.void,
              ),
              Effect.andThen(Effect.never as Effect.Effect<VcsStatusRemoteResult | null, never>),
              Effect.onInterrupt(() =>
                remoteInterruptedDeferred
                  ? Deferred.succeed(remoteInterruptedDeferred, undefined).pipe(Effect.ignore)
                  : Effect.void,
              ),
            ),
          invalidateLocalStatus: () =>
            Effect.sync(() => {
              state.localInvalidationCalls += 1;
            }),
          invalidateRemoteStatus: () =>
            Effect.sync(() => {
              state.remoteInvalidationCalls += 1;
            }),
        } satisfies Partial<GitWorkflowService.GitWorkflowServiceShape>),
      ),
    );

    return Effect.gen(function* () {
      const remoteInterrupted = yield* Deferred.make<void>();
      const remoteStarted = yield* Deferred.make<void>();
      remoteInterruptedDeferred = remoteInterrupted;
      remoteStartedDeferred = remoteStarted;

      const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
      const firstSnapshot = yield* Deferred.make<VcsStatusStreamEvent>();
      const secondSnapshot = yield* Deferred.make<VcsStatusStreamEvent>();
      const firstScope = yield* Scope.make();
      const secondScope = yield* Scope.make();
      yield* Stream.runForEach(broadcaster.streamStatus({ cwd: "/repo" }), (event) =>
        event._tag === "snapshot"
          ? Deferred.succeed(firstSnapshot, event).pipe(Effect.ignore)
          : Effect.void,
      ).pipe(Effect.forkIn(firstScope));
      yield* Stream.runForEach(broadcaster.streamStatus({ cwd: "/repo" }), (event) =>
        event._tag === "snapshot"
          ? Deferred.succeed(secondSnapshot, event).pipe(Effect.ignore)
          : Effect.void,
      ).pipe(Effect.forkIn(secondScope));

      yield* Deferred.await(firstSnapshot);
      yield* Deferred.await(secondSnapshot);
      yield* Deferred.await(remoteStarted);

      assert.equal(state.remoteStatusCalls, 1);

      yield* Scope.close(firstScope, Exit.void);
      assert.isTrue(Option.isNone(yield* Deferred.poll(remoteInterrupted)));

      yield* Scope.close(secondScope, Exit.void).pipe(Effect.forkScoped);
      yield* Deferred.await(remoteInterrupted);
      assert.isTrue(Option.isSome(yield* Deferred.poll(remoteInterrupted)));
    }).pipe(Effect.provide(testLayer));
  });

  it.live("resyncs and re-attaches after a transient watcher error (overflow / EPERM)", () => {
    const state = {
      currentLocalStatus: baseLocalStatus,
      currentRemoteStatus: baseRemoteStatus,
      localStatusCalls: 0,
      remoteStatusCalls: 0,
      localInvalidationCalls: 0,
      remoteInvalidationCalls: 0,
    };

    return Effect.gen(function* () {
      const realFs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const repoDir = yield* realFs.realPath(
        yield* realFs.makeTempDirectoryScoped({
          prefix: "t3-vcs-status-watch-recover-",
        }),
      );
      const gitDir = path.join(repoDir, ".git");
      yield* realFs.makeDirectory(gitDir);
      yield* realFs.writeFileString(path.join(gitDir, "HEAD"), "ref: refs/heads/main\n");

      const secondWatchEvents = yield* Queue.unbounded<FileSystem.WatchEvent>();
      const secondWatchAttached = yield* Deferred.make<void>();
      let gitDirWatchAttempts = 0;

      const flakyFs = FileSystem.makeNoop({
        ...realFs,
        watch: (targetPath, options) => {
          if (targetPath.toLowerCase() === gitDir.toLowerCase()) {
            gitDirWatchAttempts += 1;
            if (gitDirWatchAttempts === 1) {
              return Stream.fail(
                PlatformError.systemError({
                  _tag: "PermissionDenied",
                  module: "FileSystem",
                  method: "watch",
                  pathOrDescriptor: targetPath,
                  description: "Simulated Windows ReadDirectoryChangesW EPERM / buffer overflow",
                }),
              );
            }
            return Stream.unwrap(
              Deferred.succeed(secondWatchAttached, undefined).pipe(
                Effect.ignore,
                Effect.as(Stream.fromQueue(secondWatchEvents)),
              ),
            );
          }
          return realFs.watch(targetPath, options);
        },
      });

      const testLayer = VcsStatusBroadcaster.layer.pipe(
        Layer.provide(Layer.succeed(FileSystem.FileSystem, flakyFs)),
        Layer.provideMerge(NodeServices.layer),
        Layer.provide(
          Layer.mock(GitWorkflowService.GitWorkflowService)({
            localStatus: () =>
              Effect.sync(() => {
                state.localStatusCalls += 1;
                return state.currentLocalStatus;
              }),
            remoteStatus: () =>
              Effect.sync(() => {
                state.remoteStatusCalls += 1;
                return state.currentRemoteStatus;
              }),
            invalidateLocalStatus: () =>
              Effect.sync(() => {
                state.localInvalidationCalls += 1;
              }),
            invalidateRemoteStatus: () =>
              Effect.sync(() => {
                state.remoteInvalidationCalls += 1;
              }),
          }),
        ),
      );

      yield* Effect.scoped(
        Effect.gen(function* () {
          const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
          const snapshotReady = yield* Deferred.make<void>();
          yield* Stream.runForEach(
            broadcaster.streamStatus(
              { cwd: repoDir },
              { automaticRemoteRefreshInterval: Effect.succeed(Duration.zero) },
            ),
            (event) =>
              event._tag === "snapshot"
                ? Deferred.succeed(snapshotReady, undefined).pipe(Effect.ignore)
                : Effect.void,
          ).pipe(Effect.forkScoped);

          yield* Deferred.await(snapshotReady);
          // Watcher error triggers a synthetic full resync and re-attaches.
          yield* Deferred.await(secondWatchAttached);
          const deadline = Date.now() + 5_000;
          while (
            (state.localStatusCalls < 2 || state.remoteStatusCalls < 1) &&
            Date.now() < deadline
          ) {
            yield* Effect.sleep(Duration.millis(50));
          }
          assert.isAtLeast(state.localStatusCalls, 2);
          assert.isAtLeast(state.remoteStatusCalls, 1);

          // Replay the macOS event pair on every platform. Only the index
          // write should refresh status, and only the local half.
          const callsAfterResync = state.localStatusCalls;
          const remoteCallsAfterResync = state.remoteStatusCalls;
          yield* Queue.offer(secondWatchEvents, { _tag: "Update", path: ".git" });
          yield* Queue.offer(secondWatchEvents, { _tag: "Update", path: "index" });
          const deadline2 = Date.now() + 5_000;
          while (state.localStatusCalls === callsAfterResync && Date.now() < deadline2) {
            yield* Effect.sleep(Duration.millis(50));
          }
          assert.isAbove(state.localStatusCalls, callsAfterResync);
          assert.equal(state.remoteStatusCalls, remoteCallsAfterResync);
        }),
      ).pipe(Effect.provide(testLayer));
    }).pipe(Effect.provide(NodeServices.layer));
  });

  it.live(
    "detects updates inside deeply nested refs/heads subdirectories on Windows and macOS",
    () => {
      if (process.platform !== "win32" && process.platform !== "darwin") {
        return Effect.void;
      }
      const state = {
        currentLocalStatus: baseLocalStatus,
        currentRemoteStatus: baseRemoteStatus,
        localStatusCalls: 0,
        remoteStatusCalls: 0,
        localInvalidationCalls: 0,
        remoteInvalidationCalls: 0,
      };

      return Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const repoDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-vcs-status-nested-ref-",
        });
        const nestedDir = path.join(repoDir, ".git", "refs", "heads", "team", "feat");
        yield* fileSystem.makeDirectory(nestedDir, { recursive: true });
        yield* fileSystem.writeFileString(
          path.join(repoDir, ".git", "HEAD"),
          "ref: refs/heads/team/feat/nested\n",
        );
        yield* fileSystem.writeFileString(path.join(nestedDir, "nested"), `${"0".repeat(40)}\n`);

        const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
        const snapshotReady = yield* Deferred.make<void>();
        const localUpdated = yield* Deferred.make<void>();
        yield* Stream.runForEach(
          broadcaster.streamStatus(
            { cwd: repoDir },
            { automaticRemoteRefreshInterval: Effect.succeed(Duration.zero) },
          ),
          (event) => {
            if (event._tag === "snapshot") {
              return Deferred.succeed(snapshotReady, undefined).pipe(Effect.ignore);
            }
            if (event._tag === "localUpdated") {
              return Deferred.succeed(localUpdated, undefined).pipe(Effect.ignore);
            }
            return Effect.void;
          },
        ).pipe(Effect.forkScoped);

        yield* Deferred.await(snapshotReady);
        state.currentLocalStatus = {
          ...baseLocalStatus,
          refName: "team/feat/nested-updated",
        };

        let attempt = 0;
        const deadline = Date.now() + 8_000;
        while (Option.isNone(yield* Deferred.poll(localUpdated)) && Date.now() < deadline) {
          attempt += 1;
          yield* fileSystem.writeFileString(
            path.join(nestedDir, "nested"),
            `${String(attempt).padStart(40, "0")}\n`,
          );
          yield* Effect.sleep(Duration.millis(400));
        }
        assert.isTrue(Option.isSome(yield* Deferred.poll(localUpdated)));
      }).pipe(Effect.provide(makeTestLayer(state)));
    },
  );

  it.live(
    "ignores non-status gitDir temp/bookkeeping churn while refreshing fully on config.worktree edits",
    () => {
      const state = {
        currentLocalStatus: baseLocalStatus,
        currentRemoteStatus: baseRemoteStatus,
        localStatusCalls: 0,
        remoteStatusCalls: 0,
        localInvalidationCalls: 0,
        remoteInvalidationCalls: 0,
      };

      return Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const repoDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-vcs-status-allowlist-",
        });
        const gitDir = path.join(repoDir, ".git");
        yield* fileSystem.makeDirectory(gitDir);
        yield* fileSystem.writeFileString(path.join(gitDir, "HEAD"), "ref: refs/heads/main\n");

        const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
        const snapshotReady = yield* Deferred.make<void>();
        yield* Stream.runForEach(
          broadcaster.streamStatus(
            { cwd: repoDir },
            { automaticRemoteRefreshInterval: Effect.succeed(Duration.zero) },
          ),
          (event) =>
            event._tag === "snapshot"
              ? Deferred.succeed(snapshotReady, undefined).pipe(Effect.ignore)
              : Effect.void,
        ).pipe(Effect.forkScoped);

        yield* Deferred.await(snapshotReady);
        yield* Effect.sleep(Duration.millis(500));

        const localBeforeNoise = state.localStatusCalls;
        const remoteBeforeNoise = state.remoteStatusCalls;

        // Write noise entries inside `.git` that should be ignored by the allowlist,
        // followed by an `index` write (local-only) to prove watcher events arrived.
        yield* fileSystem.writeFileString(path.join(gitDir, "FETCH_HEAD"), "fetched\n");
        yield* fileSystem.writeFileString(path.join(gitDir, "packed-refs.new"), "tmp\n");
        yield* fileSystem.writeFileString(path.join(gitDir, "threadlines-temp.tmp"), "tmp\n");
        yield* fileSystem.writeFileString(path.join(gitDir, "index"), "staged");

        const deadlineLocal = Date.now() + 8_000;
        while (state.localStatusCalls === localBeforeNoise && Date.now() < deadlineLocal) {
          yield* Effect.sleep(Duration.millis(100));
        }
        yield* Effect.sleep(Duration.millis(500));
        assert.isAbove(state.localStatusCalls, localBeforeNoise);
        assert.strictEqual(state.remoteStatusCalls, remoteBeforeNoise);

        // Editing `config.worktree` must trigger a full refresh (including remote status).
        yield* fileSystem.writeFileString(
          path.join(gitDir, "config.worktree"),
          '[branch "main"]\n  pushRemote = origin\n',
        );
        const deadlineRemote = Date.now() + 8_000;
        while (state.remoteStatusCalls === remoteBeforeNoise && Date.now() < deadlineRemote) {
          yield* Effect.sleep(Duration.millis(100));
        }
        assert.isAbove(state.remoteStatusCalls, remoteBeforeNoise);
      }).pipe(Effect.provide(makeTestLayer(state)));
    },
  );

  it.effect(
    "classifies refs/remotes/* as remote-only with skipUpstreamFetch without postponing periodic fetch, and refs/remotes/*/HEAD as full",
    () =>
      Effect.gen(function* () {
        const realFs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const repoDir = yield* realFs.realPath(
          yield* realFs.makeTempDirectoryScoped({
            prefix: "t3-vcs-status-remote-ref-",
          }),
        );
        const gitDir = path.join(repoDir, ".git");
        const refsRemotesDir = path.join(gitDir, "refs", "remotes");
        const refsRemotesOriginDir = path.join(refsRemotesDir, "origin");
        yield* realFs.makeDirectory(refsRemotesOriginDir, { recursive: true });
        yield* realFs.writeFileString(path.join(gitDir, "HEAD"), "ref: refs/heads/main\n");

        const recursiveWatch = process.platform === "darwin" || process.platform === "win32";
        const expectedRemoteWatchDir = recursiveWatch ? refsRemotesDir : refsRemotesOriginDir;

        const remoteRefWatchEvents = yield* Queue.unbounded<FileSystem.WatchEvent>();
        const watchAttached = yield* Deferred.make<void>();
        const localRefreshedAfterHead = yield* Deferred.make<void>();
        const observedRemoteOptions: Array<RemoteStatusReadOptions | undefined> = [];
        let localCalls = 0;

        const fakeFs = FileSystem.makeNoop({
          ...realFs,
          watch: (targetPath) => {
            if (targetPath.toLowerCase() === expectedRemoteWatchDir.toLowerCase()) {
              return Stream.unwrap(
                Deferred.succeed(watchAttached, undefined).pipe(
                  Effect.ignore,
                  Effect.as(Stream.fromQueue(remoteRefWatchEvents)),
                ),
              );
            }
            // Keep non-remote watch streams quiet so delayed macOS FSEvents from
            // setting up .git/HEAD before watch registration cannot race TestClock.
            return Stream.never;
          },
        });

        const testLayer = VcsStatusBroadcaster.layer.pipe(
          Layer.provide(Layer.succeed(FileSystem.FileSystem, fakeFs)),
          Layer.provide(
            Layer.succeed(VcsStatusBroadcaster.GitWatchMetadata, {
              platform: process.platform,
              stat: () => Effect.succeed(null),
            }),
          ),
          Layer.provideMerge(NodeServices.layer),
          Layer.provide(
            Layer.mock(GitWorkflowService.GitWorkflowService)({
              localStatus: () =>
                Effect.gen(function* () {
                  localCalls += 1;
                  if (localCalls >= 2) {
                    yield* Deferred.succeed(localRefreshedAfterHead, undefined).pipe(Effect.ignore);
                  }
                  return baseLocalStatus;
                }),
              remoteStatus: (_input, remoteOptions) =>
                Effect.sync(() => {
                  observedRemoteOptions.push(remoteOptions);
                  return baseRemoteStatus;
                }),
              invalidateLocalStatus: () => Effect.void,
              invalidateRemoteStatus: () => Effect.void,
            }),
          ),
        );

        yield* Effect.scoped(
          Effect.gen(function* () {
            const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
            const chat = yield* Scope.make();
            const snapshotReady = yield* Deferred.make<void>();
            yield* Stream.runForEach(
              broadcaster.streamStatus(
                { cwd: repoDir },
                { automaticRemoteRefreshInterval: Effect.succeed(Duration.minutes(5)) },
              ),
              (event) =>
                event._tag === "snapshot"
                  ? Deferred.succeed(snapshotReady, undefined).pipe(Effect.ignore)
                  : Effect.void,
            ).pipe(Effect.forkIn(chat));

            yield* Deferred.await(snapshotReady);
            yield* Deferred.await(watchAttached);
            const initialLocalCalls = localCalls;
            const initialRemoteCount = observedRemoteOptions.length;
            assert.equal(initialRemoteCount, 1);

            // Advance 4 minutes, then emit a remote-tracking branch update.
            yield* TestClock.adjust(Duration.minutes(4));
            yield* Queue.offer(remoteRefWatchEvents, {
              _tag: "Update",
              path: recursiveWatch ? "origin/feature" : "feature",
            });
            yield* TestClock.adjust(Duration.millis(50));
            yield* TestClock.adjust(Duration.millis(400));

            assert.equal(localCalls, initialLocalCalls);
            assert.equal(observedRemoteOptions.length, 2);
            assert.equal(observedRemoteOptions[1]?.skipUpstreamFetch, true);

            // The watcher did not reset fetchedAtMs. The original deadline still applies.
            const due = VcsStatusBroadcaster.monitorDelay(repoDir, Duration.minutes(5));
            yield* TestClock.adjust(Duration.millis(Duration.toMillis(due) - 240_450));
            assert.equal(observedRemoteOptions.length, 3);
            assert.notEqual(observedRemoteOptions[2]?.skipUpstreamFetch, true);

            // Emitting refs/remotes/origin/HEAD must trigger a full refresh (local + remote).
            const localBeforeHead = localCalls;
            yield* Queue.offer(remoteRefWatchEvents, {
              _tag: "Update",
              path: recursiveWatch ? "origin/HEAD" : "HEAD",
            });
            yield* TestClock.adjust(Duration.millis(50));
            yield* TestClock.adjust(Duration.millis(400));
            yield* Deferred.await(localRefreshedAfterHead);
            assert.isAbove(localCalls, localBeforeHead);
            assert.equal(observedRemoteOptions.length, 4);
            assert.equal(observedRemoteOptions[3]?.skipUpstreamFetch, true);

            const sidebarReady = yield* Deferred.make<void>();
            yield* Stream.runForEach(
              broadcaster.streamStatus({ cwd: repoDir, localOnly: true }),
              () => Deferred.succeed(sidebarReady, undefined),
            ).pipe(Effect.forkScoped);
            yield* Deferred.await(sidebarReady);
            yield* Scope.close(chat, Exit.void);
            yield* Queue.offer(remoteRefWatchEvents, {
              _tag: "Update",
              path: recursiveWatch ? "origin/feature" : "feature",
            });
            yield* TestClock.adjust(Duration.millis(450));
            assert.equal(observedRemoteOptions.length, 4);
            // Reopening the chat rechecks the refs even with auto-fetch off.
            const reopened = yield* broadcaster
              .streamStatus(
                { cwd: repoDir },
                { automaticRemoteRefreshInterval: Effect.succeed(Duration.zero) },
              )
              .pipe(Stream.take(2), Stream.runCollect);
            assert.deepStrictEqual(
              reopened.map((event) => event._tag),
              ["snapshot", "remoteUpdated"],
            );
            assert.include(reopened[0], { remote: null });
            assert.equal(observedRemoteOptions.length, 5);
            assert.equal(observedRemoteOptions[4]?.skipUpstreamFetch, true);
          }),
        ).pipe(Effect.provide(testLayer));
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "skips PR lookups for backgroundOnly monitors and hydrates PR cleanly when an interactive subscriber joins mid-flight",
    () =>
      Effect.gen(function* () {
        const observedRemoteOptions: Array<
          Parameters<GitWorkflowService.GitWorkflowServiceShape["remoteStatus"]>[1]
        > = [];
        const bgRemoteStarted = yield* Deferred.make<void>();
        const releaseBgRemote = yield* Deferred.make<void>();
        const interactivePr = {
          number: 99,
          title: "Hydrated PR",
          url: "https://github.com/octocat/example-app/pull/99",
          baseRef: "main",
          headRef: "feature/status-broadcast",
          state: "open" as const,
        };

        const testLayer = VcsStatusBroadcaster.layer.pipe(
          Layer.provideMerge(NodeServices.layer),
          Layer.provide(
            Layer.mock(GitWorkflowService.GitWorkflowService)({
              localStatus: () => Effect.succeed(baseLocalStatus),
              remoteStatus: (_input, remoteOptions) =>
                Effect.gen(function* () {
                  observedRemoteOptions.push(remoteOptions);
                  if (remoteOptions?.skipPullRequestLookup === true) {
                    yield* Deferred.succeed(bgRemoteStarted, undefined).pipe(Effect.ignore);
                    yield* Deferred.await(releaseBgRemote);
                    return {
                      ...baseRemoteStatus,
                      behindCount: 3,
                      upstreamHeadSha: "abc123",
                      pr: null,
                    };
                  }
                  return { ...baseRemoteStatus, pr: interactivePr };
                }),
              invalidateLocalStatus: () => Effect.void,
              invalidateRemoteStatus: () => Effect.void,
            }),
          ),
        );

        yield* Effect.scoped(
          Effect.gen(function* () {
            const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
            const bgEvents: Array<VcsStatusStreamEvent> = [];
            const interactiveEvents: Array<VcsStatusStreamEvent> = [];
            const interactiveHydrated = yield* Deferred.make<void>();

            // Start a backgroundOnly monitor (like AutomaticGitFetchSupervisor).
            yield* Stream.runForEach(
              broadcaster.streamStatus(
                { cwd: "/repo-bg" },
                {
                  backgroundOnly: true,
                  automaticRemoteRefreshInterval: Effect.succeed(Duration.minutes(5)),
                },
              ),
              (event) =>
                Effect.sync(() => {
                  bgEvents.push(event);
                }),
            ).pipe(Effect.forkScoped);

            // Wait until the background remote refresh is in flight with skipPullRequestLookup: true.
            yield* Deferred.await(bgRemoteStarted);
            assert.equal(observedRemoteOptions.length, 1);
            assert.equal(observedRemoteOptions[0]?.skipPullRequestLookup, true);

            // An interactive subscriber joins while the background remote read is still in flight.
            yield* Stream.runForEach(
              broadcaster.streamStatus(
                { cwd: "/repo-bg" },
                { automaticRemoteRefreshInterval: Effect.succeed(Duration.zero) },
              ),
              (event) =>
                Effect.gen(function* () {
                  interactiveEvents.push(event);
                  if (event._tag === "remoteUpdated" && event.remote?.pr?.number === 99) {
                    yield* Deferred.succeed(interactiveHydrated, undefined).pipe(Effect.ignore);
                  }
                }),
            ).pipe(Effect.forkScoped);

            // The interactive handoff triggers a fresh remote lookup with skipPullRequestLookup: false.
            yield* Deferred.await(interactiveHydrated);
            assert.isAtLeast(observedRemoteOptions.length, 2);
            assert.notEqual(
              observedRemoteOptions[observedRemoteOptions.length - 1]?.skipPullRequestLookup,
              true,
            );

            // Now release the older background remote read (which returns newer divergence
            // behindCount: 3 / upstreamHeadSha: "abc123" and pr: null).
            // Both the newer upstream divergence AND the interactive PR #99 must survive.
            yield* Deferred.succeed(releaseBgRemote, undefined);
            yield* TestClock.adjust(Duration.millis(50));

            const latestRemote = yield* broadcaster.getStatus({ cwd: "/repo-bg" });
            assert.equal(latestRemote.pr?.number, 99);
            assert.equal(latestRemote.behindCount, 3);
            assert.equal(latestRemote.upstreamHeadSha, "abc123");
            assert.isFalse(
              interactiveEvents.some(
                (event) =>
                  event._tag === "remoteUpdated" &&
                  event.remote !== null &&
                  event.remote.pr === null,
              ),
            );
            assert.isTrue(
              interactiveEvents.some(
                (event) =>
                  event._tag === "remoteUpdated" &&
                  event.remote?.behindCount === 3 &&
                  event.remote?.upstreamHeadSha === "abc123" &&
                  event.remote?.pr?.number === 99,
              ),
            );
          }),
        ).pipe(Effect.provide(testLayer));
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "re-evaluates interactive demand inside the semaphore for queued watcher refreshes",
    () =>
      Effect.gen(function* () {
        const realFs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const repoDir = yield* realFs.realPath(
          yield* realFs.makeTempDirectoryScoped({
            prefix: "t3-vcs-status-queued-watcher-",
          }),
        );
        const gitDir = path.join(repoDir, ".git");
        const refsRemotesDir = path.join(gitDir, "refs", "remotes");
        const refsRemotesOriginDir = path.join(refsRemotesDir, "origin");
        yield* realFs.makeDirectory(refsRemotesOriginDir, { recursive: true });
        yield* realFs.writeFileString(path.join(gitDir, "HEAD"), "ref: refs/heads/main\n");

        const recursiveWatch = process.platform === "darwin" || process.platform === "win32";
        const expectedRemoteWatchDir = recursiveWatch ? refsRemotesDir : refsRemotesOriginDir;

        const remoteRefWatchEvents = yield* Queue.unbounded<FileSystem.WatchEvent>();
        const watchAttached = yield* Deferred.make<void>();
        const blockerGate = yield* Deferred.make<void>();
        const blockersStarted = yield* Queue.unbounded<string>();
        const targetWatcherDone = yield* Deferred.make<void>();
        const targetRemoteOptions: Array<
          Parameters<GitWorkflowService.GitWorkflowServiceShape["remoteStatus"]>[1]
        > = [];

        const fakeFs = FileSystem.makeNoop({
          ...realFs,
          watch: (targetPath) => {
            if (targetPath.toLowerCase() === expectedRemoteWatchDir.toLowerCase()) {
              return Stream.unwrap(
                Deferred.succeed(watchAttached, undefined).pipe(
                  Effect.ignore,
                  Effect.as(Stream.fromQueue(remoteRefWatchEvents)),
                ),
              );
            }
            // Keep non-remote watch streams quiet so delayed macOS FSEvents from
            // setting up .git/HEAD before watch registration cannot race TestClock.
            return Stream.never;
          },
        });

        const testLayer = VcsStatusBroadcaster.layer.pipe(
          Layer.provide(Layer.succeed(FileSystem.FileSystem, fakeFs)),
          Layer.provide(
            Layer.succeed(VcsStatusBroadcaster.GitWatchMetadata, {
              platform: process.platform,
              stat: () => Effect.succeed(null),
            }),
          ),
          Layer.provideMerge(NodeServices.layer),
          Layer.provide(
            Layer.mock(GitWorkflowService.GitWorkflowService)({
              localStatus: () => Effect.succeed(baseLocalStatus),
              remoteStatus: (input, remoteOptions) =>
                Effect.gen(function* () {
                  if (path.basename(input.cwd).startsWith("blocker-")) {
                    yield* Queue.offer(blockersStarted, input.cwd);
                    yield* Deferred.await(blockerGate);
                    return baseRemoteStatus;
                  }
                  targetRemoteOptions.push(remoteOptions);
                  if (targetRemoteOptions.length >= 1) {
                    yield* Deferred.succeed(targetWatcherDone, undefined).pipe(Effect.ignore);
                  }
                  return baseRemoteStatus;
                }),
              invalidateLocalStatus: () => Effect.void,
              invalidateRemoteStatus: () => Effect.void,
            }),
          ),
        );

        yield* Effect.scoped(
          Effect.gen(function* () {
            const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;

            // Attach an interactive subscriber first and wait for it to register,
            // then attach a backgroundOnly supervisor (so the monitor already
            // starts interactive without triggering an upgrade refresh).
            const interactiveScope = yield* Scope.make();
            const interactiveReady = yield* Deferred.make<void>();
            yield* Stream.runForEach(
              broadcaster.streamStatus(
                { cwd: repoDir },
                { automaticRemoteRefreshInterval: Effect.succeed(Duration.zero) },
              ),
              (event) =>
                event._tag === "snapshot"
                  ? Deferred.succeed(interactiveReady, undefined).pipe(Effect.ignore)
                  : Effect.void,
            ).pipe(Effect.forkIn(interactiveScope));
            yield* Deferred.await(interactiveReady);

            const bgReady = yield* Deferred.make<void>();
            yield* Stream.runForEach(
              broadcaster.streamStatus(
                { cwd: repoDir },
                {
                  backgroundOnly: true,
                  automaticRemoteRefreshInterval: Effect.succeed(Duration.zero),
                },
              ),
              (event) =>
                event._tag === "snapshot"
                  ? Deferred.succeed(bgReady, undefined).pipe(Effect.ignore)
                  : Effect.void,
            ).pipe(Effect.forkScoped);

            yield* Deferred.await(bgReady);
            yield* Deferred.await(watchAttached);

            // Saturate all 4 remoteRefreshSemaphore permits with 4 other repos.
            for (let index = 0; index < 4; index += 1) {
              yield* Stream.runDrain(
                broadcaster.streamStatus(
                  { cwd: `/blocker-${index}` },
                  { automaticRemoteRefreshInterval: Effect.succeed(Duration.minutes(5)) },
                ),
              ).pipe(Effect.forkScoped);
            }
            for (let index = 0; index < 4; index += 1) {
              yield* Queue.take(blockersStarted);
            }

            // Emit a watcher event while the interactive subscriber is still connected;
            // it queues on the saturated semaphore.
            yield* Queue.offer(remoteRefWatchEvents, {
              _tag: "Update",
              path: recursiveWatch ? "origin/feature" : "feature",
            });
            yield* TestClock.adjust(Duration.millis(50));
            yield* TestClock.adjust(Duration.millis(400));
            assert.equal(targetRemoteOptions.length, 0);

            // Disconnect the interactive subscriber while the watcher refresh is queued.
            yield* Scope.close(interactiveScope, Exit.void);

            // Release the semaphore permits; the queued watcher refresh must observe
            // that no interactive subscriber remains and skip PR lookup.
            yield* Deferred.succeed(blockerGate, undefined);
            yield* Deferred.await(targetWatcherDone);
            assert.equal(targetRemoteOptions.length, 1);
            assert.equal(targetRemoteOptions[0]?.skipPullRequestLookup, true);
          }),
        ).pipe(Effect.provide(testLayer));
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});
