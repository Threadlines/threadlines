import type {
  DeviceAgentActivity,
  DeviceBooting,
  DeviceServiceState,
  DeviceSession,
  ThreadId,
} from "@threadlines/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  activeAgentDeviceStatus,
  deviceToolInstallMessage,
  hasLiveAgentDeviceWork,
  newAgentBootingDevices,
  newAgentDeviceActivity,
  newAgentDeviceSessions,
} from "./deviceState.ts";

describe("deviceToolInstallMessage", () => {
  it("says installing for a fresh tool and updating from the old version otherwise", () => {
    expect(
      deviceToolInstallMessage("expo-device-hub", {
        requiredVersion: "0.22.1",
        installedVersions: [],
        runningVersion: null,
      }),
    ).toBe("Installing expo-device-hub 0.22.1…");
    expect(
      deviceToolInstallMessage("expo-device-hub", {
        requiredVersion: "0.22.1",
        installedVersions: ["0.9.0", "0.21.0"],
        runningVersion: null,
      }),
    ).toBe("Updating expo-device-hub from 0.21.0 to 0.22.1…");
  });
});

describe("agent device detection", () => {
  const thread = "thread-1" as ThreadId;
  const session = (deviceId: string, openedBy: "user" | "agent"): DeviceSession => ({
    threadId: thread,
    deviceId,
    platform: "ios",
    openedAt: "2026-11-20T00:00:00.000Z",
    bootedByThreadlines: false,
    openedBy,
  });
  const booting = (
    id: string,
    openedBy?: "user" | "agent",
    threadId: ThreadId = thread,
  ): DeviceBooting => ({
    id,
    platform: "ios",
    name: `Device ${id}`,
    version: "iOS 27.2",
    booted: false,
    physical: false,
    threadId,
    ...(openedBy ? { openedBy } : {}),
  });
  const activity = (
    deviceId: string,
    phase: "running" | "recent",
    sequence: number,
    label = "tapping",
    threadId: ThreadId = thread,
  ): DeviceAgentActivity => ({
    threadId,
    deviceId,
    label,
    phase,
    updatedAt: "2026-11-20T00:00:00.000Z",
    sequence,
  });
  const state = (overrides: Partial<DeviceServiceState> = {}) =>
    ({
      devices: [],
      sessions: [],
      bootingDevices: [],
      ...overrides,
    }) as unknown as DeviceServiceState;

  it("finds only agent sessions this thread did not have before", () => {
    const before = state({ sessions: [session("A", "agent")] });
    const after = state({
      sessions: [
        session("A", "agent"),
        session("B", "user"),
        session("C", "agent"),
        { ...session("D", "agent"), threadId: "other" as ThreadId },
      ],
    });
    expect(newAgentDeviceSessions(before, after, thread).map((s) => s.deviceId)).toEqual(["C"]);
  });

  it("finds only new agent-initiated boots for this thread", () => {
    const before = state({ bootingDevices: [booting("A", "agent")] });
    const after = state({
      bootingDevices: [
        booting("A", "agent"),
        booting("B", "user"),
        booting("C", undefined),
        booting("D", "agent"),
        booting("E", "agent", "other" as ThreadId),
      ],
    });
    expect(newAgentBootingDevices(before, after, thread).map((entry) => entry.id)).toEqual(["D"]);
  });

  it("finds running activity whose sequence advanced past the previous state", () => {
    const before = state({ agentActivity: [activity("A", "running", 2)] });
    const after = state({
      agentActivity: [
        activity("A", "running", 2),
        activity("B", "recent", 3),
        activity("C", "running", 4, "taking screenshot"),
        activity("D", "running", 5, "tapping", "other" as ThreadId),
      ],
    });
    expect(newAgentDeviceActivity(before, after, thread).map((entry) => entry.deviceId)).toEqual([
      "C",
    ]);
  });

  it("reports live work and prioritizes running activity over booting and recent", () => {
    const withRecent = state({
      devices: [
        {
          id: "A",
          platform: "ios",
          name: "iPhone 16",
          version: "iOS 27.2",
          booted: true,
          physical: false,
        },
      ],
      agentActivity: [activity("A", "recent", 1, "taking screenshot")],
    });
    expect(hasLiveAgentDeviceWork(withRecent, thread)).toBe(false);
    expect(activeAgentDeviceStatus(withRecent, thread)).toEqual({
      deviceId: "A",
      deviceName: "iPhone 16",
      label: "taking screenshot",
      phase: "recent",
      booting: false,
    });

    const withBoot = state({
      bootingDevices: [booting("B", "agent")],
      agentActivity: [activity("A", "recent", 1, "taking screenshot")],
    });
    expect(hasLiveAgentDeviceWork(withBoot, thread)).toBe(true);
    expect(activeAgentDeviceStatus(withBoot, thread)).toEqual({
      deviceId: "B",
      deviceName: "Device B",
      label: "starting Device B",
      phase: "running",
      booting: true,
    });

    const withRunning = state({
      devices: [
        {
          id: "A",
          platform: "ios",
          name: "iPhone 16",
          version: "iOS 27.2",
          booted: true,
          physical: false,
        },
      ],
      bootingDevices: [booting("B", "agent")],
      agentActivity: [activity("A", "running", 2, "tapping")],
    });
    expect(hasLiveAgentDeviceWork(withRunning, thread)).toBe(true);
    expect(activeAgentDeviceStatus(withRunning, thread)).toEqual({
      deviceId: "A",
      deviceName: "iPhone 16",
      label: "tapping",
      phase: "running",
      booting: false,
    });
  });
});
