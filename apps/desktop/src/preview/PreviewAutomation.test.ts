import { EventEmitter } from "node:events";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import type * as Electron from "electron";
import { afterEach, beforeEach, vi } from "vite-plus/test";

const { fakeWebContentsById, powerMonitorEmitter, macScreenLock } = vi.hoisted(() => ({
  fakeWebContentsById: new Map<number, Electron.WebContents>(),
  macScreenLock: { locked: false },
  powerMonitorEmitter: {
    listeners: new Map<string, Array<() => void>>(),
    on(event: string, listener: () => void) {
      const list = this.listeners.get(event) ?? [];
      list.push(listener);
      this.listeners.set(event, list);
    },
    getSystemIdleState: () => "active" as const,
  },
}));

vi.mock("./macScreenLock.ts", () => ({ readMacScreenLock: async () => macScreenLock.locked }));

vi.mock("electron", () => {
  const appListeners = new Map<string, Array<(...args: unknown[]) => void>>();
  return {
    app: {
      userAgentFallback:
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Threadlines/0.9.1 Chrome/156.0.8078.75 Electron/45.2.3 Safari/537.36",
      whenReady: () => Promise.resolve(),
      getAppMetrics: () => [],
      on: (event: string, listener: (...args: unknown[]) => void) => {
        const list = appListeners.get(event) ?? [];
        list.push(listener);
        appListeners.set(event, list);
      },
      off: (event: string, listener: (...args: unknown[]) => void) => {
        const list = appListeners.get(event);
        if (list !== undefined) {
          appListeners.set(
            event,
            list.filter((entry) => entry !== listener),
          );
        }
      },
    },
    BrowserWindow: {
      getAllWindows: () => [],
    },
    nativeImage: {
      createFromBuffer: vi.fn(),
    },
    powerMonitor: powerMonitorEmitter,
    session: {
      fromPartition: vi.fn(),
    },
    webContents: {
      fromId: (id: number) => fakeWebContentsById.get(id),
      getAllWebContents: () => [...fakeWebContentsById.values()],
    },
  };
});

import * as PreviewAutomation from "./PreviewAutomation.ts";
import { createPreviewClip } from "./PreviewClip.ts";
import * as PreviewScopes from "./PreviewScopes.ts";

interface FakeGuest {
  readonly contents: Electron.WebContents;
  readonly commands: Array<{
    readonly method: string;
    readonly params: Record<string, unknown> | undefined;
  }>;
  readonly simulateDetach: () => void;
  readonly simulateSelfClose: () => void;
}

function makeFakeGuest(id: number, url = "about:blank"): FakeGuest {
  const commands: Array<{
    readonly method: string;
    readonly params: Record<string, unknown> | undefined;
  }> = [];
  let debuggerAttached = false;
  let destroyed = false;
  const debuggerEmitter = Object.assign(new EventEmitter(), {
    isAttached: () => debuggerAttached,
    attach: vi.fn(() => {
      debuggerAttached = true;
    }),
    detach: vi.fn(() => {
      if (!debuggerAttached) return;
      debuggerAttached = false;
      debuggerEmitter.emit("detach", {}, "target closed");
    }),
    sendCommand: vi.fn(async (method: string, params?: Record<string, unknown>) => {
      commands.push({ method, params });
      if (method === "Page.addScriptToEvaluateOnNewDocument") {
        return { identifier: "script-1" };
      }
      return {};
    }),
  });

  const contents = Object.assign(new EventEmitter(), {
    id,
    hostWebContents: null,
    session: {
      storagePath: null,
    },
    isDestroyed: () => destroyed,
    getType: () => "webview",
    getOSProcessId: () => 1000 + id,
    getURL: () => url,
    getTitle: () => "",
    isLoading: () => false,
    setUserAgent: vi.fn(),
    setBackgroundThrottling: vi.fn(),
    capturePage: vi.fn(async () => ({})),
  }) as unknown as Electron.WebContents;
  Object.defineProperty(contents, "debugger", {
    get: () => {
      if (destroyed) throw new TypeError("Object has been destroyed");
      return debuggerEmitter;
    },
  });

  return {
    contents,
    commands,
    simulateDetach: () => {
      debuggerAttached = false;
      debuggerEmitter.emit("detach", {}, "replaced_with_devtools");
    },
    // Electron's order when a page calls `window.close()`: the page is gone
    // before its debugger reports the detach.
    simulateSelfClose: () => {
      destroyed = true;
      debuggerAttached = false;
      contents.emit("destroyed");
      debuggerEmitter.emit("detach", {}, "target closed");
    },
  };
}

