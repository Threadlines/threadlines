import { assert, describe, it } from "@effect/vitest";
import * as NodeHttpClient from "@effect/platform-node/NodeHttpClient";
import * as NodeServices from "@effect/platform-node/NodeServices";
import type {
  FleetDesktopCommand,
  FleetDesktopStatus,
  DesktopUpdateState,
} from "@threadlines/contracts";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import { DesktopControlServer } from "../computerUse/DesktopControlServer.ts";
import * as DesktopBackendManager from "../backend/DesktopBackendManager.ts";
import * as DesktopConfig from "../app/DesktopConfig.ts";
import * as DesktopDataMigration from "../app/DesktopDataMigration.ts";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopObservability from "../app/DesktopObservability.ts";
import * as ElectronUpdater from "../electron/ElectronUpdater.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import * as DesktopLaunchScripts from "../launchScripts/DesktopLaunchScripts.ts";
import * as DesktopAppSettings from "../settings/DesktopAppSettings.ts";
import * as DesktopState from "../app/DesktopState.ts";
import {
  selectPrivateGitHubUpdateRelease,
  SortedPrivateGitHubProvider,
  type PrivateGitHubUpdateRelease,
} from "./PrivateGitHubUpdateProvider.ts";
import * as DesktopUpdates from "./DesktopUpdates.ts";

interface UpdatesHarnessOptions {
  readonly quitAndInstall?: Effect.Effect<void, ElectronUpdater.ElectronUpdaterQuitAndInstallError>;
  readonly checkForUpdates?: Effect.Effect<
    void,
    ElectronUpdater.ElectronUpdaterCheckForUpdatesError
  >;
  /** What the updater's download does; `attempt` counts from 1. */
  readonly downloadUpdate?: (
    attempt: number,
  ) => Effect.Effect<void, ElectronUpdater.ElectronUpdaterDownloadUpdateError>;
  readonly env?: Record<string, string | undefined>;
  readonly resourcesPath?: string;
}

const flushCallbacks = Effect.yieldNow;

function makeRelease(
  input: Partial<PrivateGitHubUpdateRelease> & Pick<PrivateGitHubUpdateRelease, "tag_name">,
): PrivateGitHubUpdateRelease {
  return {
    draft: false,
    prerelease: false,
    created_at: "2026-06-15T00:00:00Z",
    published_at: "2026-06-15T00:00:00Z",
    assets: [{ name: "latest.yml", url: "https://api.github.com/assets/latest" }],
    ...input,
  };
}

