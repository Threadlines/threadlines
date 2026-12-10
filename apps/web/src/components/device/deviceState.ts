/**
 * The device state of each computer on the web side (docs/design/devices.md):
 * one `subscribeDeviceState` stream per computer, shared by every view that
 * follows it (the Device tab, Settings → Devices, the thread route watching
 * for an agent opening a device) and dropped when the last one leaves. The
 * stream follows a reconnect on its own; the last state stays until then.
 *
 * Also the device a thread's Device tab shows, and the calls the tab makes,
 * each naming the computer the device is on.
 */
import type {
  DeviceActionInput,
  DeviceCloseInput,
  DeviceDetail,
  DeviceLogsInput,
  DeviceLogsResult,
  DeviceOpenInput,
  DevicePlatform,
  DeviceServiceState,
  DeviceSession,
  DeviceShutdownInput,
  DeviceToolName,
  EnvironmentApi,
  EnvironmentId,
  ServerSettingsPatch,
  ThreadId,
} from "@threadlines/contracts";
import { scopedThreadKey } from "@threadlines/client-runtime";
import type { DeviceChannelApi } from "@threadlines/client-runtime/device";
import {
  newAgentBootingDevices,
  newAgentDeviceActivity,
  newAgentDeviceSessions,
} from "@threadlines/client-runtime/deviceState";
import { useCallback, useEffect, useMemo, useSyncExternalStore } from "react";

import { isEnvironmentApiAvailable, readEnvironmentApi } from "../../environmentApi";
import { usePrimaryEnvironmentDescriptor } from "../../environments/primary";
import {
  readEnvironmentConnection,
  readEnvironmentDescriptor,
  subscribeEnvironmentConnections,
  useSavedEnvironmentRuntimeStore,
} from "../../environments/runtime";
import {
  readThreadDeviceViews,
  resetDeviceViewsForTests,
  selectDeviceChip,
  useThreadDeviceViews,
} from "./deviceViewStore";

/** Whether a computer's server supports `device.logs` (Android logcat + iOS unified logs). */
export function environmentSupportsDeviceLogs(environmentId: EnvironmentId): boolean {
  return readEnvironmentDescriptor(environmentId)?.capabilities.deviceLogs === true;
}

/** `environmentSupportsDeviceLogs`, again whenever a computer's descriptor changes. */
export function useDeviceLogsSupported(environmentId: EnvironmentId | null): boolean {
  const primaryDescriptor = usePrimaryEnvironmentDescriptor();
  const linked = useSavedEnvironmentRuntimeStore((state) =>
    environmentId === null
      ? undefined
      : state.byId[environmentId]?.descriptor?.capabilities.deviceLogs,
  );
  if (environmentId === null) return false;
  return primaryDescriptor?.environmentId === environmentId
    ? primaryDescriptor.capabilities.deviceLogs === true
    : linked === true;
}

/** Whether a computer's server has devices (capability `devices`), as it last said. */
export function environmentSupportsDevices(environmentId: EnvironmentId): boolean {
  return readEnvironmentDescriptor(environmentId)?.capabilities.devices === true;
}

/** `environmentSupportsDevices`, again whenever a computer's descriptor changes. */
export function useDevicesSupported(environmentId: EnvironmentId | null): boolean {
  const primaryDescriptor = usePrimaryEnvironmentDescriptor();
  const linked = useSavedEnvironmentRuntimeStore((state) =>
    environmentId === null
      ? undefined
      : state.byId[environmentId]?.descriptor?.capabilities.devices,
  );
  if (environmentId === null) return false;
  return primaryDescriptor?.environmentId === environmentId
    ? primaryDescriptor.capabilities.devices === true
    : linked === true;
}

/** What caused the client to reveal a thread's Device tab. */
export interface AgentDeviceReveal {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly deviceId: string;
  readonly kind: "booting" | "session" | "activity";
  readonly platform?: DevicePlatform;
}

