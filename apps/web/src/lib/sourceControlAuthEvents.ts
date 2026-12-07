import type { EnvironmentId } from "@threadlines/contracts";

import { clearPullRequestRecordsForEnvironment } from "../environments/pullRequests/pullRequestRecordsStore";

export type SourceControlAuthChangeOrigin = "local" | "server";

type SourceControlAuthChangeListener = (
  environmentId: EnvironmentId | null,
  origin: SourceControlAuthChangeOrigin,
) => void;

const authChangeListeners = new Set<SourceControlAuthChangeListener>();
const observedAuthRevisionByEnvironment = new Map<EnvironmentId, number>();
let discoveryRefresher: ((environmentId: EnvironmentId) => void) | null = null;
let reconnectDiscoveryRefresher: ((environmentId: EnvironmentId) => void) | null = null;

/** Subscribe to source control host auth mutations so caches can evict immediately. */
export function subscribeSourceControlAuthChanges(
  listener: SourceControlAuthChangeListener,
): () => void {
  authChangeListeners.add(listener);
  return () => {
    authChangeListeners.delete(listener);
  };
}

/** Register the discovery refresh callback invoked when another tab or device changes auth. */
export function registerSourceControlDiscoveryRefresher(
  refresher: (environmentId: EnvironmentId) => void,
): void {
  discoveryRefresher = refresher;
}

/** Register the one-shot discovery refresh invoked when a saved computer reconnects. */
export function registerSourceControlReconnectRefresher(
  refresher: (environmentId: EnvironmentId) => void,
): void {
  reconnectDiscoveryRefresher = refresher;
}

/** Notify discovery state that a saved computer delivered a fresh config snapshot on reconnect. */
export function notifySourceControlEnvironmentReconnected(environmentId: EnvironmentId): void {
  if (!reconnectDiscoveryRefresher) {
    return;
  }
  try {
    reconnectDiscoveryRefresher(environmentId);
  } catch {
    // Ignore refresh failures; users can still trigger a manual rescan.
  }
}

export function notifySourceControlAuthChanged(
  environmentId: EnvironmentId | null,
  origin: SourceControlAuthChangeOrigin = "local",
): void {
  clearPullRequestRecordsForEnvironment(environmentId);
  for (const listener of authChangeListeners) {
    try {
      listener(environmentId, origin);
    } catch {
      // Ignore individual subscriber failures so auth completion still refreshes.
    }
  }
}

/**
 * Track the server's `sourceControlAuthRevision` per environment. When it
 * changes from a previously observed revision (after another tab/device signs
 * in or out, or after reconnecting past a change), evict PR caches and refresh
 * discovery for that environment.
 */
export function observeServerSourceControlAuthRevision(
  environmentId: EnvironmentId,
  revision: number | undefined,
): void {
  if (revision === undefined) {
    return;
  }
  const previous = observedAuthRevisionByEnvironment.get(environmentId);
  observedAuthRevisionByEnvironment.set(environmentId, revision);
  if (previous === undefined || previous === revision) {
    return;
  }
  notifySourceControlAuthChanged(environmentId, "server");
  if (discoveryRefresher) {
    try {
      discoveryRefresher(environmentId);
    } catch {
      // Ignore refresh failures; caches are already cleared.
    }
  }
}

export function resetSourceControlAuthEventsForTests(): void {
  authChangeListeners.clear();
  observedAuthRevisionByEnvironment.clear();
}
