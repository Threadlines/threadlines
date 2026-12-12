import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";

import type { autoUpdater as ElectronAutoUpdater } from "electron-updater";

type AutoUpdater = typeof ElectronAutoUpdater;

/**
 * Finds `autoUpdater` on a loaded electron-updater module. The package is
 * CommonJS and defines `autoUpdater` with a getter that Node cannot detect as
 * a named export, so a dynamic import carries it only on the default export.
 * A loader that maps CommonJS exports to names carries it by name.
 */
export const autoUpdaterFrom = <Updater>(module: {
  readonly autoUpdater?: Updater;
  readonly default?: { readonly autoUpdater?: Updater };
}): Updater => {
  const autoUpdater = module.autoUpdater ?? module.default?.autoUpdater;
  if (autoUpdater === undefined) {
    throw new Error("electron-updater did not export autoUpdater.");
  }
  return autoUpdater;
};

export const DEFAULT_UPDATER_REQUEST_IDLE_TIMEOUT_MS = 30_000;

export interface UpdaterPipedDestination {
  destroy?: (error?: Error) => unknown;
  listenerCount?: (event: string) => number;
}

export interface UpdaterHttpRequest {
  on(event: string, listener: (...args: Array<any>) => void): unknown;
  removeListener(event: string, listener: (...args: Array<any>) => void): unknown;
  abort(): void;
}

export interface UpdaterHttpResponse {
  on(event: string, listener: (...args: Array<any>) => void): unknown;
  removeListener(event: string, listener: (...args: Array<any>) => void): unknown;
  listenerCount(event: string): number;
  isPaused?: () => boolean;
  pipe?: (...args: Array<any>) => unknown;
  unpipe?: (destination?: unknown) => unknown;
}

export interface UpdaterHttpExecutor {
  createRequest?: (
    options: unknown,
    callback: (response: UpdaterHttpResponse) => void,
  ) => UpdaterHttpRequest;
  addErrorAndTimeoutHandlers(
    request: UpdaterHttpRequest,
    reject: (error: Error) => void,
    timeout?: number,
  ): void;
}

const patchedHttpExecutors = new WeakSet<object>();
const pipedDestinationsByResponse = new WeakMap<object, Set<UpdaterPipedDestination>>();

function isPatchableHttpExecutor(value: unknown): value is UpdaterHttpExecutor {
  return (
    typeof value === "object" &&
    value !== null &&
    "addErrorAndTimeoutHandlers" in value &&
    typeof (value as { readonly addErrorAndTimeoutHandlers?: unknown })
      .addErrorAndTimeoutHandlers === "function"
  );
}

function isWatchableHttpRequest(value: unknown): value is UpdaterHttpRequest {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.on === "function" &&
    typeof candidate.removeListener === "function" &&
    typeof candidate.abort === "function"
  );
}

function isWatchableHttpResponse(value: unknown): value is UpdaterHttpResponse {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.on === "function" &&
    typeof candidate.removeListener === "function" &&
    typeof candidate.listenerCount === "function"
  );
}

function isPipedDestination(value: unknown): value is UpdaterPipedDestination {
  return typeof value === "object" && value !== null;
}

function trackPipedDestinations(response: UpdaterHttpResponse): void {
  if (typeof response.pipe !== "function" || pipedDestinationsByResponse.has(response)) {
    return;
  }
  const destinations = new Set<UpdaterPipedDestination>();
  pipedDestinationsByResponse.set(response, destinations);

  const originalPipe = response.pipe;
  response.pipe = function trackedPipe(
    this: UpdaterHttpResponse,
    destination: unknown,
    ...rest: Array<unknown>
  ) {
    if (isPipedDestination(destination)) {
      destinations.add(destination);
    }
    return originalPipe.call(this, destination, ...rest);
  };

  if (typeof response.unpipe === "function") {
    const originalUnpipe = response.unpipe;
    response.unpipe = function trackedUnpipe(this: UpdaterHttpResponse, destination?: unknown) {
      if (destination === undefined) {
        destinations.clear();
      } else if (isPipedDestination(destination)) {
        destinations.delete(destination);
      }
      return originalUnpipe.call(this, destination);
    };
  }
}

function teardownPipedDestinations(response: UpdaterHttpResponse, error: Error): void {
  const destinations = pipedDestinationsByResponse.get(response);
  if (!destinations || destinations.size === 0) return;
  const snapshot = Array.from(destinations);
  destinations.clear();
  for (const destination of snapshot) {
    try {
      response.unpipe?.(destination);
    } catch {
      // Ignore unpipe errors during timeout teardown.
    }
    try {
      if (typeof destination.destroy === "function") {
        // builder-util-runtime's configurePipes closes fileOut from each
        // downstream stream's "error" listener; pass our timeout error when a
        // listener is attached so file descriptors close immediately.
        const hasErrorListener =
          typeof destination.listenerCount === "function" && destination.listenerCount("error") > 0;
        destination.destroy(hasErrorListener ? error : undefined);
      }
    } catch {
      // Ignore teardown errors on already-closed streams.
    }
  }
}

