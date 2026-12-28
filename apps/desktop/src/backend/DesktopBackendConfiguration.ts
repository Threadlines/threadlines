import { parsePersistedServerObservabilitySettings } from "@threadlines/shared/serverSettings";
import * as Context from "effect/Context";
import { randomUUIDv4 } from "@threadlines/shared/uuid";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";

import * as NetService from "@threadlines/shared/Net";

import * as DesktopAppSettings from "../settings/DesktopAppSettings.ts";
import * as DesktopControlServer from "../computerUse/DesktopControlServer.ts";
import { resolveHelperBinaryPath } from "../computerUse/NativeHelperSupervisor.ts";
import * as DesktopBackendManager from "./DesktopBackendManager.ts";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopObservability from "../app/DesktopObservability.ts";
import * as DesktopServerExposure from "./DesktopServerExposure.ts";
import * as DesktopShellEnvironment from "../shell/DesktopShellEnvironment.ts";
import * as ElectronProxy from "../electron/ElectronProxy.ts";
import {
  canBindDesktopBackendPort,
  desktopBackendPortProbeHosts,
  scanForDesktopBackendPort,
} from "./backendPort.ts";

export interface DesktopBackendConfigurationShape {
  readonly resolve: Effect.Effect<DesktopBackendManager.DesktopBackendStartConfig>;
}

export class DesktopBackendConfiguration extends Context.Service<
  DesktopBackendConfiguration,
  DesktopBackendConfigurationShape
>()("threadlines/desktop/BackendConfiguration") {}

interface BackendObservabilitySettings {
  readonly otlpTracesUrl: Option.Option<string>;
  readonly otlpMetricsUrl: Option.Option<string>;
}

const emptyBackendObservabilitySettings: BackendObservabilitySettings = {
  otlpTracesUrl: Option.none(),
  otlpMetricsUrl: Option.none(),
};

/** Built by scripts/build-macos-storage-measure.mjs. */
const STORAGE_MEASURE_HELPER = "threadlines-storage-measure";

/** Read by the server's downloadProxy.ts. */
const SYSTEM_PROXY_ENV_NAME = "THREADLINES_SYSTEM_PROXY";
/** Where most installs come from; the proxy is looked up for this address. */
const DOWNLOAD_PROBE_URL = "https://registry.npmjs.org/";

const DESKTOP_BACKEND_ENV_NAMES = [
  "APP_VERSION",
  "VITE_APP_VERSION",
  "THREADLINES_PORT",
  "THREADLINES_MODE",
  "THREADLINES_NO_BROWSER",
  "THREADLINES_HOST",
  "THREADLINES_APP_VERSION",
  "THREADLINES_DESKTOP_WS_URL",
  "THREADLINES_DESKTOP_LAN_ACCESS",
  "THREADLINES_DESKTOP_LAN_HOST",
  "THREADLINES_DESKTOP_HTTPS_ENDPOINTS",
  "THREADLINES_TAILSCALE_SERVE",
  "THREADLINES_TAILSCALE_SERVE_PORT",
  SYSTEM_PROXY_ENV_NAME,
  "BADCODE_PORT",
  "BADCODE_MODE",
  "BADCODE_NO_BROWSER",
  "BADCODE_HOST",
  "BADCODE_APP_VERSION",
  "BADCODE_DESKTOP_WS_URL",
  "BADCODE_DESKTOP_LAN_ACCESS",
  "BADCODE_DESKTOP_LAN_HOST",
  "BADCODE_DESKTOP_HTTPS_ENDPOINTS",
  "BADCODE_TAILSCALE_SERVE",
  "BADCODE_TAILSCALE_SERVE_PORT",
  "T3CODE_PORT",
  "T3CODE_MODE",
  "T3CODE_NO_BROWSER",
  "T3CODE_HOST",
  "T3CODE_APP_VERSION",
  "T3CODE_DESKTOP_WS_URL",
  "T3CODE_DESKTOP_LAN_ACCESS",
  "T3CODE_DESKTOP_LAN_HOST",
  "T3CODE_DESKTOP_HTTPS_ENDPOINTS",
  "T3CODE_TAILSCALE_SERVE",
  "T3CODE_TAILSCALE_SERVE_PORT",
] as const;

const backendChildEnvPatch = (): Record<string, string | undefined> =>
  Object.fromEntries(DESKTOP_BACKEND_ENV_NAMES.map((name) => [name, undefined]));

const { logInfo: logBackendConfigurationInfo, logWarning: logBackendConfigurationWarning } =
  DesktopObservability.makeComponentLogger("desktop-backend-configuration");

const readPersistedBackendObservabilitySettings: Effect.Effect<
  BackendObservabilitySettings,
  never,
  FileSystem.FileSystem | DesktopEnvironment.DesktopEnvironment
> = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const exists = yield* fileSystem
    .exists(environment.serverSettingsPath)
    .pipe(Effect.orElseSucceed(() => false));
  if (!exists) {
    return emptyBackendObservabilitySettings;
  }

  const raw = yield* fileSystem.readFileString(environment.serverSettingsPath).pipe(Effect.option);
  if (Option.isNone(raw)) {
    yield* logBackendConfigurationWarning(
      "failed to read persisted backend observability settings",
    );
    return emptyBackendObservabilitySettings;
  }

  const parsed = parsePersistedServerObservabilitySettings(raw.value);
  return {
    otlpTracesUrl: Option.fromNullishOr(parsed.otlpTracesUrl),
    otlpMetricsUrl: Option.fromNullishOr(parsed.otlpMetricsUrl),
  };
});

const getOrCreateBootstrapToken = Effect.fn("desktop.backendConfiguration.bootstrapToken")(
  function* (tokenRef: Ref.Ref<Option.Option<string>>) {
    const existing = yield* Ref.get(tokenRef);
    if (Option.isSome(existing)) {
      return existing.value;
    }

    let token = "";
    while (token.length < 48) {
      token += (yield* randomUUIDv4).replace(/-/g, "");
    }
    token = token.slice(0, 48);
    yield* Ref.set(tokenRef, Option.some(token));
    return token;
  },
);

/**
 * Re-checks the stored backend port before every (re)start.
 *
 * The bootstrap scan probes a port and binds it moments later, so a second
 * instance starting at the same time can win the port in between. Without this
 * the restart loop would retry the same dead port forever, because the port was
 * chosen once and then treated as settled.
 *
 * Only a scanned port may be moved. An explicitly configured port is the user's
 * instruction, so it is left alone and its bind failure stays visible.
 */
const ensureBackendPortIsBindable = Effect.fn(
  "desktop.backendConfiguration.ensureBackendPortIsBindable",
)(function* (): Effect.fn.Return<
  void,
  never,
  | DesktopAppSettings.DesktopAppSettings
  | DesktopServerExposure.DesktopServerExposure
  | NetService.NetService
> {
  const serverExposure = yield* DesktopServerExposure.DesktopServerExposure;
  const current = yield* serverExposure.backendConfig;
  if (!current.portSelectedByScan) {
    return;
  }

  const desktopSettings = yield* DesktopAppSettings.DesktopAppSettings;
  const settings = yield* desktopSettings.get;
  const probeHosts = desktopBackendPortProbeHosts(settings.serverExposureMode);
  if (yield* canBindDesktopBackendPort({ port: current.port, probeHosts })) {
    return;
  }

  const rescanned = yield* scanForDesktopBackendPort({ probeHosts }).pipe(Effect.option);
  if (Option.isNone(rescanned)) {
    yield* logBackendConfigurationWarning(
      "backend port is no longer available and no replacement port could be found",
      { port: current.port },
    );
    return;
  }

  yield* serverExposure.configureFromSettings({ port: rescanned.value, selectedByScan: true });
  yield* logBackendConfigurationInfo(
    "selected a new backend port after the previous one was taken",
    {
      previousPort: current.port,
      port: rescanned.value,
    },
  );
});