/** Runs a test as another system. The service reads the platform when it is built. */
const onPlatform =
  (platform: NodeJS.Platform) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.acquireUseRelease(
      Effect.sync(() => {
        const original = Object.getOwnPropertyDescriptor(process, "platform")!;
        Object.defineProperty(process, "platform", { value: platform });
        return original;
      }),
      () => effect,
      (original) => Effect.sync(() => Object.defineProperty(process, "platform", original)),
    );

const testLayer = PreviewAutomation.layer.pipe(
  Layer.provide(
    Layer.sync(PreviewScopes.PreviewScopes, () => PreviewScopes.makePreviewScopeRegistry()),
  ),
);

describe("PreviewAutomation", () => {
  const originalGetSystemVersion = Reflect.get(process, "getSystemVersion") as
    | (() => string)
    | undefined;

  beforeEach(() => {
    fakeWebContentsById.clear();
    if (originalGetSystemVersion === undefined) {
      Reflect.set(process, "getSystemVersion", () => "10.0.26100");
    }
  });

  afterEach(() => {
    if (originalGetSystemVersion === undefined) {
      Reflect.deleteProperty(process, "getSystemVersion");
    }
  });

  it("wakes a stalled screencast once and waits for a live frame", async () => {
    vi.useFakeTimers();
    const { contents } = makeFakeGuest(102);
    const clip = createPreviewClip(contents, "clip", () => {});
    try {
      for (let i = 0; i < 2; i++) {
        const pending = clip.next();
        vi.advanceTimersByTime(1000);
        assert.equal(await pending, "");
      }
      assert.equal(vi.mocked(contents.capturePage).mock.calls.length, 1);
      const frame = clip.next();
      clip.paint({ sessionId: 1, data: "live" });
      assert.equal(await frame, "live");
    } finally {
      clip.stop();
      vi.useRealTimers();
    }
  });

  it("draws the app's page, still hidden, until the clip ends", async () => {
    vi.useFakeTimers();
    const { contents } = makeFakeGuest(102);
    const capturePage = vi.fn(async (_rect: unknown, _options: unknown) => ({}));
    Object.assign(contents, { hostWebContents: { isDestroyed: () => false, capturePage } });
    const clip = createPreviewClip(contents, "clip", () => {});
    try {
      await vi.advanceTimersByTimeAsync(1000);
      assert.isAbove(capturePage.mock.calls.length, 25);
      for (const [, options] of capturePage.mock.calls) {
        assert.deepEqual(options, { stayHidden: true, stayAwake: false });
      }
      clip.stop();
      capturePage.mockClear();
      await vi.advanceTimersByTimeAsync(1000);
      assert.equal(capturePage.mock.calls.length, 0);
    } finally {
      clip.stop();
      vi.useRealTimers();
    }
  });

  it("leaves a static page alone after the first screencast frame", async () => {
    vi.useFakeTimers();
    const { contents } = makeFakeGuest(102);
    const clip = createPreviewClip(contents, "clip", () => {});
    try {
      clip.paint({ sessionId: 1, data: "first" });
      assert.equal(await clip.next(), "first");
      const pending = clip.next();
      vi.advanceTimersByTime(1000);
      assert.equal(await pending, "");
      assert.equal(vi.mocked(contents.capturePage).mock.calls.length, 0);
    } finally {
      clip.stop();
      vi.useRealTimers();
    }
  });

  it.effect("sends shifted text but no shortcut text to the guest", () =>
    Effect.gen(function* () {
      const { contents, commands } = makeFakeGuest(103);
      fakeWebContentsById.set(103, contents);
      const automation = yield* PreviewAutomation.PreviewAutomation;
      yield* automation.press({ webContentsId: 103, key: "k", modifiers: ["Alt"] });
      yield* automation.press({ webContentsId: 103, key: "Enter", modifiers: ["Shift"] });
      const keys = commands.filter((cmd) => cmd.method === "Input.dispatchKeyEvent");
      assert.deepStrictEqual(
        keys.map(({ params }) => [params?.type, params?.key, params?.text]),
        [
          ["keyDown", "k", undefined],
          ["keyUp", "k", undefined],
          ["keyDown", "Enter", "\r"],
          ["keyUp", "Enter", undefined],
        ],
      );
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("tells the app when the frame that had the keyboard is gone", () =>
    Effect.gen(function* () {
      const { contents } = makeFakeGuest(104);
      const send = vi.fn();
      Object.assign(contents, {
        hostWebContents: { isDestroyed: () => false, send },
        focusedFrame: {},
      });
      fakeWebContentsById.set(104, contents);
      const automation = yield* PreviewAutomation.PreviewAutomation;
      yield* automation.attach(104);
      const lost = () =>
        send.mock.calls.filter(([channel]) => channel === "desktop:preview-keyboard-lost");
      const removed = ["Page.frameDetached", { frameId: "login", reason: "remove" }] as const;
      // Another frame went, and the one with the keyboard is still there.
      contents.debugger.emit("message", {}, ...removed);
      assert.lengthOf(lost(), 0);
      assert.isTrue(yield* automation.hasKeyboard(104));
      Object.assign(contents, { focusedFrame: null });
      assert.isFalse(yield* automation.hasKeyboard(104));
      contents.debugger.emit("message", {}, ...removed);
      contents.emit("did-navigate");
      assert.deepEqual(
        lost().map(([, payload]) => payload),
        [{ webContentsId: 104 }, { webContentsId: 104 }],
      );
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("ends a tab screencast as soon as the user takes control", () =>
    Effect.gen(function* () {
      const { contents, commands } = makeFakeGuest(102);
      fakeWebContentsById.set(102, contents);
      const automation = yield* PreviewAutomation.PreviewAutomation;
      const session = { webContentsId: 102, token: "clip", controlEpoch: 0 };
      yield* automation.clip({ ...session, action: "start" });
      contents.debugger.emit("message", {}, "Page.screencastFrame", {
        sessionId: 1,
        data: "image",
      });
      assert.equal(yield* automation.clip({ ...session, action: "frame" }), "image");
      contents.emit("before-input-event", {}, { type: "keyDown" });
      assert.isTrue(commands.some((command) => command.method === "Page.stopScreencast"));
      assert.isTrue(yield* Effect.isFailure(automation.clip({ ...session, action: "frame" })));
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("returns a script's NaN as text, and its null as null", () =>
    Effect.gen(function* () {
      const { contents } = makeFakeGuest(105);
      fakeWebContentsById.set(105, contents);
      const automation = yield* PreviewAutomation.PreviewAutomation;
      const answers = [{ unserializableValue: "NaN" }, { value: null }];
      const send = vi.mocked(contents.debugger.sendCommand).getMockImplementation()!;
      vi.mocked(contents.debugger.sendCommand).mockImplementation(async (method, params) =>
        method === "Runtime.evaluate" && params?.expression === "go()"
          ? { result: answers.shift() }
          : send(method, params),
      );
      const evaluate = automation.evaluate({ webContentsId: 105, expression: "go()" });
      assert.equal(yield* evaluate, "NaN");
      assert.isTrue((yield* evaluate) == null);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("ends a clip when the screen locks where pages may stop drawing", () =>
    Effect.gen(function* () {
      const { contents, commands } = makeFakeGuest(106);
      fakeWebContentsById.set(106, contents);
      powerMonitorEmitter.listeners.clear();
      const automation = yield* PreviewAutomation.PreviewAutomation;
      const session = { webContentsId: 106, token: "clip", controlEpoch: 0 };
      yield* automation.clip({ ...session, action: "start" });
      for (const listener of powerMonitorEmitter.listeners.get("lock-screen") ?? []) listener();
      assert.isTrue(commands.some((command) => command.method === "Page.stopScreencast"));
      const again = yield* Effect.flip(automation.clip({ ...session, action: "start" }));
      assert.include(String(again.cause), "the screen is locked");
    }).pipe(Effect.provide(testLayer), onPlatform("win32")),
  );

  it.effect("starts nothing when a clip is discarded while the app's page is drawn", () =>
    Effect.gen(function* () {
      const { contents, commands } = makeFakeGuest(107);
      const drawn: Array<() => void> = [];
      const capturePage = vi.fn(() => new Promise<void>((resolve) => void drawn.push(resolve)));
      Object.assign(contents, { hostWebContents: { isDestroyed: () => false, capturePage } });
      fakeWebContentsById.set(107, contents);
      const automation = yield* PreviewAutomation.PreviewAutomation;
      const session = { webContentsId: 107, token: "clip", controlEpoch: 0 };
      const starting = yield* Effect.forkChild(
        Effect.flip(automation.clip({ ...session, action: "start" })),
      );
      yield* Effect.promise(() =>
        vi.waitFor(() => assert.isAbove(capturePage.mock.calls.length, 0)),
      );
      yield* automation.clip({ ...session, action: "stop" });
      capturePage.mockResolvedValue(undefined);
      for (const done of drawn) done();
      assert.include(String((yield* Fiber.join(starting)).cause), "interrupted");
      assert.isFalse(commands.some((command) => command.method === "Page.startScreencast"));
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("records behind the lock screen, and blames the lock only if nothing draws", () =>
    Effect.gen(function* () {
      vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
      const { contents } = makeFakeGuest(104);
      fakeWebContentsById.set(104, contents);
      // Locked before the app started, which macOS is asked about once.
      macScreenLock.locked = true;
      powerMonitorEmitter.listeners.clear();
      const notice = (name: string) => {
        for (const listener of powerMonitorEmitter.listeners.get(name) ?? []) listener();
      };
      const automation = yield* PreviewAutomation.PreviewAutomation;
      const session = { webContentsId: 104, token: "clip", controlEpoch: 0 };
      const emptyBeat = Effect.all(
        [
          automation.clip({ ...session, action: "frame" }),
          Effect.sync(() => vi.advanceTimersByTime(1000)),
        ],
        { concurrency: 2 },
      ).pipe(Effect.map(([frame]) => frame));

      yield* automation.clip({ ...session, action: "start" });
      for (let beat = 0; beat < 4; beat++) assert.equal(yield* emptyBeat, "");
      assert.include(String((yield* Effect.flip(emptyBeat)).cause), "the screen is locked");
      // After that, its notices say.
      notice("unlock-screen");
      assert.equal(yield* emptyBeat, "");

      contents.debugger.emit("message", {}, "Page.screencastFrame", { sessionId: 1, data: "one" });
      notice("lock-screen");
      assert.equal(yield* automation.clip({ ...session, action: "frame" }), "one");
      yield* automation.clip({ ...session, action: "stop" });
    }).pipe(
      Effect.provide(testLayer),
      onPlatform("darwin"),
      Effect.ensuring(
        Effect.sync(() => {
          macScreenLock.locked = false;
          vi.useRealTimers();
        }),
      ),
    ),
  );

  it.effect("sets an opaque white default background on attach and restores it after detach", () =>
    Effect.gen(function* () {
      const guest = makeFakeGuest(101);
      fakeWebContentsById.set(101, guest.contents);

      const automation = yield* PreviewAutomation.PreviewAutomation;
      yield* automation.attachAhead(101);

      const backgroundCommands = () =>
        guest.commands.filter(
          (cmd) => cmd.method === "Emulation.setDefaultBackgroundColorOverride",
        );

      assert.deepStrictEqual(backgroundCommands(), [
        {
          method: "Emulation.setDefaultBackgroundColorOverride",
          params: { color: { r: 255, g: 255, b: 255, a: 1 } },
        },
      ]);

      // Opening DevTools detaches our debugger and clears CDP overrides; the
      // next attach must restore the opaque white canvas.
      guest.simulateDetach();
      yield* automation.attach(101);

      assert.strictEqual(backgroundCommands().length, 2);
      assert.deepStrictEqual(backgroundCommands()[1], {
        method: "Emulation.setDefaultBackgroundColorOverride",
        params: { color: { r: 255, g: 255, b: 255, a: 1 } },
      });
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("cleans up without throwing when a page closes itself", () =>
    Effect.gen(function* () {
      const guest = makeFakeGuest(106);
      fakeWebContentsById.set(106, guest.contents);
      const pageDebugger = guest.contents.debugger;

      const automation = yield* PreviewAutomation.PreviewAutomation;
      yield* automation.attachAhead(106);
      assert.strictEqual(pageDebugger.listenerCount("message"), 1);

      assert.doesNotThrow(guest.simulateSelfClose);
      assert.strictEqual(pageDebugger.listenerCount("message"), 0);
      assert.strictEqual(pageDebugger.listenerCount("detach"), 0);
      assert.strictEqual(guest.contents.listenerCount("before-input-event"), 0);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect(
    "skips debugger re-attach on steady-state setLifecycle and reports effective lifecycles in memory",
    () =>
      Effect.gen(function* () {
        const guest = makeFakeGuest(103);
        fakeWebContentsById.set(103, guest.contents);

        const automation = yield* PreviewAutomation.PreviewAutomation;
        yield* automation.setLifecycle(103, "frozen");

        const attachSpy = vi.mocked(guest.contents.debugger.attach);
        assert.strictEqual(attachSpy.mock.calls.length, 1);
        assert.deepStrictEqual(
          guest.commands.filter((cmd) => cmd.method === "Page.setWebLifecycleState"),
          [{ method: "Page.setWebLifecycleState", params: { state: "frozen" } }],
        );

        const firstMemory = yield* automation.memory;
        assert.deepStrictEqual(firstMemory.lifecycles, [{ webContentsId: 103, state: "frozen" }]);

        // Repeated steady-state transitions should not re-attach or emit CDP commands.
        const commandsBeforeRepeat = guest.commands.length;
        yield* automation.setLifecycle(103, "frozen");
        assert.strictEqual(attachSpy.mock.calls.length, 1);
        assert.strictEqual(guest.commands.length, commandsBeforeRepeat);

        // Detaching the debugger drops Chromium's frozen state back to active.
        guest.simulateDetach();
        const detachedMemory = yield* automation.memory;
        assert.deepStrictEqual(detachedMemory.lifecycles, [
          { webContentsId: 103, state: "active" },
        ]);

        // Re-freezing after detach re-attaches and re-applies the CDP lifecycle commands.
        yield* automation.setLifecycle(103, "frozen");
        assert.strictEqual(attachSpy.mock.calls.length, 2);
        assert.deepStrictEqual(
          guest.commands.filter((cmd) => cmd.method === "Page.setWebLifecycleState"),
          [
            { method: "Page.setWebLifecycleState", params: { state: "frozen" } },
            { method: "Page.setWebLifecycleState", params: { state: "frozen" } },
          ],
        );
      }).pipe(Effect.provide(testLayer)),
  );

  it.effect("restores background throttling when a working guest renderer crashes", () =>
    Effect.gen(function* () {
      const guest = makeFakeGuest(104);
      fakeWebContentsById.set(104, guest.contents);

      const automation = yield* PreviewAutomation.PreviewAutomation;
      yield* automation.setLifecycle(104, "working");

      const throttlingSpy = vi.mocked(guest.contents.setBackgroundThrottling);
      assert.deepStrictEqual(throttlingSpy.mock.calls, [[false]]);

      guest.contents.emit("render-process-gone", {}, { reason: "crashed" });
      assert.deepStrictEqual(throttlingSpy.mock.calls, [[false], [true]]);

      const memoryAfterCrash = yield* automation.memory;
      assert.deepStrictEqual(memoryAfterCrash.lifecycles, [
        { webContentsId: 104, state: "active" },
      ]);

      // Settling a detached active guest should not needlessly re-attach the debugger.
      const attachSpy = vi.mocked(guest.contents.debugger.attach);
      const attachesBeforeActive = attachSpy.mock.calls.length;
      yield* automation.setLifecycle(104, "active");
      assert.strictEqual(attachSpy.mock.calls.length, attachesBeforeActive);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect(
    "clears recorded frozen state on debugger detach even when reattached outside setLifecycle",
    () =>
      Effect.gen(function* () {
        const guest = makeFakeGuest(105);
        fakeWebContentsById.set(105, guest.contents);

        const automation = yield* PreviewAutomation.PreviewAutomation;
        yield* automation.setLifecycle(105, "frozen");
        assert.deepStrictEqual((yield* automation.memory).lifecycles, [
          { webContentsId: 105, state: "frozen" },
        ]);

        // Detach drops Chromium's frozen override; reattaching via `attach()`
        // does not re-freeze the page, so memory must report `active` and
        // `setLifecycle("frozen")` must re-issue `Page.setWebLifecycleState`.
        guest.simulateDetach();
        yield* automation.attach(105);
        assert.deepStrictEqual((yield* automation.memory).lifecycles, [
          { webContentsId: 105, state: "active" },
        ]);

        const freezeCountBefore = guest.commands.filter(
          (cmd) => cmd.method === "Page.setWebLifecycleState" && cmd.params?.state === "frozen",
        ).length;
        yield* automation.setLifecycle(105, "frozen");
        const freezeCountAfter = guest.commands.filter(
          (cmd) => cmd.method === "Page.setWebLifecycleState" && cmd.params?.state === "frozen",
        ).length;
        assert.strictEqual(freezeCountAfter, freezeCountBefore + 1);
      }).pipe(Effect.provide(testLayer)),
  );
});