function withProcessEnvPatch<A, E, R>(
  patch: Record<string, string | undefined>,
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> {
  return Effect.acquireUseRelease(
    Effect.sync(() => {
      const previous: Record<string, string | undefined> = {};
      for (const [name, value] of Object.entries(patch)) {
        previous[name] = process.env[name];
        if (value === undefined) {
          delete process.env[name];
        } else {
          process.env[name] = value;
        }
      }
      return previous;
    }),
    () => effect,
    (previous) =>
      Effect.sync(() => {
        for (const [name, value] of Object.entries(previous)) {
          if (value === undefined) {
            delete process.env[name];
          } else {
            process.env[name] = value;
          }
        }
      }),
  );
}

function makeHarness(options: UpdatesHarnessOptions = {}) {
  let checkCount = 0;
  let downloadCount = 0;
  let installCount = 0;
  let starts = 0;
  /** The launch scripts' stops and starts, and the installer's, in order. */
  const scriptsAndInstalls: string[] = [];
  let allowDowngrade = false;
  let registeredLogger: ElectronUpdater.ElectronUpdaterLogger | null = null;
  const feedUrls: ElectronUpdater.ElectronUpdaterFeedUrl[] = [];
  const listeners = new Map<string, Set<(...args: readonly unknown[]) => void>>();
  const sentStates: DesktopUpdateState[] = [];

  const addListener = (eventName: string, listener: (...args: readonly unknown[]) => void) => {
    const eventListeners = listeners.get(eventName) ?? new Set();
    eventListeners.add(listener);
    listeners.set(eventName, eventListeners);
  };

  const removeListener = (eventName: string, listener: (...args: readonly unknown[]) => void) => {
    const eventListeners = listeners.get(eventName);
    if (!eventListeners) {
      return;
    }
    eventListeners.delete(listener);
    if (eventListeners.size === 0) {
      listeners.delete(eventName);
    }
  };

  const updaterLayer = Layer.succeed(ElectronUpdater.ElectronUpdater, {
    setLogger: (logger) =>
      Effect.sync(() => {
        registeredLogger = logger;
      }),
    setFeedURL: (options) =>
      Effect.sync(() => {
        feedUrls.push(options);
      }),
    setAutoDownload: () => Effect.void,
    setAutoInstallOnAppQuit: () => Effect.void,
    setChannel: () => Effect.void,
    setAllowPrerelease: () => Effect.void,
    allowDowngrade: Effect.sync(() => allowDowngrade),
    setAllowDowngrade: (value) =>
      Effect.sync(() => {
        allowDowngrade = value;
      }),
    setDisableDifferentialDownload: () => Effect.void,
    checkForUpdates: Effect.sync(() => {
      checkCount += 1;
    }).pipe(Effect.andThen(options.checkForUpdates ?? Effect.void)),
    downloadUpdate: Effect.suspend(() => {
      downloadCount += 1;
      return options.downloadUpdate?.(downloadCount) ?? Effect.void;
    }),
    quitAndInstall: () =>
      Effect.sync(() => {
        installCount += 1;
        scriptsAndInstalls.push("install");
      }).pipe(Effect.andThen(options.quitAndInstall ?? Effect.void)),
    on: (eventName, listener) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          addListener(eventName, listener as unknown as (...args: readonly unknown[]) => void);
        }),
        () =>
          Effect.sync(() => {
            removeListener(eventName, listener as unknown as (...args: readonly unknown[]) => void);
          }),
      ).pipe(Effect.asVoid),
  } satisfies ElectronUpdater.ElectronUpdaterShape);

  const windowLayer = Layer.succeed(ElectronWindow.ElectronWindow, {
    workAreaSize: Effect.succeed({ width: 1920, height: 1080 }),
    workAreaOf: () => Effect.die("unexpected workAreaOf"),
    onDisplaysChanged: () => Effect.die("unexpected onDisplaysChanged"),
    create: () => Effect.die("unexpected BrowserWindow creation"),
    main: Effect.succeed(Option.none()),
    currentMainOrFirst: Effect.succeed(Option.none()),
    focusedMainOrFirst: Effect.succeed(Option.none()),
    setMain: () => Effect.void,
    clearMain: () => Effect.void,
    reveal: () => Effect.void,
    guestsOf: () => Effect.succeed([]),
    sendAll: (_channel, state) =>
      Effect.sync(() => {
        sentStates.push(state as DesktopUpdateState);
      }),
    destroyAll: Effect.void,
    syncAllAppearance: () => Effect.void,
  } satisfies ElectronWindow.ElectronWindowShape);

  const backendLayer = Layer.succeed(DesktopBackendManager.DesktopBackendManager, {
    start: Effect.sync(() => {
      starts++;
    }),
    stop: () => Effect.void,
    currentConfig: Effect.succeed(Option.none()),
    snapshot: Effect.succeed({
      desiredRunning: false,
      ready: false,
      activePid: Option.none(),
      restartAttempt: 0,
      restartScheduled: false,
    }),
  });

  const environmentLayer = DesktopEnvironment.layer({
    dirname: "/repo/apps/desktop/src",
    homeDirectory: `/tmp/threadlines-desktop-updates-home-${process.pid}`,
    platform: "darwin",
    processArch: "x64",
    appVersion: "1.2.3",
    appPath: "/repo",
    isPackaged: true,
    resourcesPath: options.resourcesPath ?? "/missing/resources",
    runningUnderArm64Translation: false,
  }).pipe(
    Layer.provide(
      Layer.mergeAll(
        NodeServices.layer,
        DesktopConfig.layerTest({
          THREADLINES_HOME: `/tmp/threadlines-desktop-updates-test-${process.pid}`,
          THREADLINES_DESKTOP_MOCK_UPDATES: "true",
          THREADLINES_DESKTOP_MOCK_UPDATE_SERVER_PORT: "4141",
          ...options.env,
        }),
      ),
    ),
  );

  const launchScriptsLayer = Layer.mock(DesktopLaunchScripts.DesktopLaunchScripts)({
    start: Effect.sync(() => {
      scriptsAndInstalls.push("start scripts");
    }),
    stop: Effect.sync(() => {
      scriptsAndInstalls.push("stop scripts");
    }),
  });

  let remote: ((command: FleetDesktopCommand) => Promise<FleetDesktopStatus>) | undefined;
  const layer = DesktopUpdates.layer.pipe(
    Layer.provideMerge(
      Layer.succeed(DesktopControlServer, {
        endpoint: Effect.die("unexpected bridge"),
        onBackendExited: Effect.void,
        stopAll: () => Effect.succeed(0),
        subscribeActiveControl: () => Effect.void,
        registerUpdates: (handler) =>
          Effect.sync(() => {
            remote = handler;
          }),
      }),
    ),
    Layer.provideMerge(updaterLayer),
    Layer.provideMerge(launchScriptsLayer),
    Layer.provideMerge(windowLayer),
    Layer.provideMerge(backendLayer),
    Layer.provideMerge(DesktopState.layer),
    Layer.provideMerge(DesktopAppSettings.layer),
    Layer.provideMerge(
      DesktopConfig.layerTest({
        THREADLINES_HOME: `/tmp/threadlines-desktop-updates-test-${process.pid}`,
        THREADLINES_DESKTOP_MOCK_UPDATES: "true",
        THREADLINES_DESKTOP_MOCK_UPDATE_SERVER_PORT: "4141",
        ...options.env,
      }),
    ),
    Layer.provideMerge(environmentLayer),
    Layer.provideMerge(NodeServices.layer),
  );

  return {
    layer,
    environmentLayer,
    remote: (input: FleetDesktopCommand) => Effect.tryPromise(() => remote!(input)),
    checkCount: () => checkCount,
    downloadCount: () => downloadCount,
    starts: () => starts,
    installCount: () => installCount,
    scriptsAndInstalls,
    logger: () => registeredLogger,
    feedUrls: () => feedUrls,
    listenerCount: () =>
      Array.from(listeners.values()).reduce(
        (total, eventListeners) => total + eventListeners.size,
        0,
      ),
    sentStates,
    emit: (eventName: string, payload?: unknown) => {
      for (const listener of listeners.get(eventName) ?? []) {
        listener(payload);
      }
    },
  };
}

