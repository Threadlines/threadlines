import { EnvironmentId } from "@threadlines/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import type { SavedEnvironmentRecord } from "../environments/runtime/catalog";
import type { EnvironmentConnection } from "../environments/runtime/connection";

const readRelayDeviceCredentials = vi.fn();

vi.mock("../environments/runtime/relayCredentials", () => ({
  readRelayDeviceCredentials: (...args: unknown[]) => readRelayDeviceCredentials(...args),
}));

import {
  isEnvironmentRemoving,
  markEnvironmentRemoving,
  notePushAlertsEnabledInMemory,
  PUSH_ALERTS_STORAGE_KEY,
  unmarkEnvironmentRemoving,
  unregisterPushForRemovedEnvironment,
} from "./pushRelayCleanup";

const ENV_ID = EnvironmentId.make("env-1");

const pairedRecord = {
  environmentId: ENV_ID,
  label: "Studio Mac",
  relay: {
    version: 2,
    relayOrigin: "https://relay.example.test",
    hostId: "host-1",
    deviceId: "device-old",
  },
} as unknown as SavedEnvironmentRecord;

describe("unregisterPushForRemovedEnvironment", () => {
  const storage = new Map<string, string>();
  const originalLocalStorage = globalThis.localStorage;
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    storage.clear();
    notePushAlertsEnabledInMemory(false);
    readRelayDeviceCredentials.mockReset();
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: {
        getItem: (key: string) => storage.get(key) ?? null,
        setItem: (key: string, value: string) => {
          storage.set(key, value);
        },
        removeItem: (key: string) => {
          storage.delete(key);
        },
      },
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: originalLocalStorage,
    });
    globalThis.fetch = originalFetch;
  });

  it("unregisters push on both the relay and the computer when push alerts are enabled", async () => {
    storage.set(PUSH_ALERTS_STORAGE_KEY, JSON.stringify({ enabled: true }));
    readRelayDeviceCredentials.mockResolvedValue({ deviceSecret: "secret-123" });
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ removed: true })));
    globalThis.fetch = fetchMock as typeof fetch;
    const unregisterRpc = vi.fn(async () => undefined);
    const connection = {
      client: { push: { unregister: unregisterRpc } },
    } as unknown as EnvironmentConnection;

    await unregisterPushForRemovedEnvironment({
      environmentId: ENV_ID,
      record: pairedRecord,
      connection,
    });

    expect(fetchMock).toHaveBeenCalledOnce();
    const [url, init] = fetchMock.mock.calls[0] as unknown as [URL, RequestInit];
    expect(url.href).toBe("https://relay.example.test/v2/hosts/host-1/devices/device-old/push");
    expect(init.method).toBe("DELETE");
    expect((init.headers as Record<string, string>).authorization).toBe("Bearer secret-123");
    expect(JSON.parse(String(init.body))).toEqual({ revision: expect.any(Number) });
    expect(unregisterRpc).toHaveBeenCalledOnce();
  });

  it("does nothing when push alerts are not enabled", async () => {
    const fetchMock = vi.fn();
    globalThis.fetch = fetchMock as typeof fetch;
    const unregisterRpc = vi.fn(async () => undefined);
    const connection = {
      client: { push: { unregister: unregisterRpc } },
    } as unknown as EnvironmentConnection;

    await unregisterPushForRemovedEnvironment({
      environmentId: ENV_ID,
      record: pairedRecord,
      connection,
    });

    expect(fetchMock).not.toHaveBeenCalled();
    expect(unregisterRpc).not.toHaveBeenCalled();
  });

  it("still cleans up when enabled in memory despite missing localStorage and swallows sync throws", async () => {
    notePushAlertsEnabledInMemory(true);
    readRelayDeviceCredentials.mockImplementation(() => {
      throw new Error("sync credential read failure");
    });
    const unregisterRpc = vi.fn(() => {
      throw new Error("sync rpc failure");
    });
    const connection = {
      client: { push: { unregister: unregisterRpc } },
    } as unknown as EnvironmentConnection;

    await expect(
      unregisterPushForRemovedEnvironment({
        environmentId: ENV_ID,
        record: pairedRecord,
        connection,
      }),
    ).resolves.toBeUndefined();
    expect(unregisterRpc).toHaveBeenCalledOnce();
  });

  it("does not start a late DELETE after timing out on credentials", async () => {
    vi.useFakeTimers();
    notePushAlertsEnabledInMemory(true);
    let finish!: (credentials: { deviceSecret: string }) => void;
    readRelayDeviceCredentials.mockReturnValue(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    const request = vi.fn();
    globalThis.fetch = request;
    const cleanup = unregisterPushForRemovedEnvironment({
      environmentId: ENV_ID,
      record: pairedRecord,
      connection: null,
    });
    await vi.advanceTimersByTimeAsync(3000);
    await cleanup;
    finish({ deviceSecret: "secret-123" });
    await Promise.resolve();
    expect(request).not.toHaveBeenCalled();
  });

  it("retries a stale DELETE once with a newer revision", async () => {
    notePushAlertsEnabledInMemory(true);
    readRelayDeviceCredentials.mockResolvedValue({ deviceSecret: "secret-123" });
    const request = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ removed: false }))
      .mockResolvedValueOnce(Response.json({ removed: true }));
    globalThis.fetch = request;
    await unregisterPushForRemovedEnvironment({
      environmentId: ENV_ID,
      record: pairedRecord,
      connection: null,
    });
    expect(request).toHaveBeenCalledTimes(2);
    expect(JSON.parse(request.mock.calls[1]![1].body).revision).toBeGreaterThan(
      JSON.parse(request.mock.calls[0]![1].body).revision,
    );
  });

  it("observes another window's removal and expires it if that window closed", () => {
    vi.useFakeTimers();
    storage.set(`threadlines:push-alerts:removing:${ENV_ID}`, String(Date.now() + 30000));
    expect(isEnvironmentRemoving(ENV_ID)).toBe(true);
    vi.advanceTimersByTime(30001);
    expect(isEnvironmentRemoving(ENV_ID)).toBe(false);
  });

  it("ref-counts environments currently being removed", () => {
    expect(isEnvironmentRemoving(ENV_ID)).toBe(false);
    markEnvironmentRemoving(ENV_ID);
    markEnvironmentRemoving(ENV_ID);
    expect(isEnvironmentRemoving(ENV_ID)).toBe(true);
    unmarkEnvironmentRemoving(ENV_ID);
    expect(isEnvironmentRemoving(ENV_ID)).toBe(true);
    unmarkEnvironmentRemoving(ENV_ID);
    expect(isEnvironmentRemoving(ENV_ID)).toBe(false);
  });
});
