import type { EnvironmentId, FleetUpdateStatus } from "@threadlines/contracts";
import { compareSemverVersions } from "@threadlines/shared/semver";

// Relay reconnects can wait 30 seconds and then 60 more. Leave time
// for the desktop to return and send a fresh snapshot after the second try.
export const FLEET_RECONNECT_WAIT_MS = 120_000;

export interface PendingRestart {
  requestId: string;
  version: string;
  startedAt: number;
}

export function pendingRestart(id: EnvironmentId): PendingRestart | null {
  try {
    const value = JSON.parse(
      localStorage.getItem(`fleet-restart:${id}`) ?? "null",
    ) as PendingRestart | null;
    return value &&
      typeof value.requestId === "string" &&
      typeof value.version === "string" &&
      Number.isFinite(value.startedAt)
      ? value
      : null;
  } catch {
    return null;
  }
}

export function rememberRestart(id: EnvironmentId, pending: PendingRestart | null) {
  try {
    if (pending) localStorage.setItem(`fleet-restart:${id}`, JSON.stringify(pending));
    else localStorage.removeItem(`fleet-restart:${id}`);
  } catch {
    /* The target keeps its own restart record. */
  }
}

export function restartResolved(
  status: FleetUpdateStatus | null | undefined,
  pending: PendingRestart | null,
  now: number,
) {
  if (!pending || !status?.desktop || status.desktop.stage === "restarting") return false;
  return (
    (status.lastRestart?.requestId === pending.requestId &&
      status.lastRestart.outcome !== "restarting") ||
    status.desktop.currentVersion === pending.version ||
    now - pending.startedAt >= FLEET_RECONNECT_WAIT_MS
  );
}

export function restartMessage(
  status: FleetUpdateStatus | null | undefined,
  pending: PendingRestart | null,
  now: number,
  label: string,
) {
  const last = status?.lastRestart;
  const waiting = pending && last?.requestId !== pending.requestId;
  if (waiting && status?.desktop?.currentVersion === pending.version) {
    return `${label} is running Threadlines ${pending.version}.`;
  }
  if (
    !waiting &&
    last?.outcome === "verified" &&
    status?.desktop?.currentVersion === last.version
  ) {
    return `Updated to ${last.version}.`;
  }
  if (waiting || last?.outcome === "restarting") {
    if (pending && now - pending.startedAt >= FLEET_RECONNECT_WAIT_MS) {
      return `Couldn't confirm the update. Reconnect to ${label}. If it stays offline, open Threadlines there and check the version.`;
    }
    return `Waiting for ${label} to restart and confirm Threadlines ${pending?.version ?? last?.version}.`;
  }
  if (last?.outcome === "unconfirmed") {
    // The desktop can explain why this install failed after its server returns.
    if (status?.desktop?.error === "install" && status.desktop.version === last.version) {
      return null;
    }
    // A later update already took this computer past the one in doubt.
    if (status?.desktop && compareSemverVersions(status.desktop.currentVersion, last.version) > 0) {
      return null;
    }
    return `Couldn't confirm the update to ${last.version}. Check Threadlines on ${label} before trying again.`;
  }
  return null;
}
