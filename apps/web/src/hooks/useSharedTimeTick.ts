import { useState, useSyncExternalStore } from "react";

/**
 * One clock per interval that every caller reads together. Use it where two
 * views decide the same thing from the time and must agree, like the sidebar
 * and the family tabs filing threads (`useInboxThreads`). A label repeated
 * down a list, where only its own age matters, wants `useSharedAgeTick`: the
 * same clock, but fresh when the label mounts.
 *
 * It ticks only while something reads it, and its time is never older than
 * one interval: a caller that mounts after a quiet spell gets the time now.
 */
export interface SharedClock {
  readonly subscribe: (onTick: () => void) => () => void;
  readonly getSnapshot: () => number;
}

const clocks = new Map<number, SharedClock>();

export function sharedClock(intervalMs: number): SharedClock {
  const existing = clocks.get(intervalMs);
  if (existing !== undefined) return existing;
  let nowMs = Date.now();
  let timer: ReturnType<typeof setTimeout> | null = null;
  const listeners = new Set<() => void>();
  const notify = () => {
    for (const listener of listeners) listener();
  };
  // Each tick lands one interval after the last reading, so no reading outlives it.
  const schedule = () => {
    timer = setTimeout(
      () => {
        nowMs = Date.now();
        schedule();
        notify();
      },
      Math.min(intervalMs, Math.max(0, nowMs + intervalMs - Date.now())),
    );
  };
  const clock: SharedClock = {
    subscribe: (onTick) => {
      listeners.add(onTick);
      if (timer === null) schedule();
      return () => {
        listeners.delete(onTick);
        if (listeners.size === 0 && timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
      };
    },
    getSnapshot: () => {
      // Too old to share: nothing kept it ticking, or its tick is late (a sleeping computer,
      // a background tab). Read the time now; a ticking clock tells every reader after this
      // render, and restarts its interval from here.
      // Ahead of the time, too: the computer's clock was set back.
      const ageMs = Date.now() - nowMs;
      if (ageMs >= intervalMs || ageMs < 0) {
        nowMs = Date.now();
        if (timer !== null) {
          clearTimeout(timer);
          schedule();
          queueMicrotask(notify);
        }
      }
      return nowMs;
    },
  };
  clocks.set(intervalMs, clock);
  return clock;
}

/** The shared clock's time for `intervalMs`, re-rendering on each tick. */
export function useSharedTimeTick(intervalMs: number): number {
  const clock = sharedClock(intervalMs);
  return useSyncExternalStore(clock.subscribe, clock.getSnapshot);
}

/**
 * The time for a label that shows an age, on the shared clock: a list of them
 * runs one timer and re-renders together, once a tick. The clock's last tick
 * can be most of an interval old when a label mounts, so until the next one
 * the label uses the moment it mounted, as `useRelativeTimeTick` does.
 */
export function useSharedAgeTick(intervalMs: number): number {
  const nowMs = useSharedTimeTick(intervalMs);
  const [mounted] = useState(() => ({ tickMs: nowMs, atMs: Date.now() }));
  return nowMs === mounted.tickMs ? mounted.atMs : nowMs;
}
