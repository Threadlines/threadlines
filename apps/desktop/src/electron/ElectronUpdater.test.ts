import { EventEmitter } from "node:events";
import { PassThrough, Readable, Writable } from "node:stream";

import { assert, describe, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import { afterEach, beforeEach, vi } from "vite-plus/test";

const { autoUpdaterMock } = vi.hoisted(() => ({
  autoUpdaterMock: {
    allowDowngrade: false,
    allowPrerelease: false,
    autoDownload: true,
    autoInstallOnAppQuit: true,
    channel: "latest",
    disableDifferentialDownload: false,
    logger: null,
    checkForUpdates: vi.fn(() => Promise.resolve(null)),
    downloadUpdate: vi.fn(() => Promise.resolve([])),
    on: vi.fn(),
    quitAndInstall: vi.fn(),
    removeListener: vi.fn(),
    setFeedURL: vi.fn(),
  },
}));

vi.mock("electron-updater", () => ({
  autoUpdater: autoUpdaterMock,
}));
vi.mock("./WindowsUpdater.ts", () => ({
  WindowsUpdater: function () {
    return autoUpdaterMock;
  },
}));

import * as ElectronUpdater from "./ElectronUpdater.ts";

describe("ElectronUpdater", () => {
  beforeEach(() => {
    autoUpdaterMock.allowDowngrade = false;
    autoUpdaterMock.allowPrerelease = false;
    autoUpdaterMock.autoDownload = true;
    autoUpdaterMock.autoInstallOnAppQuit = true;
    autoUpdaterMock.channel = "latest";
    autoUpdaterMock.disableDifferentialDownload = false;
    autoUpdaterMock.logger = null;
    autoUpdaterMock.checkForUpdates.mockClear();
    autoUpdaterMock.checkForUpdates.mockImplementation(() => Promise.resolve(null));
    autoUpdaterMock.downloadUpdate.mockClear();
    autoUpdaterMock.downloadUpdate.mockImplementation(() => Promise.resolve([]));
    autoUpdaterMock.on.mockClear();
    autoUpdaterMock.quitAndInstall.mockClear();
    autoUpdaterMock.removeListener.mockClear();
    autoUpdaterMock.setFeedURL.mockClear();
  });

  it.effect("scopes updater event listeners", () =>
    Effect.gen(function* () {
      const listener = vi.fn();

      yield* Effect.scoped(
        Effect.gen(function* () {
          const updater = yield* ElectronUpdater.ElectronUpdater;
          yield* updater.on("update-available", listener);
        }),
      );

      assert.deepEqual(autoUpdaterMock.on.mock.calls, [["update-available", listener]]);
      assert.deepEqual(autoUpdaterMock.removeListener.mock.calls, [["update-available", listener]]);
    }).pipe(Effect.provide(ElectronUpdater.layer)),
  );

  it.effect("wraps rejected update checks in the method-specific typed error", () =>
    Effect.gen(function* () {
      const cause = new Error("network unavailable");
      autoUpdaterMock.checkForUpdates.mockImplementationOnce(() => Promise.reject(cause));
      const updater = yield* ElectronUpdater.ElectronUpdater;

      const exit = yield* Effect.exit(updater.checkForUpdates);

      assert.equal(exit._tag, "Failure");
      if (exit._tag === "Failure") {
        const error = Cause.squash(exit.cause);
        assert.instanceOf(error, ElectronUpdater.ElectronUpdaterCheckForUpdatesError);
        assert.equal(error.cause, cause);
      }
    }).pipe(Effect.provide(ElectronUpdater.layer)),
  );

  it.effect("propagates a rejected installer launch to desktop recovery", () =>
    Effect.gen(function* () {
      const cause = Object.assign(new Error("Missing installer"), { code: "ENOENT" });
      autoUpdaterMock.quitAndInstall.mockRejectedValueOnce(cause);
      const updater = yield* ElectronUpdater.ElectronUpdater;
      const error = yield* Effect.flip(
        updater.quitAndInstall({ isSilent: true, isForceRunAfter: true }),
      );
      assert.instanceOf(error, ElectronUpdater.ElectronUpdaterQuitAndInstallError);
      assert.equal(error.cause, cause);
    }).pipe(Effect.provide(ElectronUpdater.layer)),
  );

  it("finds autoUpdater on the default export, where Node's dynamic import puts it", () => {
    const autoUpdater = { logger: null };

    assert.strictEqual(ElectronUpdater.autoUpdaterFrom({ default: { autoUpdater } }), autoUpdater);
    assert.strictEqual(ElectronUpdater.autoUpdaterFrom({ autoUpdater }), autoUpdater);
    assert.throws(() => ElectronUpdater.autoUpdaterFrom({ default: {} }));
  });
});

class FakeHttpRequest extends EventEmitter implements ElectronUpdater.UpdaterHttpRequest {
  aborted = false;
  activeResponse: FakeHttpResponse | null = null;

  abort(): void {
    if (this.aborted) return;
    this.aborted = true;
    this.emit("abort");
    if (this.activeResponse !== null) {
      this.activeResponse.emit("aborted");
    }
    this.emit("close");
  }
}

class FakeHttpResponse extends EventEmitter implements ElectronUpdater.UpdaterHttpResponse {
  private pausedState = false;
  readonly piped: Array<unknown> = [];

  isPaused(): boolean {
    return this.pausedState;
  }

  pause(): this {
    this.pausedState = true;
    this.emit("pause");
    return this;
  }

  resume(): this {
    this.pausedState = false;
    this.emit("resume");
    return this;
  }

  pipe<T>(destination: T): T {
    this.piped.push(destination);
    this.on("data", () => {});
    return destination;
  }

  unpipe(destination?: unknown): this {
    if (destination === undefined) {
      this.piped.length = 0;
    } else {
      const index = this.piped.indexOf(destination);
      if (index >= 0) {
        this.piped.splice(index, 1);
      }
    }
    return this;
  }
}

function makeFakeExecutor(): ElectronUpdater.UpdaterHttpExecutor & {
  readonly requests: Array<FakeHttpRequest>;
} {
  const requests: Array<FakeHttpRequest> = [];
  return {
    requests,
    createRequest(_options, callback) {
      const request = new FakeHttpRequest();
      request.on("response", callback);
      requests.push(request);
      return request;
    },
    addErrorAndTimeoutHandlers(request, reject) {
      request.on("error", reject);
      request.on("aborted", () => {
        reject(new Error("Request has been aborted by the server"));
      });
    },
  };
}

describe("installRequestIdleTimeout", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("aborts and rejects when no response arrives within the idle timeout", () => {
    vi.useFakeTimers();
    const httpExecutor = makeFakeExecutor();
    assert.isTrue(ElectronUpdater.installRequestIdleTimeout({ httpExecutor }, 30_000));

    const request = new FakeHttpRequest();
    const rejected: Array<Error> = [];
    httpExecutor.addErrorAndTimeoutHandlers(request, (error) => {
      rejected.push(error);
    });

    vi.advanceTimersByTime(29_999);
    assert.equal(rejected.length, 0);
    assert.isFalse(request.aborted);

    vi.advanceTimersByTime(1);
    assert.equal(rejected.length, 1);
    assert.isTrue(request.aborted);
    assert.equal(rejected[0]?.message, "Request timed out after 30s without data");
    assert.equal((rejected[0] as Error & { code?: string }).code, "ETIMEDOUT");
  });

  it("keeps slow streams alive while chunks arrive and rejects with timeout before aborting on stall", () => {
    vi.useFakeTimers();
    const httpExecutor = makeFakeExecutor();
    ElectronUpdater.installRequestIdleTimeout({ httpExecutor }, 30_000);

    const request = new FakeHttpRequest();
    const response = new FakeHttpResponse();
    request.activeResponse = response;
    const errors: Array<Error> = [];

    // Register updater's response handler first, matching ElectronHttpExecutor.createRequest.
    request.on("response", (incoming: FakeHttpResponse) => {
      incoming.on("aborted", () => {
        errors.push(new Error("response has been aborted by the server"));
      });
      incoming.on("data", () => {});
    });
    httpExecutor.addErrorAndTimeoutHandlers(request, (error) => {
      errors.push(error);
    });

    vi.advanceTimersByTime(10_000);
    request.emit("response", response);

    // Chunks every 20s keep a transfer > 30s alive indefinitely.
    vi.advanceTimersByTime(20_000);
    response.emit("data", Buffer.from("chunk-1"));
    vi.advanceTimersByTime(20_000);
    response.emit("data", Buffer.from("chunk-2"));
    assert.equal(errors.length, 0);
    assert.isFalse(request.aborted);

    // A 30s silence after the last chunk triggers timeout before abort emits "aborted".
    vi.advanceTimersByTime(29_999);
    assert.equal(errors.length, 0);
    vi.advanceTimersByTime(1);
    assert.isTrue(request.aborted);
    assert.equal(errors[0]?.message, "Request timed out after 30s without data");
    assert.equal((errors[0] as Error & { code?: string }).code, "ETIMEDOUT");
  });

  it("clears the timer without rejecting when a redirect aborts the original request", () => {
    vi.useFakeTimers();
    const httpExecutor = makeFakeExecutor();
    ElectronUpdater.installRequestIdleTimeout({ httpExecutor }, 30_000);

    const request = new FakeHttpRequest();
    const rejected: Array<Error> = [];
    httpExecutor.addErrorAndTimeoutHandlers(request, (error) => {
      rejected.push(error);
    });
    request.on("redirect", () => {
      request.abort();
    });

    vi.advanceTimersByTime(10_000);
    request.emit("redirect", 302, "GET", "https://release-assets.githubusercontent.com/file");
    vi.advanceTimersByTime(60_000);

    assert.equal(rejected.length, 0);
  });

  it("resets the timer on followRedirect and still times out if the redirected host stalls", () => {
    vi.useFakeTimers();
    const httpExecutor = makeFakeExecutor();
    ElectronUpdater.installRequestIdleTimeout({ httpExecutor }, 30_000);

    const request = new FakeHttpRequest();
    const rejected: Array<Error> = [];
    httpExecutor.addErrorAndTimeoutHandlers(request, (error) => {
      rejected.push(error);
    });

    vi.advanceTimersByTime(20_000);
    request.emit("redirect", 302, "GET", "https://release-assets.githubusercontent.com/file");

    vi.advanceTimersByTime(29_999);
    assert.equal(rejected.length, 0);
    vi.advanceTimersByTime(1);
    assert.equal(rejected.length, 1);
    assert.isTrue(request.aborted);
  });

  it("stops watching responses that have no body consumer", () => {
    vi.useFakeTimers();
    const httpExecutor = makeFakeExecutor();
    ElectronUpdater.installRequestIdleTimeout({ httpExecutor }, 30_000);

    const request = new FakeHttpRequest();
    const response = new FakeHttpResponse();
    const rejected: Array<Error> = [];
    request.on("response", () => {
      // Simulates 404 or 204 where electron-updater returns without reading the body.
    });
    httpExecutor.addErrorAndTimeoutHandlers(request, (error) => {
      rejected.push(error);
    });

    request.emit("response", response);
    assert.equal(response.listenerCount("data"), 0);

    vi.advanceTimersByTime(60_000);
    assert.equal(rejected.length, 0);
    assert.isFalse(request.aborted);
  });

  it("cleans up listeners and timer on normal response completion and patches idempotently", () => {
    vi.useFakeTimers();
    const httpExecutor = makeFakeExecutor();
    assert.isTrue(ElectronUpdater.installRequestIdleTimeout({ httpExecutor }, 30_000));
    const wrapped = httpExecutor.addErrorAndTimeoutHandlers;
    assert.isTrue(ElectronUpdater.installRequestIdleTimeout({ httpExecutor }, 30_000));
    assert.strictEqual(httpExecutor.addErrorAndTimeoutHandlers, wrapped);

    const request = new FakeHttpRequest();
    const response = new FakeHttpResponse();
    const rejected: Array<Error> = [];
    request.on("response", (incoming: FakeHttpResponse) => {
      incoming.on("data", () => {});
    });
    httpExecutor.addErrorAndTimeoutHandlers(request, (error) => {
      rejected.push(error);
    });

    request.emit("response", response);
    response.emit("data", Buffer.from("done"));
    response.emit("end");
    request.emit("close");

    vi.advanceTimersByTime(60_000);
    assert.equal(rejected.length, 0);
    assert.equal(request.listenerCount("redirect"), 0);
    assert.equal(response.listenerCount("end"), 0);
  });

  it("respects an explicit positive timeout argument", () => {
    vi.useFakeTimers();
    const httpExecutor = makeFakeExecutor();
    ElectronUpdater.installRequestIdleTimeout({ httpExecutor }, 30_000);

    const request = new FakeHttpRequest();
    const rejected: Array<Error> = [];
    httpExecutor.addErrorAndTimeoutHandlers(
      request,
      (error) => {
        rejected.push(error);
      },
      5_000,
    );

    vi.advanceTimersByTime(4_999);
    assert.equal(rejected.length, 0);
    vi.advanceTimersByTime(1);
    assert.equal(rejected.length, 1);
    assert.equal(rejected[0]?.message, "Request timed out after 5s without data");
  });

  it("stays armed when Electron ClientRequest emits finish and close before response", () => {
    vi.useFakeTimers();
    const httpExecutor = makeFakeExecutor();
    ElectronUpdater.installRequestIdleTimeout({ httpExecutor }, 30_000);

    const request = new FakeHttpRequest();
    const response = new FakeHttpResponse();
    request.activeResponse = response;
    const rejected: Array<Error> = [];

    request.on("response", (incoming: FakeHttpResponse) => {
      incoming.on("data", () => {});
    });
    httpExecutor.addErrorAndTimeoutHandlers(request, (error) => {
      rejected.push(error);
    });

    // Electron's ClientRequest is an auto-destroying Writable: GET request.end()
    // emits "finish" then "close" before the network response arrives.
    request.emit("finish");
    request.emit("close");

    vi.advanceTimersByTime(10_000);
    request.emit("response", response);
    response.emit("data", Buffer.from("first-chunk"));

    // Stall after the first chunk must still time out 30s later.
    vi.advanceTimersByTime(29_999);
    assert.equal(rejected.length, 0);
    assert.isFalse(request.aborted);

    vi.advanceTimersByTime(1);
    assert.equal(rejected.length, 1);
    assert.isTrue(request.aborted);
    assert.equal(rejected[0]?.message, "Request timed out after 30s without data");
  });

  it("destroys piped destinations on mid-body timeout so output files close", async () => {
    vi.useFakeTimers();
    const httpExecutor = makeFakeExecutor();
    ElectronUpdater.installRequestIdleTimeout({ httpExecutor }, 30_000);

    const destination = new PassThrough();
    const destinationErrors: Array<Error> = [];
    let fileClosed = false;
    destination.on("error", (error) => {
      destinationErrors.push(error);
      fileClosed = true;
    });

    const request = httpExecutor.createRequest!({}, (incoming) => {
      incoming.pipe?.(destination);
    }) as FakeHttpRequest;
    const rejected: Array<Error> = [];
    httpExecutor.addErrorAndTimeoutHandlers(request, (error) => {
      rejected.push(error);
    });

    const response = new FakeHttpResponse();
    request.activeResponse = response;
    request.emit("finish");
    request.emit("close");
    request.emit("response", response);
    response.emit("data", Buffer.from("partial"));

    await vi.advanceTimersByTimeAsync(30_000);
    assert.isTrue(request.aborted);
    assert.equal(rejected.length, 1);
    assert.equal(response.piped.length, 0);
    assert.isTrue(destination.destroyed);
    assert.isTrue(fileClosed);
    assert.equal(destinationErrors[0]?.message, "Request timed out after 30s without data");
  });

  it("suspends idle timing when pipe backpressure pauses the response mid-chunk", async () => {
    vi.useFakeTimers();
    const httpExecutor = makeFakeExecutor();
    ElectronUpdater.installRequestIdleTimeout({ httpExecutor }, 30_000);

    const response = new Readable({ read() {} });
    const pendingWrites: Array<() => void> = [];
    const slowDestination = new Writable({
      highWaterMark: 1,
      write(_chunk, _encoding, callback) {
        pendingWrites.push(callback);
      },
    });

    const request = httpExecutor.createRequest!({}, (incoming) => {
      incoming.pipe?.(slowDestination);
    }) as FakeHttpRequest;
    const rejected: Array<Error> = [];
    httpExecutor.addErrorAndTimeoutHandlers(request, (error) => {
      rejected.push(error);
    });

    request.emit("finish");
    request.emit("close");
    request.emit("response", response);

    // Pushing a chunk fills slowDestination's highWaterMark=1 buffer so pipe()'s
    // data listener synchronously pauses `response` BEFORE our data listener runs.
    response.push(Buffer.from("chunk-1"));
    await vi.advanceTimersByTimeAsync(0);
    assert.isTrue(response.isPaused());
    assert.equal(pendingWrites.length, 1);

    await vi.advanceTimersByTimeAsync(60_000);
    assert.equal(rejected.length, 0);
    assert.isFalse(request.aborted);

    // Draining slowDestination resumes `response` and starts a fresh 30s idle window.
    pendingWrites.shift()?.();
    await vi.advanceTimersByTimeAsync(0);
    assert.isFalse(response.isPaused());

    await vi.advanceTimersByTimeAsync(29_999);
    assert.equal(rejected.length, 0);
    assert.isFalse(request.aborted);

    await vi.advanceTimersByTimeAsync(1);
    assert.equal(rejected.length, 1);
    assert.isTrue(request.aborted);
  });
});