interface Followed {
  refs: number;
  /** What the subscription runs on: the connection, or a stand-in API in tests. */
  connection: object | null;
  unsubscribe: (() => void) | null;
}

const STAND_IN_CONNECTION = {};
let stopWatchingConnections: (() => void) | null = null;

const followed = new Map<EnvironmentId, Followed>();
let states: Readonly<Record<string, DeviceServiceState>> = {};
const listeners = new Set<() => void>();
const agentOpenListeners = new Set<
  (environmentId: EnvironmentId, session: DeviceSession) => void
>();
const agentRevealListeners = new Set<(reveal: AgentDeviceReveal) => void>();
/** Reveals queued while the user was away (or on a narrow sheet), per device, oldest to newest. */
const pendingAgentReveals = new Map<string, Array<AgentDeviceReveal>>();
/** In-flight agent boots already revealed, keyed by threadKey -> (bootingId -> platform). */
const activeBootRevealsByThreadKey = new Map<string, Map<string, DevicePlatform>>();
/** Last turn key for which each thread already ran an agent device reveal (persists across route unmounts). */
const revealedTurnByThreadKey = new Map<string, string>();

function emit() {
  for (const listener of listeners) listener();
}

function recordPendingReveal(threadKey: string, reveal: AgentDeviceReveal) {
  const current = pendingAgentReveals.get(threadKey) ?? [];
  const existing = current.find((entry) => entry.deviceId === reveal.deviceId);
  // Keep a stronger pending boot/session reveal for the same device instead of downgrading it
  // to an activity reveal that would expire after 5s while the user is still away, while
  // keeping other devices' pending reveals intact.
  const merged =
    existing !== undefined && reveal.kind === "activity" && existing.kind !== "activity"
      ? existing
      : reveal;
  const next = [...current.filter((entry) => entry.deviceId !== reveal.deviceId), merged];
  pendingAgentReveals.set(threadKey, next);
}

function upgradePendingBootReveal(
  threadKey: string,
  bootingId: string,
  sessionReveal: AgentDeviceReveal,
): boolean {
  const current = pendingAgentReveals.get(threadKey);
  if (!current) return false;
  const hadBoot = current.some((entry) => entry.kind === "booting" && entry.deviceId === bootingId);
  if (!hadBoot) return false;
  const next = [
    ...current.filter(
      (entry) =>
        !(entry.kind === "booting" && entry.deviceId === bootingId) &&
        entry.deviceId !== sessionReveal.deviceId,
    ),
    sessionReveal,
  ];
  pendingAgentReveals.set(threadKey, next);
  return true;
}

function trackActiveBootReveal(threadKey: string, bootingId: string, platform: DevicePlatform) {
  let threadBoots = activeBootRevealsByThreadKey.get(threadKey);
  if (!threadBoots) {
    threadBoots = new Map();
    activeBootRevealsByThreadKey.set(threadKey, threadBoots);
  }
  threadBoots.set(bootingId, platform);
}

function queueAndEmitReveal(threadKey: string, reveal: AgentDeviceReveal) {
  recordPendingReveal(threadKey, reveal);
  for (const listener of agentRevealListeners) listener(reveal);
}

export function isAgentDeviceRevealStillActive(
  state: DeviceServiceState,
  reveal: AgentDeviceReveal,
): boolean {
  if (reveal.kind === "booting") {
    return state.bootingDevices.some(
      (entry) => entry.threadId === reveal.threadId && entry.id === reveal.deviceId,
    );
  }
  if (reveal.kind === "session") {
    return state.sessions.some(
      (session) => session.threadId === reveal.threadId && session.deviceId === reveal.deviceId,
    );
  }
  // Activity-only reveals expire as soon as the agent's activity window clears,
  // even if a user-opened session stays open indefinitely.
  const hasActivity = (state.agentActivity ?? []).some(
    (entry) => entry.threadId === reveal.threadId && entry.deviceId === reveal.deviceId,
  );
  if (!hasActivity) return false;
  return (
    state.sessions.some(
      (session) => session.threadId === reveal.threadId && session.deviceId === reveal.deviceId,
    ) ||
    state.bootingDevices.some(
      (entry) => entry.threadId === reveal.threadId && entry.id === reveal.deviceId,
    )
  );
}

