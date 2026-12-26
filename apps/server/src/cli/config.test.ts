// @effect-diagnostics nodeBuiltinImport:off
import NodeOS from "node:os";
import * as NFS from "node:fs";

import { expect, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import {
  DesktopBackendBootstrap,
  type DesktopBackendBootstrap as DesktopBackendBootstrapValue,
} from "@threadlines/contracts";
import * as NetService from "@threadlines/shared/Net";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { deriveServerPaths } from "../config.ts";
import { resolveServerConfig } from "./config.ts";
import packageJson from "../../package.json" with { type: "json" };

const encodeDesktopBootstrap = Schema.encodeEffect(Schema.fromJsonString(DesktopBackendBootstrap));

const makeDesktopBootstrap = (
  overrides: Partial<DesktopBackendBootstrapValue> = {},
): DesktopBackendBootstrapValue => ({
  mode: "desktop",
  noBrowser: true,
  port: 4888,
  threadlinesHome: "/tmp/threadlines-bootstrap-home",
  host: "127.0.0.1",
  desktopBootstrapToken: "desktop-bootstrap-token",
  tailscaleServeEnabled: false,
  tailscaleServePort: 443,
  ...overrides,
});

function closeSyncIgnoringAlreadyClosed(fd: number): void {
  try {
    NFS.closeSync(fd);
  } catch (error) {
    if (!(error instanceof Error) || !("code" in error) || error.code !== "EBADF") {
      throw error;
    }
  }
}

it.layer(NodeServices.layer)("cli config resolution", (it) => {
  const openBootstrapFd = Effect.fn(function* (payload: DesktopBackendBootstrapValue) {
    const fs = yield* FileSystem.FileSystem;
    const filePath = yield* fs.makeTempFileScoped({
      prefix: "threadlines-bootstrap-",
      suffix: ".ndjson",
    });
    const encoded = yield* encodeDesktopBootstrap(payload);
    yield* fs.writeFileString(filePath, `${encoded}\n`);
    if (process.platform === "win32") {
      return yield* Effect.sync(() => NFS.openSync(filePath, "r"));
    }
    return yield* Effect.acquireRelease(
      Effect.sync(() => NFS.openSync(filePath, "r")),
      (fd) => Effect.sync(() => closeSyncIgnoringAlreadyClosed(fd)),
    );
  });

  it.effect("prefers THREADLINES env aliases over BadCode and legacy T3Code env values", () =>
    Effect.gen(function* () {
      const { join } = yield* Path.Path;
      const threadlinesBaseDir = join(NodeOS.tmpdir(), "threadlines-cli-config-env-base");
      const resolved = yield* resolveServerConfig(
        {
          mode: Option.none(),
          port: Option.none(),
          host: Option.none(),
          baseDir: Option.none(),
          cwd: Option.none(),
          devUrl: Option.none(),
          noBrowser: Option.none(),
          bootstrapFd: Option.none(),
          autoBootstrapProjectFromCwd: Option.none(),
          logWebSocketEvents: Option.none(),
          tailscaleServeEnabled: Option.none(),
          tailscaleServePort: Option.none(),
        },
        Option.none(),
        { resolveDevAppVersion: () => undefined },
      ).pipe(
        Effect.provide(
          Layer.mergeAll(
            ConfigProvider.layer(
              ConfigProvider.fromEnv({
                env: {
                  THREADLINES_MODE: "desktop",
                  THREADLINES_APP_VERSION: "1.2.3",
                  THREADLINES_PORT: "5888",
                  THREADLINES_HOME: threadlinesBaseDir,
                  THREADLINES_NO_BROWSER: "true",
                  THREADLINES_OTLP_SERVICE_NAME: "threadlines-dev",
                  BADCODE_MODE: "desktop",
                  BADCODE_APP_VERSION: "1.2.2",
                  BADCODE_PORT: "4888",
                  BADCODE_HOME: join(NodeOS.tmpdir(), "threadlines-cli-config-env-base"),
                  BADCODE_NO_BROWSER: "true",
                  BADCODE_OTLP_SERVICE_NAME: "compat-service",
                  T3CODE_MODE: "web",
                  T3CODE_APP_VERSION: "1.2.1",
                  T3CODE_PORT: "4001",
                  T3CODE_NO_BROWSER: "false",
                  T3CODE_OTLP_SERVICE_NAME: "t3-server",
                },
              }),
            ),
            NetService.layer,
          ),
        ),
      );

      expect(resolved).toMatchObject({
        appVersion: "1.2.3",
        otlpServiceName: "threadlines-dev",
        mode: "desktop",
        port: 5888,
        baseDir: threadlinesBaseDir,
        noBrowser: true,
      });
    }),
  );

  it.effect("preserves explicit false CLI boolean flags over env and bootstrap values", () =>
    Effect.gen(function* () {
      const { join } = yield* Path.Path;
      const baseDir = join(NodeOS.tmpdir(), "threadlines-cli-config-false-flags");
      const fd = yield* openBootstrapFd(
        makeDesktopBootstrap({
          noBrowser: true,
          tailscaleServeEnabled: false,
          tailscaleServePort: 443,
        }),
      );

      const resolved = yield* resolveServerConfig(
        {
          mode: Option.some("web"),
          port: Option.some(8788),
          host: Option.some("127.0.0.1"),
          baseDir: Option.some(baseDir),
          cwd: Option.none(),
          devUrl: Option.some(new URL("http://127.0.0.1:4173")),
          noBrowser: Option.some(false),
          bootstrapFd: Option.none(),
          autoBootstrapProjectFromCwd: Option.some(false),
          logWebSocketEvents: Option.some(false),
          tailscaleServeEnabled: Option.none(),
          tailscaleServePort: Option.none(),
        },
        Option.none(),
        { resolveDevAppVersion: () => undefined },
      ).pipe(
        Effect.provide(
          Layer.mergeAll(
            ConfigProvider.layer(
              ConfigProvider.fromEnv({
                env: {
                  T3CODE_BOOTSTRAP_FD: String(fd),
                  T3CODE_NO_BROWSER: "true",
                  T3CODE_AUTO_BOOTSTRAP_PROJECT_FROM_CWD: "true",
                  T3CODE_LOG_WS_EVENTS: "true",
                },
              }),
            ),
            NetService.layer,
          ),
        ),
      );

      expect(resolved).toMatchObject({
        mode: "web",
        port: 8788,
        baseDir,
        host: "127.0.0.1",
        devUrl: new URL("http://127.0.0.1:4173"),
        noBrowser: false,
        desktopBootstrapToken: "desktop-bootstrap-token",
        autoBootstrapProjectFromCwd: false,
        logWebSocketEvents: false,
        tailscaleServeEnabled: false,
        tailscaleServePort: 443,
      });
    }),
  );

  it.effect("applies flag then env precedence over bootstrap envelope values", () =>
    Effect.gen(function* () {
      const { join } = yield* Path.Path;
      const baseDir = join(NodeOS.tmpdir(), "threadlines-cli-config-env-wins");
      const fd = yield* openBootstrapFd(
        makeDesktopBootstrap({
          port: 4888,
          host: "127.0.0.2",
          threadlinesHome: "/tmp/threadlines-bootstrap-home",
          noBrowser: false,
          desktopBootstrapToken: "desktop-token",
          tailscaleServeEnabled: false,
          tailscaleServePort: 443,
        }),
      );

      const resolved = yield* resolveServerConfig(
        {
          mode: Option.none(),
          port: Option.some(8788),
          host: Option.some("127.0.0.1"),
          baseDir: Option.none(),
          cwd: Option.none(),
          devUrl: Option.some(new URL("http://127.0.0.1:4173")),
          noBrowser: Option.none(),
          bootstrapFd: Option.none(),
          autoBootstrapProjectFromCwd: Option.none(),
          logWebSocketEvents: Option.none(),
          tailscaleServeEnabled: Option.none(),
          tailscaleServePort: Option.none(),
        },
        Option.some("Debug"),
        { resolveDevAppVersion: () => undefined },
      ).pipe(
        Effect.provide(
          Layer.mergeAll(
            ConfigProvider.layer(
              ConfigProvider.fromEnv({
                env: {
                  T3CODE_MODE: "web",
                  T3CODE_BOOTSTRAP_FD: String(fd),
                  BADCODE_HOME: baseDir,
                  T3CODE_NO_BROWSER: "true",
                  T3CODE_AUTO_BOOTSTRAP_PROJECT_FROM_CWD: "true",
                  T3CODE_LOG_WS_EVENTS: "true",
                },
              }),
            ),
            NetService.layer,
          ),
        ),
      );

      expect(resolved).toMatchObject({
        logLevel: "Debug",
        mode: "web",
        port: 8788,
        baseDir,
        host: "127.0.0.1",
        devUrl: new URL("http://127.0.0.1:4173"),
        noBrowser: true,
        desktopBootstrapToken: "desktop-token",
        autoBootstrapProjectFromCwd: true,
        logWebSocketEvents: true,
        tailscaleServeEnabled: false,
        tailscaleServePort: 443,
      });
    }),
  );

  it.effect("falls back to persisted observability settings when env vars are absent", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({
        prefix: "threadlines-cli-config-settings-",
      });
      const derivedPaths = yield* deriveServerPaths(baseDir, undefined);
      yield* fs.makeDirectory(path.dirname(derivedPaths.settingsPath), { recursive: true });
      yield* fs.writeFileString(
        derivedPaths.settingsPath,
        // @effect-diagnostics-next-line preferSchemaOverJson:off
        `${JSON.stringify({
          observability: {
            otlpTracesUrl: "http://localhost:4318/v1/traces",
            otlpMetricsUrl: "http://localhost:4318/v1/metrics",
          },
        })}\n`,
      );

      const resolved = yield* resolveServerConfig(
        {
          mode: Option.some("desktop"),
          port: Option.some(4888),
          host: Option.none(),
          baseDir: Option.some(baseDir),
          cwd: Option.none(),
          devUrl: Option.none(),
          noBrowser: Option.none(),
          bootstrapFd: Option.none(),
          autoBootstrapProjectFromCwd: Option.none(),
          logWebSocketEvents: Option.none(),
          tailscaleServeEnabled: Option.none(),
          tailscaleServePort: Option.none(),
        },
        Option.none(),
        { resolveDevAppVersion: () => undefined },
      ).pipe(
        Effect.provide(
          Layer.mergeAll(
            ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} })),
            NetService.layer,
          ),
        ),
      );

      expect(resolved.otlpTracesUrl).toBe("http://localhost:4318/v1/traces");
      expect(resolved.otlpMetricsUrl).toBe("http://localhost:4318/v1/metrics");
    }),
  );

  it.effect("forces noBrowser and disables auto-bootstrap for headless startup presentation", () =>
    Effect.gen(function* () {
      const { join } = yield* Path.Path;
      const baseDir = join(NodeOS.tmpdir(), "threadlines-cli-config-headless-base");

      const resolved = yield* resolveServerConfig(
        {
          mode: Option.some("web"),
          port: Option.some(3773),
          host: Option.none(),
          baseDir: Option.some(baseDir),
          cwd: Option.none(),
          devUrl: Option.none(),
          noBrowser: Option.none(),
          bootstrapFd: Option.none(),
          autoBootstrapProjectFromCwd: Option.none(),
          logWebSocketEvents: Option.none(),
          tailscaleServeEnabled: Option.none(),
          tailscaleServePort: Option.none(),
        },
        Option.none(),
        {
          startupPresentation: "headless",
          resolveDevAppVersion: () => undefined,
        },
      ).pipe(
        Effect.provide(
          Layer.mergeAll(
            ConfigProvider.layer(
              ConfigProvider.fromEnv({
                env: {
                  T3CODE_NO_BROWSER: "false",
                  T3CODE_AUTO_BOOTSTRAP_PROJECT_FROM_CWD: "true",
                },
              }),
            ),
            NetService.layer,
          ),
        ),
      );

      expect(resolved).toMatchObject({
        mode: "web",
        port: 3773,
        baseDir,
        host: undefined,
        noBrowser: true,
        startupPresentation: "headless",
        autoBootstrapProjectFromCwd: false,
      });
    }),
  );

  it.effect("binds loopback by default for local browser startups", () =>
    Effect.gen(function* () {
      const { join } = yield* Path.Path;
      const baseDir = join(NodeOS.tmpdir(), "threadlines-cli-config-loopback-base");

      const resolved = yield* resolveServerConfig(
        {
          mode: Option.some("web"),
          port: Option.some(3773),
          host: Option.none(),
          baseDir: Option.some(baseDir),
          cwd: Option.none(),
          devUrl: Option.none(),
          noBrowser: Option.none(),
          bootstrapFd: Option.none(),
          autoBootstrapProjectFromCwd: Option.none(),
          logWebSocketEvents: Option.none(),
          tailscaleServeEnabled: Option.none(),
          tailscaleServePort: Option.none(),
        },
        Option.none(),
        {
          resolveDevAppVersion: () => undefined,
        },
      ).pipe(
        Effect.provide(
          Layer.mergeAll(
            ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} })),
            NetService.layer,
          ),
        ),
      );

      expect(resolved.host).toBe("127.0.0.1");
      expect(resolved.startupPresentation).toBe("browser");
    }),
  );

  it.effect("versions dev servers from the checkout release resolver", () =>
    Effect.gen(function* () {
      const { join } = yield* Path.Path;
      const baseDir = join(NodeOS.tmpdir(), "threadlines-cli-config-dev-version");
      const emptyFlags = {
        mode: Option.none(),
        port: Option.none(),
        host: Option.none(),
        baseDir: Option.none(),
        cwd: Option.none(),
        devUrl: Option.none(),
        noBrowser: Option.none(),
        bootstrapFd: Option.none(),
        autoBootstrapProjectFromCwd: Option.none(),
        logWebSocketEvents: Option.none(),
        tailscaleServeEnabled: Option.none(),
        tailscaleServePort: Option.none(),
      };
      const resolveWith = (env: Record<string, string>) =>
        resolveServerConfig(emptyFlags, Option.none(), {
          resolveDevAppVersion: () => "9.9.9-nightly.1",
        }).pipe(
          Effect.provide(
            Layer.mergeAll(
              ConfigProvider.layer(
                ConfigProvider.fromEnv({ env: { THREADLINES_HOME: baseDir, ...env } }),
              ),
              NetService.layer,
            ),
          ),
        );

      const devServer = yield* resolveWith({ VITE_DEV_SERVER_URL: "http://127.0.0.1:5173" });
      expect(devServer.appVersion).toBe("9.9.9-nightly.1");

      const explicitVersion = yield* resolveWith({
        VITE_DEV_SERVER_URL: "http://127.0.0.1:5173",
        THREADLINES_APP_VERSION: "1.2.3",
      });
      expect(explicitVersion.appVersion).toBe("1.2.3");

      const productionServer = yield* resolveWith({});
      expect(productionServer.appVersion).toBe(packageJson.version);

      // A bare APP_VERSION belongs to whatever tool happens to set it, so the
      // server must ignore it rather than report someone else's version.
      const genericVersion = yield* resolveWith({ APP_VERSION: "6.6.6" });
      expect(genericVersion.appVersion).toBe(packageJson.version);
    }),
  );
});
