import * as NodeHttpClient from "@effect/platform-node/NodeHttpClient";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { ChildProcessSpawner } from "effect/process";

import * as NetService from "@threadlines/shared/Net";

import * as DesktopAppSettings from "../settings/DesktopAppSettings.ts";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopBackendConfiguration from "./DesktopBackendConfiguration.ts";
import * as DesktopConfig from "../app/DesktopConfig.ts";
import * as DesktopServerExposure from "./DesktopServerExposure.ts";
import * as DesktopShellEnvironment from "../shell/DesktopShellEnvironment.ts";
import * as ElectronProxy from "../electron/ElectronProxy.ts";

/** An explicitly configured port: the backend must never move it. */
const serverExposureLayer = Layer.succeed(DesktopServerExposure.DesktopServerExposure, {
  getState: Effect.die("unexpected getState"),
  backendConfig: Effect.succeed({
    port: 4888,
    bindHost: "0.0.0.0",
    httpBaseUrl: new URL("http://127.0.0.1:4888"),
    portSelectedByScan: false,
    tailscaleServeEnabled: true,
    tailscaleServePort: 8443,
  }),
  configureFromSettings: () => Effect.die("unexpected configureFromSettings"),
  setMode: () => Effect.die("unexpected setMode"),
  setTailscaleServeEnabled: () => Effect.die("unexpected setTailscaleServeEnabled"),
  getAdvertisedEndpoints: Effect.succeed([]),
} satisfies DesktopServerExposure.DesktopServerExposureShape);

const makeNetLayer = (
  occupiedPorts: readonly number[] = [],
  listenerPorts: readonly number[] = [],
) => {
  const occupied = new Set(occupiedPorts);
  const listeners = new Set(listenerPorts);
  return Layer.succeed(NetService.NetService, {
    canListenOnHost: (port: number) => Effect.succeed(!occupied.has(port)),
    hasActiveListener: (port: number) => Effect.succeed(listeners.has(port)),
    isPortAvailableOnLoopback: () => Effect.die("unexpected isPortAvailableOnLoopback"),
    reserveLoopbackPort: () => Effect.die("unexpected reserveLoopbackPort"),
    findAvailablePort: () => Effect.die("unexpected findAvailablePort"),
  } satisfies NetService.NetServiceShape);
};

// The exposure service constructs a spawner and an HTTP client for endpoint
// discovery, which these tests never reach.
const unusedSpawnerLayer = Layer.succeed(
  ChildProcessSpawner.ChildProcessSpawner,
  ChildProcessSpawner.make(() => Effect.die("unexpected spawn")),
);

function makeEnvironmentLayer(
  baseDir: string,
  options?: {
    readonly isPackaged?: boolean;
    readonly devServerUrl?: string;
    readonly resourcesPath?: string;
    readonly platform?: NodeJS.Platform;
  },
) {
  return DesktopEnvironment.layer({
    dirname: "/repo/apps/desktop/src",
    homeDirectory: baseDir,
    platform: options?.platform ?? "darwin",
    processArch: "x64",
    appVersion: "1.2.3",
    appPath: "/repo",
    isPackaged: options?.isPackaged ?? true,
    resourcesPath: options?.resourcesPath ?? "/missing/resources",
    runningUnderArm64Translation: false,
  }).pipe(
    Layer.provide(
      Layer.mergeAll(
        NodeServices.layer,
        DesktopConfig.layerTest({
          THREADLINES_HOME: baseDir,
          T3CODE_PORT: "9999",
          T3CODE_MODE: "desktop",
          T3CODE_DESKTOP_LAN_HOST: "192.168.1.50",
          VITE_DEV_SERVER_URL: options?.devServerUrl,
        }),
      ),
    ),
  );
}

const shellEnvironmentLayer = (prepared: boolean) =>
  Layer.succeed(DesktopShellEnvironment.DesktopShellEnvironment, {
    installIntoProcess: Effect.void,
    prepared: Effect.succeed(prepared),
  });