describe("resolvePrivateGitHubUpdateAuthToken", () => {
  const privateGitHubFeed = Option.some({
    provider: "github",
    owner: "badcuban",
    repo: "badcode",
    private: "true",
  });

  it("prefers GH_TOKEN over GitHub CLI auth", () => {
    const authToken = DesktopUpdates.resolvePrivateGitHubUpdateAuthToken({
      appUpdateYmlConfig: privateGitHubFeed,
      env: { GH_TOKEN: "env-token" },
      githubCliToken: Option.some("cli-token"),
    });

    assert.deepEqual(Option.getOrUndefined(authToken), {
      source: "env",
      envName: "GH_TOKEN",
      token: "env-token",
    });
  });

  it("uses GitHub CLI auth when the private feed has no token env", () => {
    const authToken = DesktopUpdates.resolvePrivateGitHubUpdateAuthToken({
      appUpdateYmlConfig: privateGitHubFeed,
      env: {},
      githubCliToken: Option.some("cli-token"),
    });

    assert.deepEqual(Option.getOrUndefined(authToken), {
      source: "github-cli",
      token: "cli-token",
    });
  });

  it("does not request auth for public or non-GitHub update feeds", () => {
    const publicGitHubToken = DesktopUpdates.resolvePrivateGitHubUpdateAuthToken({
      appUpdateYmlConfig: Option.some({ provider: "github" }),
      env: { GH_TOKEN: "env-token" },
      githubCliToken: Option.some("cli-token"),
    });
    const genericToken = DesktopUpdates.resolvePrivateGitHubUpdateAuthToken({
      appUpdateYmlConfig: Option.some({ provider: "generic", url: "https://example.invalid" }),
      env: { GH_TOKEN: "env-token" },
      githubCliToken: Option.some("cli-token"),
    });

    assert.isTrue(Option.isNone(publicGitHubToken));
    assert.isTrue(Option.isNone(genericToken));
  });

  it("returns none when a private GitHub feed has no runtime token", () => {
    const authToken = DesktopUpdates.resolvePrivateGitHubUpdateAuthToken({
      appUpdateYmlConfig: privateGitHubFeed,
      env: {},
      githubCliToken: Option.none(),
    });

    assert.isTrue(Option.isNone(authToken));
  });
});

describe("redactUpdaterLogMessage", () => {
  const makeStatelessGhsToken = () =>
    [
      "ghs",
      "123456",
      `${"eyJhbGciOiJSUzI1NiIsImtpZCI6IjEifQ"}-${"a".repeat(8)}.${"eyJpc3MiOiJnaXRodWIifQ"}${"b-c_d".repeat(48)}.${"sig-part_123".repeat(18)}`,
    ].join("_");

  it("redacts full stateless ghs JWT installation tokens across dots and hyphens", () => {
    const statelessToken = makeStatelessGhsToken();
    assert.isAbove(statelessToken.length, 500);

    assert.equal(
      DesktopUpdates.redactUpdaterLogMessage(`Request failed with token ${statelessToken}.`),
      "Request failed with token [redacted].",
    );
    assert.equal(
      DesktopUpdates.redactUpdaterLogMessage({ authorization: `token ${statelessToken}` }),
      '{"authorization":"token [redacted]"}',
    );
    assert.equal(
      DesktopUpdates.redactUpdaterLogMessage(`authorization: token ${statelessToken}`),
      "authorization: token [redacted]",
    );
  });

  it("redacts classic GitHub tokens while leaving short words and placeholders intact", () => {
    const classicToken = ["ghp", "a1b2c3d4e5f6g7h8i9j0k1l2m3n4o5p6q7r8"].join("_");

    assert.equal(
      DesktopUpdates.redactUpdaterLogMessage(`Using token ${classicToken}`),
      "Using token [redacted]",
    );
    assert.equal(
      DesktopUpdates.redactUpdaterLogMessage("Retry failed because token expired"),
      "Retry failed because token expired",
    );
  });
});

describe("selectPrivateGitHubUpdateRelease", () => {
  it("selects the newest nightly by semver while skipping drafts and GitHub API ordering", () => {
    const release = selectPrivateGitHubUpdateRelease({
      channel: "nightly",
      releaseType: "prerelease",
      channelFile: "latest.yml",
      releases: [
        makeRelease({
          tag_name: "v0.0.21-nightly.20260615.100",
          draft: true,
          prerelease: true,
          published_at: null,
        }),
        makeRelease({
          tag_name: "v0.0.21-nightly.20260615.99",
          prerelease: true,
          published_at: "2026-06-15T04:44:57Z",
        }),
        makeRelease({
          tag_name: "v0.0.21-nightly.20260615.98",
          prerelease: true,
          published_at: "2026-06-15T00:39:57Z",
        }),
        makeRelease({
          tag_name: "v0.0.21-nightly.20260615.101",
          prerelease: true,
          published_at: "2026-06-15T08:40:23Z",
        }),
      ],
    });

    assert.equal(release?.tag_name, "v0.0.21-nightly.20260615.101");
  });

  it("keeps stable updates on stable releases even when newer prereleases exist", () => {
    const release = selectPrivateGitHubUpdateRelease({
      channel: "latest",
      releaseType: "release",
      channelFile: "latest.yml",
      releases: [
        makeRelease({
          tag_name: "v1.2.4-nightly.20260615.101",
          prerelease: true,
          published_at: "2026-06-15T08:40:23Z",
        }),
        makeRelease({
          tag_name: "v1.2.4",
          draft: true,
          published_at: null,
        }),
        makeRelease({
          tag_name: "v1.2.3",
          published_at: "2026-06-14T12:00:00Z",
        }),
        makeRelease({
          tag_name: "v1.2.2",
          published_at: "2026-06-13T12:00:00Z",
        }),
      ],
    });

    assert.equal(release?.tag_name, "v1.2.3");
  });

  it("skips releases that are missing the required platform manifest", () => {
    const release = selectPrivateGitHubUpdateRelease({
      channel: "nightly",
      releaseType: "prerelease",
      channelFile: "latest.yml",
      releases: [
        makeRelease({
          tag_name: "v0.0.21-nightly.20260615.102",
          prerelease: true,
          assets: [{ name: "latest-mac.yml", url: "https://api.github.com/assets/latest-mac" }],
          published_at: "2026-06-15T09:00:00Z",
        }),
        makeRelease({
          tag_name: "v0.0.21-nightly.20260615.101",
          prerelease: true,
          published_at: "2026-06-15T08:40:23Z",
        }),
      ],
    });

    assert.equal(release?.tag_name, "v0.0.21-nightly.20260615.101");
  });
});

