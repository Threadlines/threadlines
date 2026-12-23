import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import vm from "node:vm";

import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { installPushNavigation } from "./pushNavigation";

const PUSH_SW_PATH = resolve(import.meta.dirname, "../../public/push-sw.js");
const PUSH_SW_SOURCE = readFileSync(PUSH_SW_PATH, "utf8");

interface MockWindowClient {
  readonly url: string;
  readonly focused: boolean;
  readonly visibilityState: "visible" | "hidden";
  readonly focus: ReturnType<typeof vi.fn>;
  readonly navigate: ReturnType<typeof vi.fn>;
  readonly postMessage: ReturnType<typeof vi.fn>;
}

const openChannels: MessageChannel[] = [];

afterEach(() => {
  vi.unstubAllGlobals();
  for (const channel of openChannels.splice(0)) {
    channel.port1.close();
    channel.port2.close();
  }
});

function loadPushSw(options?: {
  readonly existingNotifications?: Array<{
    readonly tag?: string;
    readonly title?: string;
    readonly body?: string;
    readonly close?: () => void;
    readonly data?: Record<string, unknown>;
  }>;
  readonly windows?: MockWindowClient[];
  /** The browser's own storage, which outlives a worker. */
  readonly caches?: unknown;
}) {
  const listeners = new Map<string, (event: Record<string, unknown>) => void>();
  const showNotification = vi.fn<
    (title: string, options?: Record<string, unknown>) => Promise<void>
  >(async () => undefined);
  const getNotifications = vi.fn(async () => options?.existingNotifications ?? []);
  const matchAll = vi.fn(async () => options?.windows ?? []);
  const openWindow = vi.fn(async () => null);

  const selfObj = {
    location: { origin: "https://app.threadlines.dev" },
    registration: {
      scope: "https://app.threadlines.dev/",
      showNotification,
      getNotifications,
    },
    clients: {
      claim: vi.fn(async () => undefined),
      matchAll,
      openWindow,
    },
    skipWaiting: vi.fn(),
    caches: options?.caches,
    addEventListener: (type: string, handler: (event: Record<string, unknown>) => void) => {
      listeners.set(type, handler);
    },
  };

  vm.runInNewContext(PUSH_SW_SOURCE, {
    self: selfObj,
    URL,
    Date,
    Response,
    MessageChannel: class extends MessageChannel {
      constructor() {
        super();
        openChannels.push(this);
      }
    },
    setTimeout,
    clearTimeout,
  });

  async function dispatch(type: string, event: Record<string, unknown>) {
    const waits: Promise<unknown>[] = [];
    const handler = listeners.get(type);
    if (!handler) throw new Error(`Missing ${type} listener`);
    handler({
      ...event,
      waitUntil: (promise: Promise<unknown>) => {
        waits.push(promise);
      },
    });
    await Promise.all(waits);
  }

  return {
    dispatch,
    showNotification,
    getNotifications,
    matchAll,
    openWindow,
  };
}

function makeClient(overrides: Partial<MockWindowClient> = {}): MockWindowClient {
  return {
    url: "https://app.threadlines.dev/env-1/thread-a",
    focused: true,
    visibilityState: "visible",
    focus: vi.fn(async () => undefined),
    navigate: vi.fn(async () => undefined),
    postMessage: vi.fn((_msg: unknown, transfer?: MessagePort[]) => {
      transfer?.[0]?.postMessage(true);
    }),
    ...overrides,
  };
}

