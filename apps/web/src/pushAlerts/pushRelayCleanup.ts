import type { EnvironmentId } from "@threadlines/contracts";

import type { SavedEnvironmentRecord } from "../environments/runtime/catalog";
import type { EnvironmentConnection } from "../environments/runtime/connection";
import { readRelayDeviceCredentials } from "../environments/runtime/relayCredentials";

export const PUSH_ALERTS_STORAGE_KEY = "threadlines:push-alerts:v1";
const REVISION_KEY = "threadlines:push-alerts:revision";
const CLEANUP_TOTAL_TIMEOUT_MS = 3_000;
const CLEANUP_RPC_TIMEOUT_MS = 2_000;

let lastRevision = 0;
let inMemoryEnabled: boolean | null = null;
const removalKey = (environmentId: EnvironmentId) =>
  `threadlines:push-alerts:removing:${environmentId}`;
const removingCounts = new Map<EnvironmentId, number>();

/** Tracks the in-memory push-alerts enabled flag for contexts where localStorage writes fail. */
export function notePushAlertsEnabledInMemory(enabled: boolean): void {
  inMemoryEnabled = enabled;
}

/** Prevents push reconciliation from re-registering an environment while it is being removed. */
export function markEnvironmentRemoving(environmentId: EnvironmentId): void {
  removingCounts.set(environmentId, (removingCounts.get(environmentId) ?? 0) + 1);
  try {
    // Other windows can have their own stale copy of the saved environment.
    // Expire the marker if this window closes in the middle of removal.
    localStorage.setItem(removalKey(environmentId), String(Date.now() + 30_000));
  } catch {
    // The in-memory guard still protects this window.
  }
}

export function unmarkEnvironmentRemoving(environmentId: EnvironmentId): void {
  const count = removingCounts.get(environmentId) ?? 0;
  if (count > 1) {
    removingCounts.set(environmentId, count - 1);
    return;
  }
  removingCounts.delete(environmentId);
  try {
    localStorage.removeItem(removalKey(environmentId));
  } catch {
    // Expires on its own.
  }
}

export function isEnvironmentRemoving(environmentId: EnvironmentId): boolean {
  if (removingCounts.has(environmentId)) return true;
  try {
    return Number(localStorage.getItem(removalKey(environmentId))) > Date.now();
  } catch {
    return false;
  }
}

/**
 * Numbers each change sent to a relay host, rising across reloads and this
 * app's windows (they share storage), even if the clock steps back.
 */
export function nextPushAlertsRevision(): number {
  let stored = 0;
  try {
    stored = Number(localStorage.getItem(REVISION_KEY)) || 0;
  } catch {
    // Read below from memory alone.
  }
  lastRevision = Math.max(Date.now(), stored + 1, lastRevision + 1);
  try {
    localStorage.setItem(REVISION_KEY, String(lastRevision));
  } catch {
    // Still rises within this window.
  }
  return lastRevision;
}

function isPushAlertsEnabled(): boolean {
  if (inMemoryEnabled === true) return true;
  try {
    const parsed = JSON.parse(localStorage.getItem(PUSH_ALERTS_STORAGE_KEY) ?? "null") as {
      enabled?: unknown;
    } | null;
    return parsed?.enabled === true;
  } catch {
    return false;
  }
}

/**
 * Best-effort cleanup when a paired computer is removed or replaced (re-paired)
 * on this device: drops the old device's push row on the relay and computer
 * before its local credentials are deleted so the stale pairing can't keep
 * sending duplicate notifications. Strictly bounded and never throws.
 */
export async function unregisterPushForRemovedEnvironment(input: {
  readonly environmentId: EnvironmentId;
  readonly record: SavedEnvironmentRecord | null | undefined;
  readonly connection: EnvironmentConnection | null | undefined;
}): Promise<void> {
  if (!isPushAlertsEnabled()) return;
  const relay = input.record?.relay;
  if (!relay || !("version" in relay) || relay.version !== 2 || relay.pendingRequest) return;

  const controller = new AbortController();
  const relayCleanup = (async () => {
    try {
      const credentials = await readRelayDeviceCredentials(input.environmentId);
      if (!credentials || controller.signal.aborted) return;
      const url = new URL(
        `/v2/hosts/${encodeURIComponent(relay.hostId)}/devices/${encodeURIComponent(relay.deviceId)}/push`,
        relay.relayOrigin,
      );
      // A concurrently finishing PUT may have won the revision race. Retry
      // once against the old pairing only, within the original time limit.
      for (let attempt = 0; attempt < 2 && !controller.signal.aborted; attempt++) {
        const response = await fetch(url, {
          method: "DELETE",
          headers: {
            authorization: `Bearer ${credentials.deviceSecret}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ revision: nextPushAlertsRevision() }),
          signal: controller.signal,
        });
        if (response.ok) {
          const result = (await response.json()) as { removed?: boolean };
          if (result.removed !== false) break;
        } else if (response.status < 500) break;
      }
    } catch {
      // Best-effort cleanup must never block or fail local environment removal.
    }
  })();

  const rpcCleanup = (async () => {
    if (!input.connection) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        Promise.resolve().then(() => input.connection!.client.push.unregister()),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, CLEANUP_RPC_TIMEOUT_MS);
        }),
      ]);
    } catch {
      // Best-effort cleanup must never block or fail local environment removal.
    } finally {
      clearTimeout(timer);
    }
  })();

  let totalTimer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      Promise.all([relayCleanup, rpcCleanup]),
      new Promise<void>((resolve) => {
        totalTimer = setTimeout(resolve, CLEANUP_TOTAL_TIMEOUT_MS);
      }),
    ]);
  } catch {
    // Never propagate cleanup failures.
  } finally {
    controller.abort();
    clearTimeout(totalTimer);
  }
}
