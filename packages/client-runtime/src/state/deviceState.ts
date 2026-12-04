/**
 * Reading a `DeviceServiceState` the way the Device tab and Settings → Devices
 * both need it: which platforms work, what the install line says, which
 * version of a tool is on disk. Pure, so every client words it the same.
 */
import type {
  DeviceAgentActivity,
  DeviceBooting,
  DevicePlatform,
  DeviceServiceState,
  DeviceSession,
  DeviceSummary,
  DeviceToolVersion,
  ThreadId,
} from "@threadlines/contracts";

export const devicePlatformName = (platform: DevicePlatform) =>
  platform === "ios" ? "iOS" : "Android";

/**
 * The line shown while a tool installs: "Installing expo-device-hub 0.22.1…",
 * or "Updating expo-device-hub from 0.21.0 to 0.22.1…" when an older one is
 * on disk. Ported from T3 Code's `deviceToolInstallMessage`.
 */
export function deviceToolInstallMessage(name: string, tool: DeviceToolVersion | undefined) {
  if (!tool) return `Installing ${name}…`;
  const previous =
    tool.runningVersion ??
    [...tool.installedVersions].sort((a, b) => a.localeCompare(b, "en", { numeric: true })).at(-1);
  return previous && !tool.installedVersions.includes(tool.requiredVersion)
    ? `Updating ${name} from ${previous} to ${tool.requiredVersion}…`
    : `Installing ${name} ${tool.requiredVersion}…`;
}

/** The version to show for a tool: the running one, else the newest on disk. Null when none. */
export function deviceToolShownVersion(tool: DeviceToolVersion | undefined): string | null {
  if (!tool) return null;
  return (
    tool.runningVersion ??
    (tool.installedVersions.includes(tool.requiredVersion)
      ? tool.requiredVersion
      : ([...tool.installedVersions]
          .sort((a, b) => a.localeCompare(b, "en", { numeric: true }))
          .at(-1) ?? null))
  );
}

/** A tool on disk that is not the version this server wants. */
export const deviceToolNeedsUpdate = (tool: DeviceToolVersion | undefined) =>
  tool !== undefined &&
  tool.installedVersions.length > 0 &&
  !tool.installedVersions.includes(tool.requiredVersion);

export const isDeviceHostBusy = (state: DeviceServiceState) =>
  state.hostStatus === "installing" || state.hostStatus === "starting";

/** Whether `platform` can be used, and the one line saying why not or what is there. */
export function devicePlatformStatus(
  state: DeviceServiceState,
  platform: DevicePlatform,
): { readonly ready: boolean; readonly message: string } {
  const name = devicePlatformName(platform);
  const availability = state.platforms.find((candidate) => candidate.platform === platform);
  if (!availability || !availability.available) {
    return {
      ready: false,
      message:
        availability?.reason ??
        (platform === "ios"
          ? "iOS Simulators need a Mac with Xcode installed."
          : "Android Emulators need the Android SDK with the emulator installed."),
    };
  }
  const hasDevices = state.devices.some((device) => device.platform === platform);
  if (state.hostStatus === "ready" && !hasDevices) {
    if (state.incompletePlatforms.includes(platform)) {
      return {
        ready: false,
        message: `No ${name} devices were listed because the listing failed. Refresh to try again.`,
      };
    }
    return {
      ready: false,
      message:
        platform === "ios"
          ? "Xcode is installed, but there is no iOS Simulator. Add a runtime in Xcode → Settings → Components."
          : "The Android SDK is installed, but there is no virtual device. Make one in Android Studio → Device Manager.",
    };
  }
  return {
    ready: true,
    // A working platform can still carry a note (Android without Java can show
    // running emulators but not start one).
    message:
      availability.reason ??
      (platform === "ios"
        ? "Xcode and the iOS Simulator are installed."
        : "The Android SDK and Emulator are installed."),
  };
}

/** Booted devices first, then by name, grouped by platform (iOS first). */
export function groupDevicesByPlatform(devices: ReadonlyArray<DeviceSummary>) {
  const groups: Array<{ platform: DevicePlatform; devices: DeviceSummary[] }> = [];
  for (const platform of ["ios", "android"] as const) {
    const listed = devices
      .filter((device) => device.platform === platform)
      .toSorted((a, b) => Number(b.booted) - Number(a.booted) || a.name.localeCompare(b.name));
    if (listed.length > 0) groups.push({ platform, devices: listed });
  }
  return groups;
}

export const threadDeviceSessions = (
  state: DeviceServiceState,
  threadId: ThreadId,
): ReadonlyArray<DeviceSession> =>
  state.sessions.filter((session) => session.threadId === threadId);

