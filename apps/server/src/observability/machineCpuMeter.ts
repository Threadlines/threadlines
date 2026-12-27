/**
 * How busy the computer's CPU has been, to tell an overloaded Windows computer
 * by (`StallMonitor.ts`): Windows has no load average to ask for.
 *
 * It takes two reads of the cores' times, and a read holds the event loop. On
 * a Windows computer it took 0.4 ms at half load, but 80 to 560 ms with every
 * core busy, which is when freezes happen. So the first of the two is taken
 * now and then, less often the longer a read takes, and the second only once
 * there is a freeze to explain.
 */
import os from "node:os";
import { performance } from "node:perf_hooks";

import { recordSyncOperation } from "@threadlines/shared/syncOperationTracker";

/** How old the first read may get while reads are quick. */
const BASELINE_INTERVAL_MS = 10_000;
/** A read this long waits a hundred times as long for the next: 1% of the time at most. */
const READ_COST_FACTOR = 100;

interface CpuRead {
  readonly atMs: number;
  /** How long the average core has been busy since the computer started. */
  readonly busyMs: number;
}

export interface MachineCpuMeter {
  /** Takes the first read again when it is due. Cheap to call often. */
  readonly refresh: () => void;
  /**
   * How busy the cores were since the first read, in percent, or undefined
   * when a read failed. Measured against the clock, so a sleep counts as idle.
   */
  readonly readBusyPercent: () => number | undefined;
}

export function makeMachineCpuMeter(
  readCores: () => ReadonlyArray<Pick<os.CpuInfo, "times">> = os.cpus,
  now: () => number = () => performance.now(),
): MachineCpuMeter {
  let baseline: CpuRead | undefined;
  let dueAtMs = Number.NEGATIVE_INFINITY;

  const read = (): CpuRead | undefined => {
    const startedAt = now();
    const cores = readCores();
    const atMs = now();
    recordSyncOperation("os.cpus", startedAt, atMs);
    dueAtMs = atMs + Math.max(BASELINE_INTERVAL_MS, (atMs - startedAt) * READ_COST_FACTOR);
    // Node gives an empty list when the read fails. Counted as zero, it would
    // make the next one look like full load.
    if (cores.length === 0) return undefined;
    let busyMs = 0;
    for (const { times } of cores) busyMs += times.user + times.sys;
    return { atMs, busyMs: busyMs / cores.length };
  };

  return {
    refresh: () => {
      if (now() >= dueAtMs) baseline = read();
    },
    readBusyPercent: () => {
      const first = baseline;
      const second = read();
      baseline = second;
      if (!first || !second || second.atMs <= first.atMs) return undefined;
      const share = (second.busyMs - first.busyMs) / (second.atMs - first.atMs);
      // The cores' times are coarse, so a full load can come out a little over 1.
      return Math.round(Math.min(1, Math.max(0, share)) * 100);
    },
  };
}