const resolveBackendStartConfig = Effect.fn("desktop.backendConfiguration.resolveStartConfig")(
  function* (input: {
    readonly bootstrapToken: string;
    readonly launchId: string;
    readonly observabilitySettings: BackendObservabilitySettings;
    /** The desktop already read the user's shell environment, which the backend inherits. */
    readonly shellEnvironmentPrepared: boolean;
    readonly desktopControl?: DesktopControlServer.DesktopControlEndpointInfo | undefined;
    readonly systemProxy: string | undefined;
  }): Effect.fn.Return<
    DesktopBackendManager.DesktopBackendStartConfig,
    never,
    DesktopEnvironment.DesktopEnvironment | DesktopServerExposure.DesktopServerExposure
  > {
    const environment = yield* DesktopEnvironment.DesktopEnvironment;
    const serverExposure = yield* DesktopServerExposure.DesktopServerExposure;
    const backendExposure = yield* serverExposure.backendConfig;
    const storageMeasureHelperPath =
      environment.platform === "darwin"
        ? resolveHelperBinaryPath(STORAGE_MEASURE_HELPER, {
            resourcesPath: environment.resourcesPath,
          })
        : null;

    return {
      executablePath: process.execPath,
      entryPath: environment.backendEntryPath,
      cwd: environment.backendCwd,
      env: {
        ...backendChildEnvPatch(),
        ELECTRON_RUN_AS_NODE: "1",
        APP_VERSION: environment.appVersion,
        THREADLINES_APP_VERSION: environment.appVersion,
        ...(input.systemProxy !== undefined ? { [SYSTEM_PROXY_ENV_NAME]: input.systemProxy } : {}),
      },
      bootstrap: {
        mode: "desktop",
        noBrowser: true,
        port: backendExposure.port,
        threadlinesHome: environment.baseDir,
        host: backendExposure.bindHost,
        desktopBootstrapToken: input.bootstrapToken,
        desktopLaunchId: input.launchId,
        appVersion: environment.appVersion,
        tailscaleServeEnabled: backendExposure.tailscaleServeEnabled,
        tailscaleServePort: backendExposure.tailscaleServePort,
        ...(input.shellEnvironmentPrepared ? { shellEnvironmentPrepared: true } : {}),
        ...(input.desktopControl !== undefined
          ? {
              desktopControlUrl: input.desktopControl.url,
              desktopControlToken: input.desktopControl.token,
              ...(input.desktopControl.windowsAppInspection ? { windowsAppInspection: true } : {}),
              ...(input.desktopControl.windowsAppLaunch ? { windowsAppLaunch: true } : {}),
              ...(input.desktopControl.windowsForegroundControl
                ? { windowsForegroundControl: true }
                : {}),
              ...(input.desktopControl.windowsAppInteraction
                ? { windowsAppInteraction: true }
                : {}),
            }
          : {}),
        ...(storageMeasureHelperPath !== null ? { storageMeasureHelperPath } : {}),
        ...Option.match(input.observabilitySettings.otlpTracesUrl, {
          onNone: () => ({}),
          onSome: (otlpTracesUrl) => ({ otlpTracesUrl }),
        }),
        ...Option.match(input.observabilitySettings.otlpMetricsUrl, {
          onNone: () => ({}),
          onSome: (otlpMetricsUrl) => ({ otlpMetricsUrl }),
        }),
      },
      httpBaseUrl: backendExposure.httpBaseUrl,
      captureOutput: true,
    };
  },
);

export const layer = Layer.effect(
  DesktopBackendConfiguration,
  Effect.gen(function* () {
    const environment = yield* DesktopEnvironment.DesktopEnvironment;
    const fileSystem = yield* FileSystem.FileSystem;
    const serverExposure = yield* DesktopServerExposure.DesktopServerExposure;
    const desktopSettings = yield* DesktopAppSettings.DesktopAppSettings;
    const net = yield* NetService.NetService;
    const shellEnvironment = yield* DesktopShellEnvironment.DesktopShellEnvironment;
    const desktopControl = yield* Effect.serviceOption(DesktopControlServer.DesktopControlServer);
    const electronProxy = yield* Effect.serviceOption(ElectronProxy.ElectronProxy);
    const tokenRef = yield* Ref.make(Option.none<string>());

    /** Windows only: programs there don't get the system's proxy from their environment. */
    const readSystemProxy = Effect.gen(function* () {
      if (environment.platform !== "win32" || Option.isNone(electronProxy)) return undefined;
      const rule = yield* electronProxy.value.resolve(DOWNLOAD_PROBE_URL);
      return Option.isSome(rule) ? ElectronProxy.proxyUrlFromRule(rule.value) : undefined;
    });

    return DesktopBackendConfiguration.of({
      resolve: Effect.gen(function* () {
        yield* ensureBackendPortIsBindable().pipe(
          Effect.provideService(DesktopAppSettings.DesktopAppSettings, desktopSettings),
          Effect.provideService(DesktopServerExposure.DesktopServerExposure, serverExposure),
          Effect.provideService(NetService.NetService, net),
        );
        const bootstrapToken = yield* getOrCreateBootstrapToken(tokenRef);
        // Fresh per start attempt: the readiness probe must recognize this
        // exact spawn, not a previous backend of ours nor an unrelated server
        // that answers on the same port.
        const launchId = yield* randomUUIDv4;
        const observabilitySettings = yield* readPersistedBackendObservabilitySettings.pipe(
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(DesktopEnvironment.DesktopEnvironment, environment),
        );
        const controlEndpoint = Option.isSome(desktopControl)
          ? yield* desktopControl.value.endpoint
          : undefined;
        return yield* resolveBackendStartConfig({
          bootstrapToken,
          launchId,
          observabilitySettings,
          shellEnvironmentPrepared: yield* shellEnvironment.prepared,
          desktopControl: controlEndpoint,
          systemProxy: yield* readSystemProxy,
        }).pipe(
          Effect.provideService(DesktopEnvironment.DesktopEnvironment, environment),
          Effect.provideService(DesktopServerExposure.DesktopServerExposure, serverExposure),
        );
      }).pipe(Effect.withSpan("desktop.backendConfiguration.resolve")),
    });
  }),
);