describe("DesktopUpdates", () => {
  it.effect("configures the updater and runs startup checks on the test clock", () => {
    const harness = makeHarness();

    return Effect.gen(function* () {
      yield* Effect.scoped(
        Effect.gen(function* () {
          const updates = yield* DesktopUpdates.DesktopUpdates;
          yield* updates.configure;

          const state = yield* updates.getState;
          assert.equal(state.enabled, true);
          assert.equal(state.status, "idle");
          assert.deepEqual(harness.feedUrls(), [
            { provider: "generic", url: "http://localhost:4141" },
          ]);
          assert.equal(harness.listenerCount(), 6);
          assert.equal(harness.checkCount(), 0);

          yield* TestClock.adjust(Duration.millis(15_000));
          assert.equal(harness.checkCount(), 1);
        }),
      );

      assert.equal(harness.listenerCount(), 0);
    }).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });

  it("uses channel-aware update poll intervals for nightly and stable channels", () => {
    assert.equal(
      Duration.toMillis(DesktopUpdates.desktopUpdatePollInterval("nightly")),
      15 * 60_000,
    );
    assert.equal(
      Duration.toMillis(DesktopUpdates.desktopUpdatePollInterval("latest")),
      30 * 60_000,
    );
  });

  it.effect("polls every 15 minutes on nightly and every 30 minutes on stable", () => {
    const harness = makeHarness();

    return Effect.gen(function* () {
      yield* Effect.scoped(
        Effect.gen(function* () {
          const updates = yield* DesktopUpdates.DesktopUpdates;
          yield* updates.configure;

          // Default harness appVersion 1.2.3 runs on the stable ("latest") channel.
          assert.equal((yield* updates.getState).channel, "latest");

          // Startup check runs at 15 s.
          yield* TestClock.adjust(Duration.seconds(15));
          assert.equal(harness.checkCount(), 1);

          // No steady-state poll at +15 min or +29 min on stable.
          yield* TestClock.adjust(Duration.minutes(15));
          assert.equal(harness.checkCount(), 1);
          yield* TestClock.adjust(Duration.minutes(14));
          assert.equal(harness.checkCount(), 1);

          // First stable poll fires at 30 min.
          yield* TestClock.adjust(Duration.minutes(1));
          assert.equal(harness.checkCount(), 2);

          // Switching from stable to nightly checks immediately (+1 -> 3) and
          // restarts the poll timer at 15 min from that switch (not 30 min).
          yield* updates.setChannel("nightly");
          assert.equal(harness.checkCount(), 3);

          yield* TestClock.adjust(Duration.minutes(14));
          assert.equal(harness.checkCount(), 3);

          yield* TestClock.adjust(Duration.minutes(1));
          assert.equal(harness.checkCount(), 4);

          // Switching from nightly back to stable checks immediately (+1 -> 5) and
          // restarts the poll timer at 30 min from that switch (not 15 min).
          yield* updates.setChannel("latest");
          assert.equal(harness.checkCount(), 5);

          yield* TestClock.adjust(Duration.minutes(15));
          assert.equal(harness.checkCount(), 5);
          yield* TestClock.adjust(Duration.minutes(14));
          assert.equal(harness.checkCount(), 5);

          yield* TestClock.adjust(Duration.minutes(1));
          assert.equal(harness.checkCount(), 6);
        }),
      );
    }).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });

  it.effect("configures an authenticated private GitHub feed before the first check", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const resourcesPath = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "threadlines-private-updates-",
        });
        yield* fileSystem.writeFileString(
          path.join(resourcesPath, "app-update.yml"),
          [
            "provider: github",
            "owner: badcuban",
            "repo: badcode",
            "private: true",
            "releaseType: prerelease",
            "channel: nightly",
            "",
          ].join("\n"),
        );

        const harness = makeHarness({
          resourcesPath,
          env: {
            THREADLINES_DESKTOP_MOCK_UPDATES: "false",
          },
        });

        yield* withProcessEnvPatch(
          { GH_TOKEN: "env-token", GITHUB_TOKEN: undefined },
          Effect.scoped(
            Effect.gen(function* () {
              const updates = yield* DesktopUpdates.DesktopUpdates;
              yield* updates.configure;
              const result = yield* updates.check("manual");

              assert.equal(result.checked, true);
              assert.equal(harness.checkCount(), 1);
              const feedUrl = harness.feedUrls()[0] as Record<string, unknown> | undefined;
              assert.equal(feedUrl?.provider, "custom");
              assert.equal(feedUrl?.owner, "badcuban");
              assert.equal(feedUrl?.repo, "badcode");
              assert.equal(feedUrl?.private, true);
              assert.equal(feedUrl?.token, "env-token");
              assert.equal(feedUrl?.releaseType, "prerelease");
              assert.equal(feedUrl?.channel, "nightly");
              assert.equal(feedUrl?.updateProvider, SortedPrivateGitHubProvider);
            }),
          ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer))),
        );
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("binds remote downloads and restarts to the live desktop offer", () => {
    const harness = makeHarness();
    return Effect.scoped(
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;
        harness.emit("update-available", { version: "1.2.4" });
        yield* flushCallbacks;
        const old = yield* harness.remote({ action: "status" });
        assert.equal(old.currentVersion, "1.2.3");
        assert.equal(old.stage, "available");
        harness.emit("update-available", { version: "1.2.5" });
        yield* flushCallbacks;
        yield* Effect.flip(
          harness.remote({ action: "download", offerId: old.offerId!, version: old.version! }),
        );
        assert.equal(harness.downloadCount(), 0);
        const next = yield* harness.remote({ action: "status" });
        yield* harness.remote({
          action: "download",
          offerId: next.offerId!,
          version: next.version!,
        });
        assert.equal(harness.downloadCount(), 1);
        assert.equal(harness.installCount(), 0);
        harness.emit("update-downloaded", { version: "1.2.5" });
        yield* flushCallbacks;
        const staged = yield* harness.remote({ action: "status" });
        assert.equal(staged.stage, "downloaded");
        assert.equal(staged.offerId, next.offerId);
        yield* Effect.flip(
          harness.remote({
            action: "restart",
            offerId: old.offerId!,
            version: old.version!,
            requestId: "old",
          }),
        );
        assert.equal(harness.installCount(), 0);
        const restart = {
          action: "restart" as const,
          offerId: staged.offerId!,
          version: staged.version!,
          requestId: "run",
        };
        assert.equal((yield* harness.remote(restart)).stage, "restarting");
        yield* Effect.flip(harness.remote(restart));
        assert.isFalse((yield* updates.install).accepted);
        assert.equal(harness.installCount(), 1);
      }),
    ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });

  it.effect("updates and broadcasts state from updater events", () => {
    const harness = makeHarness();

    return Effect.scoped(
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;

        harness.emit("update-available", { version: "1.2.4" });
        yield* flushCallbacks;

        const state = yield* updates.getState;
        assert.equal(state.status, "available");
        assert.equal(state.availableVersion, "1.2.4");
        assert.isNotNull(state.checkedAt);
        assert.equal(harness.sentStates.at(-1)?.status, "available");
      }),
    ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });

  describe("downloading", () => {
    const failed = (message: string) =>
      Effect.fail(
        new ElectronUpdater.ElectronUpdaterDownloadUpdateError({ cause: new Error(message) }),
      );
    const download504 = 'Cannot download "https://github.com/a.exe", status 504: ';

    const run = (harness: ReturnType<typeof makeHarness>) =>
      Effect.scoped(
        Effect.gen(function* () {
          const updates = yield* DesktopUpdates.DesktopUpdates;
          yield* updates.configure;
          harness.emit("update-available", { version: "1.2.4" });
          yield* flushCallbacks;
          const fiber = yield* updates.download.pipe(Effect.forkScoped);
          // Let it reach its wait before the clock moves past it.
          for (let turn = 0; turn < 50; turn += 1) yield* flushCallbacks;
          yield* TestClock.adjust("10 seconds");
          return yield* Fiber.join(fiber);
        }),
      ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));

    it.effect("tries once more after a server hiccup, and that can be the end of it", () => {
      const harness = makeHarness({
        downloadUpdate: (attempt) => (attempt === 1 ? failed(download504) : Effect.void),
      });
      return run(harness).pipe(
        Effect.tap((result) =>
          Effect.sync(() => {
            assert.equal(harness.downloadCount(), 2);
            assert.isTrue(result.completed);
          }),
        ),
      );
    });

    it.effect("says what happened when the second try fails too", () => {
      const harness = makeHarness({ downloadUpdate: () => failed(download504) });
      return run(harness).pipe(
        Effect.tap((result) =>
          Effect.sync(() => {
            assert.equal(harness.downloadCount(), 2);
            assert.isFalse(result.completed);
            assert.equal(result.state.status, "available");
            assert.equal(
              result.state.message,
              "GitHub's download server had a problem. Try again in a minute.",
            );
          }),
        ),
      );
    });

    it.effect("does not start the second try once the app is quitting", () => {
      const harness = makeHarness({ downloadUpdate: () => failed(download504) });
      return Effect.scoped(
        Effect.gen(function* () {
          const updates = yield* DesktopUpdates.DesktopUpdates;
          const desktopState = yield* DesktopState.DesktopState;
          yield* updates.configure;
          harness.emit("update-available", { version: "1.2.4" });
          yield* flushCallbacks;
          const fiber = yield* updates.download.pipe(Effect.forkScoped);
          for (let turn = 0; turn < 50; turn += 1) yield* flushCallbacks;
          yield* Ref.set(desktopState.quitting, true);
          yield* TestClock.adjust("10 seconds");
          yield* Fiber.join(fiber);
          assert.equal(harness.downloadCount(), 1);
        }),
      ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
    });

    it.effect("tries once more after an idle request timeout", () => {
      const harness = makeHarness({
        downloadUpdate: (attempt) =>
          attempt === 1
            ? Effect.fail(
                new ElectronUpdater.ElectronUpdaterDownloadUpdateError({
                  cause: ElectronUpdater.createRequestTimeoutError(30_000),
                }),
              )
            : Effect.void,
      });
      return run(harness).pipe(
        Effect.tap((result) =>
          Effect.sync(() => {
            assert.equal(harness.downloadCount(), 2);
            assert.isTrue(result.completed);
          }),
        ),
      );
    });

    it.effect("does not try again when another try can't help", () => {
      const harness = makeHarness({
        downloadUpdate: () => failed("sha512 checksum mismatch"),
      });
      return run(harness).pipe(
        Effect.tap((result) =>
          Effect.sync(() => {
            assert.equal(harness.downloadCount(), 1);
            assert.equal(result.state.message, "Electron updater failed to download the update.");
          }),
        ),
      );
    });
  });

  describe("checking", () => {
    // What electron-updater rejects with when GitHub's server times out.
    const timedOut = Effect.fail(
      new ElectronUpdater.ElectronUpdaterCheckForUpdatesError({
        cause: Object.assign(new Error("504 Gateway Time-out"), { statusCode: 504 }),
      }),
    );

    it.effect("says what happened in plain words when GitHub times out", () => {
      const harness = makeHarness({ checkForUpdates: timedOut });
      return Effect.scoped(
        Effect.gen(function* () {
          const updates = yield* DesktopUpdates.DesktopUpdates;
          yield* updates.configure;
          const result = yield* updates.check("web-ui");

          assert.equal(result.state.status, "error");
          assert.equal(
            result.state.message,
            "GitHub's download server had a problem. Try again in a minute.",
          );
        }),
      ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
    });

    it.effect("keeps a downloaded update ready when a re-check fails", () => {
      const harness = makeHarness({ checkForUpdates: timedOut });
      return Effect.scoped(
        Effect.gen(function* () {
          const updates = yield* DesktopUpdates.DesktopUpdates;
          yield* updates.configure;
          harness.emit("update-available", { version: "1.2.4" });
          harness.emit("update-downloaded", { version: "1.2.4" });
          yield* flushCallbacks;

          // The background poll that hit GitHub's 504 used to turn the ready
          // update into an error and leave Restart doing nothing.
          yield* updates.check("poll");
          const state = yield* updates.getState;
          assert.equal(state.status, "downloaded");
          assert.equal(state.downloadedVersion, "1.2.4");

          const result = yield* updates.install;
          assert.isTrue(result.accepted);
          assert.equal(harness.installCount(), 1);
        }),
      ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
    });

    it.effect("keeps Restart going when a re-check fails partway through it", () =>
      Effect.gen(function* () {
        const checkStarted = yield* Deferred.make<void>();
        const releaseCheck = yield* Deferred.make<void>();
        const cause = Object.assign(new Error("504 Gateway Time-out"), { statusCode: 504 });
        let emit: (eventName: string, payload?: unknown) => void = () => {};
        const harness = makeHarness({
          // Like electron-updater: the "error" event fires, then the check rejects.
          checkForUpdates: Deferred.succeed(checkStarted, undefined).pipe(
            Effect.andThen(Deferred.await(releaseCheck)),
            Effect.andThen(Effect.sync(() => emit("error", cause))),
            Effect.andThen(timedOut),
          ),
        });
        emit = harness.emit;

        yield* Effect.scoped(
          Effect.gen(function* () {
            const updates = yield* DesktopUpdates.DesktopUpdates;
            const desktopState = yield* DesktopState.DesktopState;
            yield* updates.configure;
            harness.emit("update-available", { version: "1.2.4" });
            harness.emit("update-downloaded", { version: "1.2.4" });
            yield* flushCallbacks;

            const checkFiber = yield* updates.check("poll").pipe(Effect.forkScoped);
            yield* Deferred.await(checkStarted);
            assert.isTrue((yield* updates.install).accepted);

            yield* Deferred.succeed(releaseCheck, undefined);
            yield* Fiber.join(checkFiber);
            yield* flushCallbacks;

            // The check's failure is not the install's: the restart stays
            // under way, and a second click can't start another one.
            assert.isTrue(yield* Ref.get(desktopState.quitting));
            const state = yield* updates.getState;
            assert.equal(state.status, "downloaded");
            assert.isNull(state.errorContext);
            assert.isFalse((yield* updates.install).accepted);
            assert.equal(harness.installCount(), 1);
          }),
        ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
      }),
    );
  });

  it.effect("offers another download after a remote restart loses its installer", () => {
    // A moved AppImage: the updater deletes the old file first, and it is gone.
    const cause = Object.assign(new Error("ENOENT: no such file or directory, unlink '/a'"), {
      code: "ENOENT",
      syscall: "unlink",
    });
    const harness = makeHarness({
      env: { APPIMAGE: "/a" },
      quitAndInstall: Effect.fail(
        new ElectronUpdater.ElectronUpdaterQuitAndInstallError({ cause }),
      ),
    });
    return Effect.scoped(
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        const desktopState = yield* DesktopState.DesktopState;
        yield* updates.configure;
        harness.emit("update-available", { version: "1.2.4" });
        harness.emit("update-downloaded", { version: "1.2.4" });
        yield* flushCallbacks;
        const staged = yield* harness.remote({ action: "status" });
        const restart = {
          action: "restart",
          requestId: "missing",
          offerId: staged.offerId!,
          version: staged.version!,
        } as const;
        yield* harness.remote(restart);
        yield* flushCallbacks;
        assert.isFalse(yield* Ref.get(desktopState.quitting));
        assert.equal(harness.starts(), 1);
        const recovered = yield* harness.remote({ action: "status" });
        assert.equal(recovered.currentVersion, "1.2.3");
        assert.equal(recovered.stage, "available");
        assert.equal(recovered.error, "install");
        assert.isNull(recovered.downloadedAt);
        const state = yield* updates.getState;
        assert.isNull(state.downloadedVersion);
        assert.match(state.message ?? "", /^Threadlines can't find its own file/);
        yield* Effect.flip(harness.remote(restart));
        assert.equal(harness.installCount(), 1);
        yield* harness.remote({
          action: "download",
          offerId: recovered.offerId!,
          version: recovered.version!,
        });
        assert.equal(harness.downloadCount(), 1);
      }),
    ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });

  for (const failure of ["throw", "event", "both"] as const) {
    it.effect(`restores the backend and scripts once after an install failure (${failure})`, () => {
      const harness = makeHarness({
        quitAndInstall:
          failure === "event"
            ? Effect.void
            : Effect.fail(
                new ElectronUpdater.ElectronUpdaterQuitAndInstallError({ cause: "failed" }),
              ),
      });
      return Effect.scoped(
        Effect.gen(function* () {
          const updates = yield* DesktopUpdates.DesktopUpdates;
          yield* updates.configure;
          harness.emit("update-available", { version: "1.2.4" });
          harness.emit("update-downloaded", { version: "1.2.4" });
          yield* flushCallbacks;
          yield* updates.install;
          if (failure !== "throw") harness.emit("error", new Error("failed"));
          yield* flushCallbacks;
          assert.equal(harness.starts(), 1);
          assert.deepEqual(harness.scriptsAndInstalls, [
            "stop scripts",
            "install",
            "start scripts",
          ]);
          assert.equal((yield* updates.getState).errorContext, "install");
        }),
      ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
    });
  }

  it.effect("installs a downloaded update even after an updater error took its status", () => {
    const harness = makeHarness();

    return Effect.scoped(
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;
        harness.emit("update-available", { version: "1.2.4" });
        harness.emit("update-downloaded", { version: "1.2.4" });
        harness.emit("error", new Error("something outside a check went wrong"));
        yield* flushCallbacks;
        const errored = yield* updates.getState;
        assert.equal(errored.status, "error");
        assert.equal(errored.downloadedVersion, "1.2.4");

        // The Restart button shows whenever an update is downloaded, so
        // it has to work then too.
        const result = yield* updates.install;
        assert.isTrue(result.accepted);
        assert.equal(harness.installCount(), 1);
      }),
    ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });

  it.effect("brings the ready pill back when a later check finds the same update", () => {
    const harness = makeHarness();

    return Effect.scoped(
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;
        harness.emit("update-available", { version: "1.2.4" });
        harness.emit("update-downloaded", { version: "1.2.4" });
        harness.emit("error", new Error("something outside a check went wrong"));
        harness.emit("update-available", { version: "1.2.4" });
        yield* flushCallbacks;

        const state = yield* updates.getState;
        assert.equal(state.status, "downloaded");
        assert.equal(state.downloadedVersion, "1.2.4");
        assert.isNull(state.message);
      }),
    ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });

  it.effect("replaces a downloaded update when a newer release supersedes it", () => {
    const harness = makeHarness();

    return Effect.scoped(
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;

        harness.emit("update-available", { version: "1.2.4" });
        harness.emit("update-downloaded", { version: "1.2.4" });
        yield* flushCallbacks;
        assert.equal((yield* updates.getState).status, "downloaded");

        // A later poll finds a newer release while the restart is postponed;
        // the ready pill must move to it instead of advertising stale bits.
        harness.emit("update-available", { version: "1.2.5" });
        yield* flushCallbacks;

        const state = yield* updates.getState;
        assert.equal(state.status, "available");
        assert.equal(state.availableVersion, "1.2.5");
      }),
    ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });

  it.effect("keeps the ready pill steady when the downloaded update is still latest", () => {
    const harness = makeHarness();

    return Effect.scoped(
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;

        harness.emit("update-available", { version: "1.2.4" });
        harness.emit("update-downloaded", { version: "1.2.4" });
        yield* flushCallbacks;

        harness.emit("update-available", { version: "1.2.4" });
        yield* flushCallbacks;

        const state = yield* updates.getState;
        assert.equal(state.status, "downloaded");
        assert.equal(state.downloadedVersion, "1.2.4");
      }),
    ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });

  it.effect("clears a downloaded update the feed no longer offers", () => {
    const harness = makeHarness();

    return Effect.scoped(
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;

        harness.emit("update-available", { version: "1.2.4" });
        harness.emit("update-downloaded", { version: "1.2.4" });
        yield* flushCallbacks;

        // The release was pulled (a failed nightly's cleaned-up draft): the
        // stuck-forever pill from that state is the bug this guards against.
        harness.emit("update-not-available");
        yield* flushCallbacks;

        const state = yield* updates.getState;
        assert.equal(state.status, "up-to-date");
        assert.isNull(state.downloadedVersion);
      }),
    ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });

  it.effect("uses a dev-only preview update state without configuring the updater", () => {
    const harness = makeHarness({
      env: {
        VITE_DEV_SERVER_URL: "http://127.0.0.1:5733",
        THREADLINES_DESKTOP_PREVIEW_UPDATE_STATE: "available",
        THREADLINES_DESKTOP_PREVIEW_UPDATE_VERSION: "9.9.9",
      },
    });

    return Effect.scoped(
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;

        const state = yield* updates.getState;
        assert.equal(state.enabled, true);
        assert.equal(state.status, "available");
        assert.equal(state.availableVersion, "9.9.9");
        assert.equal(state.currentVersion, "1.2.3");
        assert.isNotNull(state.checkedAt);
        assert.deepEqual(harness.feedUrls(), []);
        assert.equal(harness.listenerCount(), 0);
        assert.equal(harness.checkCount(), 0);
        assert.equal(harness.sentStates.at(-1)?.status, "available");
      }),
    ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });

  it.effect("skips touching electronUpdater when auto-updates are disabled", () => {
    const harness = makeHarness({
      env: {
        THREADLINES_DISABLE_AUTO_UPDATE: "true",
      },
    });

    return Effect.scoped(
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;

        const state = yield* updates.getState;
        assert.equal(state.enabled, false);
        assert.equal(state.status, "disabled");
        assert.isNull(harness.logger());
        assert.deepEqual(harness.feedUrls(), []);
        assert.equal(harness.listenerCount(), 0);
      }),
    ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });

  it.effect("persists channel changes through the settings service", () => {
    const harness = makeHarness();

    return Effect.scoped(
      Effect.gen(function* () {
        const settings = yield* DesktopAppSettings.DesktopAppSettings;
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;

        const state = yield* updates.setChannel("nightly");
        const persistedSettings = yield* settings.get;

        assert.equal(state.channel, "nightly");
        assert.equal(persistedSettings.updateChannel, "nightly");
        assert.equal(persistedSettings.updateChannelConfiguredByUser, true);
      }),
    ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });

  it.effect("does not persist an unchanged update channel as a user preference", () => {
    const harness = makeHarness();

    return Effect.scoped(
      Effect.gen(function* () {
        const settings = yield* DesktopAppSettings.DesktopAppSettings;
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;

        const state = yield* updates.setChannel("latest");
        const persistedSettings = yield* settings.get;

        assert.equal(state.channel, "latest");
        assert.equal(persistedSettings.updateChannel, "latest");
        assert.equal(persistedSettings.updateChannelConfiguredByUser, false);
      }),
    ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });

  it.effect("fails channel changes with a typed error while a check is in progress", () =>
    Effect.gen(function* () {
      const checkStarted = yield* Deferred.make<void>();
      const releaseCheck = yield* Deferred.make<void>();
      const harness = makeHarness({
        checkForUpdates: Deferred.succeed(checkStarted, undefined).pipe(
          Effect.andThen(Deferred.await(releaseCheck)),
        ),
      });

      yield* Effect.scoped(
        Effect.gen(function* () {
          const updates = yield* DesktopUpdates.DesktopUpdates;
          yield* updates.configure;

          const checkFiber = yield* updates.check("manual").pipe(Effect.forkScoped);
          yield* Deferred.await(checkStarted);

          for (const action of ["download", "restart"] as const) {
            const result = yield* harness.remote({
              action,
              offerId: "previous",
              version: "1.2.4",
              requestId: "waiting",
            });
            assert.isTrue("deferredByCheck" in result && result.deferredByCheck);
          }
          assert.equal(harness.downloadCount(), 0);
          assert.equal(harness.installCount(), 0);
          const exit = yield* Effect.exit(updates.setChannel("nightly"));
          assert.equal(exit._tag, "Failure");
          if (exit._tag === "Failure") {
            const error = Cause.squash(exit.cause);
            assert.instanceOf(error, DesktopUpdates.DesktopUpdateActionInProgressError);
            assert.equal(error.action, "check");
          }

          yield* Deferred.succeed(releaseCheck, undefined);
          yield* Fiber.join(checkFiber);
        }),
      ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
    }),
  );

  it.effect(
    "persists electron-updater logs to desktop.trace.ndjson after configure finishes",
    () => {
      const TraceRecordLine = Schema.Struct({
        name: Schema.String,
        events: Schema.Array(
          Schema.Struct({
            name: Schema.String,
            attributes: Schema.Record(Schema.String, Schema.Unknown),
          }),
        ),
      });
      const decodeTraceRecordLine = Schema.decodeUnknownSync(
        Schema.fromJsonString(TraceRecordLine),
      );

      return Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const baseDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "threadlines-updater-log-trace-",
        });
        const harness = makeHarness({
          env: { THREADLINES_HOME: baseDir },
        });
        const observabilityLayer = DesktopObservability.layer.pipe(
          Layer.provideMerge(DesktopDataMigration.layer),
          Layer.provideMerge(harness.environmentLayer),
          Layer.provideMerge(NodeHttpClient.layerUndici),
        );

        const tracePath = yield* Effect.gen(function* () {
          const environment = yield* DesktopEnvironment.DesktopEnvironment;
          return environment.path.join(environment.logDir, "desktop.trace.ndjson");
        }).pipe(Effect.provide(harness.environmentLayer));

        yield* Effect.scoped(
          Effect.gen(function* () {
            const updates = yield* DesktopUpdates.DesktopUpdates;
            yield* updates.configure;

            const logger = harness.logger();
            assert.isNotNull(logger);
            logger?.info(
              "Redirect to https://release-assets.githubusercontent.com/file.zip?sig=secret-signature",
            );
            logger?.warn("Retrying after hiccup");
            logger?.error(
              "Cannot download differentially, fallback to full download: Request timed out",
            );

            // Also verify download progress logs again when progress resets during fallback.
            harness.emit("update-available", { version: "1.2.4" });
            harness.emit("download-progress", { percent: 33 });
            harness.emit("download-progress", { percent: 12 });
            harness.emit("download-progress", { percent: 25 });

            // Let the fire-and-forget logger and event effects run and close their spans before scope exit.
            for (let turn = 0; turn < 20; turn += 1) {
              yield* flushCallbacks;
            }
          }).pipe(Effect.provide(Layer.merge(harness.layer, observabilityLayer))),
        );

        const records = (yield* fileSystem.readFileString(tracePath))
          .trim()
          .split("\n")
          .filter((line) => line.length > 0)
          .map((line) => decodeTraceRecordLine(line));

        const updaterLogEvents = records
          .filter((record) => record.name === "desktop.updates.electronUpdaterLog")
          .flatMap((record) => record.events)
          .filter((event) => event.name === "electron updater log");

        assert.equal(updaterLogEvents.length, 3);
        assert.deepEqual(
          updaterLogEvents.map((event) => ({
            level: event.attributes["effect.logLevel"],
            message: event.attributes.updaterMessage,
          })),
          [
            {
              level: "INFO",
              message: "Redirect to https://release-assets.githubusercontent.com/file.zip",
            },
            {
              level: "WARN",
              message: "Retrying after hiccup",
            },
            {
              level: "ERROR",
              message:
                "Cannot download differentially, fallback to full download: Request timed out",
            },
          ],
        );

        const progressPercents = records
          .filter((record) => record.name === "desktop.updates.applyDownloadProgress")
          .flatMap((record) => record.events)
          .filter((event) => event.name === "download progress")
          .map((event) => event.attributes.percent);

        assert.deepEqual(progressPercents, [33, 12, 25]);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));
    },
  );
});
