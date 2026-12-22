/**
 * Saved computers this app has lost: what it last heard from their threads
 * is old, so nothing there counts as working and their rows dim.
 *
 * A dropped connection usually comes back within a second or two, and a retry
 * flips between connecting and failed the whole time a computer is away. So a
 * computer counts as lost once it has been gone for a moment, and stays lost
 * until it is connected.
 *
 * @module unreachableComputers
 */
import type { EnvironmentId } from "@threadlines/contracts";
import { useSyncExternalStore } from "react";

import {
  useSavedEnvironmentRegistryStore,
  useSavedEnvironmentRuntimeStore,
} from "../environments/runtime/catalog";

/** How long a computer may be gone before its threads stop counting as working. */
export const UNREACHABLE_GRACE_MS = 5_000;

const NONE: ReadonlySet<EnvironmentId> = new Set();

let unreachable = NONE;
let stopWatching: (() => void) | null = null;
const listeners = new Set<() => void>();
const graceTimers = new Map<EnvironmentId, ReturnType<typeof setTimeout>>();

function publish(next: ReadonlySet<EnvironmentId>): void {
  if (next.size === unreachable.size && [...next].every((id) => unreachable.has(id))) return;
  unreachable = next.size === 0 ? NONE : next;
  for (const listener of listeners) listener();
}

function endGrace(environmentId: EnvironmentId): void {
  clearTimeout(graceTimers.get(environmentId));
  graceTimers.delete(environmentId);
}

function listDisconnected(): EnvironmentId[] {
  const runtimes = useSavedEnvironmentRuntimeStore.getState().byId;
  return Object.values(useSavedEnvironmentRegistryStore.getState().byId)
    .map((record) => record.environmentId)
    .filter((environmentId) => runtimes[environmentId]?.connectionState !== "connected");
}

function reconcile(): void {
  const disconnected = new Set(listDisconnected());
  for (const environmentId of graceTimers.keys()) {
    if (!disconnected.has(environmentId)) endGrace(environmentId);
  }
  for (const environmentId of disconnected) {
    if (unreachable.has(environmentId) || graceTimers.has(environmentId)) continue;
    graceTimers.set(
      environmentId,
      setTimeout(() => {
        graceTimers.delete(environmentId);
        publish(new Set([...unreachable, environmentId]));
      }, UNREACHABLE_GRACE_MS),
    );
  }
  publish(new Set([...unreachable].filter((environmentId) => disconnected.has(environmentId))));
}

function watch(): () => void {
  // Gone before anyone looked: there is no change on screen to hold back.
  publish(new Set(listDisconnected()));
  const unsubscribes = [
    useSavedEnvironmentRegistryStore.subscribe(reconcile),
    useSavedEnvironmentRuntimeStore.subscribe(reconcile),
  ];
  return () => {
    for (const unsubscribe of unsubscribes) unsubscribe();
    for (const environmentId of graceTimers.keys()) endGrace(environmentId);
    unreachable = NONE;
  };
}

/** Watches which computers are lost, from the first listener to the last. */
export function subscribeUnreachableComputers(listener: () => void): () => void {
  listeners.add(listener);
  stopWatching ??= watch();
  return () => {
    listeners.delete(listener);
    if (listeners.size > 0) return;
    stopWatching?.();
    stopWatching = null;
  };
}

/** The computers lost right now, the same set until one is lost or comes back. */
export function readUnreachableComputers(): ReadonlySet<EnvironmentId> {
  return unreachable;
}

export function useUnreachableComputers(): ReadonlySet<EnvironmentId> {
  return useSyncExternalStore(subscribeUnreachableComputers, readUnreachableComputers);
}