export function createRequestTimeoutError(timeoutMs: number): Error & { code: string } {
  const seconds = Math.max(1, Math.round(timeoutMs / 1000));
  const error = new Error(`Request timed out after ${seconds}s without data`) as Error & {
    code: string;
  };
  error.code = "ETIMEDOUT";
  return error;
}

function attachRequestIdleTimeout(
  request: UpdaterHttpRequest,
  onTimeout: (error: Error) => void,
  timeoutMs: number,
): () => void {
  let active = true;
  let paused = false;
  let lastActivityAt = performance.now();
  let timer: ReturnType<typeof setTimeout> | null = null;
  let trackedResponse: UpdaterHttpResponse | null = null;

  const clearTimer = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };

  const schedule = (delayMs: number) => {
    clearTimer();
    timer = setTimeout(() => {
      timer = null;
      if (!active || paused) return;
      const remaining = timeoutMs - (performance.now() - lastActivityAt);
      if (remaining > 0) {
        schedule(remaining);
        return;
      }
      const responseToTeardown = trackedResponse;
      cleanup();
      const error = createRequestTimeoutError(timeoutMs);
      try {
        // Reject before aborting so DifferentialDownloader receives our timeout
        // instead of the synchronous "response has been aborted by the server"
        // emitted when request.abort() tears down an active response.
        onTimeout(error);
      } finally {
        try {
          request.abort();
        } catch {
          // Request may already be closed.
        }
        if (responseToTeardown !== null) {
          teardownPipedDestinations(responseToTeardown, error);
        }
      }
    }, delayMs);
    timer.unref?.();
  };

  const markActivity = () => {
    lastActivityAt = performance.now();
  };

  const onPause = () => {
    if (!active) return;
    paused = true;
    clearTimer();
  };

  const onResume = () => {
    if (!active || !paused) return;
    paused = false;
    lastActivityAt = performance.now();
    schedule(timeoutMs);
  };

  const detachTrackedResponse = () => {
    if (trackedResponse === null) return;
    trackedResponse.removeListener("data", markActivity);
    trackedResponse.removeListener("pause", onPause);
    trackedResponse.removeListener("resume", onResume);
    trackedResponse.removeListener("end", cleanup);
    trackedResponse.removeListener("close", cleanup);
    trackedResponse.removeListener("error", cleanup);
    trackedResponse.removeListener("aborted", cleanup);
    trackedResponse = null;
  };

  const cleanup = () => {
    if (!active) return;
    active = false;
    paused = false;
    clearTimer();
    request.removeListener("redirect", markActivity);
    request.removeListener("response", onResponse);
    request.removeListener("abort", cleanup);
    request.removeListener("error", cleanup);
    detachTrackedResponse();
  };

  const onResponse = (rawResponse: unknown) => {
    if (!active) return;
    markActivity();
    if (!isWatchableHttpResponse(rawResponse)) {
      cleanup();
      return;
    }
    // Our listener runs after electron-updater's response handler. If nothing
    // subscribed to the body (for example 204, 404, or a manual redirect),
    // the response will never stream or emit "end", so stop watching it.
    if (rawResponse.listenerCount("data") === 0 && rawResponse.listenerCount("readable") === 0) {
      cleanup();
      return;
    }
    detachTrackedResponse();
    trackedResponse = rawResponse;
    rawResponse.on("data", markActivity);
    rawResponse.on("pause", onPause);
    rawResponse.on("resume", onResume);
    rawResponse.on("end", cleanup);
    rawResponse.on("close", cleanup);
    rawResponse.on("error", cleanup);
    rawResponse.on("aborted", cleanup);
    if (typeof rawResponse.isPaused === "function" && rawResponse.isPaused()) {
      onPause();
    }
  };

  // Do not listen to request "close": Electron's ClientRequest is an
  // auto-destroying Writable that emits "finish" then "close" right after
  // request.end() on GET requests, before "redirect" or "response" arrives.
  request.on("redirect", markActivity);
  request.on("response", onResponse);
  request.on("abort", cleanup);
  request.on("error", cleanup);
  schedule(timeoutMs);

  return cleanup;
}

