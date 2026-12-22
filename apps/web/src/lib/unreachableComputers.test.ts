import { EnvironmentId } from "@threadlines/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  resetSavedEnvironmentRegistryStoreForTests,
  resetSavedEnvironmentRuntimeStoreForTests,
  useSavedEnvironmentRegistryStore,
  useSavedEnvironmentRuntimeStore,
} from "../environments/runtime/catalog";
import {
  readUnreachableComputers,
  subscribeUnreachableComputers,
  UNREACHABLE_GRACE_MS,
} from "./unreachableComputers";

const WINDOWS = EnvironmentId.make("environment-windows");

function setConnection(connectionState: "connected" | "connecting" | "disconnected"): void {
  useSavedEnvironmentRuntimeStore.getState().patch(WINDOWS, { connectionState });
}

describe("unreachable computers", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    // Saving the list has nowhere to go here, and says so.
    vi.spyOn(console, "error").mockImplementation(() => {});
    useSavedEnvironmentRegistryStore.getState().upsert({
      environmentId: WINDOWS,
      label: "Windows PC",
      httpBaseUrl: "https://windows.example.com/",
      wsBaseUrl: "wss://windows.example.com/",
      createdAt: "2026-04-09T00:00:00.000Z",
      lastConnectedAt: null,
    });
  });

  afterEach(() => {
    resetSavedEnvironmentRegistryStoreForTests();
    resetSavedEnvironmentRuntimeStoreForTests();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("counts a computer as lost only once it has been gone a moment, through its retries", () => {
    setConnection("connected");
    const changed = vi.fn();
    const stop = subscribeUnreachableComputers(changed);
    try {
      // A blip: back before the grace ends.
      setConnection("disconnected");
      vi.advanceTimersByTime(UNREACHABLE_GRACE_MS - 1);
      setConnection("connected");
      vi.advanceTimersByTime(UNREACHABLE_GRACE_MS);
      expect(changed).not.toHaveBeenCalled();

      // Gone: a retry doesn't start the grace over, or bring it back.
      setConnection("disconnected");
      vi.advanceTimersByTime(UNREACHABLE_GRACE_MS - 1);
      setConnection("connecting");
      vi.advanceTimersByTime(1);
      expect([...readUnreachableComputers()]).toEqual([WINDOWS]);
      setConnection("disconnected");
      expect(changed).toHaveBeenCalledTimes(1);

      setConnection("connected");
      expect(readUnreachableComputers().size).toBe(0);
      expect(changed).toHaveBeenCalledTimes(2);
    } finally {
      stop();
    }
  });

  it("starts with a computer that was already gone, and forgets one that is removed", () => {
    setConnection("disconnected");
    const stop = subscribeUnreachableComputers(vi.fn());
    try {
      expect([...readUnreachableComputers()]).toEqual([WINDOWS]);
      useSavedEnvironmentRegistryStore.getState().remove(WINDOWS);
      expect(readUnreachableComputers().size).toBe(0);
    } finally {
      stop();
    }
  });
});