export const threadBootingDevices = (
  state: DeviceServiceState,
  threadId: ThreadId,
): ReadonlyArray<DeviceBooting> =>
  state.bootingDevices.filter((device) => device.threadId === threadId);

export const threadAgentDeviceActivity = (
  state: DeviceServiceState,
  threadId: ThreadId,
): ReadonlyArray<DeviceAgentActivity> =>
  (state.agentActivity ?? []).filter((entry) => entry.threadId === threadId);

/**
 * Sessions an agent opened for a thread that a previous state did not have:
 * the ones that should bring the Device tab up for whoever is watching. The
 * first state a client sees is not compared: a session already open then did
 * not just appear.
 */
export function newAgentDeviceSessions(
  previous: DeviceServiceState,
  next: DeviceServiceState,
  threadId: ThreadId,
): ReadonlyArray<DeviceSession> {
  const known = new Set(
    previous.sessions
      .filter((session) => session.threadId === threadId)
      .map((session) => `${session.deviceId}\u0000${session.openedAt}`),
  );
  return next.sessions.filter(
    (session) =>
      session.threadId === threadId &&
      session.openedBy === "agent" &&
      !known.has(`${session.deviceId}\u0000${session.openedAt}`),
  );
}

/** Agent-initiated boots for a thread that were not already booting in `previous`. */
export function newAgentBootingDevices(
  previous: DeviceServiceState,
  next: DeviceServiceState,
  threadId: ThreadId,
): ReadonlyArray<DeviceBooting> {
  const known = new Set(
    previous.bootingDevices
      .filter((entry) => entry.threadId === threadId && entry.openedBy === "agent")
      .map((entry) => entry.id),
  );
  return next.bootingDevices.filter(
    (entry) => entry.threadId === threadId && entry.openedBy === "agent" && !known.has(entry.id),
  );
}

/** Running agent device actions for a thread whose sequence advanced past `previous`. */
export function newAgentDeviceActivity(
  previous: DeviceServiceState,
  next: DeviceServiceState,
  threadId: ThreadId,
): ReadonlyArray<DeviceAgentActivity> {
  const previousSequenceByDevice = new Map<string, number>();
  for (const entry of previous.agentActivity ?? []) {
    if (entry.threadId !== threadId) continue;
    const current = previousSequenceByDevice.get(entry.deviceId) ?? -1;
    if (entry.sequence > current) previousSequenceByDevice.set(entry.deviceId, entry.sequence);
  }
  return (next.agentActivity ?? []).filter(
    (entry) =>
      entry.threadId === threadId &&
      entry.phase === "running" &&
      entry.sequence > (previousSequenceByDevice.get(entry.deviceId) ?? -1),
  );
}

/** Summarized active agent device status for a thread (tab strip, launcher, panel banner). */
export interface ThreadAgentDeviceStatus {
  readonly deviceId: string;
  readonly deviceName: string | null;
  readonly label: string;
  readonly phase: "running" | "recent";
  readonly booting: boolean;
}

/** Whether an agent is actively booting or running an action on a device for `threadId`. */
export function hasLiveAgentDeviceWork(state: DeviceServiceState, threadId: ThreadId): boolean {
  return (
    state.bootingDevices.some(
      (entry) => entry.threadId === threadId && entry.openedBy === "agent",
    ) ||
    (state.agentActivity ?? []).some(
      (entry) => entry.threadId === threadId && entry.phase === "running",
    )
  );
}

/**
 * The lead agent device status for `threadId`: newest running command first,
 * then an agent-initiated boot, then newest recent command. Null when idle.
 */
export function activeAgentDeviceStatus(
  state: DeviceServiceState,
  threadId: ThreadId,
): ThreadAgentDeviceStatus | null {
  const deviceNameOf = (deviceId: string) =>
    state.devices.find((device) => device.id === deviceId)?.name ?? null;
  const activity = threadAgentDeviceActivity(state, threadId);
  const running = activity
    .filter((entry) => entry.phase === "running")
    .toSorted((a, b) => b.sequence - a.sequence)[0];
  if (running) {
    return {
      deviceId: running.deviceId,
      deviceName: deviceNameOf(running.deviceId),
      label: running.label,
      phase: "running",
      booting: false,
    };
  }
  const booting = state.bootingDevices.find(
    (entry) => entry.threadId === threadId && entry.openedBy === "agent",
  );
  if (booting) {
    return {
      deviceId: booting.id,
      deviceName: booting.name,
      label: `starting ${booting.name}`,
      phase: "running",
      booting: true,
    };
  }
  const recent = activity.toSorted((a, b) => b.sequence - a.sequence)[0];
  if (recent) {
    return {
      deviceId: recent.deviceId,
      deviceName: deviceNameOf(recent.deviceId),
      label: recent.label,
      phase: "recent",
      booting: false,
    };
  }
  return null;
}