/**
 * Installs a real idle timeout on electron-updater's HTTP executor.
 *
 * builder-util-runtime implements request timeouts with `request.on("socket")`,
 * which Electron's `net.ClientRequest` never emits. Without this wrapper, a
 * stalled chunk download from GitHub's CDN hangs until the OS or server kills
 * the TCP connection.
 */
export function installRequestIdleTimeout(
  updater: unknown,
  idleTimeoutMs: number = DEFAULT_UPDATER_REQUEST_IDLE_TIMEOUT_MS,
): boolean {
  if (typeof updater !== "object" || updater === null || !("httpExecutor" in updater)) {
    return false;
  }
  const executor = (updater as { readonly httpExecutor?: unknown }).httpExecutor;
  if (!isPatchableHttpExecutor(executor)) {
    return false;
  }
  if (patchedHttpExecutors.has(executor)) {
    return true;
  }

  if (typeof executor.createRequest === "function") {
    const originalCreateRequest = executor.createRequest;
    executor.createRequest = function createRequestWithTrackedPipes(
      this: UpdaterHttpExecutor,
      options: unknown,
      callback: (response: UpdaterHttpResponse) => void,
    ) {
      return originalCreateRequest.call(this, options, (response) => {
        if (isWatchableHttpResponse(response)) {
          trackPipedDestinations(response);
        }
        callback(response);
      });
    };
  }

  const original = executor.addErrorAndTimeoutHandlers;
  executor.addErrorAndTimeoutHandlers = function addErrorAndTimeoutHandlersWithIdleTimeout(
    this: UpdaterHttpExecutor,
    request: UpdaterHttpRequest,
    reject: (error: Error) => void,
    timeout?: number,
  ) {
    const effectiveTimeoutMs =
      typeof timeout === "number" && Number.isFinite(timeout) && timeout > 0
        ? timeout
        : idleTimeoutMs;
    let settled = false;
    let cleanup = () => {};
    const settledReject = (error: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    };

    original.call(this, request, settledReject, effectiveTimeoutMs);
    if (!settled && isWatchableHttpRequest(request)) {
      cleanup = attachRequestIdleTimeout(request, settledReject, effectiveTimeoutMs);
    }
  };

  patchedHttpExecutors.add(executor);
  return true;
}

let autoUpdaterPromise: Promise<AutoUpdater> | null = null;
const createAutoUpdater = async (): Promise<AutoUpdater> => {
  if (process.platform === "win32") {
    const { WindowsUpdater } = await import("./WindowsUpdater.ts");
    return new WindowsUpdater();
  }
  return autoUpdaterFrom(await import("electron-updater"));
};

const loadAutoUpdater: Effect.Effect<AutoUpdater> = Effect.promise(
  () =>
    (autoUpdaterPromise ??= createAutoUpdater().then((autoUpdater) => {
      installRequestIdleTimeout(autoUpdater);
      return autoUpdater;
    })),
);

export type ElectronUpdaterFeedUrl = Parameters<AutoUpdater["setFeedURL"]>[0];
export type ElectronUpdaterLogger = NonNullable<AutoUpdater["logger"]>;

export class ElectronUpdaterCheckForUpdatesError extends Data.TaggedError(
  "ElectronUpdaterCheckForUpdatesError",
)<{
  readonly cause: unknown;
}> {
  override get message() {
    return "Electron updater failed to check for updates.";
  }
}

export class ElectronUpdaterDownloadUpdateError extends Data.TaggedError(
  "ElectronUpdaterDownloadUpdateError",
)<{
  readonly cause: unknown;
}> {
  override get message() {
    return "Electron updater failed to download the update.";
  }
}

export class ElectronUpdaterQuitAndInstallError extends Data.TaggedError(
  "ElectronUpdaterQuitAndInstallError",
)<{
  readonly cause: unknown;
}> {
  override get message() {
    return "Electron updater failed to quit and install the update.";
  }
}

export type ElectronUpdaterError =
  | ElectronUpdaterCheckForUpdatesError
  | ElectronUpdaterDownloadUpdateError
  | ElectronUpdaterQuitAndInstallError;