/**
 * Takes a state from the stream (always: it is in order, and a restarted
 * server starts its revision again) or from a call's answer (only when it is
 * not older than the one held).
 */
function receive(environmentId: EnvironmentId, next: DeviceServiceState, fromStream: boolean) {
  const previous = states[environmentId];
  if (!fromStream && previous !== undefined && next.revision < previous.revision) return;
  states = { ...states, [environmentId]: next };
  emit();

  if (previous === undefined) {
    // First snapshot (app load or reconnect): never open for already-open idle sessions,
    // but seed reveals for agent boots or running agent actions happening right now.
    const seededThreads = new Set<string>();
    for (const booting of next.bootingDevices) {
      if (booting.openedBy !== "agent") continue;
      const threadKey = scopedThreadKey({ environmentId, threadId: booting.threadId });
      seededThreads.add(threadKey);
      trackActiveBootReveal(threadKey, booting.id, booting.platform);
      queueAndEmitReveal(threadKey, {
        environmentId,
        threadId: booting.threadId,
        deviceId: booting.id,
        kind: "booting",
        platform: booting.platform,
      });
    }
    for (const activity of next.agentActivity ?? []) {
      if (activity.phase !== "running") continue;
      const threadKey = scopedThreadKey({ environmentId, threadId: activity.threadId });
      if (seededThreads.has(threadKey)) continue;
      queueAndEmitReveal(threadKey, {
        environmentId,
        threadId: activity.threadId,
        deviceId: activity.deviceId,
        kind: "activity",
      });
    }
    return;
  }

  const threadIds = new Set<ThreadId>([
    ...next.sessions.map((session) => session.threadId),
    ...next.bootingDevices.map((entry) => entry.threadId),
    ...(next.agentActivity ?? []).map((entry) => entry.threadId),
    ...previous.bootingDevices.map((entry) => entry.threadId),
  ]);

  for (const threadId of threadIds) {
    const threadKey = scopedThreadKey({ environmentId, threadId });
    for (const booting of newAgentBootingDevices(previous, next, threadId)) {
      trackActiveBootReveal(threadKey, booting.id, booting.platform);
      queueAndEmitReveal(threadKey, {
        environmentId,
        threadId,
        deviceId: booting.id,
        kind: "booting",
        platform: booting.platform,
      });
    }
    for (const session of newAgentDeviceSessions(previous, next, threadId)) {
      for (const listener of agentOpenListeners) listener(environmentId, session);
      const threadBoots = activeBootRevealsByThreadKey.get(threadKey);
      let matchedBootingId: string | undefined;
      if (threadBoots) {
        if (threadBoots.has(session.deviceId)) {
          matchedBootingId = session.deviceId;
        } else {
          // Android AVD id swap (AVD name -> emulator serial): match only a boot on the same
          // platform whose bootingDevices entry was removed atomically in this same state update,
          // so opening another already-running Android emulator never hijacks an active boot.
          for (const [bootingId, platform] of threadBoots) {
            if (platform !== session.platform) continue;
            const wasBooting = previous.bootingDevices.some(
              (entry) => entry.threadId === threadId && entry.id === bootingId,
            );
            const stillBooting = next.bootingDevices.some(
              (entry) => entry.threadId === threadId && entry.id === bootingId,
            );
            if (wasBooting && !stillBooting) {
              matchedBootingId = bootingId;
              break;
            }
          }
        }
      }
      if (matchedBootingId !== undefined && threadBoots) {
        threadBoots.delete(matchedBootingId);
        if (threadBoots.size === 0) activeBootRevealsByThreadKey.delete(threadKey);
        upgradePendingBootReveal(threadKey, matchedBootingId, {
          environmentId,
          threadId,
          deviceId: session.deviceId,
          kind: "session",
        });
        if (readThreadDeviceViews(threadKey).selected === matchedBootingId) {
          // Hand off seamlessly from the booting loading view (including Android AVD id swap)
          // without forcing focus back if the user already closed or left the Device tab.
          selectDeviceChip(threadKey, session.deviceId);
        }
      } else {
        queueAndEmitReveal(threadKey, {
          environmentId,
          threadId,
          deviceId: session.deviceId,
          kind: "session",
        });
      }
    }
    for (const activity of newAgentDeviceActivity(previous, next, threadId)) {
      queueAndEmitReveal(threadKey, {
        environmentId,
        threadId,
        deviceId: activity.deviceId,
        kind: "activity",
      });
    }
    const threadBoots = activeBootRevealsByThreadKey.get(threadKey);
    if (threadBoots) {
      for (const bootingId of threadBoots.keys()) {
        if (
          !next.bootingDevices.some(
            (entry) => entry.threadId === threadId && entry.id === bootingId,
          )
        ) {
          threadBoots.delete(bootingId);
        }
      }
      if (threadBoots.size === 0) activeBootRevealsByThreadKey.delete(threadKey);
    }
  }

  for (const [threadKey, list] of pendingAgentReveals) {
    const remaining = list.filter(
      (reveal) =>
        reveal.environmentId !== environmentId || isAgentDeviceRevealStillActive(next, reveal),
    );
    if (remaining.length === 0) {
      pendingAgentReveals.delete(threadKey);
    } else if (remaining.length !== list.length) {
      pendingAgentReveals.set(threadKey, remaining);
    }
  }
}

