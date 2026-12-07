import { scopedThreadKey } from "@threadlines/client-runtime";
import type { EnvironmentId, ScopedThreadRef } from "@threadlines/contracts";

import { readEnvironmentApi } from "../../environmentApi";

/**
 * Maximum system idle time for a claim to count as active user intent (matching
 * the broker's stale-claim threshold). Claims sent while the machine has been
 * idle for a second or more -- such as an app launch restore or a background
 * reconnect -- are not treated as confirmed ownership here, so the next real
 * click or interaction reclaims the thread cleanly.
 */
const ACTIVE_CLAIM_MAX_IDLE_MS = 1_000;

export interface RegisteredEnvironmentBrowserHost {
  readonly hostId: string;
  readonly clientHosts: boolean;
  readonly presence: boolean;
}

const hostByEnvironment = new Map<string, RegisteredEnvironmentBrowserHost>();
/**
 * Thread keys this window actively holds on the server: set when an active
 * claim succeeds or a request lands here, and cleared when another computer
 * takes the thread (`release`) or this host disconnects.
 */
const ownedThreadKeys = new Set<string>();
const claimGenerationByThreadKey = new Map<string, number>();
const inFlightClaimByThreadKey = new Map<
  string,
  { readonly token: number; readonly generation: number }
>();
let claimTokenSequence = 0;

function generationOf(key: string): number {
  return claimGenerationByThreadKey.get(key) ?? 0;
}

function bumpGeneration(key: string): number {
  const next = generationOf(key) + 1;
  claimGenerationByThreadKey.set(key, next);
  return next;
}

/** Milliseconds since anyone touched this computer, or null outside the desktop. */
export async function readSystemIdleMs(): Promise<number | null> {
  const read = window.desktopBridge?.getSystemIdleMs;
  if (read === undefined) return null;
  try {
    return await read();
  } catch {
    return null;
  }
}

export function registerEnvironmentBrowserHost(
  environmentId: EnvironmentId,
  host: RegisteredEnvironmentBrowserHost,
): void {
  hostByEnvironment.set(environmentId, host);
}

export function unregisterEnvironmentBrowserHost(
  environmentId: EnvironmentId,
  hostId: string,
): void {
  if (hostByEnvironment.get(environmentId)?.hostId === hostId) {
    hostByEnvironment.delete(environmentId);
  }
  clearOwnedThreadsForEnvironment(environmentId);
}

export function clearOwnedThreadsForEnvironment(environmentId: EnvironmentId): void {
  const prefix = `${environmentId}:`;
  for (const key of ownedThreadKeys) {
    if (key.startsWith(prefix)) {
      ownedThreadKeys.delete(key);
      bumpGeneration(key);
    }
  }
  for (const key of inFlightClaimByThreadKey.keys()) {
    if (key.startsWith(prefix)) {
      bumpGeneration(key);
    }
  }
}

export function markThreadBrowserOwned(threadRef: ScopedThreadRef): void {
  ownedThreadKeys.add(scopedThreadKey(threadRef));
}

export function markThreadBrowserReleased(threadRef: ScopedThreadRef): void {
  const key = scopedThreadKey(threadRef);
  ownedThreadKeys.delete(key);
  bumpGeneration(key);
}

export function isThreadBrowserOwned(threadRef: ScopedThreadRef): boolean {
  return ownedThreadKeys.has(scopedThreadKey(threadRef));
}

/**
 * Tells environments how recently this computer was used, so a thread's
 * browser opens, and moves, to the computer the user is at. One environment,
 * or every one this client hosts a browser for.
 */
export async function reportBrowserHostPresence(environmentId?: string): Promise<void> {
  const idleMs = await readSystemIdleMs();
  if (idleMs === null) return;
  for (const [id, host] of hostByEnvironment) {
    if (!host.presence || (environmentId !== undefined && id !== environmentId)) continue;
    void readEnvironmentApi(id as EnvironmentId)
      ?.previewAutomation.active({ hostId: host.hostId, idleMs })
      .catch(() => undefined);
  }
}

/**
 * Tells the environment the user opened this thread's browser here, so its
 * agent requests come to this client (and its pages) from now on.
 *
 * Also how a panel back on screen after a launch or a reconnect says so. With
 * how recently this computer was used, the environment can tell the two
 * apart: one put back on a computer nobody is at does not take the browser
 * from one somebody is.
 */
export function claimThreadBrowser(threadRef: ScopedThreadRef): void {
  const host = hostByEnvironment.get(threadRef.environmentId);
  if (host === undefined || !host.clientHosts) return;
  const key = scopedThreadKey(threadRef);
  const expectedHostId = host.hostId;
  const generation = generationOf(key);
  const token = ++claimTokenSequence;
  inFlightClaimByThreadKey.set(key, { token, generation });
  void (async () => {
    const idleMs = host.presence ? await readSystemIdleMs() : null;
    // A connection being rebuilt is gone a moment before its host entry is.
    // Skipping loses nothing: the host that replaces this one claims the
    // thread on screen as it connects.
    const api = readEnvironmentApi(threadRef.environmentId);
    if (api === undefined) return;
    await api.previewAutomation.claim({
      hostId: expectedHostId,
      threadId: threadRef.threadId,
      ...(idleMs === null ? {} : { idleMs }),
    });
    if (
      generationOf(key) === generation &&
      hostByEnvironment.get(threadRef.environmentId)?.hostId === expectedHostId &&
      (idleMs === null || idleMs < ACTIVE_CLAIM_MAX_IDLE_MS)
    ) {
      ownedThreadKeys.add(key);
    }
  })()
    .catch(() => undefined)
    .finally(() => {
      if (inFlightClaimByThreadKey.get(key)?.token === token) {
        inFlightClaimByThreadKey.delete(key);
      }
    });
}

/**
 * Re-claims a thread's browser when this window does not currently hold it
 * (for example, after another computer took it over or after an idle restore).
 * A cheap no-op while this window already holds the thread.
 */
export function reclaimThreadBrowserIfNeeded(threadRef: ScopedThreadRef): void {
  const key = scopedThreadKey(threadRef);
  if (ownedThreadKeys.has(key)) return;
  const inFlight = inFlightClaimByThreadKey.get(key);
  if (inFlight !== undefined && inFlight.generation === generationOf(key)) return;
  claimThreadBrowser(threadRef);
}

export function resetBrowserHostClaimForTests(): void {
  hostByEnvironment.clear();
  ownedThreadKeys.clear();
  claimGenerationByThreadKey.clear();
  inFlightClaimByThreadKey.clear();
  claimTokenSequence = 0;
}