export interface ElectronUpdaterShape {
  readonly setLogger: (logger: ElectronUpdaterLogger | null) => Effect.Effect<void>;
  readonly setFeedURL: (options: ElectronUpdaterFeedUrl) => Effect.Effect<void>;
  readonly setAutoDownload: (value: boolean) => Effect.Effect<void>;
  readonly setAutoInstallOnAppQuit: (value: boolean) => Effect.Effect<void>;
  readonly setChannel: (channel: string) => Effect.Effect<void>;
  readonly setAllowPrerelease: (value: boolean) => Effect.Effect<void>;
  readonly allowDowngrade: Effect.Effect<boolean>;
  readonly setAllowDowngrade: (value: boolean) => Effect.Effect<void>;
  readonly setDisableDifferentialDownload: (value: boolean) => Effect.Effect<void>;
  readonly checkForUpdates: Effect.Effect<void, ElectronUpdaterCheckForUpdatesError>;
  readonly downloadUpdate: Effect.Effect<void, ElectronUpdaterDownloadUpdateError>;
  readonly quitAndInstall: (options: {
    readonly isSilent: boolean;
    readonly isForceRunAfter: boolean;
  }) => Effect.Effect<void, ElectronUpdaterQuitAndInstallError>;
  readonly on: <Args extends ReadonlyArray<unknown>>(
    eventName: string,
    listener: (...args: Args) => void,
  ) => Effect.Effect<void, never, Scope.Scope>;
}

export class ElectronUpdater extends Context.Service<ElectronUpdater, ElectronUpdaterShape>()(
  "threadlines/desktop/electron/Updater",
) {}

export const layer = Layer.succeed(ElectronUpdater, {
  setLogger: (logger) =>
    Effect.flatMap(loadAutoUpdater, (autoUpdater) =>
      Effect.sync(() => {
        autoUpdater.logger = logger;
      }),
    ),
  setFeedURL: (options) =>
    Effect.flatMap(loadAutoUpdater, (autoUpdater) =>
      Effect.sync(() => {
        autoUpdater.setFeedURL(options);
      }),
    ),
  setAutoDownload: (value) =>
    Effect.flatMap(loadAutoUpdater, (autoUpdater) =>
      Effect.sync(() => {
        autoUpdater.autoDownload = value;
      }),
    ),
  setAutoInstallOnAppQuit: (value) =>
    Effect.flatMap(loadAutoUpdater, (autoUpdater) =>
      Effect.sync(() => {
        autoUpdater.autoInstallOnAppQuit = value;
      }),
    ),
  setChannel: (channel) =>
    Effect.flatMap(loadAutoUpdater, (autoUpdater) =>
      Effect.sync(() => {
        autoUpdater.channel = channel;
      }),
    ),
  setAllowPrerelease: (value) =>
    Effect.flatMap(loadAutoUpdater, (autoUpdater) =>
      Effect.sync(() => {
        autoUpdater.allowPrerelease = value;
      }),
    ),
  allowDowngrade: Effect.map(loadAutoUpdater, (autoUpdater) => autoUpdater.allowDowngrade),
  setAllowDowngrade: (value) =>
    Effect.flatMap(loadAutoUpdater, (autoUpdater) =>
      Effect.sync(() => {
        autoUpdater.allowDowngrade = value;
      }),
    ),
  setDisableDifferentialDownload: (value) =>
    Effect.flatMap(loadAutoUpdater, (autoUpdater) =>
      Effect.sync(() => {
        autoUpdater.disableDifferentialDownload = value;
      }),
    ),
  checkForUpdates: Effect.flatMap(loadAutoUpdater, (autoUpdater) =>
    Effect.tryPromise({
      try: () => autoUpdater.checkForUpdates(),
      catch: (cause) => new ElectronUpdaterCheckForUpdatesError({ cause }),
    }),
  ).pipe(Effect.asVoid),
  downloadUpdate: Effect.flatMap(loadAutoUpdater, (autoUpdater) =>
    Effect.tryPromise({
      try: () => autoUpdater.downloadUpdate(),
      catch: (cause) => new ElectronUpdaterDownloadUpdateError({ cause }),
    }),
  ).pipe(Effect.asVoid),
  quitAndInstall: ({ isSilent, isForceRunAfter }) =>
    Effect.flatMap(loadAutoUpdater, (autoUpdater) =>
      Effect.tryPromise({
        try: async () => autoUpdater.quitAndInstall(isSilent, isForceRunAfter),
        catch: (cause) => new ElectronUpdaterQuitAndInstallError({ cause }),
      }),
    ),
  on: (eventName, listener) => {
    const untypedListener = listener as unknown as (...args: Array<unknown>) => void;
    return Effect.flatMap(loadAutoUpdater, (autoUpdater) => {
      const eventTarget = autoUpdater as unknown as {
        on: (eventName: string, listener: (...args: Array<unknown>) => void) => void;
        removeListener: (eventName: string, listener: (...args: Array<unknown>) => void) => void;
      };
      return Effect.acquireRelease(
        Effect.sync(() => {
          eventTarget.on(eventName, untypedListener);
        }),
        () =>
          Effect.sync(() => {
            eventTarget.removeListener(eventName, untypedListener);
          }),
      ).pipe(Effect.asVoid);
    });
  },
} satisfies ElectronUpdaterShape);
