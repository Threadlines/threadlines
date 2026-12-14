import { EventEmitter } from "node:events";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Electron from "electron";
import { afterEach, beforeEach, vi } from "vite-plus/test";

const { fakeWebContentsById, powerMonitorEmitter } = vi.hoisted(() => ({
  fakeWebContentsById: new Map<number, Electron.WebContents>(),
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

vi.mock("electron", () => {
  const appListeners = new Map<string, Array<(...args: unknown[]) => void>>();
  return {
    app: {
      userAgentFallback:
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Threadlines/0.9.1 Chrome/156.0.8078.75 Electron/45.2.3 Safari/537.36",
      whenReady: () => Promise.resolve(),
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
}

function makeFakeGuest(id: number, url = "about:blank"): FakeGuest {
  const commands: Array<{
    readonly method: string;
    readonly params: Record<string, unknown> | undefined;
  }> = [];
  let debuggerAttached = false;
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
    debugger: debuggerEmitter,
    session: {
      storagePath: null,
    },
    isDestroyed: () => false,
    getType: () => "webview",
    getURL: () => url,
    getTitle: () => "",
    isLoading: () => false,
    setUserAgent: vi.fn(),
    setBackgroundThrottling: vi.fn(),
    capturePage: vi.fn(async () => ({})),
  }) as unknown as Electron.WebContents;

  return {
    contents,
    commands,
    simulateDetach: () => {
      debuggerAttached = false;
      debuggerEmitter.emit("detach", {}, "replaced_with_devtools");
    },
  };
}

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
});