const withHarness = <A, E, R>(
  effect: Effect.Effect<
    A,
    E,
    | R
    | DesktopEnvironment.DesktopEnvironment
    | FileSystem.FileSystem
    | DesktopBackendConfiguration.DesktopBackendConfiguration
  >,
  options?: {
    readonly occupiedPorts?: readonly number[];
    readonly shellEnvironmentPrepared?: boolean;
    readonly resourcesPath?: string;
    readonly platform?: NodeJS.Platform;
    /** What the system's proxy settings answer; absent, there is nothing to ask. */
    readonly proxyRule?: string;
  },
) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const baseDir = yield* fileSystem.makeTempDirectoryScoped({
      prefix: "t3-desktop-backend-config-test-",
    });

    return yield* effect.pipe(
      Effect.provide(
        DesktopBackendConfiguration.layer.pipe(
          Layer.provideMerge(serverExposureLayer),
          Layer.provideMerge(DesktopAppSettings.layerTest()),
          Layer.provideMerge(makeNetLayer(options?.occupiedPorts)),
          Layer.provideMerge(shellEnvironmentLayer(options?.shellEnvironmentPrepared ?? true)),
          Layer.provideMerge(makeEnvironmentLayer(baseDir, options)),
          Layer.provideMerge(
            options?.proxyRule === undefined
              ? Layer.empty
              : Layer.succeed(ElectronProxy.ElectronProxy, {
                  resolve: () => Effect.succeed(Option.some(options.proxyRule!)),
                }),
          ),
        ),
      ),
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

/**
 * The real exposure service, so a re-selected port has to travel through the
 * advertised state and the httpBaseUrl the window loads.
 */
const withLiveExposureHarness = <A, E, R>(
  input: {
    readonly occupiedPorts: readonly number[];
    readonly listenerPorts?: readonly number[];
  },
  effect: Effect.Effect<
    A,
    E,
    | R
    | FileSystem.FileSystem
    | DesktopBackendConfiguration.DesktopBackendConfiguration
    | DesktopServerExposure.DesktopServerExposure
  >,
) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const baseDir = yield* fileSystem.makeTempDirectoryScoped({
      prefix: "t3-desktop-backend-port-test-",
    });

    const exposureLayer = DesktopServerExposure.layer.pipe(
      Layer.provideMerge(
        Layer.succeed(DesktopServerExposure.DesktopNetworkInterfacesService, {
          read: Effect.succeed({}),
        }),
      ),
      Layer.provideMerge(DesktopAppSettings.layerTest()),
      Layer.provideMerge(NodeHttpClient.layerUndici),
      Layer.provideMerge(unusedSpawnerLayer),
      Layer.provideMerge(DesktopConfig.layerTest({ THREADLINES_HOME: baseDir })),
    );

    return yield* effect.pipe(
      Effect.provide(
        DesktopBackendConfiguration.layer.pipe(
          Layer.provideMerge(exposureLayer),
          Layer.provideMerge(makeNetLayer(input.occupiedPorts, input.listenerPorts)),
          Layer.provideMerge(shellEnvironmentLayer(true)),
          Layer.provideMerge(makeEnvironmentLayer(baseDir)),
        ),
      ),
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

describe("DesktopBackendConfiguration", () => {
  it.effect("resolves backend start config with a stable scoped bootstrap token", () =>
    withHarness(
      Effect.gen(function* () {
        const environment = yield* DesktopEnvironment.DesktopEnvironment;
        const configuration = yield* DesktopBackendConfiguration.DesktopBackendConfiguration;

        const first = yield* configuration.resolve;
        const second = yield* configuration.resolve;

        assert.equal(first.executablePath, process.execPath);
        assert.equal(first.entryPath, environment.backendEntryPath);
        assert.equal(first.cwd, environment.backendCwd);
        assert.equal(first.captureOutput, true);
        assert.equal(first.env.ELECTRON_RUN_AS_NODE, "1");
        assert.match(first.bootstrap.desktopBootstrapToken, /^[0-9a-f]{48}$/i);
        assert.equal(second.bootstrap.desktopBootstrapToken, first.bootstrap.desktopBootstrapToken);
        assert.equal(first.bootstrap.shellEnvironmentPrepared, true);
      }),
    ),
  );

  it.effect("tells the server which proxy Windows is set to use", () =>
    Effect.gen(function* () {
      const proxyGiven = (proxyRule: string, platform: NodeJS.Platform = "win32") =>
        withHarness(
          Effect.gen(function* () {
            const configuration = yield* DesktopBackendConfiguration.DesktopBackendConfiguration;
            return (yield* configuration.resolve).env.THREADLINES_SYSTEM_PROXY;
          }),
          { proxyRule, platform },
        );
      assert.equal(yield* proxyGiven("PROXY proxy.corp:8080; DIRECT"), "http://proxy.corp:8080");
      assert.equal(yield* proxyGiven("DIRECT"), undefined);
      assert.equal(yield* proxyGiven("SOCKS5 proxy.corp:1080"), undefined);
      assert.equal(yield* proxyGiven("PROXY proxy.corp:8080", "darwin"), undefined);
    }),
  );

  it.effect("keeps the selected backend port while it is still bindable", () =>
    withLiveExposureHarness(
      { occupiedPorts: [] },
      Effect.gen(function* () {
        const serverExposure = yield* DesktopServerExposure.DesktopServerExposure;
        const configuration = yield* DesktopBackendConfiguration.DesktopBackendConfiguration;
        yield* serverExposure.configureFromSettings({ port: 3775, selectedByScan: true });

        const config = yield* configuration.resolve;

        assert.equal(config.bootstrap.port, 3775);
        assert.equal(config.httpBaseUrl.href, "http://127.0.0.1:3775/");
        assert.equal((yield* serverExposure.backendConfig).port, 3775);
      }),
    ),
  );

  it.effect("re-selects a scanned backend port that was taken while the backend was down", () =>
    withLiveExposureHarness(
      { occupiedPorts: [3773, 3774] },
      Effect.gen(function* () {
        const serverExposure = yield* DesktopServerExposure.DesktopServerExposure;
        const configuration = yield* DesktopBackendConfiguration.DesktopBackendConfiguration;
        yield* serverExposure.configureFromSettings({ port: 3774, selectedByScan: true });

        const config = yield* configuration.resolve;

        assert.equal(config.bootstrap.port, 3775);
        assert.equal(config.httpBaseUrl.href, "http://127.0.0.1:3775/");
        const backendConfig = yield* serverExposure.backendConfig;
        assert.equal(backendConfig.port, 3775);
        assert.equal(backendConfig.httpBaseUrl.href, "http://127.0.0.1:3775/");
      }),
    ),
  );

  it.effect("moves off a bindable port when another server is already answering on it", () =>
    // The T3 Code collision: a sibling app listening on the wildcard address
    // leaves 127.0.0.1 bindable (BSD SO_REUSEADDR semantics) but still owns
    // the port's loopback traffic, so bindability alone must not keep it.
    withLiveExposureHarness(
      { occupiedPorts: [], listenerPorts: [3773] },
      Effect.gen(function* () {
        const serverExposure = yield* DesktopServerExposure.DesktopServerExposure;
        const configuration = yield* DesktopBackendConfiguration.DesktopBackendConfiguration;
        yield* serverExposure.configureFromSettings({ port: 3773, selectedByScan: true });

        const config = yield* configuration.resolve;

        assert.equal(config.bootstrap.port, 3774);
        assert.equal(config.httpBaseUrl.href, "http://127.0.0.1:3774/");
        assert.equal((yield* serverExposure.backendConfig).port, 3774);
      }),
    ),
  );

  it.effect("never moves an explicitly configured backend port, even when it is taken", () =>
    withHarness(
      Effect.gen(function* () {
        const configuration = yield* DesktopBackendConfiguration.DesktopBackendConfiguration;
        const config = yield* configuration.resolve;

        assert.equal(config.bootstrap.port, 4888);
        assert.equal(config.httpBaseUrl.href, "http://127.0.0.1:4888/");
      }),
      { occupiedPorts: [4888] },
    ),
  );
});