/** Subscribes each followed computer on its current connection, once. */
function syncConnections() {
  let cleared = false;
  for (const [environmentId, entry] of followed) {
    const connection =
      readEnvironmentConnection(environmentId) ??
      (isEnvironmentApiAvailable(environmentId) ? STAND_IN_CONNECTION : null);
    if (entry.connection === connection) continue;
    entry.unsubscribe?.();
    entry.unsubscribe = null;
    entry.connection = connection;
    const api = connection === null ? undefined : readEnvironmentApi(environmentId);
    if (api === undefined) {
      if (environmentId in states) {
        const { [environmentId]: _stale, ...rest } = states;
        states = rest;
        cleared = true;
      }
      continue;
    }
    entry.unsubscribe = api.device.subscribeState((state) => {
      // A late answer from a subscription already dropped is not this one's.
      if (followed.get(environmentId) !== entry || entry.connection !== connection) return;
      receive(environmentId, state, true);
    });
  }
  if (cleared) emit();
}

function follow(environmentId: EnvironmentId): () => void {
  let entry = followed.get(environmentId);
  if (entry === undefined) {
    entry = { refs: 0, connection: null, unsubscribe: null };
    followed.set(environmentId, entry);
  }
  stopWatchingConnections ??= subscribeEnvironmentConnections(syncConnections);
  syncConnections();
  entry.refs += 1;
  const held = entry;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    held.refs -= 1;
    if (held.refs > 0) return;
    held.unsubscribe?.();
    followed.delete(environmentId);
    if (environmentId in states) {
      const { [environmentId]: _stale, ...rest } = states;
      states = rest;
    }
    if (followed.size === 0) {
      stopWatchingConnections?.();
      stopWatchingConnections = null;
    }
  };
}