describe("push-sw.js", () => {
  it("shows a push notification with per-thread tag and renotify: true", async () => {
    const sw = loadPushSw();
    await sw.dispatch("push", {
      data: {
        json: () => ({
          notification: {
            title: "Fix bug",
            body: "Finished · Studio Mac",
            navigate: "https://app.threadlines.dev/env-1/thread-b",
            alertId: "alert-1",
          },
        }),
      },
    });

    expect(sw.showNotification).toHaveBeenCalledWith("Fix bug", {
      body: "Finished · Studio Mac",
      tag: "/env-1/thread-b",
      renotify: true,
      data: {
        navigate: "https://app.threadlines.dev/env-1/thread-b",
        alertId: "alert-1",
      },
    });
  });

  it("suppresses re-buzzing when the exact same alertId is already showing", async () => {
    const close = vi.fn();
    const unrelated = vi.fn();
    const sw = loadPushSw({
      existingNotifications: [
        { tag: "/env-1/thread-other", close: unrelated, data: { alertId: "alert-1" } },
        {
          tag: "/env-1/thread-b",
          close,
          data: { navigate: "https://app.threadlines.dev/env-1/thread-b", alertId: "alert-1" },
        },
      ],
    });
    await sw.dispatch("push", {
      data: {
        json: () => ({
          notification: {
            title: "Fix bug",
            body: "Finished · Studio Mac",
            navigate: "https://app.threadlines.dev/env-1/thread-b",
            alertId: "alert-1",
          },
        }),
      },
    });

    expect(close).toHaveBeenCalledOnce();
    expect(unrelated).not.toHaveBeenCalled();
    expect(sw.showNotification).toHaveBeenCalledWith("Fix bug", {
      body: "Finished · Studio Mac",
      tag: "/env-1/thread-b",
      renotify: false,
      silent: true,
      data: {
        navigate: "https://app.threadlines.dev/env-1/thread-b",
        alertId: "alert-1",
      },
    });
  });

  it("makes a sound once for an alert several computers send, for three hours, across worker restarts", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: Date.parse("2026-12-23T12:00:00Z") });
    try {
      const stored = new Set<string>();
      const caches = {
        open: async () => ({
          keys: async () => [...stored].map((url) => ({ url })),
          put: async (url: string) => void stored.add(url),
          delete: async (request: { url: string }) => stored.delete(request.url),
        }),
      };
      const silent = async (
        notification: { readonly alertId: string; readonly once?: boolean },
        storage: unknown = caches,
      ) => {
        // Each push finds a new worker, and the last alert already dismissed.
        const sw = loadPushSw({ caches: storage });
        await sw.dispatch("push", {
          data: {
            json: () => ({
              notification: {
                title: "Release failed",
                body: "owner/repo",
                navigate: "https://app.threadlines.dev/ci/github.com/owner/repo/1",
                ...notification,
              },
            }),
          },
        });
        expect(sw.showNotification).toHaveBeenCalledOnce();
        return sw.showNotification.mock.calls[0]![1]?.silent === true;
      };

      const failure = { alertId: "failure-1", once: true };
      expect(await silent(failure)).toBe(false);
      vi.setSystemTime(Date.parse("2026-12-23T14:00:00Z"));
      expect(await silent(failure)).toBe(true);
      expect(await silent({ alertId: "failure-2", once: true })).toBe(false);
      // A thread's alert keeps to its own rules and leaves nothing behind.
      expect(await silent({ alertId: "failure-1" })).toBe(false);
      expect(stored.size).toBe(2);

      vi.setSystemTime(Date.parse("2026-12-23T15:30:00Z"));
      expect(await silent(failure)).toBe(false);
      expect(stored.size).toBe(2);

      // Storage that fails or never answers doesn't keep the alert back.
      const broken = { open: () => Promise.reject(new Error("no storage")) };
      expect(await silent(failure, broken)).toBe(false);
      expect(await silent(failure, { open: () => new Promise(() => undefined) })).toBe(false);
      expect(await silent(failure, null)).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("switches an open web app to the alert's thread via postMessage without reloading, even if focus() rejects", async () => {
    const background = makeClient({
      url: "https://app.threadlines.dev/env-1/thread-old",
      focused: false,
      visibilityState: "hidden",
      postMessage: vi.fn(),
    });
    const foreground = makeClient({
      url: "https://app.threadlines.dev/env-1/thread-a",
      focused: true,
      visibilityState: "visible",
      focus: vi.fn(async () => {
        throw new Error("InvalidAccessError");
      }),
    });
    const sw = loadPushSw({ windows: [background, foreground] });
    const close = vi.fn();

    await sw.dispatch("notificationclick", {
      notification: {
        close,
        data: { navigate: "https://app.threadlines.dev/env-1/thread-b" },
      },
    });

    expect(close).toHaveBeenCalledOnce();
    expect(foreground.postMessage).toHaveBeenCalledOnce();
    const [message, transfer] = foreground.postMessage.mock.calls[0]!;
    expect({ ...message }).toMatchObject({
      type: "threadlines:navigate",
      url: "https://app.threadlines.dev/env-1/thread-b",
    });
    expect(Array.isArray(transfer)).toBe(true);
    expect(transfer).toHaveLength(1);
    expect(background.postMessage).not.toHaveBeenCalled();
    expect(foreground.navigate).not.toHaveBeenCalled();
    expect(sw.openWindow).not.toHaveBeenCalled();
  });

  it("opens a new window when no web app window is open", async () => {
    const sw = loadPushSw({ windows: [] });
    await sw.dispatch("notificationclick", {
      notification: {
        close: vi.fn(),
        data: { navigate: "https://app.threadlines.dev/env-1/thread-b" },
      },
    });

    expect(sw.openWindow).toHaveBeenCalledWith("https://app.threadlines.dev/env-1/thread-b");
  });

  it("still calls showNotification promptly when getNotifications stalls", async () => {
    const sw = loadPushSw();
    sw.getNotifications.mockImplementation(() => new Promise(() => undefined));

    await sw.dispatch("push", {
      data: {
        json: () => ({
          notification: {
            title: "Build done",
            body: "Finished · Studio Mac",
            navigate: "https://app.threadlines.dev/env-1/thread-b",
            alertId: "alert-stall",
          },
        }),
      },
    });

    expect(sw.showNotification).toHaveBeenCalledWith("Build done", {
      body: "Finished · Studio Mac",
      tag: "/env-1/thread-b",
      renotify: true,
      data: {
        navigate: "https://app.threadlines.dev/env-1/thread-b",
        alertId: "alert-stall",
      },
    });
  });

  it("does not navigate a hidden window whose focus() failed; falls back to openWindow", async () => {
    const hidden = makeClient({
      url: "https://app.threadlines.dev/env-1/thread-a",
      focused: false,
      visibilityState: "hidden",
      postMessage: vi.fn(),
      focus: vi.fn(async () => {
        throw new Error("NotAllowedError");
      }),
    });
    const sw = loadPushSw({ windows: [hidden] });

    await sw.dispatch("notificationclick", {
      notification: {
        close: vi.fn(),
        data: { navigate: "https://app.threadlines.dev/env-1/thread-b" },
      },
    });

    expect(hidden.postMessage.mock.calls[0]?.[0]).toMatchObject({ requireVisible: true });
    expect(hidden.navigate).not.toHaveBeenCalled();
    expect(sw.openWindow).toHaveBeenCalledWith("https://app.threadlines.dev/env-1/thread-b");
  });

  it("falls back to navigate() when the open window reports navigation failure (false)", async () => {
    const foreground = makeClient({
      url: "https://app.threadlines.dev/env-1/thread-a",
      focused: true,
      visibilityState: "visible",
      postMessage: vi.fn((_msg: unknown, transfer?: MessagePort[]) => {
        transfer?.[0]?.postMessage(false);
      }),
    });
    const sw = loadPushSw({ windows: [foreground] });

    await sw.dispatch("notificationclick", {
      notification: {
        close: vi.fn(),
        data: { navigate: "https://app.threadlines.dev/env-1/thread-b" },
      },
    });

    expect(foreground.postMessage).toHaveBeenCalledOnce();
    expect(foreground.navigate).toHaveBeenCalledWith("https://app.threadlines.dev/env-1/thread-b");
    expect(sw.openWindow).not.toHaveBeenCalled();
  });

  it("retries a failed display without silencing the first successful notification", async () => {
    const sw = loadPushSw();
    const event = {
      data: {
        json: () => ({ notification: { title: "Done", navigate: "/e/t", alertId: "retry" } }),
      },
    };
    sw.showNotification.mockRejectedValueOnce(new Error("display failed"));
    await expect(sw.dispatch("push", event)).rejects.toThrow("display failed");
    await sw.dispatch("push", event);
    expect(sw.showNotification.mock.calls[1]?.[1]?.renotify).toBe(true);
  });

  it("uses the scope for malformed notifications and still opens it if enumeration rejects", async () => {
    const sw = loadPushSw();
    await sw.dispatch("push", {});
    const data = sw.showNotification.mock.calls[0]?.[1]?.data;
    sw.matchAll.mockRejectedValueOnce(new Error("unavailable"));
    await sw.dispatch("notificationclick", { notification: { close: vi.fn(), data } });
    expect(sw.openWindow).toHaveBeenCalledWith("https://app.threadlines.dev/");
  });

  it("lets the actual page listener switch a slowly resuming app before the router finishes", async () => {
    const page = Object.assign(new EventTarget(), { visibilityState: "hidden" });
    const worker = new EventTarget() as ServiceWorkerContainer;
    vi.stubGlobal("document", page);
    vi.stubGlobal("window", { location: new URL("https://app.threadlines.dev/env-1/thread-a") });
    const navigate = vi.fn(() => new Promise<void>(() => undefined));
    const dispose = installPushNavigation(worker, navigate);
    const client = makeClient({
      focused: false,
      visibilityState: "hidden",
      focus: vi.fn(() => new Promise(() => undefined)),
      postMessage: vi.fn((data, ports) => {
        worker.dispatchEvent(new MessageEvent("message", { data, ports }));
        expect(navigate).not.toHaveBeenCalled();
        page.visibilityState = "visible";
        page.dispatchEvent(new Event("visibilitychange"));
      }),
    });
    const sw = loadPushSw({ windows: [client] });
    try {
      await sw.dispatch("notificationclick", {
        notification: { close: vi.fn(), data: { navigate: "/env-1/thread-b" } },
      });
      expect(navigate).toHaveBeenCalledWith("/env-1/thread-b");
      expect(client.navigate).not.toHaveBeenCalled();
      expect(sw.openWindow).not.toHaveBeenCalled();
    } finally {
      dispose();
    }
  });

  it("keeps the newer thread alert visible when an older push arrives again", async () => {
    const sw = loadPushSw();
    const push = (alertId: string) =>
      sw.dispatch("push", {
        data: {
          json: () => ({ notification: { alertId, title: alertId, navigate: "/env/thread" } }),
        },
      });
    await push("first");
    await push("second");
    const close = vi.fn();
    sw.getNotifications.mockResolvedValue([
      {
        close,
        tag: "/env/thread",
        title: "second",
        data: { navigate: "https://app.threadlines.dev/env/thread", alertId: "second" },
      },
    ]);
    await push("first");
    expect(close).toHaveBeenCalledOnce();
    expect(sw.showNotification).toHaveBeenLastCalledWith(
      "second",
      expect.objectContaining({
        silent: true,
        data: expect.objectContaining({ alertId: "second" }),
      }),
    );
  });

  it("does not reload an older tap after accepting a newer one", async () => {
    let decline!: () => void;
    const firstMessage = new Promise<void>((resolve) => {
      decline = resolve;
    });
    const client = makeClient();
    client.postMessage.mockImplementationOnce((_data, ports) => {
      void firstMessage.then(() => ports[0].postMessage(false, []));
    });
    const sw = loadPushSw({ windows: [client] });
    const tap = (navigate: string) =>
      sw.dispatch("notificationclick", { notification: { close: vi.fn(), data: { navigate } } });
    const first = tap("/env/a");
    await vi.waitFor(() => expect(client.postMessage).toHaveBeenCalledOnce());
    await tap("/env/b");
    decline();
    await first;
    expect(client.navigate).not.toHaveBeenCalled();
    expect(sw.openWindow).not.toHaveBeenCalled();
  });

  it("serializes concurrent duplicate pushes so only the first buzzes", async () => {
    const sw = loadPushSw({ existingNotifications: [] });
    const makePushEvent = () => ({
      data: {
        json: () => ({
          notification: {
            title: "Build done",
            body: "Finished · Studio Mac",
            navigate: "https://app.threadlines.dev/env-1/thread-b",
            alertId: "alert-concurrent",
          },
        }),
      },
    });

    await Promise.all([sw.dispatch("push", makePushEvent()), sw.dispatch("push", makePushEvent())]);

    expect(sw.showNotification).toHaveBeenCalledTimes(2);
    expect(sw.showNotification.mock.calls[0]?.[1]).toMatchObject({
      tag: "/env-1/thread-b",
      renotify: true,
    });
    expect(sw.showNotification.mock.calls[1]?.[1]).toMatchObject({
      tag: "/env-1/thread-b",
      renotify: false,
      silent: true,
    });
  });

  it("skips focus() when the open window is already focused so a slow focus() cannot cause a reload", async () => {
    const foreground = makeClient({
      url: "https://app.threadlines.dev/env-1/thread-a",
      focused: true,
      visibilityState: "visible",
      focus: vi.fn(() => new Promise(() => undefined)),
    });
    const sw = loadPushSw({ windows: [foreground] });

    await sw.dispatch("notificationclick", {
      notification: {
        close: vi.fn(),
        data: { navigate: "https://app.threadlines.dev/env-1/thread-b" },
      },
    });

    expect(foreground.focus).not.toHaveBeenCalled();
    expect(foreground.postMessage).toHaveBeenCalledOnce();
    expect(foreground.navigate).not.toHaveBeenCalled();
    expect(sw.openWindow).not.toHaveBeenCalled();
  });

  it("navigates the most recently focused window (not an earlier unresponsive one) on multi-window fallback", async () => {
    const first = makeClient({
      url: "https://app.threadlines.dev/env-1/thread-1",
      focused: true,
      visibilityState: "visible",
      postMessage: vi.fn((_msg: unknown, transfer?: MessagePort[]) => {
        transfer?.[0]?.postMessage(false);
      }),
    });
    const second = makeClient({
      url: "https://app.threadlines.dev/env-1/thread-2",
      focused: false,
      visibilityState: "hidden",
      focus: vi.fn(async () => undefined),
      postMessage: vi.fn((_msg: unknown, transfer?: MessagePort[]) => {
        transfer?.[0]?.postMessage(false);
      }),
    });
    const sw = loadPushSw({ windows: [first, second] });

    await sw.dispatch("notificationclick", {
      notification: {
        close: vi.fn(),
        data: { navigate: "https://app.threadlines.dev/env-1/thread-target" },
      },
    });

    expect(second.focus).toHaveBeenCalledOnce();
    expect(first.navigate).not.toHaveBeenCalled();
    expect(second.navigate).toHaveBeenCalledWith("https://app.threadlines.dev/env-1/thread-target");
    expect(sw.openWindow).not.toHaveBeenCalled();
  });

  it("does not open a second window while a slow document navigation is still pending", async () => {
    const foreground = makeClient({
      url: "https://app.threadlines.dev/env-1/thread-a",
      focused: true,
      visibilityState: "visible",
      postMessage: vi.fn((_msg: unknown, transfer?: MessagePort[]) => {
        transfer?.[0]?.postMessage(false);
      }),
      navigate: vi.fn(() => new Promise(() => undefined)),
    });
    const sw = loadPushSw({ windows: [foreground] });

    await sw.dispatch("notificationclick", {
      notification: {
        close: vi.fn(),
        data: { navigate: "https://app.threadlines.dev/env-1/thread-b" },
      },
    });

    expect(foreground.navigate).toHaveBeenCalledOnce();
    expect(sw.openWindow).not.toHaveBeenCalled();
  });
});