function subscribeStates(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Synchronous read of a computer's latest known device state (for event listeners). */
export function readDeviceState(environmentId: EnvironmentId): DeviceServiceState | null {
  return states[environmentId] ?? null;
}

/**
 * A computer's device state, followed while mounted. Null until its first
 * state arrives, and always for a computer whose server lacks `devices`
 * (pass `supported` false).
 */
export function useDeviceState(
  environmentId: EnvironmentId | null,
  supported: boolean,
): DeviceServiceState | null {
  const following = supported && environmentId !== null;
  useEffect(
    () => (following && environmentId !== null ? follow(environmentId) : undefined),
    [environmentId, following],
  );
  const read = useCallback(
    () => (environmentId === null ? undefined : states[environmentId]),
    [environmentId],
  );
  const state = useSyncExternalStore(subscribeStates, read, read);
  return following ? (state ?? null) : null;
}

/** Calls `listener` whenever an agent opens a device for a thread on a followed computer. */
export function onAgentOpenedDevice(
  listener: (environmentId: EnvironmentId, session: DeviceSession) => void,
): () => void {
  agentOpenListeners.add(listener);
  return () => {
    agentOpenListeners.delete(listener);
  };
}

/** Calls `listener` whenever an agent boots, opens, or drives a device on a followed computer. */
export function onAgentDeviceReveal(listener: (reveal: AgentDeviceReveal) => void): () => void {
  agentRevealListeners.add(listener);
  return () => {
    agentRevealListeners.delete(listener);
  };
}

/** Reads the newest still-active queued agent device reveal for `threadKey` without removing it. */
export function peekPendingAgentDeviceReveal(threadKey: string): AgentDeviceReveal | null {
  const list = pendingAgentReveals.get(threadKey);
  if (!list || list.length === 0) return null;
  for (let index = list.length - 1; index >= 0; index -= 1) {
    const candidate = list[index]!;
    const current = states[candidate.environmentId];
    if (current === undefined || isAgentDeviceRevealStillActive(current, candidate)) {
      return candidate;
    }
  }
  return null;
}

/** Reads and removes any queued agent device reveals for `threadKey`, returning the newest eligible one. */
export function consumePendingAgentDeviceReveal(threadKey: string): AgentDeviceReveal | null {
  const reveal = peekPendingAgentDeviceReveal(threadKey);
  pendingAgentReveals.delete(threadKey);
  return reveal;
}

/** Whether `threadKey` already auto-revealed the Device tab during `turnKey`. */
export function hasHandledDeviceRevealForTurn(threadKey: string, turnKey: string): boolean {
  return revealedTurnByThreadKey.get(threadKey) === turnKey;
}

/** Marks `turnKey` as having handled its Device tab auto-reveal (shared across boot, session, and activity). */
export function markDeviceRevealHandledForTurn(threadKey: string, turnKey: string): void {
  revealedTurnByThreadKey.set(threadKey, turnKey);
}

/**
 * Keeps passive `subscribeDeviceState` streams open for every connected computer
 * whose server advertises `devices`, so agent device opens and activity on other
 * threads are remembered until the user switches to them. Mount once at the root.
 */
export function DeviceSync() {
  const primaryDescriptor = usePrimaryEnvironmentDescriptor();
  const runtimeById = useSavedEnvironmentRuntimeStore((state) => state.byId);
  const environmentKey = useMemo(() => {
    const ids = new Set<EnvironmentId>();
    if (primaryDescriptor?.capabilities.devices === true) {
      ids.add(primaryDescriptor.environmentId);
    }
    for (const [id, entry] of Object.entries(runtimeById)) {
      if (entry.descriptor?.capabilities.devices === true) {
        ids.add(id as EnvironmentId);
      }
    }
    return [...ids].toSorted().join("\0");
  }, [primaryDescriptor, runtimeById]);

  useEffect(() => {
    const ids = (environmentKey === "" ? [] : environmentKey.split("\0")) as EnvironmentId[];
    const unfollows = ids.map((id) => follow(id));
    return () => {
      for (const unfollow of unfollows) unfollow();
    };
  }, [environmentKey]);

  return null;
}

// ── The device each thread's tab shows ─────────────────────────────────

/** Points a thread's Device tab at a device, or back at the picker (null). */
export function selectThreadDevice(
  threadKey: string,
  deviceId: string | null,
  options?: { readonly recordOrder?: boolean },
) {
  selectDeviceChip(threadKey, deviceId, options);
}

export function useSelectedThreadDevice(threadKey: string | null): string | null {
  return useThreadDeviceViews(threadKey).selected;
}

// ── Calls ──────────────────────────────────────────────────────────────

function deviceApi(environmentId: EnvironmentId): EnvironmentApi["device"] {
  const api = readEnvironmentApi(environmentId);
  if (api === undefined) {
    throw new Error("That computer is offline. Try again when it is back.");
  }
  return api.device;
}

/** What went wrong with a device call, in words the panel can show. */
export function deviceErrorText(error: unknown): string {
  const message =
    error instanceof Error
      ? error.message
      : typeof (error as { message?: unknown } | null)?.message === "string"
        ? (error as { message: string }).message
        : "";
  return message.trim().length > 0 ? message : "That did not work. Try again.";
}

export async function refreshDevices(environmentId: EnvironmentId): Promise<void> {
  receive(environmentId, await deviceApi(environmentId).list({ refresh: true }), false);
}

export async function updateDeviceTool(
  environmentId: EnvironmentId,
  tool: DeviceToolName,
): Promise<void> {
  receive(environmentId, await deviceApi(environmentId).updateTool({ tool }), false);
}

export function openDevice(environmentId: EnvironmentId, input: DeviceOpenInput) {
  return deviceApi(environmentId).open(input);
}

export function closeDevice(environmentId: EnvironmentId, input: DeviceCloseInput) {
  return deviceApi(environmentId).close(input);
}

export function shutdownDevice(environmentId: EnvironmentId, input: DeviceShutdownInput) {
  return deviceApi(environmentId).shutdown(input);
}

export function readDeviceDetail(
  environmentId: EnvironmentId,
  deviceId: string,
): Promise<DeviceDetail> {
  return deviceApi(environmentId).detail({ deviceId });
}

export function runDeviceAction(
  environmentId: EnvironmentId,
  input: DeviceActionInput,
): Promise<DeviceDetail> {
  return deviceApi(environmentId).action(input);
}

export function readDeviceLogs(
  environmentId: EnvironmentId,
  input: DeviceLogsInput,
): Promise<DeviceLogsResult> {
  if (!environmentSupportsDeviceLogs(environmentId)) {
    return Promise.reject(
      new Error("Reading device logs requires a newer Threadlines server on this computer."),
    );
  }
  return deviceApi(environmentId).logs(input);
}

/** "Use devices" and "Agents can use devices" on that computer, through its settings. */
export async function updateDeviceSettings(
  environmentId: EnvironmentId,
  patch: Pick<ServerSettingsPatch, "enableDevices" | "agentDeviceAccess">,
): Promise<void> {
  const api = readEnvironmentApi(environmentId);
  if (api === undefined) {
    throw new Error("That computer is offline. Try again when it is back.");
  }
  await api.settings.update(patch);
}

/**
 * The device channel of a computer, read again for every channel opened, so
 * a channel opened after a reconnect goes over the new connection.
 */
export function deviceChannelApi(environmentId: EnvironmentId): DeviceChannelApi {
  return {
    open: (input, listener, onClosed) => {
      const api = readEnvironmentApi(environmentId);
      if (api === undefined) {
        queueMicrotask(() => onClosed(new Error("That computer is offline.")));
        return () => {};
      }
      return api.device.channel.open(input, listener, onClosed);
    },
    send: async (input) => deviceApi(environmentId).channel.send(input),
    credit: async (input) => deviceApi(environmentId).channel.credit(input),
  };
}

export function resetDeviceStateForTests() {
  for (const entry of followed.values()) entry.unsubscribe?.();
  followed.clear();
  stopWatchingConnections?.();
  stopWatchingConnections = null;
  states = {};
  agentOpenListeners.clear();
  agentRevealListeners.clear();
  pendingAgentReveals.clear();
  activeBootRevealsByThreadKey.clear();
  revealedTurnByThreadKey.clear();
  resetDeviceViewsForTests();
  emit();
}
